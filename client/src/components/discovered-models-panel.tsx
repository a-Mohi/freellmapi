import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { Radar, RefreshCw, Eye } from 'lucide-react'
import { apiFetch } from '@/lib/api'
import { toast } from '@/lib/toast'
import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/tooltip'

// ── Discovered models panel (#custom fork feature) ──────────────────────────
//
// Notify-only list of models the configured providers' /models endpoints serve
// that this install's catalog has not registered. Nothing here changes routing:
// it is a heads-up, and adding a model stays the operator's explicit choice
// (Add model, or the provider's own Fetch models flow).
//
// The list is dominated by paid entries: most provider /models endpoints are
// pass-through catalogues of commercial models. The panel therefore defaults to
// FREE-ONLY — models the upstream itself marks free (OpenRouter-style zero
// pricing or a literal "free" note). "Show unknown" also lists models with no
// price advertised, which Zhipu, apinex and a few others serve; those cannot be
// confirmed free OR paid, so they stay opt-in.

type PriceFilter = 'free' | 'free-or-unknown'

interface WatchedModel {
  platform: string
  // Human provider name from the server (key label/endpoint host for custom
  // endpoints, platform id for built-ins). Optional for older APIs.
  providerLabel?: string
  modelId: string
  endpointScope: string
  contextWindow: number | null
  vision: boolean
  priceNote: string | null
  isFree: boolean | null
  firstSeenAt: number
  lastSeenAt: number
}

interface WatchPayload {
  enabled: boolean
  intervalMs: number
  models: WatchedModel[]
}

function relative(ts: number): string {
  const secs = Math.max(0, Math.round((Date.now() - ts) / 1000))
  if (secs < 60) return 'just now'
  const mins = Math.round(secs / 60)
  if (mins < 60) return `${mins}m ago`
  const hours = Math.round(mins / 60)
  if (hours < 48) return `${hours}h ago`
  return `${Math.round(hours / 24)}d ago`
}

function matchesFilter(m: WatchedModel, filter: PriceFilter): boolean {
  if (m.isFree === true) return true
  return filter === 'free-or-unknown' && m.isFree === null
}

