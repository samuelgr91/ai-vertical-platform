import { ObservabilityContextService } from './observability-context.service';
import {
  containsSensitiveObservabilityKey,
  sanitizeObservabilityAttributes,
} from './observability-redaction';
import { StructuredLoggerService } from './structured-logger.service';

describe('structured observability redaction', () => {
  it('keeps bounded operational fields and drops content/secrets', () => {
    expect(
      sanitizeObservabilityAttributes({
        statusCode: 503,
        attempt: 2,
        message: 'sintoma clínico',
        content: 'conteúdo privado',
        apiToken: 'secret-value',
        prompt: 'system prompt',
      }),
    ).toEqual({ statusCode: 503, attempt: 2 });
  });

  it('formats identifiers without logging clinical text or credentials', () => {
    const context = new ObservabilityContextService();
    const logger = new StructuredLoggerService(context);
    const active = context.createRoot('agent-worker', {
      correlationId: 'correlation-safe',
    });
    const payload = context.run(active, () => {
      context.enrich({
        requestId: 'request-12345678',
        conversationId: 'conversation-12345678',
      });
      return logger.format('error', {
        eventCode: 'worker.attempt.failed',
        stage: 'worker',
        outcome: 'failure',
        errorCode: 'AGENT_UNAVAILABLE',
        attributes: {
          retryable: true,
          content: 'paciente relatou algo privado',
          token: 'do-not-log',
        },
      });
    });
    const serialized = JSON.stringify(payload);

    expect(payload).toMatchObject({
      eventCode: 'worker.attempt.failed',
      correlationId: 'correlation-safe',
      requestId: 'request-12345678',
      conversationId: 'conversation-12345678',
      errorCode: 'AGENT_UNAVAILABLE',
      attributes: { retryable: true },
    });
    expect(serialized).not.toContain('paciente');
    expect(serialized).not.toContain('do-not-log');
    expect(containsSensitiveObservabilityKey(payload.attributes)).toBe(false);
  });
});
