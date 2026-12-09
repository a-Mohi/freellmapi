import { useMemo, useState } from 'react'
import { ChevronDown, Gauge, RefreshCw } from 'lucide-react'
import { useI18n } from '@/i18n'
import {
  platformColor,
  type LiveBudgetData, type LiveBudgetModel, type LiveBudgetProvider, type LiveBudgetReported, type LiveBudgetWindow,
} from '@/lib/routing'
import { PLATFORMS } from '@/components/keys/shared'
import { cn } from '@/lib/utils'

const WINDOW_ORDER = ['rpm', 'rph', 'rpd', 'tpm', 'tpd'] as const
type WindowKind = (typeof WINDOW_ORDER)[number]

// Collapse state is remembered across page visits: the panel body (everything
// below the heading and stacked bar) as one unit, and each provider section
// individually. Stored in localStorage like the chain-manager accordion, so
// the panel reopens exactly as it was left instead of re-deriving defaults.
const BODY_COLLAPSED_KEY = 'freellmapi.liveBudget.bodyCollapsed'
const PROVIDER_OPEN_KEY = 'freellmapi.liveBudget.providerOpen'

function readBodyCollapsed(): boolean {
  try { return localStorage.getItem(BODY_COLLAPSED_KEY) === '1' } catch { return false }
}

function writeBodyCollapsed(collapsed: boolean) {
  try { localStorage.setItem(BODY_COLLAPSED_KEY, collapsed ? '1' : '0') } catch { /* ignore */ }
}

