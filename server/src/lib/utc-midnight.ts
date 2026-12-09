// Milliseconds until the next UTC midnight — when most providers' daily free
// allocations reset. Floored (default one minute) so a hit seconds before
// midnight still records a real bench instead of a no-op; pass floorMs = 0
// where an exact midnight countdown is wanted (Cloudflare neuron cap).
export function msUntilNextUtcMidnight(now = Date.now(), floorMs = 60_000): number {
  const d = new Date(now);
  return Math.max(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - now, floorMs);
}