export function DiscoveredModelsPanel() {
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [filter, setFilter] = useState<PriceFilter>('free-or-unknown')
  const [platformSel, setPlatformSel] = useState('')

  const { data, isLoading } = useQuery<WatchPayload>({
    queryKey: ['provider-watch'],
    // Fetch the full set (paid included) so the Free / +unknown tab counts are
    // accurate; the panel filters for display.
    queryFn: () => apiFetch('/api/provider-watch?price=all'),
    refetchInterval: 5 * 60 * 1000,
  })

  const check = useMutation({
    mutationFn: () => apiFetch<{ models: WatchedModel[] }>('/api/provider-watch/check', { method: 'POST' }),
    onSuccess: res => {
      queryClient.setQueryData(['provider-watch'], (prev: WatchPayload | undefined) =>
        prev ? { ...prev, models: res.models } : prev,
      )
      void queryClient.invalidateQueries({ queryKey: ['provider-watch'] })
      toast.success(`Checked providers — ${res.models.length} unregistered model(s) seen`)
    },
    onError: err => toast.error(err instanceof Error ? err.message : 'Check failed'),
  })

  const all = data?.models ?? []
  const labelOf = (m: WatchedModel) => m.providerLabel ?? m.platform
  const shown = all.filter(m => matchesFilter(m, filter) && (platformSel === '' || labelOf(m) === platformSel))
  const freeCount = all.filter(m => m.isFree === true).length
  const unknownCount = all.filter(m => m.isFree === null).length
  const platforms = [...new Set(all.map(labelOf))].sort((a, b) => a.localeCompare(b))

  if (isLoading || !data?.enabled) return null

  return (
    <section className="rounded-3xl border bg-card p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Radar className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-sm font-medium">Discovered models</h2>
          <span className="text-xs text-muted-foreground">{shown.length}</span>
          <Tooltip text="Models your provider keys serve that are not in this install's catalog yet. Shown only — nothing is added to routing automatically. Defaults to models the provider marks free; most upstream /models lists are commercial catalogues.">
            <span className="text-xs text-muted-foreground cursor-help underline decoration-dotted underline-offset-2">what's this?</span>
          </Tooltip>
        </div>
        <div className="flex items-center gap-2">
          {platforms.length > 1 && (
            <select
              value={platformSel}
              onChange={e => setPlatformSel(e.target.value)}
              aria-label="Provider"
              className="rounded-lg border bg-card px-2 py-1 text-xs text-foreground"
            >
              <option value="">All providers</option>
              {platforms.map(p => (
                <option key={p} value={p}>{p}</option>
              ))}
            </select>
          )}
          {/* Since confirmed-free models auto-add + enable, the useful view is
              now the UNPRICED/unknown ones: they cannot be auto-added (their cost
              is unknown), so they need a human look. Free is secondary and
              usually 0 because it is added automatically. */}
          <div className="inline-flex items-center gap-1 rounded-lg border p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setFilter('free-or-unknown')}
              title="Models with no advertised price — cannot be auto-added, so they need a manual decision"
              className={`px-2 py-1 rounded-md transition-colors ${filter === 'free-or-unknown' ? 'bg-foreground text-background font-medium' : 'text-muted-foreground hover:text-foreground'}`}
            >
              Needs review {unknownCount}
            </button>
            <button
              type="button"
              onClick={() => setFilter('free')}
              title="Provider-marked free models not yet registered (they are usually auto-added already)"
              className={`px-2 py-1 rounded-md transition-colors ${filter === 'free' ? 'bg-foreground text-background font-medium' : 'text-muted-foreground hover:text-foreground'}`}
            >
              Free {freeCount}
            </button>
          </div>
          {shown.length > 0 && (
            <Button variant="ghost" size="sm" onClick={() => setOpen(o => !o)}>
              <Eye className="h-3.5 w-3.5 mr-1.5" />
              {open ? 'Hide' : 'View'}
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={() => check.mutate()} disabled={check.isPending}>
            <RefreshCw className={`h-3.5 w-3.5 mr-1.5 ${check.isPending ? 'animate-spin' : ''}`} />
            Check now
          </Button>
        </div>
      </div>

      {shown.length === 0 ? (
        <p className="mt-2 text-xs text-muted-foreground">
          {filter === 'free'
            ? 'No pending free models. Provider-marked free models are auto-added and enabled here, so this is usually empty. '
            : 'Nothing unpriced to review right now. '}
          this pass asks each configured provider&apos;s <code>/models</code> for what it serves — it never touches the
          paid catalog feed.
        </p>
      ) : (
        <p className="mt-2 text-xs text-muted-foreground">
          {filter === 'free'
            ? 'Free models the provider marks that are not registered yet. Add one with Add model (or the provider’s Fetch models).'
            : 'Unpriced models cannot be auto-added (their cost is unknown). Review and add the ones you trust with Add model.'}
        </p>
      )}

      {open && shown.length > 0 && (
        <div className="mt-3 overflow-x-auto rounded-xl border scroll-thin">
          <table className="w-full text-xs">
            <thead className="bg-muted/40 text-left text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">Provider</th>
                <th className="px-3 py-2 font-medium">Model</th>
                <th className="px-3 py-2 font-medium">Context</th>
                <th className="px-3 py-2 font-medium">Price</th>
                <th className="px-3 py-2 font-medium">First seen</th>
              </tr>
            </thead>
            <tbody>
              {shown.map(m => (
                <tr key={`${m.platform}:${m.endpointScope}:${m.modelId}`} className="border-t">
                  <td className="px-3 py-2 whitespace-nowrap" title={m.platform === 'custom' ? m.endpointScope : undefined}>{labelOf(m)}</td>
                  <td className="px-3 py-2 font-mono">
                    {m.modelId}
                    {m.vision && <span className="ml-1.5 rounded bg-muted px-1 py-0.5 text-[10px]">vision</span>}
                  </td>
                  <td className="px-3 py-2 tabular-nums whitespace-nowrap">
                    {m.contextWindow ? `${Math.round(m.contextWindow / 1000)}K` : '—'}
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap">
                    {m.isFree ? (
                      <span className="text-green-600 dark:text-green-400">free</span>
                    ) : m.priceNote ? (
                      m.priceNote
                    ) : (
                      <span className="text-muted-foreground">unknown</span>
                    )}
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap text-muted-foreground">{relative(m.firstSeenAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}
