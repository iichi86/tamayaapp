export interface MaintenanceWorker {
  /** Cancel future runs and wait for any in-flight work before closing its dependencies. */
  stop(): Promise<void>;
}

interface MaintenanceOptions {
  intervalMs?: number;
  onError?: () => void;
}

/** Completion-relative scheduling prevents a slow run from overlapping the next one. */
export function startMaintenanceWorker(
  run: () => Promise<void>, options: MaintenanceOptions = {},
): MaintenanceWorker {
  const intervalMs = options.intervalMs ?? 30_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let stopped = false;

  const schedule = (delay: number) => {
    timer = setTimeout(() => {
      timer = undefined;
      if (stopped) return;
      running = Promise.resolve().then(run).catch(() => {
        // Upstream errors can contain credentials; callers receive no raw error.
        try { options.onError?.(); } catch { /* Logging must not stop future retries. */ }
      }).finally(() => {
        running = undefined;
        if (!stopped) schedule(intervalMs);
      });
    }, delay);
    timer.unref();
  };
  schedule(0);

  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      await running;
    },
  };
}

/** Required app/DB initialization belongs before listen; backlog processing starts after it. */
export async function startListeningWithMaintenance<T>(
  listen: () => Promise<T>, run: () => Promise<void>, options: MaintenanceOptions = {},
): Promise<{ address: T; worker: MaintenanceWorker }> {
  const address = await listen();
  return { address, worker: startMaintenanceWorker(run, options) };
}
