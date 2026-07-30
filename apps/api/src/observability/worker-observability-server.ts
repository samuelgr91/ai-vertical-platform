import { ConfigService } from '@nestjs/config';
import type { Worker } from 'bullmq';
import { createServer, type Server } from 'node:http';
import { MetricsService } from './metrics.service';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';

interface WorkerObservabilityOptions {
  config: ConfigService;
  metrics: MetricsService;
  prisma: PrismaService;
  redis: RedisService;
  worker: Pick<Worker, 'isRunning'>;
  isShuttingDown: () => boolean;
}

export async function workerReady(
  options: WorkerObservabilityOptions,
): Promise<{
  status: 'ready' | 'not_ready';
  service: 'agent-worker';
  checks: Record<string, { status: 'ready' | 'unavailable' }>;
}> {
  const checks: Record<string, { status: 'ready' | 'unavailable' }> = {};
  const timeoutMs = Number(
    options.config.get<string>('READINESS_TIMEOUT_MS', '2000'),
  );
  const probe = async (
    name: string,
    fn: () => Promise<unknown>,
  ): Promise<void> => {
    let timeout: NodeJS.Timeout | null = null;
    try {
      await Promise.race([
        fn(),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error('readiness timeout')),
            timeoutMs,
          );
        }),
      ]);
      checks[name] = { status: 'ready' };
      options.metrics.setDependencyReady(name, true);
    } catch {
      checks[name] = { status: 'unavailable' };
      options.metrics.setDependencyReady(name, false);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  };
  await Promise.all([
    probe('postgres', () => options.prisma.$queryRawUnsafe('SELECT 1')),
    probe('redis', async () => {
      if (!options.redis.isAvailable()) throw new Error('unavailable');
      if ((await options.redis.getClient().ping()) !== 'PONG') {
        throw new Error('unavailable');
      }
    }),
    probe('worker', () => {
      if (options.isShuttingDown() || !options.worker.isRunning()) {
        return Promise.reject(new Error('unavailable'));
      }
      return Promise.resolve();
    }),
  ]);
  const ready = Object.values(checks).every(
    (check) => check.status === 'ready',
  );
  return {
    status: ready ? 'ready' : 'not_ready',
    service: 'agent-worker',
    checks,
  };
}

export async function startWorkerObservabilityServer(
  options: WorkerObservabilityOptions,
): Promise<Server> {
  const port = Number(
    options.config.get<string>('WORKER_OBSERVABILITY_PORT', '9464'),
  );
  const host = options.config.get<string>(
    'WORKER_OBSERVABILITY_HOST',
    '0.0.0.0',
  );
  const server = createServer((request, response) => {
    void (async () => {
      if (request.url === '/metrics') {
        response.writeHead(200, {
          'Content-Type': options.metrics.contentType(),
          'Cache-Control': 'no-store',
        });
        response.end(await options.metrics.render());
        return;
      }
      if (request.url === '/health/live') {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({
            status: 'ok',
            service: 'agent-worker',
            timestamp: new Date().toISOString(),
          }),
        );
        return;
      }
      if (request.url === '/health/ready') {
        const result = await workerReady(options);
        response.writeHead(result.status === 'ready' ? 200 : 503, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        });
        response.end(JSON.stringify(result));
        return;
      }
      response.writeHead(404, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ code: 'NOT_FOUND', stage: 'http' }));
    })().catch(() => {
      response.writeHead(503, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          code: 'WORKER_OBSERVABILITY_UNAVAILABLE',
          stage: 'readiness',
        }),
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return server;
}

export async function closeWorkerObservabilityServer(
  server: Server,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
