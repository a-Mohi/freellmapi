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

interface WatchedModel {
  platform: string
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

export function DiscoveredModelsPanel() {
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)

  const { data, isLoading } = useQuery<WatchPayload>({
    queryKey: ['provider-watch'],
    queryFn: () => apiFetch('/api/provider-watch'),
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

  const models = data?.models ?? []
  if (isLoading || !data?.enabled) return null

  return (
    <section className="rounded-3xl border bg-card p-5">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Radar className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-sm font-medium">Discovered models</h2>
          <span className="text-xs text-muted-foreground">{models.length}</span>
          <Tooltip text="Models your provider keys serve that are not in this install's catalog yet. Shown only — nothing is added to routing automatically.">
            <span className="text-xs text-muted-foreground cursor-help underline decoration-dotted underline-offset-2">what&apos;s this?</span>
          </Tooltip>
        </div>
        <div className="flex items-center gap-2">
          {models.length > 0 && (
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

      {models.length === 0 ? (
        <p className="mt-2 text-xs text-muted-foreground">
          No unregistered models seen. This pass asks each configured provider&apos;s <code>/models</code> for what it
          serves; it never touches the paid catalog feed or changes routing.
        </p>
      ) : (
        <p className="mt-2 text-xs text-muted-foreground">
          These models show up upstream but aren&apos;t registered here yet. Add one with <strong>Add model</strong> (or
          the provider&apos;s Fetch models) if you want it routable.
        </p>
      )}

      {open && models.length > 0 && (
        <div className="mt-3 overflow-x-auto rounded-xl border">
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
              {models.map(m => (
                <tr key={`${m.platform}:${m.endpointScope}:${m.modelId}`} className="border-t">
                  <td className="px-3 py-2 whitespace-nowrap">{m.platform}</td>
                  <td className="px-3 py-2 font-mono">
                    {m.modelId}
                    {m.vision && <span className="ml-1.5 rounded bg-muted px-1 py-0.5 text-[10px]">vision</span>}
                  </td>
                  <td className="px-3 py-2 tabular-nums whitespace-nowrap">
                    {m.contextWindow ? `${Math.round(m.contextWindow / 1000)}K` : '—'}
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap">
                    {m.isFree ? <span className="text-green-600 dark:text-green-400">free</span> : (m.priceNote ?? '—')}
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
