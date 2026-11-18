import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startListeningWithMaintenance, startMaintenanceWorker } from '../src/production/maintenanceWorker.js';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

describe('production startup and background maintenance', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

  it('waits for successful listening before starting maintenance and returns without waiting for its backlog', async () => {
    const listener = deferred<string>();
    const backlog = deferred();
    const run = vi.fn(() => backlog.promise);
    const startup = startListeningWithMaintenance(() => listener.promise, run);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    listener.resolve('http://127.0.0.1:3000');
    const result = await startup;
    expect(result.address).toBe('http://127.0.0.1:3000');
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledOnce();
    backlog.resolve();
    await result.worker.stop();
  });

  it('does not start maintenance when required initialization or listening fails', async () => {
    const run = vi.fn(async () => {});
    const failure = new Error('local startup failure');
    await expect(startListeningWithMaintenance(async () => { throw failure; }, run)).rejects.toBe(failure);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('serializes slow maintenance and waits a full interval after completion', async () => {
    const backlog = deferred();
    const run = vi.fn().mockImplementationOnce(() => backlog.promise).mockResolvedValue(undefined);
    const worker = startMaintenanceWorker(run, { intervalMs: 30_000 });
    await vi.advanceTimersByTimeAsync(90_000);
    expect(run).toHaveBeenCalledOnce();
    backlog.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(run).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    await worker.stop();
  });

  it('cancels pending runs and drains in-flight work before shutdown can close its database', async () => {
    const backlog = deferred();
    const events: string[] = [];
    const run = vi.fn(async () => { events.push('maintenance-started'); await backlog.promise; events.push('maintenance-ended'); });
    const worker = startMaintenanceWorker(run);
    await vi.advanceTimersByTimeAsync(0);
    const shutdown = worker.stop().then(() => { events.push('database-closed'); });
    await vi.advanceTimersByTimeAsync(90_000);
    expect(events).toEqual(['maintenance-started']);
    backlog.resolve();
    await shutdown;
    expect(events).toEqual(['maintenance-started', 'maintenance-ended', 'database-closed']);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(run).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('can stop before the first deferred run', async () => {
    const run = vi.fn(async () => {});
    const worker = startMaintenanceWorker(run);
    await worker.stop();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(run).not.toHaveBeenCalled();
  });

  it('retries maintenance failures without exposing upstream errors or being broken by the logger', async () => {
    const run = vi.fn().mockRejectedValueOnce(new Error('sensitive upstream details')).mockResolvedValue(undefined);
    const onError = vi.fn(() => { throw new Error('logger failure'); });
    const worker = startMaintenanceWorker(run, { intervalMs: 30_000, onError });
    await vi.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledExactlyOnceWith();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(run).toHaveBeenCalledTimes(2);
    await worker.stop();
  });
});
