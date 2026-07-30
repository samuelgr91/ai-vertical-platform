import { MetricsService } from './metrics.service';

describe('MetricsService', () => {
  it('distinguishes success, retry, lock failure and handoff', async () => {
    const metrics = new MetricsService();
    metrics.observeHttp('POST', '/api/webhooks/whatsapp/:id', 200, 15);
    metrics.observeQueue('success');
    metrics.observeJob('retry', 'HEALTHCARE', 100, 'LOCK_UNAVAILABLE');
    metrics.observeRetry('LOCK_UNAVAILABLE', 'HEALTHCARE');
    metrics.observeLock('timeout', 50);
    metrics.observeAi('success', 'HEALTHCARE', 80);
    metrics.observeHandoff('rag_empty', 'HEALTHCARE');
    metrics.observeStateMutation('UPSERT_AGENT_STATE', 'success');
    metrics.setDependencyReady('postgres', true);
    metrics.setQueueDepth('waiting', 3);

    const output = await metrics.render();
    expect(output).toContain('ai_vertical_queue_enqueues_total');
    expect(output).toContain('outcome="retry"');
    expect(output).toContain('error_code="LOCK_UNAVAILABLE"');
    expect(output).toContain('ai_vertical_conversation_locks_total');
    expect(output).toContain('reason="rag_empty"');
    expect(output).toMatch(
      /ai_vertical_dependency_ready\{[^}]*dependency="postgres"[^}]*\} 1/,
    );
    expect(output).not.toContain('conversation-123');
  });
});
