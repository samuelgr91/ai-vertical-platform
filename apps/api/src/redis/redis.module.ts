import { Global, Module } from '@nestjs/common';
import { ConversationLockService } from './conversation-lock.service';
import { RedisService } from './redis.service';

/**
 * Global so the single Redis connection is shared by every consumer — two
 * clients would make lock ownership ambiguous.
 */
@Global()
@Module({
  providers: [RedisService, ConversationLockService],
  exports: [RedisService, ConversationLockService],
})
export class RedisModule {}
