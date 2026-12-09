import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, ChevronDown, Clock3, Eraser, Gauge, RefreshCcw } from 'lucide-react'
import { useI18n } from '@/i18n'
import { apiFetch } from '@/lib/api'
import { cn } from '@/lib/utils'

// Collapse state persists so a returning user keeps their last choice; a fresh
// install (no stored value) defaults to collapsed to keep the routing page calm.
const COLLAPSED_KEY = 'freellmapi.penaltyInspector.collapsed'

function readCollapsed(): boolean {
  try {
    const stored = localStorage.getItem(COLLAPSED_KEY)
    return stored === null ? true : stored === '1'
  } catch {
    return true
  }
}

type InspectorReason = 'penalty' | 'cooldown' | 'recent_errors'

interface PenaltyInspectorRow {
  modelDbId: number | null
  platform: string
  modelId: string
  displayName: string
  enabled: boolean
  fallbackEnabled: boolean
  priority: number | null
  penalty: {
    hits: number
    value: number
    rateLimitFactor: number
  }
  cooldowns: Array<{
    keyId: number
    keyLabel: string | null
    keyStatus: string | null
    expiresAtMs: number
    expiresInMs: number
  }>
  recentErrors: Array<{
    id: number
    keyId: number | null
    keyLabel: string | null
    error: string
    latencyMs: number
    createdAt: string
  }>
  recentErrorCount: number
  reasons: InspectorReason[]
}

interface PenaltyInspectorData {
  generatedAtMs: number
  lookbackMinutes: number
  rows: PenaltyInspectorRow[]
}

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.ceil(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.ceil(minutes / 60)
  return `${hours}h`
}

