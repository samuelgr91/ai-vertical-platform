export const AGENT_JOB_ERROR_MESSAGES = {
  INVALID_JOB: 'Job inconsistente com os dados persistidos.',
  MESSAGE_NOT_FOUND: 'Mensagem de entrada não encontrada.',
  UNSUPPORTED_MESSAGE: 'Mensagem não pode iniciar o agente.',
  UNSUPPORTED_VERTICAL: 'Vertical sem agente assíncrono configurado.',
  WHATSAPP_CONFIG_MISSING: 'Configuração de entrega indisponível.',
  ORDER_WAIT_TIMEOUT: 'Ordem da conversa ainda não pôde ser atendida.',
  LOCK_UNAVAILABLE: 'Conversa temporariamente ocupada.',
  LOCK_LOST: 'Posse da conversa perdida durante o processamento.',
  AGENT_UNAVAILABLE: 'Agente temporariamente indisponível.',
  RESPONSE_PERSISTENCE_FAILED: 'Resposta não pôde ser persistida.',
  ATTEMPT_SUPERSEDED: 'Tentativa substituída por outro worker.',
  DELIVERY_IN_PROGRESS: 'Outra tentativa ainda registra a entrega.',
  WHATSAPP_RETRYABLE: 'Entrega temporariamente recusada pelo provedor.',
  WHATSAPP_PERMANENT: 'Entrega rejeitada pelo provedor.',
  WHATSAPP_AMBIGUOUS: 'Resultado da entrega ao provedor é indeterminado.',
  DELIVERY_CONTENT_CHANGED:
    'Conteúdo de entrega divergiu do registro persistido.',
  JOB_STALLED: 'Worker foi interrompido durante o processamento.',
  PROCESSING_INFRASTRUCTURE: 'Falha temporária de infraestrutura.',
  ALREADY_FINAL: 'Processamento já foi encerrado.',
} as const;

export type AgentJobErrorCode = keyof typeof AGENT_JOB_ERROR_MESSAGES;

/**
 * A queue-safe domain error. Only the stable code and static sanitized
 * message may be persisted or logged; provider payloads and clinical content
 * stay in their authoritative stores.
 */
export class AgentJobError extends Error {
  constructor(
    readonly code: AgentJobErrorCode,
    readonly retryable: boolean,
  ) {
    super(AGENT_JOB_ERROR_MESSAGES[code]);
    this.name = 'AgentJobError';
  }
}

export function normalizeAgentJobError(error: unknown): AgentJobError {
  if (error instanceof AgentJobError) return error;
  return new AgentJobError('PROCESSING_INFRASTRUCTURE', true);
}
