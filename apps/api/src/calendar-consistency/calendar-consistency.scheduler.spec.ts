import { CalendarConsistencyScheduler } from './calendar-consistency.scheduler';

function deferred(): {
  promise: Promise<number>;
  resolve: (value: number) => void;
} {
  let resolve!: (value: number) => void;
  const promise = new Promise<number>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('CalendarConsistencyScheduler', () => {
  const config = {
    get: jest.fn((_name: string, fallback: string) => fallback),
  };
  const buildScheduler = (outbox: unknown, reconciliation: unknown) =>
    new CalendarConsistencyScheduler(
      outbox as never,
      reconciliation as never,
      { syncBatch: jest.fn().mockResolvedValue(0) } as never,
      { renewDue: jest.fn().mockResolvedValue(0) } as never,
      { recoverPendingCompensations: jest.fn().mockResolvedValue(0) } as never,
      config as never,
    );

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('does not overlap two outbox passes in one worker', async () => {
    const activePass = deferred();
    const outbox = {
      drainOnce: jest.fn().mockReturnValue(activePass.promise),
    };
    const reconciliation = { reconcileBatch: jest.fn() };
    const scheduler = buildScheduler(outbox, reconciliation);

    const first = scheduler.runOutbox();
    await Promise.resolve();
    await scheduler.runOutbox();
    expect(outbox.drainOnce).toHaveBeenCalledTimes(1);

    activePass.resolve(1);
    await first;
    await scheduler.runOutbox();
    expect(outbox.drainOnce).toHaveBeenCalledTimes(2);
  });

  it('releases the local pass guard after a deferred failure', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const outbox = {
      drainOnce: jest
        .fn()
        .mockRejectedValueOnce(new Error('database unavailable'))
        .mockResolvedValueOnce(0),
    };
    const scheduler = buildScheduler(outbox, {
      reconcileBatch: jest.fn(),
    });

    await scheduler.runOutbox();
    await scheduler.runOutbox();

    expect(outbox.drainOnce).toHaveBeenCalledTimes(2);
  });

  it('starts worker-only timers and clears them during shutdown', async () => {
    jest.useFakeTimers();
    const outbox = { drainOnce: jest.fn().mockResolvedValue(0) };
    const reconciliation = { reconcileBatch: jest.fn().mockResolvedValue(0) };
    const scheduler = buildScheduler(outbox, reconciliation);

    scheduler.onApplicationBootstrap();
    await Promise.resolve();

    expect(outbox.drainOnce).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(4);

    await scheduler.onModuleDestroy();
    expect(jest.getTimerCount()).toBe(0);
  });
});
