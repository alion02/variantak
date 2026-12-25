const sampleLimit = 12;
const probeInterval = 5000;
const probeTimeout = 4000;

export function summarizePings(samples: readonly (number | null)[]) {
  const recent = samples.slice(-sampleLimit);
  let total = 0,
    successes = 0,
    variation = 0,
    pairs = 0;
  let previous: number | null = null;
  for (const sample of recent) {
    if (sample !== null) {
      total += sample;
      successes++;
      if (previous !== null) {
        variation += Math.abs(sample - previous);
        pairs++;
      }
    }
    previous = sample;
  }
  return {
    ping: recent.at(-1) ?? null,
    average: successes ? total / successes : null,
    jitter: pairs ? variation / pairs : null,
    failed: recent.length - successes,
    probes: recent.length,
  };
}

type PingStats = ReturnType<typeof summarizePings>;

/** Measure HTTP round trips, not event-stream keepalives or clock offsets. */
export function monitorPing(onChange: (stats: PingStats) => void) {
  const samples: (number | null)[] = [];
  let next: ReturnType<typeof setTimeout> | undefined;
  let active: AbortController | undefined;

  async function probe() {
    const request = (active = new AbortController());
    const timeout = setTimeout(() => request.abort(), probeTimeout);
    const sent = performance.now();
    let ping: number | null = null;
    try {
      const response = await fetch('/api/ping', { cache: 'no-store', credentials: 'omit', signal: request.signal });
      if (response.status === 204) ping = performance.now() - sent;
    } catch {
      /* A failed/expired probe does not report a latency. */
    } finally {
      clearTimeout(timeout);
    }
    if (active !== request) return; // A hidden/offline tab discarded this probe.
    active = undefined;
    samples.push(ping);
    if (samples.length > sampleLimit) samples.shift();
    onChange(summarizePings(samples));
    next = setTimeout(probe, probeInterval);
  }

  function reset() {
    clearTimeout(next);
    active?.abort();
    active = undefined;
    samples.length = 0;
    onChange(summarizePings(samples));
    if (!document.hidden && navigator.onLine) void probe();
  }
  document.addEventListener('visibilitychange', reset);
  window.addEventListener('online', reset);
  window.addEventListener('offline', reset);
  reset();
}
