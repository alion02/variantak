export type ClockSample = { offset: number; rtt: number };

/** Keep recent round-trip samples and return the offset from the fastest (breaking ties toward newer). */
export function recordClockSample(
  samples: readonly ClockSample[],
  server: number | undefined,
  sent: number,
  received: number,
  limit = 12,
): { samples: ClockSample[]; offset?: number } {
  if (server === undefined || received < sent) return { samples: [...samples] };
  const next = [...samples.slice(-(limit - 1)), { offset: server - (sent + received) / 2, rtt: received - sent }];
  const best = next.reduce((pick, s) => s.rtt <= pick.rtt ? s : pick);
  return { samples: next, offset: best.offset };
}

/**
 * Displayed whole seconds and ms until the next display change for one clock.
 * Ceil maps (k-1, k] seconds to k, so 0:01 lasts (0, 1000] ms and hits 0:00 right at expiry.
 */
export function clockDisplay(remainingAtAnchor: number, clockAt: number | undefined, now: number, counting: boolean): { secs: number; nextIn: number } {
  const anchor = Math.max(0, remainingAtAnchor);
  if (!counting || clockAt === undefined) {
    return { secs: Math.ceil(anchor / 1000), nextIn: Infinity };
  }
  const rawRemaining = clockAt + anchor - now;
  const remaining = Math.min(anchor, Math.max(0, rawRemaining));
  const secs = Math.ceil(remaining / 1000);
  if (secs <= 0) return { secs: 0, nextIn: Infinity };
  return { secs, nextIn: rawRemaining - (secs - 1) * 1000 };
}

// A missed notification or a sleeping tab shouldn't put the animation seconds behind play.
const MAX_FLIGHT_TRAIL = 250;

/** Presentation time for live hands only. Room snapshots themselves are never held back. */
export class FlightClock {
  private ages: number[] = [];
  private lastSample = -Infinity;
  private anchor?: { local: number; at: number; correction: number };

  observe(flights: readonly { depart: number }[], serverNow: number, snapshotAt: number,
    eventAt: number | undefined, local = performance.now()): void {
    // Measure delivery of a *new event*, including notification, fetch and parsing. An idle
    // poll isn't a sample. For a batch only the newest event measures delivery of this update.
    if (local - this.lastSample > 10_000) this.ages = [];
    if (eventAt !== undefined && eventAt <= snapshotAt) {
      this.ages.push(Math.min(MAX_FLIGHT_TRAIL, Math.max(0, serverNow - eventAt)));
      if (this.ages.length > 5) this.ages.shift();
      this.lastSample = local;
    }
    if (!flights.length) { this.anchor = undefined; return; }

    // Target typical lateness, not worst-case jitter. Until we see a fresh event use only
    // the transit time of the room snapshot; opening a table mid-leg mustn't restart it.
    const sorted = [...this.ages].sort((a, b) => a - b);
    const lag = sorted[Math.floor(sorted.length / 2)] ?? Math.min(MAX_FLIGHT_TRAIL, Math.max(0, serverNow - snapshotAt));
    const target = serverNow - lag;
    const previous = this.time(local);
    // Continue from the position already shown. A confirmed next leg starts moving on
    // receipt even if it came early; don't trade destination stutter for a pause at takeoff.
    const at = Math.max(...flights.map(f => f.depart), serverNow - MAX_FLIGHT_TRAIL,
      previous !== undefined && previous <= serverNow + MAX_FLIGHT_TRAIL ? previous : target);
    this.anchor = { local, at, correction: target - at };
  }

  time(local = performance.now()): number | undefined {
    if (!this.anchor) return undefined;
    const { local: start, at, correction } = this.anchor;
    const elapsed = Math.max(0, local - start);
    // Ease changes of trail in at +/-10% playback speed, never rewind a moving hand.
    return at + elapsed + Math.sign(correction) * Math.min(Math.abs(correction), elapsed * 0.1);
  }
}

/** Clamp a boundary delay into a valid setTimeout duration. */
export function clockDelay(nextIn: number): number {
  return Math.min(2_147_483_647, Math.max(1, Math.ceil(nextIn)));
}
