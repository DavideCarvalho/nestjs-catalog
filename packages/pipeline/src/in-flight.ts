/**
 * Overlapping the waits of a load without changing what it does.
 *
 * A node that reads a stage, works on it and writes the result spends most of
 * its time waiting for the store, one call after another. Both helpers here let
 * a bounded number of those calls wait together. What they keep is everything a
 * caller can observe: results come back in order, the first failure is the one
 * reported, and **nothing is still running once they have returned or thrown** —
 * a write left in flight past its own failure would land on top of the retry
 * that follows it.
 */

/**
 * The results of `load(0)`, `load(1)`, … in order, with up to `ahead` calls
 * started before they are asked for.
 *
 * Memory is `ahead` results beyond the one being consumed, whatever `count` is.
 */
export async function* readAhead<T>(
  count: number,
  ahead: number,
  load: (index: number) => Promise<T>,
): AsyncGenerator<T> {
  const pending: Array<Promise<T>> = [];
  let next = 0;
  const fill = (limit: number) => {
    while (next < count && pending.length < limit) {
      const started = Promise.resolve(load(next));
      // Reported when its turn comes. Marked as handled now, because the
      // consumer may be busy when it fails, and may stop before reaching it.
      started.catch(() => undefined);
      pending.push(started);
      next += 1;
    }
  };

  try {
    fill(ahead + 1);
    while (pending.length > 0) {
      const item = await pending[0];
      pending.shift();
      fill(ahead);
      yield item;
    }
  } finally {
    await Promise.allSettled(pending);
  }
}

/**
 * `run(0)` … `run(count - 1)`, at most `limit` at a time.
 *
 * Only for calls whose order does not matter. After a failure nothing new is
 * started, and the error is thrown once the calls already started have settled.
 */
export async function eachInFlight(
  count: number,
  limit: number,
  run: (index: number) => Promise<unknown>,
): Promise<void> {
  let next = 0;
  let failure: { error: unknown } | undefined;
  const worker = async () => {
    while (next < count && failure === undefined) {
      const index = next;
      next += 1;
      try {
        await run(index);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, count) }, worker));
  if (failure !== undefined) throw failure.error;
}