function readProviderOpen(): Record<string, boolean> {
  try {
    const parsed = JSON.parse(localStorage.getItem(PROVIDER_OPEN_KEY) ?? '{}')
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeProviderOpen(providerKey: string, open: boolean) {
  try {
    const map = readProviderOpen()
    map[providerKey] = open
    localStorage.setItem(PROVIDER_OPEN_KEY, JSON.stringify(map))
  } catch { /* ignore */ }
}

function agoLabel(ms: number): string {
  if (!ms) return '—'
  const secs = Math.max(0, Math.round((Date.now() - ms) / 1000))
  if (secs < 5) return 'just now'
  if (secs < 60) return `${secs}s ago`
  const mins = Math.round(secs / 60)
  if (mins < 60) return `${mins}m ago`
  return `${Math.round(mins / 60)}h ago`
}

function providerName(p: LiveBudgetProvider): string {
  if (p.platform !== 'custom') {
    const known = PLATFORMS.find(pl => pl.value === p.platform)?.label
    return known ? known.replace(/\s*\(.*\)\s*$/, '') : p.label
  }
  return p.label
}

function money(n: number): string {
  return `$${n.toFixed(2)}`
}

function fmtWindow(kind: WindowKind, n: number): string {
  if (kind === 'tpm' || kind === 'tpd') {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
    if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  }
  return String(Math.round(n))
}

/** Highest used/limit ratio across a model's windows, or 0 when it has none.
 *  A currently-benched (paused) model is at full pressure by definition —
 *  its window counters can look idle while a pool bench holds it out. */
function pressureOf(m: LiveBudgetModel): number {
  if (m.pausedUntil) return 1
  let best = 0
  for (const kind of WINDOW_ORDER) {
    const w = m.windows[kind]
    if (w.limit != null && w.limit > 0) best = Math.max(best, w.used / w.limit)
  }
  return best
}

function tightestOf(m: LiveBudgetModel): { kind: WindowKind; used: number; limit: number; ratio: number } | null {
  let best: { kind: WindowKind; used: number; limit: number; ratio: number } | null = null
  for (const kind of WINDOW_ORDER) {
    const w = m.windows[kind]
    if (w.limit == null || w.limit <= 0) continue
    const ratio = w.used / w.limit
    if (!best || ratio > best.ratio) best = { kind, used: w.used, limit: w.limit, ratio }
  }
  return best
}

function hasAnyWindow(m: LiveBudgetModel): boolean {
  return WINDOW_ORDER.some(kind => m.windows[kind].limit != null || m.windows[kind].used > 0)
}

function pressureColor(ratio: number): string {
  if (ratio >= 1) return 'bg-red-400/80'
  if (ratio >= 0.8) return 'bg-amber-400/80'
  if (ratio >= 0.5) return 'bg-yellow-400/60'
  return 'bg-emerald-500/80'
}

/** One provider-reported balance as a compact chip (AMD points, OpenRouter
 *  credit, provider request windows). */
function ReportedChip({ r }: { r: LiveBudgetReported }) {
  const { t, locale } = useI18n()
  const isUsd = /usd/i.test(r.notes ?? '') || (r.metric === 'credits' && /points/i.test(r.notes ?? ''))
  const fmt = (n: number) => isUsd ? money(n) : (r.metric === 'requests' ? String(Math.round(n)) : fmtWindow('tpm', n))
  const ratio = r.limit != null && r.limit > 0 && r.remaining != null ? r.remaining / r.limit : null
  const low = ratio !== null && ratio < 0.1

  let text: string
  if (r.metric === 'credits' && /points/i.test(r.notes ?? '')) {
    // Chip text stays short enough to fit beside the provider name on one
    // line (uniform row height); the daily/points distinction — and the
    // reset time — live in the hover title from the provider's own notes.
    const what = t('models.liveBudgetPoints')
    text = r.remaining != null && r.limit != null
      ? `${money(r.remaining)} / ${money(r.limit)} ${what} ${t('models.liveBudgetLeft')}`
      : what
  } else if (r.remaining != null && r.limit != null) {
    text = `${fmt(r.remaining)} / ${fmt(r.limit)} ${r.metric === 'credits' ? t('models.liveBudgetCreditsLeft') : r.metric === 'tokens' ? t('models.liveBudgetTokensLeft') : t('models.liveBudgetRequestsLeft')}`
  } else if (r.remaining != null) {
    text = `${fmt(r.remaining)} ${t('models.liveBudgetLeft')}`
  } else {
    text = `${fmt(r.limit ?? 0)} ${t('models.liveBudgetLimit')}`
  }

  const reset = r.resetAt
    ? ' · ' + t('models.liveBudgetResetsAt', {
        time: new Date(r.resetAt).toLocaleString(locale, { day: 'numeric', hour: '2-digit', minute: '2-digit' }),
      })
    : ''
  const observed = r.observedAt
    ? ' · ' + t('models.liveBudgetObservedAt', {
        time: new Date(r.observedAt.includes('T') ? r.observedAt : r.observedAt.replace(' ', 'T') + 'Z').toLocaleString(locale),
      })
    : ''
  return (
    <span
      title={`${r.notes ?? r.metric}${reset}${observed}`}
      className={cn(
        'inline-flex max-w-full min-w-0 items-center truncate rounded-[4px] px-2 py-0.5 font-mono text-[11px] tabular-nums',
        low ? 'bg-red-500/10 text-red-500/80 dark:text-red-400/80' : 'bg-muted text-muted-foreground',
      )}
    >
      <span className="truncate">{text}</span>
      {ratio !== null && (
        <span className="ml-1.5 inline-block h-1 w-7 shrink-0 overflow-hidden rounded-[4px] bg-background/60 align-middle">
          <span className="block h-full bg-current" style={{ width: `${Math.max(0, Math.min(100, ratio * 100))}%` }} />
        </span>
      )}
    </span>
  )
}

/** A reading worth showing: something was actually measured. Drops zero-info
 *  rows ("0 left" with no limit) that only added noise to the old panel. */
function meaningfulReported(r: LiveBudgetReported): boolean {
  if (r.limit != null && r.limit > 0 && r.remaining != null) return true
  return r.remaining != null && r.remaining > 0
}

function WindowCell({ kind, w }: { kind: WindowKind; w: LiveBudgetWindow }) {
  if (w.limit == null && w.used <= 0) return null
  const ratio = w.limit != null && w.limit > 0 ? w.used / w.limit : null
  return (
    <span
      className="inline-flex w-[124px] shrink-0 items-center gap-1.5"
      title={`${kind.toUpperCase()}: ${fmtWindow(kind, w.used)} used${w.limit != null ? ` of ${fmtWindow(kind, w.limit)}` : ''}`}
    >
      <span className="w-7 shrink-0 text-[10px] font-medium tracking-wide text-muted-foreground">{kind.toUpperCase()}</span>
      <span className="h-1.5 w-8 shrink-0 overflow-hidden rounded-[4px] bg-muted">
        {ratio !== null && (
          <span
            className={cn('block h-full rounded-[4px]', pressureColor(ratio))}
            style={{ width: `${Math.max(0, Math.min(100, ratio * 100))}%` }}
          />
        )}
      </span>
      <span className={cn('font-mono text-[11px] tabular-nums', ratio !== null && ratio >= 0.8 ? 'font-medium text-foreground' : 'text-muted-foreground')}>
        {fmtWindow(kind, w.used)}{w.limit != null && <span className="opacity-60">/{fmtWindow(kind, w.limit)}</span>}
      </span>
    </span>
  )
}

function ModelRow({ m, color }: { m: LiveBudgetModel; color: string }) {
  const { t, locale } = useI18n()
  const pressure = pressureOf(m)
  return (
    <div
      className={cn('flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border/40 py-1.5 last:border-b-0', !m.enabled && 'opacity-45')}
      title={m.enabled ? undefined : 'Switched off in the chain'}
    >
      <span className="size-2 shrink-0 rounded-[4px]" style={{ backgroundColor: color }} aria-hidden />
      <span className="min-w-0 flex-1 truncate text-xs" title={m.displayName}>{m.displayName}</span>
      <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {WINDOW_ORDER.map(kind => <WindowCell key={kind} kind={kind} w={m.windows[kind]} />)}
      </span>
      {m.pausedUntil ? (
        <span className="shrink-0 text-[11px] font-medium tabular-nums text-red-600/80 dark:text-red-400/80">
          {t('models.liveBudgetPausedUntil', {
            time: new Date(m.pausedUntil).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }),
          })}
        </span>
      ) : pressure >= 0.8 && (
        <span className={cn('shrink-0 text-[11px] font-medium tabular-nums', pressure >= 1 ? 'text-red-500/80 dark:text-red-400/80' : 'text-amber-600 dark:text-amber-400/90')}>
          {Math.round(pressure * 100)}%
        </span>
      )}
    </div>
  )
}

