import {
  MessageSenderType,
  type MessageSenderType as MessageSenderTypeValue,
} from '../generated/prisma/enums';

export type AgentHistoryRole = 'user' | 'assistant';

export interface AgentHistoryMessage {
  role: AgentHistoryRole;
  content: string;
}

export interface AgentHistorySource {
  senderType: MessageSenderTypeValue;
  content: string;
}

export const AGENT_HISTORY_MAX_MESSAGES = 10;
export const AGENT_HISTORY_MAX_MESSAGE_CHARS = 1_200;
export const AGENT_HISTORY_MAX_TOTAL_CHARS = 6_000;

export function agentHistoryRole(
  senderType: MessageSenderTypeValue,
): AgentHistoryRole | null {
  if (
    senderType === MessageSenderType.USER ||
    senderType === MessageSenderType.CONTACT
  ) {
    return 'user';
  }
  if (senderType === MessageSenderType.AGENT) {
    return 'assistant';
  }
  return null;
}

function truncateContent(content: string): string {
  const value = content.trim();
  if (value.length <= AGENT_HISTORY_MAX_MESSAGE_CHARS) return value;
  const marker = '\n[…conteúdo intermediário omitido…]\n';
  const available = AGENT_HISTORY_MAX_MESSAGE_CHARS - marker.length;
  const head = Math.floor(available / 2);
  return `${value.slice(0, head)}${marker}${value.slice(-(available - head))}`;
}

/**
 * Convert chronological database rows into the canonical, bounded wire
 * history. SYSTEM rows never impersonate the receptionist.
 */
export function buildAgentHistory(
  rows: readonly AgentHistorySource[],
  limit = AGENT_HISTORY_MAX_MESSAGES,
): AgentHistoryMessage[] {
  const normalized = rows.flatMap((row): AgentHistoryMessage[] => {
    const role = agentHistoryRole(row.senderType);
    const content = truncateContent(row.content);
    return role && content ? [{ role, content }] : [];
  });
  const selected = normalized.slice(-Math.max(0, limit));
  while (
    selected.length > 1 &&
    selected.reduce((total, item) => total + item.content.length, 0) >
      AGENT_HISTORY_MAX_TOTAL_CHARS
  ) {
    selected.shift();
  }
  return selected;
}
