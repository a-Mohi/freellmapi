// ── Model tier labels for the Models page (#custom fork feature) ─────────────
//
// The catalog ranks every model 1..N by intelligence (1 = smartest). A raw rank
// is hard to scan and the operator asked for plain-language tiers ("frontier",
// "medium"). Buckets are a view over the rank, not a stored capability: they
// only group and filter the table, they never touch routing or a stored value.

export type ModelTier = 'frontier' | 'strong' | 'mid' | 'light'

export interface TierInfo {
  key: ModelTier
  label: string
  /** Tailwind classes for the chip: a calm, distinct colour per tier. */
  className: string
}

// Rank cutoffs, tuned to the live catalog's real distribution (ranks 5..203,
// the bulk clustered 60..90). Frontier is the top handful; Strong the next
// capable band; Mid the large everyday group; Light is everything slower. The
// numbers live in one place so they stay easy to retune.
const FRONTIER_MAX = 25
const STRONG_MAX = 60
const MID_MAX = 110

const TIERS: Record<ModelTier, TierInfo> = {
  frontier: { key: 'frontier', label: 'Frontier', className: 'bg-fuchsia-600/15 text-fuchsia-700 dark:text-fuchsia-300' },
  strong: { key: 'strong', label: 'Strong', className: 'bg-blue-600/15 text-blue-700 dark:text-blue-300' },
  mid: { key: 'mid', label: 'Mid', className: 'bg-emerald-600/15 text-emerald-700 dark:text-emerald-300' },
  light: { key: 'light', label: 'Light', className: 'bg-zinc-500/15 text-zinc-600 dark:text-zinc-300' },
}

export const TIER_ORDER: ModelTier[] = ['frontier', 'strong', 'mid', 'light']

/** The tier for an intelligence rank (1 = smartest). A missing/zero rank reads
 *  as 'light' rather than pretending to be a frontier model. */
export function tierForRank(rank: number | null | undefined): ModelTier {
  if (!rank || rank <= 0) return 'light'
  if (rank <= FRONTIER_MAX) return 'frontier'
  if (rank <= STRONG_MAX) return 'strong'
  if (rank <= MID_MAX) return 'mid'
  return 'light'
}

export function tierInfo(tier: ModelTier): TierInfo {
  return TIERS[tier]
}

/** Best (smartest) tier among a group's members — the chip a grouped row shows. */
export function bestTier(ranks: readonly (number | null | undefined)[]): ModelTier {
  let best: ModelTier = 'light'
  let bestIdx = TIER_ORDER.indexOf('light')
  for (const r of ranks) {
    const idx = TIER_ORDER.indexOf(tierForRank(r))
    if (idx < bestIdx) { bestIdx = idx; best = TIER_ORDER[idx]! }
  }
  return best
}
