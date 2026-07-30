import {
  ObservabilityContextService,
  parseTraceparent,
  validCorrelationId,
} from './observability-context.service';

describe('ObservabilityContextService', () => {
  it('accepts valid correlation and W3C trace context', () => {
    const service = new ObservabilityContextService();
    const context = service.createRoot('core-api', {
      correlationId: 'corr-12345678',
      requestId: 'request-12345678',
      traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
    });

    expect(context.correlationId).toBe('corr-12345678');
    expect(context.requestId).toBe('request-12345678');
    expect(context.traceId).toBe('0123456789abcdef0123456789abcdef');
    expect(context.spanId).toMatch(/^[0-9a-f]{16}$/);
  });

  it('rejects malformed or all-zero trace headers', () => {
    expect(
      parseTraceparent(
        '00-00000000000000000000000000000000-0000000000000000-01',
      ),
    ).toBeNull();
    expect(validCorrelationId('short')).toBe(false);

    const context = new ObservabilityContextService().createRoot('core-api', {
      correlationId: '../../bad',
      traceparent: 'invalid',
    });
    expect(context.correlationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(context.traceId).toMatch(/^[0-9a-f]{32}$/);
  });

  it('isolates two concurrent conversations', async () => {
    const service = new ObservabilityContextService();
    const first = service.createRoot('agent-worker', {
      correlationId: 'correlation-first',
    });
    const second = service.createRoot('agent-worker', {
      correlationId: 'correlation-second',
    });

    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstRead = service.run(first, async () => {
      service.enrich({ conversationId: 'conversation-first' });
      await barrier;
      return service.snapshot();
    });
    const secondRead = service.run(second, async () => {
      service.enrich({ conversationId: 'conversation-second' });
      release();
      await Promise.resolve();
      return service.snapshot();
    });

    const [firstResult, secondResult] = await Promise.all([
      firstRead,
      secondRead,
    ]);
    expect(firstResult).toMatchObject({
      correlationId: 'correlation-first',
      conversationId: 'conversation-first',
    });
    expect(secondResult).toMatchObject({
      correlationId: 'correlation-second',
      conversationId: 'conversation-second',
    });
  });

  it('propagates stable ids while creating a child span', () => {
    const service = new ObservabilityContextService();
    const context = service.createRoot('core-api', {
      correlationId: 'correlation-1234',
    });
    const headers = service.run(context, () => {
      service.enrich({
        requestId: 'request-12345678',
        messageId: 'message-12345678',
        conversationId: 'conversation-12345678',
        jobId: 'job-12345678',
      });
      return service.outboundHeaders();
    });

    expect(headers).toMatchObject({
      'x-correlation-id': 'correlation-1234',
      'x-request-id': 'request-12345678',
      'x-message-id': 'message-12345678',
      'x-conversation-id': 'conversation-12345678',
      'x-job-id': 'job-12345678',
    });
    expect(headers.traceparent).toMatch(
      new RegExp(`^00-${context.traceId}-[0-9a-f]{16}-01$`),
    );
  });
});
