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
