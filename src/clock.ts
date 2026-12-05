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

/** Clamp a boundary delay into a valid setTimeout duration. */
export function clockDelay(nextIn: number): number {
  return Math.min(2_147_483_647, Math.max(1, Math.ceil(nextIn)));
}
