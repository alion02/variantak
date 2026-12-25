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
  const best = next.reduce((pick, s) => (s.rtt <= pick.rtt ? s : pick));
  return { samples: next, offset: best.offset };
}

export type ClockDisplay = { secs: number; tenth?: number; heartbeat?: number; nextIn: number };

/** The displayed time, whole-second heartbeat phase (ms into the current beat), and next boundary. */
export function clockDisplay(
  remainingAtAnchor: number,
  clockAt: number | undefined,
  now: number,
  counting: boolean,
  heartbeat = true,
): ClockDisplay {
  const anchor = Math.max(0, remainingAtAnchor);
  const running = counting && clockAt !== undefined;
  const raw = running ? clockAt + anchor - now : anchor;
  const remaining = Math.min(anchor, Math.max(0, raw));
  // These boundaries change the view strictly below the edge, not on it.
  const below = (edge: number) => Math.floor(raw - edge) + 1;
  if (remaining >= 60_000) {
    const secs = Math.ceil(remaining / 1000);
    return { secs, nextIn: running ? Math.min(raw - (secs - 1) * 1000, below(60_000)) : Infinity };
  }
  // Truncate to a tenth (59.999 -> 59.9), but don't show zero before expiry.
  const ticks = remaining > 0 ? Math.max(1, Math.floor(remaining / 100)) : 0;
  const phase = running && heartbeat && remaining > 0 && remaining <= 10_000 ? (10_000 - remaining) % 1000 : undefined;
  let nextIn = running && remaining > 0 ? (ticks > 1 ? below(ticks * 100) : raw) : Infinity;
  if (running && heartbeat && remaining > 10_000) nextIn = Math.min(nextIn, raw - 10_000);
  const display: ClockDisplay = { secs: Math.floor(ticks / 10), tenth: ticks % 10, nextIn };
  if (phase !== undefined) display.heartbeat = phase;
  return display;
}

// A missed notification or a sleeping tab shouldn't put the animation seconds behind play.
const MAX_FLIGHT_TRAIL = 250;

/** Presentation time for live hands only. Room snapshots themselves are never held back. */
export class FlightClock {
  private ages: number[] = [];
  private lastSample = -Infinity;
  private anchor?: { local: number; at: number; correction: number };

  observe(
    flights: readonly { depart: number }[],
    serverNow: number,
    snapshotAt: number,
    eventAt: number | undefined,
    local = performance.now(),
  ): void {
    // Measure delivery of a *new event*, including notification, fetch and parsing. An idle
    // poll isn't a sample. For a batch only the newest event measures delivery of this update.
    if (local - this.lastSample > 10_000) this.ages = [];
    if (eventAt !== undefined && eventAt <= snapshotAt) {
      this.ages.push(Math.min(MAX_FLIGHT_TRAIL, Math.max(0, serverNow - eventAt)));
      if (this.ages.length > 5) this.ages.shift();
      this.lastSample = local;
    }
    if (!flights.length) {
      this.anchor = undefined;
      return;
    }

    // Target typical lateness, not worst-case jitter. Until we see a fresh event use only
    // the transit time of the room snapshot; opening a table mid-leg mustn't restart it.
    const sorted = [...this.ages].sort((a, b) => a - b);
    const lag =
      sorted[Math.floor(sorted.length / 2)] ?? Math.min(MAX_FLIGHT_TRAIL, Math.max(0, serverNow - snapshotAt));
    const target = serverNow - lag;
    const previous = this.time(local);
    // Continue from the position already shown. A confirmed next leg starts moving on
    // receipt even if it came early; don't trade destination stutter for a pause at takeoff.
    const at = Math.max(
      ...flights.map(f => f.depart),
      serverNow - MAX_FLIGHT_TRAIL,
      previous !== undefined && previous <= serverNow + MAX_FLIGHT_TRAIL ? previous : target,
    );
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
