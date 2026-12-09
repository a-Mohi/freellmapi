import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, RefreshCw } from 'lucide-react'
import { useI18n } from '@/i18n'
import { summarizeBudget } from '@/lib/budget-legend'
import { formatPercent, formatTokens, platformColor, type TokenUsageData } from '@/lib/routing'

const LEGEND_COLLAPSED_PX = 126

function agoLabel(ms: number): string {
  if (!ms) return '—'
  const secs = Math.max(0, Math.round((Date.now() - ms) / 1000))
  if (secs < 5) return 'just now'
  if (secs < 60) return `${secs}s ago`
  const mins = Math.round(secs / 60)
  if (mins < 60) return `${mins}m ago`
  return `${Math.round(mins / 60)}h ago`
}

// The monthly token budget: a stacked bar of every configured model's remaining
// allowance, and under it one flat legend of models, smartest first. Disabled
// models are listed too (dimmed, with their own colour swatch) so nothing the
// operator has configured silently disappears — they are simply left out of the
// pool totals, since a switched-off model adds no spendable budget.
export function TokenUsageBar({ data, updatedAt, onRefresh }: {
  data: TokenUsageData
  /** Epoch ms of the last successful fetch, for the "live" freshness line. */
  updatedAt?: number
  /** Manual refresh (re-fetches usage now rather than waiting for the poll). */
  onRefresh?: () => void
}) {
  const { t } = useI18n()
  // Header, bar and legend all come from the per-model rows, so they always
  // agree. Disabled rows are kept in the legend but excluded from the totals.
  const { rows, unpublishedCount, totalBudget, remaining, used, usedPct, allModelsUsed } = summarizeBudget(data)
  const remainingPct = totalBudget > 0 ? formatPercent(remaining / totalBudget) : '0%'

  const [expanded, setExpanded] = useState(false)
  const [collapsible, setCollapsible] = useState(false)
  const [fullHeight, setFullHeight] = useState<number>()
  const legendRef = useRef<HTMLDivElement>(null)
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
  }, [rows.length, unpublishedCount])

  // Enabled first (matching the table), then by the legend's smartest-first
  // order within each half — stable partition.
  const orderedRows = useMemo(() => {
    const on = rows.filter(r => r.enabled)
    const off = rows.filter(r => !r.enabled)
    return off.length ? [...on, ...off] : rows
  }, [rows])
  const barRows = orderedRows.filter(r => r.enabled)

  return (
    <section className="rounded-3xl border bg-card p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2 mb-3">
        <div className="flex items-baseline gap-2">
          <h2 className="text-sm font-medium">{t('models.monthlyTokenBudget')}</h2>
          {updatedAt !== undefined && (
            <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground" title="Usage is refreshed every 30s from recorded requests">
              <span className="size-1.5 rounded-full bg-emerald-500 animate-pulse" aria-hidden />
              live · {agoLabel(updatedAt)}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs text-muted-foreground tabular-nums">
            <span className="text-foreground font-medium">{formatTokens(remaining)}</span> {t('models.remaining')}
            <span className="mx-1.5">·</span>
            {remainingPct} {t('models.of')} {formatTokens(totalBudget)}
            {allModelsUsed > 0 && (
              <>
                <span className="mx-1.5">·</span>
                <span className="cursor-help underline decoration-dotted underline-offset-2" title={t('models.usedScopeHint', { total: formatTokens(allModelsUsed) })}>
                  <span className="text-foreground font-medium">{formatTokens(used)}</span> {t('models.used')}
                </span>
              </>
            )}
          </span>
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

      {/* Thicker bar (h-3) reads better than the old 2.5, and each enabled
          model segment is keyed to the same colour as its legend swatch. */}
      <div className="flex h-3 rounded-full overflow-hidden bg-muted ring-1 ring-inset ring-border/40">
        {barRows.map(m => (
          <div
            key={m.modelDbId ?? `${m.platform}:${m.modelId ?? m.displayName}`}
            title={`${m.displayName} (${m.platform}): ${formatTokens(m.remainingTokens)} ${t('models.remaining')}, ${formatTokens(m.usedTokens)} ${t('models.used')}`}
            className="h-full"
            style={{ width: `${m.widthPct}%`, backgroundColor: platformColor(m.platform) }}
          />
        ))}
        {used > 0 && (
          <div
            title={`${formatTokens(used)} ${t('models.used')}`}
            className="h-full bg-muted-foreground/30"
            style={{ width: `${usedPct}%` }}
          />
        )}
      </div>

      {/* Budget provenance: these are estimated plan allowances, not live
          provider quota. Stated up front so the bar is not over-trusted. */}
      <p className="mt-1.5 text-[11px] text-muted-foreground">
        Estimated from each model&apos;s published monthly allowance (or TPD × 30), scaled by usable keys — not a live
        provider quota reading.
      </p>

      <div
        ref={legendRef}
        className="mt-3 overflow-hidden transition-[max-height] duration-300 ease-in-out"
        style={collapsible ? { maxHeight: expanded ? fullHeight : LEGEND_COLLAPSED_PX } : undefined}
      >
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-5 gap-y-1.5 text-xs tabular-nums">
          {orderedRows.map(m => (
            <div
              key={m.modelDbId ?? `${m.platform}:${m.modelId ?? m.displayName}`}
              className={`flex items-center gap-2 min-w-0 ${m.enabled ? '' : 'opacity-45'}`}
              title={m.enabled ? undefined : 'Switched off in the chain — not counted in the totals'}
            >
              <span
                className="size-2.5 rounded-sm flex-shrink-0"
                style={{ backgroundColor: platformColor(m.platform) }}
              />
              <span className="truncate">{m.displayName}</span>
              <span className="flex-1" />
              <span
                className="font-mono text-muted-foreground"
                title={t('models.legendRemainingTitle', { name: m.displayName, platform: m.platform })}
              >
                {formatTokens(m.remainingTokens)}<span className="mx-0.5">/</span>{formatTokens(m.budget)}
              </span>
            </div>
          ))}
        </div>
      </div>

      {unpublishedCount > 0 && (
        <p className="mt-1.5 text-xs text-muted-foreground" title={t('models.noPublishedQuotaTitle')}>
          {t('models.noPublishedQuota', { count: unpublishedCount })}
        </p>
      )}

      {collapsible && (
        <button
          onClick={() => setExpanded(e => !e)}
          className="mt-2 flex w-full items-center justify-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
        >
          {expanded ? t('models.showLess') : t('models.showAllModels', { count: orderedRows.length })}
          <ChevronDown className={`size-3.5 transition-transform duration-300 ${expanded ? 'rotate-180' : ''}`} />
        </button>
      )}
    </section>
  )
}
