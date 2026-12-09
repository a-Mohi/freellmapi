import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, RefreshCw } from 'lucide-react'
import { useI18n } from '@/i18n'
import {
  platformColor,
  type LiveBudgetData, type LiveBudgetModel, type LiveBudgetProvider, type LiveBudgetReported, type LiveBudgetWindow,
} from '@/lib/routing'
import { PLATFORMS } from '@/components/keys/shared'
import { cn } from '@/lib/utils'

const LEGEND_COLLAPSED_PX = 126
const WINDOW_ORDER = ['rpm', 'rph', 'rpd', 'tpm', 'tpd'] as const
type WindowKind = (typeof WINDOW_ORDER)[number]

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
    // PLATFORMS labels carry a descriptive parenthetical ('Kilo Gateway (no
    // key needed)'); the panel wants just the name.
    return known ? known.replace(/\s*\(.*\)\s*$/, '') : p.label
  }
  return p.label
}

function money(n: number): string {
  return `$${n.toFixed(2)}`
}

/** The binding window of one model: the highest used/limit ratio across its
 *  rate windows, or null when the model has no known limit. */
function tightestWindow(m: LiveBudgetModel): { kind: WindowKind; used: number; limit: number; ratio: number } | null {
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

function fmtWindow(kind: WindowKind, n: number): string {
  // Token windows read in K/M; request windows as plain counts.
  if (kind === 'tpm' || kind === 'tpd') {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
    if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  }
  return String(Math.round(n))
}

function WindowChip({ kind, w }: { kind: WindowKind; w: LiveBudgetWindow }) {
  if (w.limit == null && w.used <= 0) return null
  const ratio = w.limit != null && w.limit > 0 ? w.used / w.limit : null
  const pressure = ratio === null ? '' : ratio >= 1 ? ' bg-red-500/10 text-red-600 dark:text-red-400 font-medium' : ratio >= 0.8 ? ' bg-amber-500/10 text-amber-600 dark:text-amber-500 font-medium' : ' bg-muted/70'
  return (
    <span
      title={`${kind.toUpperCase()}: ${fmtWindow(kind, w.used)} used${w.limit != null ? ` of ${fmtWindow(kind, w.limit)}` : ''}`}
      className={`inline-flex shrink-0 items-baseline gap-1 rounded px-1.5 py-px text-[10px] tabular-nums text-muted-foreground${pressure}`}
    >
      <span className="font-medium">{kind.toUpperCase()}</span>
      {fmtWindow(kind, w.used)}{w.limit != null && <span className="opacity-70">/{fmtWindow(kind, w.limit)}</span>}
    </span>
  )
}

/** One provider-reported balance as a chip: AMD's points budget reads
 *  "$0.57 of $1.00 daily points left · resets …", request/token windows as
 *  remaining/limit. */
function ReportedChip({ r }: { r: LiveBudgetReported }) {
  const { t, locale } = useI18n()
  const isUsd = /usd/i.test(r.notes ?? '') || (r.metric === 'credits' && /points/i.test(r.notes ?? ''))
  const fmt = (n: number) => isUsd ? money(n) : (r.metric === 'requests' ? String(Math.round(n)) : fmtWindow('tpm', n))
  const ratio = r.limit != null && r.limit > 0 && r.remaining != null ? r.remaining / r.limit : null
  const low = ratio !== null && ratio < 0.1

  let text: string
  if (r.metric === 'credits' && /points/i.test(r.notes ?? '')) {
    const what = /daily/i.test(r.notes ?? '') ? t('models.liveBudgetDailyPoints') : t('models.liveBudgetPoints')
    text = r.remaining != null && r.limit != null
      ? t('models.liveBudgetPointsLeft', { remaining: money(r.remaining), limit: money(r.limit), what })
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
        'inline-flex max-w-full items-center truncate rounded-full px-2 py-0.5 text-[11px] tabular-nums',
        low ? 'bg-red-500/10 text-red-600 dark:text-red-400' : 'bg-muted text-muted-foreground',
      )}
    >
      <span className="truncate">{text}</span>
      {ratio !== null && (
        <span className="ml-1.5 inline-block h-1 w-10 shrink-0 overflow-hidden rounded-full bg-background/60 align-middle">
          <span className="block h-full bg-current" style={{ width: `${Math.max(0, Math.min(100, ratio * 100))}%` }} />
        </span>
      )}
    </span>
  )
}

