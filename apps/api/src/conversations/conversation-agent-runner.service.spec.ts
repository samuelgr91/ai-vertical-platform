import type { AiServiceService } from '../ai-service/ai-service.service';
import type { ConversationLockService } from '../redis/conversation-lock.service';
import { ConversationAgentRunnerService } from './conversation-agent-runner.service';

describe('ConversationAgentRunnerService — vertical routing under one lock', () => {
  function build() {
    const ai = {
      callReceptionist: jest.fn().mockResolvedValue({
        reply: 'saúde',
        needsHandoff: false,
        handoffReason: null,
      }),
      callTutor: jest.fn().mockResolvedValue({
        reply: 'education',
        needsHandoff: false,
        handoffReason: null,
      }),
    };
    const locks = {
      withLock: jest.fn(
        async (
          _tenantId: string,
          _conversationId: string,
          body: (handle: { token: string }) => Promise<unknown>,
        ) => ({
          acquired: true as const,
          result: await body({ token: 'lock-token' }),
        }),
      ),
    };
    return {
      service: new ConversationAgentRunnerService(
        ai as unknown as AiServiceService,
        locks as unknown as ConversationLockService,
      ),
      ai,
      locks,
    };
  }

  it('routes EDUCATION to the tutor while retaining the conversation lock', async () => {
    const { service, ai, locks } = build();

    await service.run({
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      contactId: 'contact-1',
      vertical: 'EDUCATION',
      message: 'hello',
      history: [],
      requestId: 'message-1',
    });

    expect(locks.withLock).toHaveBeenCalledTimes(1);
    expect(ai.callTutor).toHaveBeenCalledWith(
      'hello',
      'contact-1',
      'tenant-1',
      'conversation-1',
      [],
      'message-1',
    );
    expect(ai.callReceptionist).not.toHaveBeenCalled();
  });
});
