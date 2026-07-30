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
    const scheduler = new CalendarConsistencyScheduler(
      outbox as never,
      reconciliation as never,
      config as never,
    );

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
    const scheduler = new CalendarConsistencyScheduler(
      outbox as never,
      { reconcileBatch: jest.fn() } as never,
      config as never,
    );

    await scheduler.runOutbox();
    await scheduler.runOutbox();

    expect(outbox.drainOnce).toHaveBeenCalledTimes(2);
  });

  it('starts worker-only timers and clears them during shutdown', async () => {
    jest.useFakeTimers();
    const outbox = { drainOnce: jest.fn().mockResolvedValue(0) };
    const reconciliation = { reconcileBatch: jest.fn().mockResolvedValue(0) };
    const scheduler = new CalendarConsistencyScheduler(
      outbox as never,
      reconciliation as never,
      config as never,
    );

    scheduler.onApplicationBootstrap();
    await Promise.resolve();

    expect(outbox.drainOnce).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(2);

    scheduler.onModuleDestroy();
    expect(jest.getTimerCount()).toBe(0);
  });
});