function ProviderSection({ p }: { p: LiveBudgetProvider }) {
  const { t } = useI18n()
  const color = platformColor(p.providerKey)
  const name = providerName(p)
  const reported = p.reported.filter(meaningfulReported).slice(0, 2)
  const withWindows = p.models.filter(m => m.enabled && hasAnyWindow(m))
  const withoutWindows = p.models.filter(m => m.enabled && !hasAnyWindow(m))
  const offModels = p.models.filter(m => !m.enabled)
  const maxPressure = withWindows.reduce((mx, m) => Math.max(mx, pressureOf(m)), 0)
  // A remembered open/closed choice wins over the pressure-based default;
  // the default only applies the first time a provider is seen.
  const [open, setOpen] = useState<boolean>(() => {
    const stored = readProviderOpen()[p.providerKey]
    return stored ?? (maxPressure > 0 || reported.length > 0 || offModels.length > 0)
  })

  function toggleOpen() {
    setOpen(prev => {
      const next = !prev
      writeProviderOpen(p.providerKey, next)
      return next
    })
  }

  const sorted = [...withWindows].sort((a, b) => pressureOf(b) - pressureOf(a) || a.intelligenceRank - b.intelligenceRank)

  return (
    <div className="border-t first:border-t-0">
      <button
        type="button"
        onClick={toggleOpen}
        aria-expanded={open}
        className="flex h-10 w-full flex-nowrap items-center gap-x-2 text-left"
      >
        <span className="size-2.5 shrink-0 rounded-sm" style={{ backgroundColor: color }} aria-hidden />
        <span className="min-w-0 truncate text-sm font-medium" title={name}>{name}</span>
        <span className="shrink-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground">
          {p.models.filter(m => m.enabled).length} {t('models.liveBudgetModels')}
        </span>
        <span className="ml-auto flex min-w-0 flex-nowrap items-center justify-end gap-1.5">
          {p.poolUsage && (
            <span
              title={t('models.liveBudgetPoolTitle')}
              className={cn(
                'inline-flex shrink-0 items-center rounded-[4px] px-2 py-0.5 font-mono text-[11px] tabular-nums',
                p.poolUsage.exhausted ? 'bg-red-500/10 font-medium text-red-500/80 dark:text-red-400/80' : 'bg-muted text-muted-foreground',
              )}
            >
              {p.poolUsage.used}/{p.poolUsage.limit} {p.poolUsage.window === 'hour' ? t('models.liveBudgetThisHour') : p.poolUsage.window === 'minute' ? t('models.liveBudgetThisMinute') : t('models.liveBudgetTodayUtc')}
              {p.poolUsage.exhausted && ` · ${t('models.liveBudgetPoolExhausted')}`}
            </span>
          )}
          {reported.map(r => <ReportedChip key={r.metric} r={r} />)}
          {maxPressure >= 0.8 && (
            <span className={cn('shrink-0 text-[11px] font-medium tabular-nums', maxPressure >= 1 ? 'text-red-500/80 dark:text-red-400/80' : 'text-amber-600 dark:text-amber-400/90')}>
              {Math.round(maxPressure * 100)}%
            </span>
          )}
          <ChevronDown className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-180')} />
        </span>
      </button>

      <div className={cn('grid transition-[grid-template-rows] duration-300 ease-out motion-reduce:transition-none', open ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]')} inert={!open}>
        <div className="min-h-0 overflow-hidden">
          <div className="pb-2 pl-[18px]">
          {sorted.map(m => <ModelRow key={m.modelDbId} m={m} color={color} />)}
          {offModels.map(m => <ModelRow key={m.modelDbId} m={m} color={color} />)}
          {withoutWindows.length > 0 && (p.poolUsage ? (
            // Pool-metered providers (Kilo/NVIDIA): list the models by name
            // even though they carry no per-model windows — the pool chip in
            // the header is their limit, per-model rows stay clean.
            withoutWindows.map(m => <ModelRow key={m.modelDbId} m={m} color={color} />)
          ) : (
            <p className="pt-1.5 text-[11px] text-muted-foreground" title={t('models.liveBudgetNoWindowsTitle')}>
              {t('models.liveBudgetNoWindows', { count: withoutWindows.length })}
            </p>
          ))}
          {sorted.length === 0 && offModels.length === 0 && withoutWindows.length > 0 && null}
          </div>
        </div>
      </div>
    </div>
  )
}

// The live-budget panel: providers with available limits first (most
// pressured first within the group), then exhausted providers, then unknown
// limits. One clean row per model inside its provider with aligned
// mini-bars for the rate windows that have published limits. Everything
// below the heading and stacked bar collapses as one body (remembered in
// localStorage), and each provider section collapses individually too.
export function LiveBudgetPanel({ data, updatedAt, onRefresh }: {
  data: LiveBudgetData
  /** Epoch ms of the last successful fetch, for the freshness line. */
  updatedAt?: number
  /** Manual refresh (re-fetches now rather than waiting for the poll). */
  onRefresh?: () => void
}) {
  const { t } = useI18n()
  const [bodyCollapsed, setBodyCollapsed] = useState<boolean>(readBodyCollapsed)

  function toggleBody() {
    setBodyCollapsed(prev => {
      const next = !prev
      writeBodyCollapsed(next)
      return next
    })
  }

  const providers = useMemo(() => {
    // Ordering: providers with available (measurable, unexhausted) limits
    // first — most pressured first within the group — then providers that
    // hit their limit (pool exhausted or at least half their models paused),
    // then providers with no measurable limit at all.
    const rows = data.providers.map(p => {
      const enabledModels = p.models.filter(m => m.enabled)
      const maxPressure = enabledModels.reduce((mx, m) => Math.max(mx, pressureOf(m)), 0)
      const pausedCount = enabledModels.filter(m => m.pausedUntil).length
      const measurable = !!p.poolUsage
        || p.reported.some(meaningfulReported)
        || enabledModels.some(m => WINDOW_ORDER.some(kind => m.windows[kind].limit != null))
      const exhausted = !!p.poolUsage?.exhausted
        || (enabledModels.length > 0 && pausedCount / enabledModels.length >= 0.5)
      const group = exhausted ? 1 : measurable ? 0 : 2
      return { p, maxPressure, group }
    })
    rows.sort((a, b) =>
      a.group - b.group
      || b.maxPressure - a.maxPressure
      || providerName(a.p).localeCompare(providerName(b.p)))
    return rows.map(r => r.p)
  }, [data])

  // The one stacked bar (like the original panel): each enabled model's
  // segment is its REMAINING headroom in its tightest window, scaled against
  // a FIXED maximum (one full share per model with windows) — so segments
  // visibly shrink as models deplete and the whole bar contracts, leaving
  // grey track where capacity used to be. Animated via CSS width
  // transitions between polls.
  const segments = useMemo(() => {
    const rows: { key: number; title: string; color: string; headroom: number }[] = []
    for (const p of data.providers) {
      for (const m of p.models) {
        if (!m.enabled) continue
        const tight = tightestOf(m)
        if (!tight) continue
        rows.push({
          key: m.modelDbId,
          title: m.pausedUntil
            ? `${m.displayName} (${providerName(p)}): paused until ${new Date(m.pausedUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
            : `${m.displayName} (${providerName(p)}): ${tight.kind.toUpperCase()} ${fmtWindow(tight.kind, tight.used)}/${fmtWindow(tight.kind, tight.limit)} used`,
          color: platformColor(p.providerKey),
          // A benched model contributes no headroom, however idle its
          // window counters look.
          headroom: m.pausedUntil ? 0 : Math.max(0, 1 - tight.ratio),
        })
      }
    }
    return { rows, possible: Math.max(1, rows.length) }
  }, [data])

  return (
    <section className="rounded-3xl border bg-card">
      <div className="flex items-center justify-between gap-2 px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <Gauge className="size-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0">
            <h2 className="text-sm font-medium">{t('models.liveBudget')}</h2>
            {updatedAt !== undefined && (
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground" title="Usage is refreshed every 30s from recorded requests">
                <span className="size-1.5 shrink-0 rounded-[4px] bg-emerald-500 animate-pulse" aria-hidden />
                live · {agoLabel(updatedAt)}
              </p>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {onRefresh && (
            <button
              type="button"
              onClick={onRefresh}
              aria-label="Refresh usage"
              title="Refresh now"
              className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <RefreshCw className="size-4" />
            </button>
          )}
          <button
            type="button"
            onClick={toggleBody}
            aria-expanded={!bodyCollapsed}
            aria-label={bodyCollapsed ? t('common.show') : t('common.hide')}
            data-testid="live-budget-body-toggle"
            className="-mr-1 rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <ChevronDown className={cn('size-4 transition-transform', !bodyCollapsed && 'rotate-180')} />
          </button>
        </div>
      </div>

      <div className="px-4 pb-4">
      {segments.rows.length > 0 && (
        <div className="flex h-2 overflow-hidden rounded-[4px] bg-muted ring-1 ring-inset ring-border/40">
          {segments.rows.map(r => (
            <div
              key={r.key}
              title={r.title}
              className="h-full shrink-0 transition-[width] duration-700 ease-out"
              style={{ width: `${(r.headroom / segments.possible) * 100}%`, backgroundColor: r.color }}
            />
          ))}
        </div>
      )}

      <div className={cn('grid transition-[grid-template-rows] duration-300 ease-out motion-reduce:transition-none', bodyCollapsed ? 'grid-rows-[0fr]' : 'grid-rows-[1fr]')} inert={bodyCollapsed}>
        <div className="min-h-0 overflow-hidden">
          <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">
            {t('models.liveBudgetHint')}
          </p>

          <div className="mt-2">
            {providers.map(p => <ProviderSection key={p.providerKey} p={p} />)}
          </div>
        </div>
      </div>
      </div>
    </section>
  )
}
