import { discoverEndpointModels, type DiscoveredModel } from './model-discovery.js';
import { customDecisionFormatOf, type CustomDecisionFormat } from './decision.js';
import { proxyFetch } from '../lib/proxy.js';

// ── Discover decision models on a custom OpenAI-compatible endpoint ──────────
//
// Providers like AMD's Radeon gateway expose decision models (Clef) alongside
// their chat models on the same base URL. The catalog only carries the handful
// of built-in decision platforms, so a custom endpoint's decision models never
// appear on the Decision page and the operator has to know the model id and the
// wire format by hand.
//
// This asks the endpoint's own /models, then probes each candidate id against
// the two decision wire formats (System One, /decide). Whatever answers a valid
// decision in a given format is reported back with that format, so the
// dashboard can register it in one click. Nothing is written here: discovery is
// read-only, and the endpoint is the only thing contacted (with the operator's
// own key).

const PROBE_TIMEOUT_MS = 20_000;

/** The one question every probe asks: a yes/no a decision model can answer
 *  without any model-specific tuning. */
const DISCOVERY_PROBE = {
  state: 'The sky is blue.',
  questions: { probe: { type: 'noul' as const, instructions: 'Is this sentence about the sky?' } },
};

export interface DiscoveredDecisionModel {
  modelId: string;
  displayName: string;
  /** The wire format the probe answered in, or null when nothing parsed. */
  format: CustomDecisionFormat | null;
  contextWindow: number | null;
  vision: boolean;
  /** Live probe verdict: false when every format failed (still listed, so the
   *  operator can register a model the probe could not confirm). */
  responds: boolean;
  /** The provider's response text when it failed, trimmed for a tooltip. */
  error: string | null;
}

export interface DecisionDiscoveryResult {
  baseUrl: string;
  candidates: DiscoveredDecisionModel[];
}

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

async function postJson(url: string, apiKey: string, body: unknown, platform: string): Promise<{ ok: boolean; status: number; json: unknown; text: string }> {
  const res = await proxyFetch(
    url,
    {
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    },
    platform,
    'decision',
    PROBE_TIMEOUT_MS,
  );
  const text = await res.text().catch(() => '');
  let json: unknown = null;
  try { json = JSON.parse(text); } catch { /* leave null */ }
  return { ok: res.ok, status: res.status, json, text };
}

function isSystemOneAnswer(json: unknown): boolean {
  const j = json as { answers?: Record<string, { type?: unknown; noul?: unknown; choice?: unknown; score?: unknown }> } | null;
  const answer = j?.answers?.probe;
  return !!answer && answer.type === 'noul' && typeof answer.noul === 'number';
}

function isDecideAnswer(json: unknown): boolean {
  const j = json as { decision?: unknown } | null;
  return !!j && typeof j.decision === 'string' && j.decision.length > 0;
}

/** Probe one model id against one format; returns true when it answered in it. */
async function probeFormat(baseUrl: string, apiKey: string, modelId: string, format: CustomDecisionFormat): Promise<{ ok: boolean; error: string | null }> {
  const path = format === 'systemone' ? '/systemone' : '/decide';
  try {
    const res = await postJson(`${baseUrl}${path}`, apiKey, { model: modelId, ...DISCOVERY_PROBE }, 'custom');
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}: ${res.text.slice(0, 160)}` };
    const parsed = format === 'systemone' ? isSystemOneAnswer(res.json) : isDecideAnswer(res.json);
    return { ok: parsed, error: parsed ? null : `not a ${path} decision: ${res.text.slice(0, 120)}` };
  } catch (err: any) {
    return { ok: false, error: err?.message ?? String(err) };
  }
}

/**
 * List decision models an endpoint serves. Candidates are every model id in the
 * endpoint's /models; each is probed in System One first (the modern, one-call
 * format), then /decide. A model that answers neither is still returned with
 * `responds: false` and its last error, so it shows up for the operator to judge
 * rather than silently vanishing. Media/embedding ids are skipped.
 */
export async function discoverDecisionModels(baseUrlRaw: string, apiKey: string): Promise<DecisionDiscoveryResult> {
  const baseUrl = normalizeBaseUrl(baseUrlRaw);
  const models: DiscoveredModel[] = await discoverEndpointModels(baseUrl, apiKey);

  const candidates: DiscoveredDecisionModel[] = [];
  for (const model of models) {
    // An embedding / image / audio id is never a decision model.
    if (model.kind !== undefined) continue;

    let format: CustomDecisionFormat | null = null;
    let error: string | null = null;
    for (const candidate of ['systemone', 'decide'] as const) {
      const verdict = await probeFormat(baseUrl, apiKey, model.id, candidate);
      if (verdict.ok) { format = candidate; error = null; break; }
      error = verdict.error;
    }

    candidates.push({
      modelId: model.id,
      displayName: model.ownedBy ? `${model.id} (${model.ownedBy})` : model.id,
      format,
      contextWindow: model.contextWindow ?? null,
      vision: model.vision ?? false,
      responds: format !== null,
      error,
    });
  }

  return { baseUrl, candidates };
}

/** Re-exported so the route can echo the stored format back consistently. */
export { customDecisionFormatOf };