interface FlatModel extends LiveBudgetModel {
  providerKey: string
  providerLabel: string
}

// The live-budget panel, shaped like the old monthly-budget bar (stacked bar
// over a flat, smartest-first legend) but driven by rate limits: each bar
// segment is one model's REMAINING headroom in its tightest window (RPM /
// RPH / RPD / TPM / TPD), so an idle model takes a full share and an exhausted
// one vanishes; every legend line carries that model's live window counts.
// Balances providers report themselves (AMD's daily USD points budget,
// OpenRouter credit) sit in one compact row above the legend. Monthly token
// totals are deliberately not shown.
export function LiveBudgetPanel({ data, updatedAt, onRefresh }: {
  data: LiveBudgetData
  /** Epoch ms of the last successful fetch, for the freshness line. */
  updatedAt?: number
  /** Manual refresh (re-fetches now rather than waiting for the poll). */
  onRefresh?: () => void
}) {
  const { t } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const [collapsible, setCollapsible] = useState(false)
  const [fullHeight, setFullHeight] = useState<number>()
  const legendRef = useRef<HTMLDivElement>(null)

  const flat = useMemo<FlatModel[]>(() => {
    const all = data.providers.flatMap(p =>
      p.models.map(m => ({ ...m, providerKey: p.providerKey, providerLabel: providerName(p) })))
    // Enabled first (matching the table), smartest first within each half —
    // the old legend's order, stable on the server's per-provider sort.
    const on = all.filter(m => m.enabled).sort((a, b) => a.intelligenceRank - b.intelligenceRank)
    const off = all.filter(m => !m.enabled).sort((a, b) => a.intelligenceRank - b.intelligenceRank)
    return [...on, ...off]
  }, [data])

  useEffect(() => {
    const el = legendRef.current
    if (!el) return
    const check = () => {
      setFullHeight(el.scrollHeight)
      setCollapsible(el.scrollHeight > LEGEND_COLLAPSED_PX + 1)
    }
    check()
    const ro = new ResizeObserver(check)
    ro.observe(el)
    return () => ro.disconnect()
  }, [flat.length])

  // Bar segments: enabled models with a known window, sized by remaining
  // headroom fraction in their tightest window.
  const segments = useMemo(() => {
    const rows = flat
      .filter(m => m.enabled)
      .map(m => ({ m, tight: tightestWindow(m) }))
      .filter((r): r is { m: FlatModel; tight: NonNullable<ReturnType<typeof tightestWindow>> } => r.tight !== null)
      .map(r => ({ ...r, headroom: Math.max(0, 1 - r.tight.ratio) }))
    const total = rows.reduce((s, r) => s + r.headroom, 0)
    return { rows, total }
  }, [flat])

  const tightestOverall = useMemo(() => {
    let best: { m: FlatModel; tight: NonNullable<ReturnType<typeof tightestWindow>> } | null = null
    for (const m of flat) {
      if (!m.enabled) continue
      const tight = tightestWindow(m)
      if (tight && (!best || tight.ratio > best.tight.ratio)) best = { m, tight }
    }
    return best
  }, [flat])

  const withWindows = flat.filter(hasAnyWindow).length
  const withoutWindows = flat.length - withWindows
  const reportedProviders = data.providers.filter(p => p.reported.length > 0)

  return (
    <section className="rounded-3xl border bg-card p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <h2 className="text-sm font-medium">{t('models.liveBudget')}</h2>
          {updatedAt !== undefined && (
            <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground" title="Usage is refreshed every 30s from recorded requests">
              <span className="size-1.5 rounded-full bg-emerald-500 animate-pulse" aria-hidden />
              live · {agoLabel(updatedAt)}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          {tightestOverall && tightestOverall.tight.ratio > 0 && (
            <span
              className={cn(
                'text-xs tabular-nums',
                tightestOverall.tight.ratio >= 1 ? 'text-red-600 dark:text-red-400' : tightestOverall.tight.ratio >= 0.8 ? 'text-amber-600 dark:text-amber-500' : 'text-muted-foreground',
              )}
              title={tightestOverall.m.displayName}
            >
              {t('models.liveBudgetTightest', {
                pct: `${Math.round(tightestOverall.tight.ratio * 100)}%`,
                kind: tightestOverall.tight.kind.toUpperCase(),
                name: tightestOverall.m.displayName,
              })}
            </span>
          )}
          {onRefresh && (
            <button
              type="button"
              onClick={onRefresh}
              aria-label="Refresh usage"
              title="Refresh now"
              className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <RefreshCw className="size-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Stacked bar: one segment per enabled model, width = its remaining
          headroom in its tightest rate window. */}
      {segments.rows.length > 0 && (
        <div className="mt-3 flex h-3 overflow-hidden rounded-full bg-muted ring-1 ring-inset ring-border/40">
          {segments.total > 0 && segments.rows.map(({ m, tight, headroom }) => (
            <div
              key={m.modelDbId}
              title={`${m.displayName} (${m.providerLabel}): ${tight.kind.toUpperCase()} ${fmtWindow(tight.kind, tight.used)}/${fmtWindow(tight.kind, tight.limit)} used`}
              className={cn('h-full', headroom <= 0 && 'opacity-0')}
              style={{
                width: `${(headroom / segments.total) * 100}%`,
                backgroundColor: platformColor(m.providerKey),
              }}
            />
          ))}
        </div>
      )}

      <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">
        {t('models.liveBudgetHint')}
      </p>

      {reportedProviders.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5">
          {reportedProviders.map(p => (
            <span key={p.providerKey} className="inline-flex flex-wrap items-center gap-1.5">
              <span className="size-2 rounded-sm" style={{ backgroundColor: platformColor(p.providerKey) }} aria-hidden />
              <span className="text-xs font-medium">{providerName(p)}</span>
              {p.reported.map(r => <ReportedChip key={r.metric} r={r} />)}
            </span>
          ))}
          <span className="text-[10px] text-muted-foreground">{t('models.liveBudgetReportedByProvider')}</span>
        </div>
      )}

      <div
        ref={legendRef}
        className="mt-3 overflow-hidden transition-[max-height] duration-300 ease-in-out"
        style={collapsible ? { maxHeight: expanded ? fullHeight : LEGEND_COLLAPSED_PX } : undefined}
      >
        <div className="grid grid-cols-1 gap-x-5 gap-y-1.5 text-xs sm:grid-cols-2 lg:grid-cols-3">
          {flat.map(m => (
            <div
              key={m.modelDbId}
              className={cn('flex min-w-0 items-center gap-2', !m.enabled && 'opacity-45')}
              title={m.enabled ? `${m.displayName} (${m.providerLabel})` : 'Switched off in the chain'}
            >
              <span
                className="size-2.5 shrink-0 rounded-sm"
                style={{ backgroundColor: platformColor(m.providerKey) }}
              />
              <span className="min-w-0 truncate">{m.displayName}</span>
              <span className="flex-1" />
              <span className="flex shrink-0 flex-wrap justify-end gap-1">
                {WINDOW_ORDER.map(kind => <WindowChip key={kind} kind={kind} w={m.windows[kind]} />)}
              </span>
            </div>
          ))}
        </div>
      </div>

      {withoutWindows > 0 && (
        <p className="mt-1.5 text-xs text-muted-foreground" title={t('models.liveBudgetNoWindowsTitle')}>
          {t('models.liveBudgetNoWindows', { count: withoutWindows })}
        </p>
      )}

      {collapsible && (
        <button
          onClick={() => setExpanded(e => !e)}
          className="mt-2 flex w-full items-center justify-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
        >
          {expanded ? t('models.showLess') : t('models.showAllModels', { count: flat.length })}
          <ChevronDown className={`size-3.5 transition-transform duration-300 ${expanded ? 'rotate-180' : ''}`} />
        </button>
      )}
    </section>
  )
}
