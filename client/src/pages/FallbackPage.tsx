import { useEffect, useMemo, useRef, useState, useCallback } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import {
  DndContext,
  closestCenter,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core'
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable'
import { Boxes, ChevronDown, Search, SlidersHorizontal, X } from 'lucide-react'
import { useI18n } from '@/i18n'
import { apiFetch } from '@/lib/api'
import { cn } from '@/lib/utils'
import { readBoolPref, writeBoolPref } from '@/lib/prefs'
import { toast } from '@/lib/toast'
import {
  buildGroups,
  clampRankToIndex,
  isGroupDepleted,
  groupMatchesQuery,
  groupMaxContext,
  type FallbackEntry,
  type ModelGroupRow,
  type RateLimitUsageData,
  type RoutingData,
  type RoutingStrategy,
  type RoutingWeights,
  type KeySelectionStrategy,
  type Row,
  type LiveBudgetData,
} from '@/lib/routing'
import { Button } from '@/components/ui/button'
import { CustomWeightsPopover } from '@/components/custom-weights-popover'
import { EmptyState } from '@/components/empty-state'
import { GettingStarted } from '@/components/getting-started'
import { GroupHeaderCells, ModelTableHead, SortableGroupRow } from '@/components/model-table'
import { useModelOnSort } from '@/lib/model-sort'
import { tierInfoForKey, TIER_ORDER } from '@/lib/model-tier'
import { TableSkeleton } from '@/components/ui/skeleton'
import { LiveBudgetPanel } from '@/components/live-budget-panel'
import { PageHeader } from '@/components/page-header'
import { FloatingBar } from '@/components/floating-bar'
import { ModelsTabs } from '@/components/models-tabs'
import { DualRangeSlider } from '@/components/ui/dual-range-slider'
import { DiscoveredModelsPanel } from '@/components/discovered-models-panel'
import { Tooltip } from '@/components/tooltip'
import { PenaltyInspector } from '@/components/penalty-inspector'
import { PeakHoursControls } from '@/components/peak-hours-controls'
import { ReliabilityFloorControl } from '@/components/reliability-floor-control'
import { ProviderMomentControl } from '@/components/provider-moment-control'
import { DecisionRoutingPopover, DecisionSetupGuide } from '@/components/decision-routing-popover'
import { ChainManager } from '@/components/chain-manager'

// `tKey` is the i18n suffix under `strategies.*` (label) and `strategies.*Blurb`.
// It differs from the routing `key` for Manual, whose strategy id is 'priority'.
const STRATEGIES: { key: RoutingStrategy; tKey: string }[] = [
  { key: 'priority', tKey: 'manual' },
  { key: 'balanced', tKey: 'balanced' },
  { key: 'smartest', tKey: 'smartest' },
  { key: 'fastest', tKey: 'fastest' },
  { key: 'reliable', tKey: 'reliable' },
  { key: 'custom', tKey: 'custom' },
  { key: 'decision', tKey: 'decision' },
]

// Context slider stops, in tokens, shared by the two-thumb window slider. 0 is
// omitted: the slider indexes into this list, and the "open" end is handled by
// the caller (low index 0 = any, high index last = no maximum).
const CTX_STOPS: number[] = [
  0, 8_000, 16_000, 32_000, 64_000, 128_000, 200_000, 256_000, 500_000, 1_000_000,
]

function ctxStopLabel(tokens: number): string {
  if (tokens === 0) return 'Any'
  if (tokens >= 1_000_000) return `${tokens / 1_000_000}M`
  return `${Math.round(tokens / 1000)}K`
}

/** Nearest stop index for a token threshold (URL may hold an arbitrary value). */
function ctxStopIndex(tokens: number): number {
  let best = 0
  for (let i = 1; i < CTX_STOPS.length; i++) {
    if (Math.abs(CTX_STOPS[i]! - tokens) < Math.abs(CTX_STOPS[best]! - tokens)) best = i
  }
  return best
}

// Inline weight sliders for the strategy card, mirroring the custom-weights
// popover's semantics: axes are independent 0–100 values, the server
// renormalizes any vector, shares read live, and nothing saves until the
// pointer is released. Outside the custom strategy they display the preset's
// effective shares, disabled.
const WEIGHT_SLIDER_AXES: { key: keyof RoutingWeights; tKey: string }[] = [
  { key: 'reliability', tKey: 'weightReliability' },
  { key: 'speed', tKey: 'weightSpeed' },
  { key: 'intelligence', tKey: 'weightIntelligence' },
]

function weightPercents(w: RoutingWeights): RoutingWeights {
  return {
    reliability: Math.round(w.reliability * 100),
    speed: Math.round(w.speed * 100),
    intelligence: Math.round(w.intelligence * 100),
  }
}

function WeightSliders({ weights, customWeights, enabled, saving, onSave }: {
  weights: RoutingWeights
  customWeights?: RoutingWeights | null
  enabled: boolean
  saving: boolean
  onSave: (w: RoutingWeights) => void
}) {
  const { t } = useI18n()
  const source = enabled && customWeights ? customWeights : weights
  const [values, setValues] = useState<RoutingWeights>(() => weightPercents(source))
  const [dirty, setDirty] = useState(false)
  const { reliability, speed, intelligence } = source
  useEffect(() => {
    if (!dirty) setValues(weightPercents({ reliability, speed, intelligence }))
  }, [reliability, speed, intelligence, dirty])

  const sum = values.reliability + values.speed + values.intelligence

  function commit() {
    if (!enabled || saving || !dirty || sum <= 0) return
    onSave({
      reliability: values.reliability / 100,
      speed: values.speed / 100,
      intelligence: values.intelligence / 100,
    })
    setDirty(false)
  }

  return (
    <div className="min-w-[200px] flex-1 space-y-0.5">
      {WEIGHT_SLIDER_AXES.map(axis => {
        const share = sum > 0 ? Math.round((values[axis.key] / sum) * 100) : 0
        const label = t(`strategies.${axis.tKey}`)
        return (
          <div key={axis.key} className="flex items-center gap-2 text-[11px] leading-none">
            <span className="w-[72px] shrink-0 text-muted-foreground">{label}</span>
            <input
              type="range"
              min={0}
              max={100}
              step={1}
              value={values[axis.key]}
              disabled={!enabled || saving}
              onChange={e => {
                const v = Number(e.target.value)
                setValues(prev => ({ ...prev, [axis.key]: v }))
                setDirty(true)
              }}
              onPointerUp={commit}
              onTouchEnd={commit}
              onBlur={commit}
              className="h-1 min-w-0 flex-1 cursor-pointer disabled:cursor-default disabled:opacity-50"
              style={{ accentColor: 'var(--foreground)' }}
              aria-label={`${label} weight`}
            />
            <span className="w-10 shrink-0 text-right font-mono tabular-nums text-muted-foreground">{share}%</span>
          </div>
        )
      })}
    </div>
  )
}

// Rows rendered up front; a sentinel below the table streams in the rest as
// you scroll. Keeps first paint cheap when the catalog grows into the
// hundreds without a virtualization dependency (which would fight dnd-kit).
const RENDER_CHUNK = 50

// The secondary routing knobs (key selection, exploration, peak hours) live
// behind a "More options" disclosure so the card opens on the strategy pills
// alone. Collapse state is remembered per browser, the same way the chain
// manager and the penalty inspector below remember theirs; a fresh install
// (no stored value) starts collapsed.
const OPTIONS_COLLAPSED_KEY = 'freellmapi.routingMoreOptions.collapsed'


export default function FallbackPage() {
  const { t } = useI18n()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  // Staged edits carry the chain they were made against, so switching chains
  // in the manager below discards them instead of letting one chain's unsaved
  // rows be saved into another (#1021).
  const [staged, setStaged] = useState<{ profileId: number | null; entries: FallbackEntry[] } | null>(null)
  const [optionsCollapsed, setOptionsCollapsed] = useState(() => readBoolPref(OPTIONS_COLLAPSED_KEY))

  // Catalog search + filter state (#343). Kept in the URL, not component state:
  // the table navigates to a model's detail page on click, and a plain useState
  // reset the search the moment the operator came back (#custom). useSearchParams
  // survives the round trip, a refresh, and a shared link.
  const [searchParams, setSearchParams] = useSearchParams()
  const search = searchParams.get('q') ?? ''
  const filterVision = searchParams.get('vision') === '1'
  const filterTools = searchParams.get('tools') === '1'
  const minContext = Number(searchParams.get('ctx') ?? '0') || 0
  // Upper bound of the context window; null/0 means "no maximum" (the slider's
  // rightmost stop). Together with `ctx` these are the two thumbs.
  const maxContext = Number(searchParams.get('ctxmax') ?? '0') || 0
  const tierFilter = searchParams.get('tier') ?? ''
  const platformFilter = searchParams.get('platform') ?? ''

  // Update one URL param without disturbing the others; a falsy value drops it.
  const setParam = useCallback((key: string, value: string | null) => {
    setSearchParams(prev => {
      const next = new URLSearchParams(prev)
      if (value === null || value === '' || value === '0') next.delete(key)
      else next.set(key, value)
      return next
    }, { replace: true })
  }, [setSearchParams])
  const setSearch = (v: string) => setParam('q', v)
  const setFilterVision = (fn: (v: boolean) => boolean) => setParam('vision', fn(filterVision) ? '1' : null)
  const setFilterTools = (fn: (v: boolean) => boolean) => setParam('tools', fn(filterTools) ? '1' : null)
  const setTierFilter = (v: string) => setParam('tier', v)
  const setPlatformFilter = (v: string) => setParam('platform', v)
  // Two-thumb context window. `low`/`high` are stop values in tokens; a 0 low /
  // 0 high leaves that end open.
  const setContextRange = (low: number, high: number) => {
    setSearchParams(prev => {
      const next = new URLSearchParams(prev)
      if (low > 0) next.set('ctx', String(low)); else next.delete('ctx')
      if (high > 0) next.set('ctxmax', String(high)); else next.delete('ctxmax')
      return next
    }, { replace: true })
  }

  // The table edits the ACTIVE chain, so it is part of this query's identity
  // (#1021): keyed on 'fallback' alone, switching chains in the manager below
  // re-rendered the previous chain's rows from cache, and a save then wrote
  // them into the newly activated one. Held back until the active chain is
  // known so the first paint is already the right chain's.
  const { data: active, isPending: activePending } = useQuery<{ activeProfileId: number | null }>({
    queryKey: ['profiles', 'active'],
    queryFn: () => apiFetch('/api/profiles/active'),
  })
  const activeProfileId = active?.activeProfileId ?? null

  const { data: entries = [], isLoading: entriesLoading } = useQuery<FallbackEntry[]>({
    queryKey: ['fallback', 'chain', activeProfileId],
    // The chain id rides in the request itself (#1047): keyed-but-unpinned, a
    // refetch racing an activation fetched "whichever chain is active by now"
    // into the OLD chain's cache entry, and switching A→B→A then rendered (and
    // could save) B's rows under A's name until a hard refresh.
    queryFn: () => apiFetch(activeProfileId != null ? `/api/fallback?profile=${activeProfileId}` : '/api/fallback'),
    enabled: !activePending,
  })
  const isLoading = activePending || entriesLoading

  // Staged edits are DISCARDED when the active chain changes, not just hidden
  // (#1047): merely masking them meant switching A→B→A resurrected A's stale
  // unsaved rows over freshly fetched data, with only a refresh clearing them.
  useEffect(() => {
    setStaged(prev => (prev && prev.profileId !== activeProfileId ? null : prev))
  }, [activeProfileId])

  const localEntries = staged && staged.profileId === activeProfileId ? staged.entries : null
  const setLocalEntries = (entries: FallbackEntry[] | null) =>
    setStaged(entries === null ? null : { profileId: activeProfileId, entries })

  const { data: liveBudget, dataUpdatedAt: liveBudgetUpdatedAt, refetch: refetchLiveBudget } = useQuery<LiveBudgetData>({
    queryKey: ['fallback', 'live-budget'],
    queryFn: () => apiFetch('/api/fallback/live-budget'),
    // Proxy traffic moves the used figures without any dashboard mutation to
    // invalidate this query, so poll it like the routing table (#2030).
    refetchInterval: 30_000,
  })

  const { data: routing } = useQuery<RoutingData>({
    queryKey: ['fallback', 'routing'],
    queryFn: () => apiFetch('/api/fallback/routing'),
    refetchInterval: 15_000,
  })

  // Time-window rate-limit usage (#876). One observer and one poll timer for the
  // whole table — the row component reads it from a map instead of subscribing
  // per row, which on a large catalog was hundreds of observers and timers.
  const { data: rateLimitUsage } = useQuery<RateLimitUsageData>({
    queryKey: ['fallback', 'rate-limit-usage'],
    queryFn: () => apiFetch('/api/fallback/rate-limit-usage'),
    refetchInterval: 15_000,
  })
  const rateUsageByModel = useMemo(
    () => new Map((rateLimitUsage?.rows ?? []).map(r => [r.modelDbId, r])),
    [rateLimitUsage],
  )

  // Pinned to the chain the edits were made against (?profile=), like the
  // switches below: if another tab or the API activates a different chain while
  // this page is open, Save must not write this chain's order into that one.
  const saveMutation = useMutation({
    mutationFn: ({ profileId, items }: { profileId: number | null; items: { modelDbId: number; priority: number; enabled: boolean }[] }) =>
      apiFetch(profileId != null ? `/api/fallback?profile=${profileId}` : '/api/fallback', { method: 'PUT', body: JSON.stringify(items) }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['fallback'] })
      setLocalEntries(null)
    },
  })

  // Per-model "On" switches persist immediately (#2024), like the switches on a
  // model's own page. Only the toggled rows are sent, at their SAVED priority:
  // PUT /api/fallback upserts row by row, so a partial list leaves the rest of
  // the chain alone, and an unsaved reorder or bulk edit stays staged behind the
  // Save bar instead of being committed by an unrelated click. Each write is
  // pinned to the chain it was made against (?profile=, as the read is since
  // #1047) and they run one at a time, so rapid clicks on one switch land in
  // click order; the table refetches only once the last one settles, so an
  // early response cannot repaint over a later click.
  const toggleQueueRef = useRef<Promise<unknown>>(Promise.resolve())
  const pendingTogglesRef = useRef(0)
  const toggleMutation = useMutation({
    mutationFn: ({ profileId, items }: {
      profileId: number | null
      items: { modelDbId: number; priority: number; enabled: boolean }[]
    }) => {
      const url = profileId != null ? `/api/fallback?profile=${profileId}` : '/api/fallback'
      const run = () => apiFetch(url, { method: 'PUT', body: JSON.stringify(items) })
      const queued = toggleQueueRef.current.then(run, run)
      toggleQueueRef.current = queued.catch(() => {})
      return queued
    },
    onMutate: () => { pendingTogglesRef.current += 1 },
    onError: (err: Error, { profileId, items }) => {
      // Put the failed switches back (unless a later click already moved them),
      // in the cache and in any staged edit, so Save cannot resend them.
      const failed = new Map(items.map(i => [i.modelDbId, i.enabled]))
      const revert = (list: FallbackEntry[]) => list.map(e =>
        failed.get(e.modelDbId) === e.enabled ? { ...e, enabled: !e.enabled } : e)
      queryClient.setQueryData<FallbackEntry[]>(['fallback', 'chain', profileId], old => (old ? revert(old) : old))
      setStaged(prev => (prev && prev.profileId === profileId ? { ...prev, entries: revert(prev.entries) } : prev))
      if (err?.message) toast.error(err.message)
    },
    onSettled: () => {
      pendingTogglesRef.current = Math.max(0, pendingTogglesRef.current - 1)
      if (pendingTogglesRef.current === 0) queryClient.invalidateQueries({ queryKey: ['fallback'] })
    },
  })

  const strategyMutation = useMutation({
    mutationFn: (payload: {
      strategy: RoutingStrategy; weights?: RoutingWeights; exploreEnabled?: boolean
      peakHoursAdjust?: boolean; peakStartHour?: number; peakEndHour?: number; peakTimezone?: string
      keySelectionStrategy?: KeySelectionStrategy; cooldownCeilingMs?: number | null
      decisionModel?: string; decisionMinProbability?: number
    }) =>
      apiFetch('/api/fallback/routing', { method: 'PUT', body: JSON.stringify(payload) }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['fallback', 'routing'] }),
  })

  const strategy: RoutingStrategy = routing?.strategy ?? 'balanced'
  // PUT /fallback/routing needs the strategy with every option change. Until
  // the routing query has answered, the only value at hand is the 'balanced'
  // placeholder above, and sending it would reset the real strategy (#2384).
  // So the option controls wait for the real one.
  const routingLoaded = routing !== undefined
  const saveOption = (option: Omit<Parameters<typeof strategyMutation.mutate>[0], 'strategy'>) => {
    if (!routing) return
    strategyMutation.mutate({ strategy: routing.strategy, ...option })
  }
  const keySelection: KeySelectionStrategy = routing?.keySelectionStrategy ?? 'auto'
  const isManual = strategy === 'priority'

  // Merge fallback metadata with live scores, keyed by model. Memoized (#1047):
  // recomputing these over the whole catalog on every render — and the page
  // renders once per landing query plus once per 15s poll — was a large part of
  // the "absurdly slow" feel on big catalogs.
  const scoreById = useMemo(
    () => new Map((routing?.scores ?? []).map(s => [s.modelDbId, s])),
    [routing?.scores],
  )
  const allEntries = useMemo(() => localEntries ?? entries, [localEntries, entries])
  const configured = useMemo(() => allEntries.filter(e => e.keyCount > 0), [allEntries])
  const unconfiguredPlatforms = useMemo(
    () => [...new Set(allEntries.filter(e => e.keyCount === 0).map(e => e.platform))],
    [allEntries],
  )

  // Entry fields win on overlap: the routing snapshot also carries `enabled`
  // (and identity fields), which would otherwise clobber unsaved local toggles.
  const rows: Row[] = useMemo(
    () => configured.map(e => ({ ...(scoreById.get(e.modelDbId) ?? {}), ...e })),
    [configured, scoreById],
  )

  const sensors = useSensors(
    useSensor(PointerSensor),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )

  function handleSave() {
    saveMutation.mutate({
      profileId: staged?.profileId ?? activeProfileId,
      items: allEntries.map(e => ({ modelDbId: e.modelDbId, priority: e.priority, enabled: e.enabled })),
    })
  }

  function toggleOptions() {
    setOptionsCollapsed(prev => {
      const next = !prev
      writeBoolPref(OPTIONS_COLLAPSED_KEY, next)
      return next
    })
  }

  const hasChanges = localEntries !== null

  // ── Model unification: a model served by several providers is always shown as
  // one logical row that links to its own page (the on/off toggle was removed). ─
  const orderedGroups = useMemo(() => buildGroups(rows, isManual, rateUsageByModel), [rows, isManual, rateUsageByModel])

  // Catalog search + filters (#343). Filtering operates on whole logical-model
  // groups; rank stays the model's position in the full chain so the numbers
  // don't renumber as you filter. Drag-to-reorder is only offered over the full,
  // unfiltered manual chain (reordering a filtered subset would be ambiguous).
  const rankByKey = useMemo(() => new Map(orderedGroups.map((g, i) => [g.key, i + 1])), [orderedGroups])
  const query = search.trim().toLowerCase()
  const filtersActive = query !== '' || filterVision || filterTools || minContext > 0 || maxContext > 0 || tierFilter !== '' || platformFilter !== ''
  const visibleGroups = useMemo(() => orderedGroups.filter(g => {
    if (filterVision && !g.members.some(m => m.supportsVision)) return false
    if (filterTools && !g.members.some(m => m.supportsTools)) return false
    if (minContext > 0 || maxContext > 0) {
      // Window filter: the model's context (largest provider) must fall within
      // [min, max]; an open end is ignored. A model with NO recorded context
      // (contextWindow 0/null) cannot be claimed to fall in a bounded window —
      // it is excluded whenever any bound is set. (Before this, 0 failed only
      // the lower bound, so every unknown-context model slipped through a max-
      // only filter and "Any–8K" listed 1M-token Gemini models.)
      const ctx = groupMaxContext(g.members)
      if (ctx <= 0) return false
      if (minContext > 0 && ctx < minContext) return false
      if (maxContext > 0 && ctx > maxContext) return false
    }
    // Tier filter: a group qualifies when any member carries the chosen
    // capability tier (sizeLabel), matching what the detail page shows.
    if (tierFilter && !g.members.some(m => m.sizeLabel === tierFilter)) return false
    // Provider filter: keep the group when any of its members is served by the
    // chosen platform, so you can see "everything Groq serves" at a glance.
    if (platformFilter && !g.members.some(m => m.platform === platformFilter)) return false
    if (query && !groupMatchesQuery(g, query)) return false
    return true
  }), [orderedGroups, filterVision, filterTools, minContext, maxContext, tierFilter, platformFilter, query])

  // Every platform present in the chain, sorted, for the provider dropdown.
  const platforms = useMemo(
    () => [...new Set(allEntries.map(e => e.platform))].sort((a, b) => a.localeCompare(b)),
    [allEntries],
  )
  // Sorting by the On column (#2162) only reorders the view: ranks and the
  // saved chain are untouched. Like filtering, it turns drag-to-reorder off,
  // since dragging within a re-sorted list would not map onto the chain.
  const { sort: modelSort, toggle: toggleModelSort, sorted: baseSortedGroups } = useModelOnSort(orderedGroups, visibleGroups)
  // Unselected (toggled-off) models always sink to the bottom, so the models you
  // actually route to stay on top however the table is filtered or sorted. This
  // is skipped only in the draggable manual view, where the rows are the real
  // chain order and any hidden reordering would fight drag-to-reorder. Array.sort
  // is stable, so within each half the existing order (priority or the "On"
  // sort) is preserved.
  const sortedGroups = useMemo(() => {
    const draggableNow = isManual && !filtersActive && !modelSort
    if (draggableNow) return baseSortedGroups
    const on: typeof baseSortedGroups = []
    const off: typeof baseSortedGroups = []
    for (const g of baseSortedGroups) {
      (g.members.some(m => m.enabled) ? on : off).push(g)
    }
    return off.length ? [...on, ...off] : baseSortedGroups
  }, [baseSortedGroups, isManual, filtersActive, modelSort])
  const draggable = isManual && !filtersActive && !modelSort

  // Progressive rendering: grow the row budget whenever the sentinel below the
  // table scrolls near the viewport (drag autoscroll extends it too).
  const [renderLimit, setRenderLimit] = useState(RENDER_CHUNK)
  const renderedGroups = sortedGroups.slice(0, renderLimit)
  const hasMoreRows = sortedGroups.length > renderLimit
  const sentinelRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!hasMoreRows) return
    const el = sentinelRef.current
    if (!el) return
    const io = new IntersectionObserver(
      hits => {
        if (hits.some(h => h.isIntersecting)) setRenderLimit(l => l + RENDER_CHUNK)
      },
      { rootMargin: '600px' },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [hasMoreRows, renderLimit])

  function clearFilters() {
    setSearchParams(prev => {
      const next = new URLSearchParams(prev)
      for (const k of ['q', 'vision', 'tools', 'ctx', 'ctxmax', 'tier', 'platform']) next.delete(k)
      return next
    }, { replace: true })
  }

  function handleGroupToggle(memberIds: number[], enabled: boolean) {
    const ids = new Set(memberIds)
    const flip = (list: FallbackEntry[]) => list.map(e => (ids.has(e.modelDbId) ? { ...e, enabled } : e))
    const queryKey = ['fallback', 'chain', activeProfileId]
    // A refetch already in flight would land the pre-click rows over the switch.
    void queryClient.cancelQueries({ queryKey })
    queryClient.setQueryData<FallbackEntry[]>(queryKey, old => (old ? flip(old) : old))
    if (localEntries) setLocalEntries(flip(localEntries))
    toggleMutation.mutate({
      profileId: activeProfileId,
      items: entries
        .filter(e => ids.has(e.modelDbId))
        .map(e => ({ modelDbId: e.modelDbId, priority: e.priority, enabled })),
    })
  }

  // Bulk on/off over what is currently on screen (#895). Curating a chain by
  // hand means turning most of the catalog off, which one row at a time over
  // 200 models nobody does. It deliberately follows the filters: "search groq,
  // disable all" is the useful gesture, and touching hidden rows would be a
  // surprise. Unlike a single switch (#2024) it stages into localEntries and
  // waits for Save, so a stray click cannot rewrite the whole chain at once.
  const visibleMemberIds = visibleGroups.flatMap(g => g.members.map(m => m.modelDbId))
  const visibleEnabledCount = visibleGroups.filter(g => g.members.some(m => m.enabled)).length

  function handleBulkToggle(enabled: boolean) {
    const ids = new Set(visibleMemberIds)
    setLocalEntries(allEntries.map(e => (ids.has(e.modelDbId) ? { ...e, enabled } : e)))
  }

  // Serialize the displayed group order (group-major, member-minor) to the flat
  // priority list PUT /api/fallback expects; keyless rows keep their tail spot.
  function persistGroupOrder(groups: ModelGroupRow[]) {
    const order: number[] = []
    for (const g of groups) for (const m of g.members) order.push(m.modelDbId)
    const unconfigured = allEntries.filter(e => e.keyCount === 0).map(e => e.modelDbId)
    const prio = new Map([...order, ...unconfigured].map((id, i) => [id, i + 1]))
    setLocalEntries(allEntries.map(e => ({ ...e, priority: prio.get(e.modelDbId) ?? e.priority })))
  }

  // Jump-to-rank (#1317): type a target rank instead of dragging a model across
  // a long chain. Same staging path as drag — persistGroupOrder serializes the
  // new display order into localEntries and Save commits it. The typed rank is
  // clamped to the chain, so 1 means "front of the queue" and an over-the-end
  // number means "last" without needing a validation error.
  function handleMoveGroupRank(key: string, toRank: number) {
    const oldI = orderedGroups.findIndex(g => g.key === key)
    if (oldI < 0) return
    const newI = clampRankToIndex(toRank, orderedGroups.length)
    if (newI === oldI) return
    persistGroupOrder(arrayMove(orderedGroups, oldI, newI))
  }

  // Reorder models (the failover priority order). Providers within a model are
  // ordered by the active strategy and managed on the model's own page.
  function handleGroupedDragEnd(event: DragEndEvent) {
    const { active, over } = event
    if (!over || active.id === over.id) return
    const oldI = orderedGroups.findIndex(g => `grp:${g.key}` === String(active.id))
    const newI = orderedGroups.findIndex(g => `grp:${g.key}` === String(over.id))
    if (oldI < 0 || newI < 0) return
    persistGroupOrder(arrayMove(orderedGroups, oldI, newI))
  }

  return (
    <div>
      <PageHeader
        title={t('models.title')}
        description={t('strategies.description')}
        divider={false}
        actions={<ModelsTabs />}
      />

      <div className="space-y-6">
        {/* First-run checklist: hides itself once the install has keys + a request */}
        <GettingStarted />

        {/* Live budget: monthly pools by provider, dynamic rate windows per
            model, and provider-reported balances (incl. AMD points). */}
        {/* Live limits left, routing controls pinned in the right rail */}
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_308px]">
          <div className="min-w-0 lg:col-start-1 lg:row-start-1">
            {liveBudget?.providers?.length > 0 && <LiveBudgetPanel data={liveBudget} updatedAt={liveBudgetUpdatedAt} onRefresh={() => { void refetchLiveBudget() }} />}
          </div>
          <div className="space-y-4 lg:col-start-2 lg:row-span-2 lg:sticky lg:top-16 lg:max-h-[calc(100vh-80px)] lg:overflow-y-auto lg:pr-1 scroll-thin">
            {/* Strategy selector */}
            <section className="rounded-3xl border bg-card">
              <div className="flex items-center justify-between gap-2 px-4 py-3">
                <div className="flex min-w-0 items-center gap-2">
                  <SlidersHorizontal className="size-4 shrink-0 text-muted-foreground" />
                  <div className="min-w-0">
                    <h2 className="text-sm font-medium">{t('strategies.title')}</h2>
                    {routing?.weights && (
                      <span className="block text-xs text-muted-foreground tabular-nums">
                        {t('strategies.weightsSummary', {
                          reliability: Math.round(routing.weights.reliability * 100),
                          speed: Math.round(routing.weights.speed * 100),
                          intelligence: Math.round(routing.weights.intelligence * 100),
                        })}
                        {/* These numbers are not the preset's while the peak-hours
                            adjustment is firing, so say so right where they are read. */}
                        {routing.peakAdjusted && (
                          <Tooltip text={t('strategies.peakActiveHint')}>
                            <span className="ml-1 cursor-help underline decoration-dotted underline-offset-2">
                              {t('strategies.peakActive')}
                            </span>
                          </Tooltip>
                        )}
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={toggleOptions}
                    aria-expanded={!optionsCollapsed}
                    aria-label={t('strategies.moreOptions')}
                    title={t('strategies.moreOptions')}
                    className="-mr-1 rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <ChevronDown className={`size-4 transition-transform ${optionsCollapsed ? '-rotate-90' : ''}`} />
                  </button>
                </div>
              </div>

              <div className="px-4 pb-3">
              {/* Pills left, weight sliders filling the rest of the row beside
                  Adjust. Everything secondary hangs off the header toggle so
                  the card reads as one choice. */}
              <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
                <div className="inline-flex flex-wrap items-center gap-1 rounded-xl border p-1">
                  {STRATEGIES.map(s => {
                    const pillClass = `px-2.5 py-1.5 text-xs rounded-lg transition-colors ${
                      s.key === strategy
                        ? 'bg-foreground text-background font-medium'
                        : 'text-muted-foreground hover:text-foreground hover:bg-muted'
                    }`
                    // Decision with nothing able to decide (#1354): the pill opens a
                    // setup guide instead of switching to a strategy that would
                    // route everything as Balanced.
                    const needsSetup = s.key === 'decision' && strategy !== 'decision' && routing?.decision && !routing.decision.ready
                    // The guide explains itself, so it skips the hover blurb, which
                    // would otherwise sit on top of the guide's buttons.
                    if (needsSetup && routing?.decision) {
                      return (
                        <DecisionSetupGuide key={s.key} status={routing.decision} className={pillClass}>
                          {t(`strategies.${s.tKey}`)}
                        </DecisionSetupGuide>
                      )
                    }
                    return (
                      <Tooltip key={s.key} text={t(`strategies.${s.tKey}Blurb`)}>
                        <button
                          disabled={strategyMutation.isPending}
                          onClick={() => strategyMutation.mutate({ strategy: s.key })}
                          className={pillClass}
                        >
                          {t(`strategies.${s.tKey}`)}
                        </button>
                      </Tooltip>
                    )
                  })}
                  {strategy === 'custom' && routing && (
                    <CustomWeightsPopover
                      saved={routing.customWeights}
                      saving={strategyMutation.isPending}
                      onSave={w => strategyMutation.mutate({ strategy: 'custom', weights: w })}
                    />
                  )}
                  {strategy === 'decision' && routing?.decision && (
                    <DecisionRoutingPopover
                      status={routing.decision}
                      saving={strategyMutation.isPending}
                      onSave={settings => strategyMutation.mutate({ strategy: 'decision', ...settings })}
                    />
                  )}
                </div>

                {routing?.weights && (
                  <WeightSliders
                    weights={routing.weights}
                    customWeights={routing.customWeights}
                    enabled={strategy === 'custom'}
                    saving={strategyMutation.isPending}
                    onSave={w => strategyMutation.mutate({ strategy: 'custom', weights: w })}
                  />
                )}
              </div>

              {isManual && (
                <p className="mt-2 text-xs text-muted-foreground">
                  {t('strategies.modeManualHint')}
                </p>
              )}

              <div className={cn('grid transition-[grid-template-rows] duration-300 ease-out motion-reduce:transition-none', optionsCollapsed ? 'grid-rows-[0fr]' : 'grid-rows-[1fr]')} inert={optionsCollapsed}>
                <div className="min-h-0 overflow-hidden">
                  <div className="mt-3 flex flex-col items-start gap-2 border-t pt-3">
                  {/* Key selection (#919). A separate knob from the strategy above:
                      that one ranks MODELS, this one picks between several keys of
                      the same provider. Shown in every mode — manual chain order
                      still leaves the choice of key open. */}
                  <label className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                    <span>{t('strategies.keySelection')}</span>
                    <select
                      value={keySelection}
                      disabled={strategyMutation.isPending || !routingLoaded}
                      onChange={e => saveOption({ keySelectionStrategy: e.target.value as KeySelectionStrategy })}
                      className="rounded-lg border bg-background px-2 py-1.5 text-xs text-foreground"
                    >
                      <option value="auto">{t('strategies.keySelectionAuto')}</option>
                      <option value="least-remaining">{t('strategies.keySelectionLeastRemaining')}</option>
                      <option value="round-robin">{t('strategies.keySelectionRoundRobin')}</option>
                    </select>
                    <Tooltip text={t('strategies.keySelectionHint')}>
                      <span className="cursor-help underline decoration-dotted underline-offset-2">?</span>
                    </Tooltip>
                  </label>

                  {/* Cooldown ceiling (#952). Caps the router's OWN rate-limit
                      bench guesses (the escalation ladder); provider-stated retry
                      times and the 402/403 day benches are never shortened
                      (#2400). Shown in every mode: the ladder runs regardless of
                      how models are ranked. */}
                  <label className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                    <span>{t('strategies.cooldownCeiling')}</span>
                    <select
                      value={routing?.cooldownCeilingMs == null ? '' : String(routing.cooldownCeilingMs)}
                      disabled={strategyMutation.isPending || !routingLoaded}
                      onChange={e => saveOption({ cooldownCeilingMs: e.target.value === '' ? null : Number(e.target.value) })}
                      className="rounded-lg border bg-background px-2 py-1.5 text-xs text-foreground"
                    >
                      <option value="">{t('strategies.cooldownCeilingDefault')}</option>
                      <option value={String(10 * 60_000)}>{t('strategies.cooldownCeiling10m')}</option>
                      <option value={String(60 * 60_000)}>{t('strategies.cooldownCeiling1h')}</option>
                      <option value={String(6 * 60 * 60_000)}>{t('strategies.cooldownCeiling6h')}</option>
                    </select>
                    <Tooltip text={t('strategies.cooldownCeilingHint')}>
                      <span className="cursor-help underline decoration-dotted underline-offset-2">?</span>
                    </Tooltip>
                  </label>

                  {/* Exploration toggle (#685 follow-up): a niche knob that gives
                      unmeasured models a guaranteed chance to be tried so they build
                      reliability/speed data. Hidden in Manual mode, where
                      routeRequest ignores it. */}
                  {!isManual && (
                    <label className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                      <input
                        type="checkbox"
                        checked={routing?.exploreEnabled ?? false}
                        disabled={strategyMutation.isPending || !routingLoaded}
                        onChange={e => saveOption({ exploreEnabled: e.target.checked })}
                        className="size-3.5 accent-foreground"
                      />
                      <span>{t('strategies.explore')}</span>
                      <Tooltip text={t('strategies.exploreHint')}>
                        <span className="cursor-help underline decoration-dotted underline-offset-2">?</span>
                      </Tooltip>
                    </label>
                  )}

                  {/* Peak-hours adjustment (#760): an opt-in tweak to the preset
                      weights, and off it does nothing at all. Its "(peak hours)"
                      marker on the weight summary above stays visible either way —
                      that one explains live behaviour. */}
                  {!isManual && routing && (
                    <PeakHoursControls
                      routing={routing}
                      strategy={strategy}
                      saving={strategyMutation.isPending}
                      onSave={p => saveOption(p)}
                    />
                  )}

                  {/* Minimum reliability floor (#filter): independent of the strategy
                      snapshot — lives in settings, so it owns its own query/mutation.
                      Shown in every mode; the floor pre-filters the candidate chain
                      regardless of how models are ranked. */}
                  <ReliabilityFloorControl />
                  {/* Provider-moment failure attribution (#1347, opt-in): 429s, 5xx,
                      timeouts and transport drops steer the key without counting
                      against the model's reliability. Off by default. */}
                  <ProviderMomentControl />
                  </div>
                </div>
              </div>
              </div>

            </section>

            {/* Named fallback chains (#960/#895): list/create/activate/delete.
                Activating a chain makes the table below edit that chain. */}
            <ChainManager />

            <PenaltyInspector />
          </div>
          <div className="min-w-0 lg:col-start-1 lg:row-start-2">
            {/* Unified routing / fallback table */}
            {isLoading ? (
              <TableSkeleton rows={8} />
            ) : orderedGroups.length === 0 ? (
              <EmptyState
                icon={Boxes}
                title={t('models.noModelsTitle')}
                description={<>{t('models.noModelsBefore')}<Link to="/keys" className="underline text-foreground">{t('models.keysPageLink')}</Link>{t('models.noModelsAfter')}</>}
                action={
                  <Link to="/keys">
                    <Button size="sm">{t('setup.step1Cta')}</Button>
                  </Link>
                }
              />
            ) : (
              <>
                {/* Catalog toolbar: search + capability/context filters (#343) */}
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="relative w-full sm:max-w-xs">
                    <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                    <input
                      value={search}
                      onChange={e => setSearch(e.target.value)}
                      placeholder={t('models.searchPlaceholder')}
                      aria-label={t('models.searchPlaceholder')}
                      className="w-full rounded-xl border bg-card py-1.5 pl-9 pr-8 text-sm outline-none transition-colors focus:border-foreground/30"
                    />
                    {search && (
                      <button
                        onClick={() => setSearch('')}
                        aria-label={t('models.clearSearch')}
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                      >
                        <X className="size-4" />
                      </button>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {/* Provider filter (#custom): narrow the table to one platform. */}
                    <select
                      value={platformFilter}
                      onChange={e => setPlatformFilter(e.target.value)}
                      aria-label="Provider"
                      className="rounded-lg border bg-card px-2.5 py-1.5 text-xs text-foreground"
                    >
                      <option value="">All providers</option>
                      {platforms.map(p => (
                        <option key={p} value={p}>{p}</option>
                      ))}
                    </select>
                    <button
                      onClick={() => setFilterVision(v => !v)}
                      aria-pressed={filterVision}
                      className={`px-3 py-1.5 text-xs rounded-lg border transition-colors ${filterVision ? 'bg-foreground text-background border-foreground font-medium' : 'text-muted-foreground hover:text-foreground hover:bg-muted'}`}
                    >
                      {t('models.vision')}
                    </button>
                    <button
                      onClick={() => setFilterTools(v => !v)}
                      aria-pressed={filterTools}
                      className={`px-3 py-1.5 text-xs rounded-lg border transition-colors ${filterTools ? 'bg-foreground text-background border-foreground font-medium' : 'text-muted-foreground hover:text-foreground hover:bg-muted'}`}
                    >
                      {t('models.tools')}
                    </button>
                    {/* Tier filter: group the table by plain-language intelligence
                        tier instead of scanning ranks (#custom). Click again to clear. */}
                    <div className="inline-flex items-center gap-1 rounded-xl border p-1" role="group" aria-label="Intelligence tier">
                      {TIER_ORDER.map(tier => (
                        <button
                          key={tier}
                          onClick={() => setTierFilter(tierFilter === tier ? '' : tier)}
                          aria-pressed={tierFilter === tier}
                          className={`px-2.5 py-1 text-xs rounded-lg transition-colors ${tierFilter === tier ? 'bg-foreground text-background font-medium' : 'text-muted-foreground hover:text-foreground hover:bg-muted'}`}
                        >
                          {tierInfoForKey(tier).label}
                        </button>
                      ))}
                    </div>
                    <div className="flex items-center gap-2 rounded-xl border px-2.5 py-1" role="group" aria-label={t('models.ctxTitle')}>
                      <span className="text-xs text-muted-foreground whitespace-nowrap tabular-nums">
                        {ctxStopLabel(minContext)}{maxContext > 0 ? `–${ctxStopLabel(maxContext)}` : '+'}
                      </span>
                      <DualRangeSlider
                        stops={CTX_STOPS}
                        lowIndex={ctxStopIndex(minContext)}
                        highIndex={ctxStopIndex(maxContext || CTX_STOPS[CTX_STOPS.length - 1]!)}
                        onChange={(lo, hi) => setContextRange(
                          lo === 0 ? 0 : CTX_STOPS[lo] ?? 0,
                          // The rightmost thumb means "no maximum".
                          hi >= CTX_STOPS.length - 1 ? 0 : CTX_STOPS[hi] ?? 0,
                        )}
                        formatValue={ctxStopLabel}
                        ariaLabel={t('models.ctxTitle')}
                      />
                    </div>
                    <div className="inline-flex items-center gap-1 rounded-xl border p-1" role="group" aria-label={t('models.bulkToggle')}>
                      <Tooltip text={t('models.enableAllHint')}>
                        <button
                          onClick={() => handleBulkToggle(true)}
                          disabled={visibleEnabledCount === visibleGroups.length}
                          className="rounded-lg px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40 disabled:hover:bg-transparent"
                        >
                          {t('models.enableAll')}
                        </button>
                      </Tooltip>
                      <Tooltip text={t('models.disableAllHint')}>
                        <button
                          onClick={() => handleBulkToggle(false)}
                          disabled={visibleEnabledCount === 0}
                          className="rounded-lg px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40 disabled:hover:bg-transparent"
                        >
                          {t('models.disableAll')}
                        </button>
                      </Tooltip>
                    </div>
                  </div>
                </div>

                <p className="text-xs text-muted-foreground">
                  {t('models.enabledOfShown', { enabled: visibleEnabledCount, shown: visibleGroups.length })}
                </p>

                {filtersActive && (
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>{t('models.showingCount', { shown: visibleGroups.length, total: orderedGroups.length })}</span>
                    <button onClick={clearFilters} className="underline hover:text-foreground">{t('models.clearFilters')}</button>
                  </div>
                )}

                {/* DndContext must wrap OUTSIDE the table: it renders hidden a11y
                    live-region <div>s, which are invalid as direct <table> children. */}
                {visibleGroups.length === 0 ? (
                  <EmptyState
                    title={t('models.noMatches')}
                    action={
                      <Button variant="outline" size="sm" onClick={clearFilters}>{t('models.clearFilters')}</Button>
                    }
                  />
                ) : (
                  // One wrapper for both modes: the header stays mounted when the On
                  // sort flips `draggable`, so keyboard focus stays on its button.
                  <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleGroupedDragEnd}>
                    <div className="rounded-2xl border overflow-x-auto scroll-thin">
                      <table className="w-full text-sm">
                        <ModelTableHead sort={modelSort} onToggleSort={toggleModelSort} />
                        {draggable ? (
                          <SortableContext items={renderedGroups.map(g => `grp:${g.key}`)} strategy={verticalListSortingStrategy}>
                            <tbody>
                              {renderedGroups.map(g => (
                                <SortableGroupRow key={g.key} group={g} rank={rankByKey.get(g.key) ?? 0} editableRank onMoveRank={r => handleMoveGroupRank(g.key, r)} onToggleGroup={handleGroupToggle} allRows={rows} rateUsage={rateUsageByModel} />
                              ))}
                            </tbody>
                          </SortableContext>
                        ) : (
                          <tbody>
                            {renderedGroups.map(g => (
                              <tr
                                key={g.key}
                                onClick={() => navigate(`/models/chat/${encodeURIComponent(g.members[0].canonicalId ?? g.members[0].modelId)}`)}
                                className={`group/row border-b last:border-0 cursor-pointer transition-colors hover:[&>td]:bg-muted/50 [&>td:first-child]:rounded-l-lg [&>td:last-child]:rounded-r-lg ${g.members.some(m => m.enabled) ? (isGroupDepleted(g.members, rateUsageByModel) ? 'opacity-60' : '') : 'opacity-50'}`}
                              >
                                <GroupHeaderCells group={g} rank={rankByKey.get(g.key) ?? 0} onToggleGroup={handleGroupToggle} allRows={rows} rateUsage={rateUsageByModel} />
                              </tr>
                            ))}
                          </tbody>
                        )}
                      </table>
                    </div>
                  </DndContext>
                )}

                {/* Invisible sentinel: when it nears the viewport the next row chunk
                    renders. Present only while rows remain, so IO never fires idle. */}
                {hasMoreRows && <div ref={sentinelRef} className="h-px" aria-hidden="true" />}

                {/* Floating action bar — fixed to the viewport so it's always visible,
                    sliding up when there are unsaved changes and back down on save/discard. */}
                <FloatingBar show={hasChanges}>
                  <span className="text-xs text-muted-foreground">{t('common.unsavedChanges')}</span>
                  <Button variant="outline" size="sm" onClick={() => setLocalEntries(null)}>{t('common.discard')}</Button>
                  <Button size="sm" onClick={handleSave} disabled={saveMutation.isPending}>
                    {saveMutation.isPending ? t('common.saving') : t('common.saveChanges')}
                  </Button>
                </FloatingBar>

                {unconfiguredPlatforms.length > 0 && (
                  <p className="text-xs text-muted-foreground">{t('models.hiddenNoKeys', { platforms: unconfiguredPlatforms.join(', ') })}</p>
                )}
              </>
            )}

            {/* Upstream models this install hasn't registered yet — kept at the very
                end: it is a background notice, not part of picking/ordering models. */}
          </div>
        </div>

        <DiscoveredModelsPanel />
      </div>
    </div>
  )
}
