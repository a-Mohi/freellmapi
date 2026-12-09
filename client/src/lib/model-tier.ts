// ── Model capability-tier labels for the Models page (#custom fork feature) ──
//
// The catalog already carries a capability tier per model: `sizeLabel`, one of
// Frontier / Large / Medium / Small (or blank = "None / lowest intelligence"),
// editable on the model detail page and used by the router's intelligence axis
// (see client/src/lib/model-settings.ts and server/src/services/scoring.ts).
//
// This module is a thin view over that EXISTING field so the table and the
// filter toolbar can show and group by the same tier the router scores with —
// rather than a second, invented ranking. Nothing here is stored.

import { SIZE_LABELS, type SizeLabel } from './model-settings'

/** The capability tiers in descending strength, matching the router's order. */
export const TIER_ORDER: SizeLabel[] = [...SIZE_LABELS]

export interface TierInfo {
  key: SizeLabel
  label: string
  /** Tailwind classes for the chip: a calm, distinct colour per tier. */
  className: string
}

const TIERS: Record<SizeLabel, TierInfo> = {
  Frontier: { key: 'Frontier', label: 'Frontier', className: 'bg-fuchsia-600/15 text-fuchsia-700 dark:text-fuchsia-300' },
  Large: { key: 'Large', label: 'Large', className: 'bg-blue-600/15 text-blue-700 dark:text-blue-300' },
  Medium: { key: 'Medium', label: 'Medium', className: 'bg-emerald-600/15 text-emerald-700 dark:text-emerald-300' },
  Small: { key: 'Small', label: 'Small', className: 'bg-zinc-500/15 text-zinc-600 dark:text-zinc-300' },
}

/** The tier info for a sizeLabel; unknown/blank reads as the lowest tier. */
export function tierInfoForKey(key: string | null | undefined): TierInfo {
  return TIERS[(key as SizeLabel)] ?? TIERS.Small
}

/** True when `label` is one of the recognized capability tiers. */
export function isKnownTier(label: string | null | undefined): label is SizeLabel {
  return !!label && (SIZE_LABELS as readonly string[]).includes(label)
}

/** The strongest tier among a group's members (by position in TIER_ORDER),
 *  for the chip a grouped row shows. Blank/unknown labels are ignored. */
export function bestTierKey(labels: readonly (string | null | undefined)[]): string {
  let best = ''
  let bestIdx: number = SIZE_LABELS.length
  for (const label of labels) {
    const idx = TIER_ORDER.indexOf(label as SizeLabel)
    if (idx !== -1 && idx < bestIdx) { bestIdx = idx; best = label as string }
  }
  return best
}
