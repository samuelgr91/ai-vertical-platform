import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { Job, Worker } from 'bullmq';
import {
  InboundMessageJob,
  queueConnection,
  queueName,
} from './queue/agent-queue.constants';
import { AgentWorkerModule } from './queue/agent-worker.module';
import {
  isTerminalQueueFailure,
  processAgentJob,
} from './queue/agent-job-handler';
import { AgentJobRecoveryService } from './queue/agent-job-recovery.service';
import { InboundMessageProcessor } from './queue/inbound-message.processor';

/**
 * Point 4 — the agent worker process.
 *
 * Separate entrypoint from `main.ts`: the HTTP API answers Meta in
 * milliseconds while this process does the slow work (LLM, LangGraph,
 * WhatsApp delivery). They can be started, scaled and restarted
 * independently, and an API replica never becomes a consumer by accident.
 *
 * Uses createApplicationContext (no HTTP listener) — this process serves no
 * requests.
 */
async function bootstrap(): Promise<void> {
  const logger = new Logger('AgentWorker');
  const app = await NestFactory.createApplicationContext(AgentWorkerModule, {
    bufferLogs: false,
  });
  app.enableShutdownHooks();

  const config = app.get(ConfigService);
  const processor = app.get(InboundMessageProcessor);
  const recovery = app.get(AgentJobRecoveryService);

  const concurrency = Number(
    config.get<string>('AGENT_WORKER_CONCURRENCY', '4'),
  );
  await recovery.start();

  const worker = new Worker<InboundMessageJob>(
    queueName(config),
    async (job: Job<InboundMessageJob>) => {
      // Ordering across conversations is handled inside the processor via the
      // per-conversation sequencer, so concurrency > 1 is safe here: two jobs
      // of DIFFERENT conversations may run at once, two of the SAME cannot.
      await processAgentJob(
        processor,
        job,
        Number(config.get<string>('AGENT_JOB_MAX_ATTEMPTS', '3')),
      );
    },
    {
      connection: queueConnection(config),
      concurrency,
      maxStalledCount: Number(
        config.get<string>('AGENT_JOB_MAX_STALLED_COUNT', '2'),
      ),
      stalledInterval: Number(
        config.get<string>('AGENT_JOB_STALLED_INTERVAL_MS', '30000'),
      ),
    },
  );

  worker.on('failed', (job, err) => {
    // Ids only — never the message content.
    logger.warn(`Job ${job?.id ?? '?'} falhou: ${err.message}`);
    if (!job) return;
    if (isTerminalQueueFailure(job, err)) {
      void processor.finalizeQueueFailure(job.data).catch(() => {
        logger.error(`Falha ao finalizar job ${job.id} no PostgreSQL`);
      });
    }
  });
  worker.on('completed', (job) => {
    logger.log(`Job ${job.id} concluído`);
  });

  logger.log(
    `Worker ativo na fila "${queueName(config)}" (concorrência ${concurrency})`,
  );

  // ── Graceful shutdown ──────────────────────────────────────────────────
  // `worker.close()` stops accepting NEW jobs and waits for in-flight ones to
  // finish, so a deploy never cuts a conversation mid-turn.
  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.log(`${signal} recebido — encerrando após os jobs em andamento`);
    try {
      await worker.close();
      await app.close();
      logger.log('Worker encerrado com segurança');
      process.exit(0);
    } catch (err) {
      logger.error(`Falha no encerramento: ${String(err)}`);
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

void bootstrap();
