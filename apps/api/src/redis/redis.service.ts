import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

/**
 * Single Redis connection for the whole API.
 *
 * Deliberately one client and one library: the conversation lock is the only
 * consumer today, and adding a second Redis stack later would make "who owns
 * this key" ambiguous. Connection settings come from the same REDIS_HOST /
 * REDIS_PORT the compose file already exposes.
 *
 * Availability is treated as optional-but-observable: `isAvailable()` lets
 * callers decide. Nothing here silently degrades correctness — losing Redis
 * costs coordination, never data integrity, because Postgres still enforces
 * compare-and-set on every write.
 */
@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private client: Redis | null = null;
  private connected = false;

  constructor(private readonly config: ConfigService) {}

  onModuleInit(): void {
    const host = this.config.get<string>('REDIS_HOST', 'localhost');
    const port = Number(this.config.get<string>('REDIS_PORT', '6379'));

    this.client = new Redis({
      host,
      port,
      // Fail fast instead of queueing forever: a caller waiting on a lock
      // needs an answer within its wait budget, not an unbounded stall.
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      retryStrategy: (times) => Math.min(times * 200, 2_000),
      lazyConnect: false,
    });

    this.client.on('ready', () => {
      this.connected = true;
      // Host/port only — never the URL, which could carry credentials.
      this.logger.log(`Redis conectado (${host}:${port})`);
    });
    this.client.on('end', () => {
      this.connected = false;
    });
    this.client.on('error', () => {
      this.connected = false;
      // ioredis emits this on every reconnect attempt; keep it quiet-ish and
      // never include connection details that could contain a credential.
      this.logger.warn('Redis indisponível; detalhes de conexão omitidos');
    });
  }

  async onModuleDestroy(): Promise<void> {
    if (!this.client) return;
    try {
      await this.client.quit();
    } catch {
      this.client.disconnect();
    }
    this.client = null;
    this.connected = false;
  }

  /** Raw client. Throws when Redis was never initialised. */
  getClient(): Redis {
    if (!this.client) {
      throw new Error('RedisService usado antes da inicialização do módulo.');
    }
    return this.client;
  }

  isAvailable(): boolean {
    return this.connected && this.client?.status === 'ready';
  }
}
