export type HistoryPage<T> = { history: T[]; historyKey?: string; historyFrom?: number };

/** The live board is always a snapshot. Only the immutable, viewer-specific replay prefix is reused. */
export async function readRoom<T extends HistoryPage<unknown>>(
  read: (query: string) => Promise<T>,
  previous?: T,
): Promise<T> {
  if (!previous?.historyKey) return read('');
  const from = previous.history.length;
  const next = await read(`?historyKey=${encodeURIComponent(previous.historyKey)}&historyFrom=${from}`);
  if (next.historyFrom === undefined) return next; // Full reset, including a newly revealed archive.
  if (next.historyKey !== previous.historyKey || next.historyFrom !== from) return read('');
  next.history = next.history.length ? previous.history.concat(next.history) : previous.history;
  return next;
}

/** Select refresh targets; account changes and reconnects (no room list) invalidate both. */
export function refreshTargets(update: { games?: string[]; lists?: boolean }, room?: string) {
  if (!Array.isArray(update.games)) return { lists: true, room: !!room };
  return { lists: update.lists !== false, room: !!room && update.games.includes(room) };
}

/** Run one refresh at a time. Requests during a refresh share the next one. */
export function coalesceRefresh(run: () => Promise<void>): () => Promise<void> {
  let tail = Promise.resolve();
  let queued: Promise<void> | undefined;
  const start = () => {
    queued = undefined;
    return run();
  };
  return () => {
    if (!queued) tail = queued = tail.then(start, start);
    return queued;
  };
}