function formatTime(value: string): string {
  const date = new Date(`${value.replace(' ', 'T')}Z`)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

function penaltyClass(value: number): string {
  if (value >= 8) return 'bg-red-600/15 text-red-700 dark:text-red-400'
  if (value >= 5) return 'bg-orange-600/15 text-orange-700 dark:text-orange-400'
  if (value >= 3) return 'bg-amber-600/15 text-amber-700 dark:text-amber-400'
  if (value > 0) return 'bg-emerald-600/15 text-emerald-700 dark:text-emerald-400'
  return 'bg-muted text-muted-foreground'
}

export function PenaltyInspector() {
  const { t } = useI18n()
  const [collapsed, setCollapsed] = useState<boolean>(readCollapsed)
  const { data } = useQuery<PenaltyInspectorData>({
    queryKey: ['fallback', 'penalty-inspector'],
    queryFn: () => apiFetch('/api/fallback/penalty-inspector'),
    refetchInterval: 5_000,
  })
  const queryClient = useQueryClient()

  // #878: an escalated cooldown can bench a key for up to 24h off one bad
  // window; once the operator has fixed the cause (proxy, region, quota) the
  // only way back was waiting — offer a manual lift on the spot.
  const resetCooldown = useMutation({
    mutationFn: (keyId: number) =>
      apiFetch(`/api/keys/${keyId}/cooldowns`, { method: 'DELETE' }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['fallback', 'penalty-inspector'] })
      queryClient.invalidateQueries({ queryKey: ['keys'] })
    },
  })

  // #952: one bad window can walk a whole pool onto day-long benches; the
  // per-key reset above then means clicking through every key. Lift every
  // cooldown, penalty and failure streak in one go. Pressure rebuilds from the
  // next live results, so a premature clear costs one more round of failures.
  const clearAll = useMutation({
    mutationFn: () => apiFetch('/api/fallback/penalty-inspector', { method: 'DELETE' }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['fallback'] })
      queryClient.invalidateQueries({ queryKey: ['keys'] })
    },
  })

  const rows = data?.rows ?? []
  if (rows.length === 0) return null

  function toggle() {
    setCollapsed(prev => {
      const next = !prev
      try { localStorage.setItem(COLLAPSED_KEY, next ? '1' : '0') } catch { /* ignore */ }
      return next
    })
  }

  return (
    <section className="rounded-3xl border bg-card">
      <button
        type="button"
        onClick={toggle}
        aria-expanded={!collapsed}
        aria-label={collapsed ? t('common.show') : t('common.hide')}
        className={`flex w-full items-center justify-between gap-2 px-4 py-3 text-left ${collapsed ? '' : 'border-b'}`}
      >
        <div className="flex min-w-0 items-center gap-2">
          <AlertTriangle className="size-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <div className="min-w-0">
            <h2 className="text-sm font-medium">{t('penaltyInspector.title')}</h2>
            <p className="text-xs text-muted-foreground">
              {t('penaltyInspector.subtitle', { minutes: data?.lookbackMinutes ?? 30 })}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span className="rounded-[4px] bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground tabular-nums">
            {t('penaltyInspector.rowCount', { count: rows.length })}
          </span>
          <ChevronDown className={`size-4 text-muted-foreground transition-transform ${collapsed ? '-rotate-90' : ''}`} />
        </div>
      </button>

      <div className={cn('grid transition-[grid-template-rows] duration-300 ease-out motion-reduce:transition-none', collapsed ? 'grid-rows-[0fr]' : 'grid-rows-[1fr]')} inert={collapsed}>
        <div className="min-h-0 overflow-hidden">
          <div className="divide-y">
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2">
          <p className="text-xs text-muted-foreground">{t('penaltyInspector.clearAllHint')}</p>
          <button
            type="button"
            onClick={() => clearAll.mutate()}
            disabled={clearAll.isPending}
            className="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs hover:bg-muted disabled:opacity-50"
          >
            <Eraser className="size-3.5" />
            {t('penaltyInspector.clearAll')}
          </button>
        </div>
        {rows.map(row => (
          <div key={`${row.platform}:${row.modelId}:${row.modelDbId ?? 'missing'}`} className="space-y-1.5 px-4 py-2.5">
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-sm font-medium" title={row.displayName}>{row.displayName}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">{row.platform}</span>
                  {!row.fallbackEnabled && (
                    <span className="shrink-0 rounded-[4px] bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                      {t('penaltyInspector.offChain')}
                    </span>
                  )}
                </div>
                <code className="mt-0.5 block truncate font-mono text-[11px] text-muted-foreground" title={row.modelId}>{row.modelId}</code>
              </div>
              <div className="flex shrink-0 flex-col items-end gap-0.5 text-xs">
                <span className="inline-flex items-center gap-1.5">
                  <Gauge className="size-3.5 text-muted-foreground" />
                  <span className={`rounded-[4px] px-2 py-0.5 tabular-nums ${penaltyClass(row.penalty.value)}`}>
                    {t('penaltyInspector.penaltyValue', { value: row.penalty.value })}
                  </span>
                </span>
                {row.penalty.value > 0 && (
                  <span className="text-[11px] text-muted-foreground tabular-nums">
                    {t('penaltyInspector.factor', { factor: row.penalty.rateLimitFactor.toFixed(2) })}
                  </span>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1 text-xs">
              <Clock3 className="size-3.5 shrink-0 text-muted-foreground" />
              {row.cooldowns.length === 0 ? (
                <span className="text-muted-foreground">{t('penaltyInspector.noCooldown')}</span>
              ) : row.cooldowns.map(cooldown => (
                <span key={`${cooldown.keyId}:${cooldown.expiresAtMs}`} className="inline-flex items-center gap-1 rounded-[4px] bg-sky-600/15 px-2 py-0.5 text-sky-700 dark:text-sky-400">
                  {t('penaltyInspector.cooldownChip', {
                    key: cooldown.keyLabel || `#${cooldown.keyId}`,
                    time: formatDuration(cooldown.expiresInMs),
                  })}
                  <button
                    type="button"
                    onClick={() => resetCooldown.mutate(cooldown.keyId)}
                    disabled={resetCooldown.isPending}
                    aria-label={t('penaltyInspector.resetCooldown')}
                    title={t('penaltyInspector.resetCooldown')}
                    className="rounded-[4px] p-0.5 transition-colors hover:bg-sky-700/20 disabled:opacity-50"
                  >
                    <RefreshCcw className="size-3" />
                  </button>
                </span>
              ))}
              {row.reasons.map(reason => (
                <span key={reason} className="rounded-[4px] bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  {t(`penaltyInspector.reasons.${reason}`)}
                </span>
              ))}
            </div>

            <div className="min-w-0 text-xs">
              {row.recentErrors.length === 0 ? (
                <span className="text-muted-foreground">{t('penaltyInspector.noRecentErrors')}</span>
              ) : (
                <>
                  <span className="text-muted-foreground">
                    {t('penaltyInspector.errorsHeading', { count: row.recentErrorCount })}
                  </span>
                <div className="mt-0.5 space-y-0.5">
                  {row.recentErrors.map(error => (
                    <div key={error.id} className="flex min-w-0 gap-2" title={error.error}>
                      <span className="shrink-0 text-muted-foreground tabular-nums">{formatTime(error.createdAt)}</span>
                      <span className="shrink-0 text-muted-foreground">{error.keyLabel || (error.keyId ? `#${error.keyId}` : t('penaltyInspector.noKey'))}</span>
                      <span className="min-w-0 truncate">{error.error}</span>
                    </div>
                  ))}
                </div>
                </>
              )}
            </div>
          </div>
        ))}
          </div>
        </div>
      </div>
    </section>
  )
}
