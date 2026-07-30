import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AiServiceService } from '../ai-service/ai-service.service';
import { MetricsService } from '../observability/metrics.service';
import { PrismaService } from '../prisma/prisma.service';
import { AgentQueueService } from '../queue/agent-queue.service';
import { RedisService } from '../redis/redis.service';

export interface DependencyCheck {
  status: 'ready' | 'unavailable';
  latencyMs: number;
}

export interface ReadinessResult {
  status: 'ready' | 'not_ready';
  service: 'core-api';
  timestamp: string;
  checks: {
    postgres: DependencyCheck;
    redis: DependencyCheck;
    queue: DependencyCheck;
    aiService: DependencyCheck;
  };
}

@Injectable()
export class HealthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly queue: AgentQueueService,
    private readonly aiService: AiServiceService,
    private readonly metrics: MetricsService,
    private readonly config: ConfigService,
  ) {}

  async readiness(): Promise<ReadinessResult> {
    const timeoutMs = Number(
      this.config.get<string>('READINESS_TIMEOUT_MS', '2000'),
    );
    const [postgres, redis, queue, aiService] = await Promise.all([
      this.check(
        'postgres',
        () => this.prisma.$queryRawUnsafe('SELECT 1'),
        timeoutMs,
      ),
      this.check(
        'redis',
        async () => {
          if (!this.redis.isAvailable()) throw new Error('unavailable');
          const pong = await this.redis.getClient().ping();
          if (pong !== 'PONG') throw new Error('unavailable');
        },
        timeoutMs,
      ),
      this.check('queue', () => this.queue.checkReadiness(), timeoutMs),
      this.check(
        'ai_service',
        () => this.aiService.checkReadiness(),
        timeoutMs,
      ),
    ]);
    const checks = { postgres, redis, queue, aiService };
    const ready = Object.values(checks).every(
      (dependency) => dependency.status === 'ready',
    );
    return {
      status: ready ? 'ready' : 'not_ready',
      service: 'core-api',
      timestamp: new Date().toISOString(),
      checks,
    };
  }

  private async check(
    dependency: string,
    probe: () => Promise<unknown>,
    timeoutMs: number,
  ): Promise<DependencyCheck> {
    const started = performance.now();
    let timeout: NodeJS.Timeout | null = null;
    try {
      await Promise.race([
        probe(),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error('readiness timeout')),
            timeoutMs,
          );
        }),
      ]);
      this.metrics.setDependencyReady(dependency, true);
      return {
        status: 'ready',
        latencyMs: Math.round(performance.now() - started),
      };
    } catch {
      this.metrics.setDependencyReady(dependency, false);
      return {
        status: 'unavailable',
        latencyMs: Math.round(performance.now() - started),
      };
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }
}
