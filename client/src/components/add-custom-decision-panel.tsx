import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, Radar, RefreshCw } from 'lucide-react'
import { apiFetch } from '@/lib/api'
import { toast } from '@/lib/toast'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

// ── Add / discover custom decision models (#custom fork feature) ────────────
//
// Providers like AMD's Radeon gateway serve decision models (Clef) on the same
// OpenAI-compatible base URL as chat, but the catalog only carries the built-in
// decision platforms — so those models never appear here. This panel asks the
// endpoint's own /models, probes each candidate against System One and /decide,
// and registers whichever ones the operator picks, with the format the probe
// confirmed. Wiring a provider like AMD becomes two fields and a click.

interface DiscoveredDecision {
  modelId: string
  displayName: string
  format: 'systemone' | 'decide' | null
  contextWindow: number | null
  vision: boolean
  responds: boolean
  error: string | null
}

interface DiscoveryResult {
  baseUrl: string
  candidates: DiscoveredDecision[]
}

export function AddCustomDecisionPanel() {
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [baseUrl, setBaseUrl] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [result, setResult] = useState<DiscoveryResult | null>(null)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [formatOverride, setFormatOverride] = useState<Record<string, 'systemone' | 'decide'>>({})

  const discover = useMutation({
    mutationFn: () =>
      apiFetch<DiscoveryResult>('/api/decisions/discover', {
        method: 'POST',
        body: JSON.stringify({ baseUrl: baseUrl.trim(), apiKey: apiKey.trim() }),
      }),
    onSuccess: r => {
      setResult(r)
      // Pre-select everything the probe confirmed.
      setPicked(new Set(r.candidates.filter(c => c.responds).map(c => c.modelId)))
    },
    onError: err => toast.error(err instanceof Error ? err.message : 'Discovery failed'),
  })

  const register = useMutation({
    mutationFn: async () => {
      const chosen = (result?.candidates ?? []).filter(c => picked.has(c.modelId))
      let ok = 0
      for (const c of chosen) {
        const format = formatOverride[c.modelId] ?? c.format ?? 'systemone'
        await apiFetch('/api/media/custom', {
          method: 'POST',
          body: JSON.stringify({
            baseUrl: baseUrl.trim(),
            model: c.modelId,
            displayName: c.displayName,
            modality: 'decision',
            decisionFormat: format,
            apiKey: apiKey.trim(),
          }),
        })
        ok += 1
      }
      return ok
    },
    onSuccess: n => {
      toast.success(`Registered ${n} decision model(s)`)
      void queryClient.invalidateQueries({ queryKey: ['decision-models'] })
      setResult(null)
      setPicked(new Set())
      setFormatOverride({})
      setBaseUrl('')
      setApiKey('')
    },
    onError: err => toast.error(err instanceof Error ? err.message : 'Registration failed'),
  })

  const toggle = (id: string) => setPicked(prev => {
    const next = new Set(prev)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })

  const ordered = result
    ? [...result.candidates].sort((a, b) => Number(b.responds) - Number(a.responds) || a.modelId.localeCompare(b.modelId))
    : []

  return (
    <section className="rounded-3xl border bg-card p-5">
      <button
        type="button"
        className="flex w-full items-center justify-between gap-3 text-left"
        onClick={() => setOpen(o => !o)}
      >
        <div className="flex items-center gap-2">
          <Radar className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-sm font-medium">Add a custom decision endpoint</h2>
        </div>
        <ChevronDown className={`h-4 w-4 text-muted-foreground transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && (
        <div className="mt-4 space-y-4">
          <p className="text-xs text-muted-foreground">
            Point this at any OpenAI-compatible endpoint that serves decision models (for example AMD&apos;s Radeon
            gateway, which serves <code>Clef</code>). It lists the endpoint&apos;s models, tests which ones answer as
            decisions, and registers the ones you pick.
          </p>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label className="text-xs" htmlFor="cd-base">Base URL</Label>
              <Input
                id="cd-base"
                value={baseUrl}
                onChange={e => setBaseUrl(e.target.value)}
                placeholder="https://developer.amd.com.cn/radeon/api/v1"
              />
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs" htmlFor="cd-key">API key</Label>
              <Input
                id="cd-key"
                type="password"
                value={apiKey}
                onChange={e => setApiKey(e.target.value)}
                placeholder="rc-..."
              />
            </div>
          </div>

          <div className="flex items-center gap-2">
            <Button
              size="sm"
              onClick={() => discover.mutate()}
              disabled={discover.isPending || !baseUrl.trim() || !apiKey.trim()}
            >
              <RefreshCw className={`h-3.5 w-3.5 mr-1.5 ${discover.isPending ? 'animate-spin' : ''}`} />
              {discover.isPending ? 'Probing…' : 'Discover'}
            </Button>
            {result && (
              <Button
                size="sm"
                variant="default"
                onClick={() => register.mutate()}
                disabled={register.isPending || picked.size === 0}
              >
                {register.isPending ? 'Registering…' : `Register ${picked.size}`}
              </Button>
            )}
          </div>

          {result && (
            <div className="overflow-x-auto rounded-xl border">
              <table className="w-full text-xs">
                <thead className="bg-muted/40 text-left text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 font-medium w-8"></th>
                    <th className="px-3 py-2 font-medium">Model</th>
                    <th className="px-3 py-2 font-medium">Responds</th>
                    <th className="px-3 py-2 font-medium">Format</th>
                  </tr>
                </thead>
                <tbody>
                  {ordered.map(c => (
                    <tr key={c.modelId} className="border-t">
                      <td className="px-3 py-2">
                        <input
                          type="checkbox"
                          checked={picked.has(c.modelId)}
                          onChange={() => toggle(c.modelId)}
                          aria-label={c.modelId}
                        />
                      </td>
                      <td className="px-3 py-2 font-mono">
                        {c.modelId}
                        {c.vision && <span className="ml-1.5 rounded bg-muted px-1 py-0.5 text-[10px]">vision</span>}
                      </td>
                      <td className="px-3 py-2">
                        {c.responds ? (
                          <span className="text-green-600 dark:text-green-400">yes</span>
                        ) : (
                          <span className="text-muted-foreground" title={c.error ?? undefined}>no</span>
                        )}
                      </td>
                      <td className="px-3 py-2">
                        <Select
                          value={formatOverride[c.modelId] ?? c.format ?? 'systemone'}
                          onValueChange={v => setFormatOverride(prev => ({ ...prev, [c.modelId]: v as 'systemone' | 'decide' }))}
                        >
                          <SelectTrigger className="h-7 w-[130px] text-xs"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="systemone">System One</SelectItem>
                            <SelectItem value="decide">/decide</SelectItem>
                          </SelectContent>
                        </Select>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
