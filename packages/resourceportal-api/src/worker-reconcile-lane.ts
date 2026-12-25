/** Independent serial lanes prevent a slow telemetry operation from starving
 * Gate, Node or Activation. Tasks in the same lane are strictly non-overlapping.
 * The abortable sleep immediately stops new work on SIGTERM/restart.
 */
export type ReconcileLaneTask = {
  key: string;
  intervalMs: number;
  run: () => Promise<unknown>;
};
export type ReconcileLaneMetric = {
  key: string;
  delayMs: number;
  missedCycles: number;
  durationMs?: number;
};

function sleepUntil(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) finish();
  });
}

export async function runReconcileLane(
  tasks: readonly ReconcileLaneTask[],
  options: {
    signal: AbortSignal;
    pollIntervalMs: number;
    onMetric?: (metric: ReconcileLaneMetric) => void;
    onError?: (key: string, error: unknown) => void;
  },
): Promise<void> {
  const keys = new Set<string>();
  for (const task of tasks) {
    if (!task.key || keys.has(task.key) || !Number.isSafeInteger(task.intervalMs) ||
        task.intervalMs <= 0)
      throw new Error("Invalid or duplicate reconciliation lane key");
    keys.add(task.key);
  }
  const next = new Map(tasks.map(task => [task.key, Date.now()]));
  while (!options.signal.aborted) {
    for (const task of tasks) {
      if (options.signal.aborted) break;
      const dueAt = next.get(task.key)!;
      const now = Date.now();
      if (now < dueAt) continue;
      const delayMs = Math.max(0, now - dueAt);
      const missedCycles = Math.floor(delayMs / task.intervalMs);
      options.onMetric?.({ key: task.key, delayMs, missedCycles });
      const startedAt = Date.now();
      try {
        await task.run();
      } catch (error) {
        options.onError?.(task.key, error);
      } finally {
        const durationMs = Math.max(0, Date.now() - startedAt);
        const overrunCycles = Math.floor(durationMs / task.intervalMs);
        if (overrunCycles) {
          options.onMetric?.({
            key: task.key,
            delayMs: 0,
            missedCycles: overrunCycles,
            durationMs,
          });
        }
        // Do not pile up delayed runs; schedule the next run only after the
        // previous run settles. One task cannot overlap itself.
        next.set(task.key, Date.now() + task.intervalMs);
      }
    }
    await sleepUntil(options.pollIntervalMs, options.signal);
  }
}

export type IndependentReconcileLaneTask = ReconcileLaneTask & {
  /** A dependent key waits for any in-flight run of this earlier task. */
  after?: string;
};

/**
 * Independent per-key timing avoids a slow critical reconciler delaying the
 * next key's cadence. A key never overlaps itself; an `after` dependency
 * preserves the ordered lifecycle -> node/activation chain.
 */
export async function runIndependentReconcileLane(
  tasks: readonly IndependentReconcileLaneTask[],
  options: {
    signal: AbortSignal;
    onMetric?: (metric: ReconcileLaneMetric) => void;
    onError?: (key: string, error: unknown) => void;
  },
): Promise<void> {
  const states = new Map<string, { inFlight: Promise<void> | null }>();
  tasks.forEach((task, index) => {
    if (!task.key || states.has(task.key) || !Number.isSafeInteger(task.intervalMs) ||
        task.intervalMs <= 0)
      throw new Error("Invalid or duplicate reconciliation lane key");
    if (task.after) {
      const priorIndex = tasks.findIndex(candidate => candidate.key === task.after);
      if (priorIndex < 0 || priorIndex >= index || task.after === task.key)
        throw new Error("Invalid reconciliation lane dependency");
    }
    states.set(task.key, { inFlight: null });
  });
  await Promise.all(tasks.map(async task => {
    let next = Date.now();
    const state = states.get(task.key)!;
    while (!options.signal.aborted) {
      await sleepUntil(Math.max(0, next - Date.now()), options.signal);
      if (options.signal.aborted) break;
      const prior = task.after ? states.get(task.after) : undefined;
      while (prior?.inFlight && !options.signal.aborted) await prior.inFlight;
      if (options.signal.aborted) break;
      const dueAt = next;
      const now = Date.now();
      const delayMs = Math.max(0, now - dueAt);
      options.onMetric?.({
        key: task.key, delayMs,
        missedCycles: Math.floor(delayMs / task.intervalMs),
      });
      const startedAt = Date.now();
      const run = (async () => {
        try { await task.run(); }
        catch (error) { options.onError?.(task.key, error); }
      })();
      state.inFlight = run;
      await run;
      state.inFlight = null;
      const durationMs = Math.max(0, Date.now() - startedAt);
      const overrunCycles = Math.floor(durationMs / task.intervalMs);
      if (overrunCycles) {
        options.onMetric?.({
          key: task.key, delayMs: 0, missedCycles: overrunCycles, durationMs,
        });
      }
      next = Date.now() + task.intervalMs;
    }
  }));
}
