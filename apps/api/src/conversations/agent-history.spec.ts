import { MessageSenderType } from '../generated/prisma/enums';
import {
  AGENT_HISTORY_MAX_MESSAGE_CHARS,
  agentHistoryRole,
  buildAgentHistory,
} from './agent-history';

describe('agent history policy', () => {
  it('maps both patient sender types to user and the agent to assistant', () => {
    expect(agentHistoryRole(MessageSenderType.USER)).toBe('user');
    expect(agentHistoryRole(MessageSenderType.CONTACT)).toBe('user');
    expect(agentHistoryRole(MessageSenderType.AGENT)).toBe('assistant');
  });

  it('does not let a SYSTEM row impersonate the assistant', () => {
    expect(agentHistoryRole(MessageSenderType.SYSTEM)).toBeNull();
    expect(
      buildAgentHistory([
        { senderType: MessageSenderType.SYSTEM, content: 'internal event' },
      ]),
    ).toEqual([]);
  });

  it('keeps the latest canonical messages in chronological order', () => {
    const rows = Array.from({ length: 14 }, (_, index) => ({
      senderType:
        index % 2 === 0 ? MessageSenderType.CONTACT : MessageSenderType.AGENT,
      content: `message-${index}`,
    }));

    expect(buildAgentHistory(rows, 4)).toEqual([
      { role: 'user', content: 'message-10' },
      { role: 'assistant', content: 'message-11' },
      { role: 'user', content: 'message-12' },
      { role: 'assistant', content: 'message-13' },
    ]);
  });

  it('bounds an individual message without losing its beginning or ending', () => {
    const content = `start-${'x'.repeat(2_000)}-end`;
    const [message] = buildAgentHistory([
      { senderType: MessageSenderType.CONTACT, content },
    ]);

    expect(message.content).toHaveLength(AGENT_HISTORY_MAX_MESSAGE_CHARS);
    expect(message.content).toMatch(/^start-/);
    expect(message.content).toMatch(/-end$/);
    expect(message.content).toContain('conteúdo intermediário omitido');
  });
});
