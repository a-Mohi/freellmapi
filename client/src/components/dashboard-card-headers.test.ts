import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// The four stacked dashboard cards (Live rate limits, Routing strategy,
// Fallback chains, Router pressure) share one header layout: same section
// radius, same px-4 py-3 header padding, same leading-icon size/gap so the
// titles sit on one vertical axis, and the expand chevron anchored at the
// same far-right edge. These source pins keep the four from drifting apart
// again — that drift is exactly what prompted the unification.
const here = path.dirname(fileURLToPath(import.meta.url))

const cards: { name: string; file: string; icon: string }[] = [
  { name: 'Live rate limits', file: path.join(here, 'live-budget-panel.tsx'), icon: 'Gauge' },
  { name: 'Routing strategy', file: path.join(here, '../pages/FallbackPage.tsx'), icon: 'SlidersHorizontal' },
  { name: 'Fallback chains', file: path.join(here, 'chain-manager.tsx'), icon: 'Layers' },
  { name: 'Router pressure', file: path.join(here, 'penalty-inspector.tsx'), icon: 'AlertTriangle' },
]

describe('dashboard card headers', () => {
  for (const card of cards) {
    it(`${card.name} uses the shared header layout`, () => {
      const source = readFileSync(card.file, 'utf8')
      // Same card surface and radius on every card.
      expect(source, card.name).toContain('rounded-3xl border bg-card')
      // Same header padding and title/subtitle type.
      expect(source, card.name).toContain('justify-between gap-2 px-4 py-3')
      expect(source, card.name).toContain('text-sm font-medium')
      expect(source, card.name).toContain('text-xs text-muted-foreground')
      // Same leading cluster: icon size, container and gap, so titles align.
      expect(source, card.name).toContain('flex min-w-0 items-center gap-2')
      expect(source, card.name).toMatch(new RegExp(`${card.icon} className="size-4 shrink-0`))
      // Same right-hand cluster width/gap, chevron last at the far edge.
      expect(source, card.name).toContain('flex shrink-0 items-center gap-2')
      expect(source, card.name).toMatch(/ChevronDown[\s\S]{0,120}?size-4/)
    })
  }
})
