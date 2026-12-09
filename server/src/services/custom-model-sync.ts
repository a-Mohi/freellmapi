import type { Db } from '../db/types.js';
import type { Scheduler } from '../lib/scheduler.js';
import { classifyModelId, discoverEndpointModels, explicitParamBillion } from './model-discovery.js';
import { registerCustomModels, type CustomModelEntry } from './custom-model-register.js';
import { isCustomModelTombstoned } from './custom-model-tombstone.js';
import { listCustomEndpoints } from './custom-endpoint.js';
import { endpointScopeForBaseUrl } from '../lib/endpoint-scope.js';

// ── Scheduled custom-model sync (#674/#663/#656) ─────────────────────────────
//
// Operators add a custom OpenAI-compatible provider and fetch its model list
// once, but providers change their model availability almost daily. This walks
// every configured custom endpoint on a schedule and registers whatever NEW
// models it now serves, reusing the exact same registration path as the manual
// POST /custom (see custom-model-register.ts) so the two can never drift.
//
// Deliberate bounds:
//  - ADD ONLY. Models that disappear upstream are left alone — an automated
//    pass must never delete a row the operator may have tuned by hand.
//  - One failing endpoint is logged and skipped; the others still sync, so a
//    dead relay cannot hold the whole schedule hostage.
//  - No catalog paywall interplay: these models come from the operator's own
//    endpoint with the operator's own key, not from the published catalog.

/** Default: once a day (#674 asks for daily; #663's 5-minute ask targets the
 *  bundled free catalog, which this pass deliberately never touches). */
const DEFAULT_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Interval in ms from `CUSTOM_MODEL_SYNC_INTERVAL_MS`; 0 disables the pass,
 *  anything unset or malformed falls back to the daily default. */
export function customModelSyncIntervalMs(): number {
  const raw = process.env.CUSTOM_MODEL_SYNC_INTERVAL_MS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_SYNC_INTERVAL_MS;
  const ms = Number(raw);
  return Number.isFinite(ms) && ms >= 0 ? ms : DEFAULT_SYNC_INTERVAL_MS;
}

/** Comma-separated glob patterns of model ids that are known-free (#746).
 *  When set, the sync registers ONLY models matching a pattern — anything else
 *  (presumably paid) is skipped, honoring the repo's free-only policy. When
 *  unset, the sync keeps its legacy behavior of registering everything, so
 *  existing operators are unaffected. */
export function customModelSyncFreePatterns(): string[] {
  const raw = process.env.CUSTOM_MODEL_SYNC_FREE_PATTERNS;
  if (raw === undefined || raw.trim() === '') return [];
  return raw.split(',').map(p => p.trim()).filter(p => p.length > 0);
}

/** Glob match where `*` matches any run of chars (incl. empty). */
function patternMatches(pattern: string, id: string): boolean {
  const escaped = pattern.split('*').map(seg => seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${escaped.join('.*')}$`).test(id);
}

/** Model families this fork's catalogue deliberately excludes everywhere, so
 *  no fetch path (scheduled sync, provider watch, boot pass) resurrects them:
 *  Gemma and robotics models. Extendable at runtime only for the provider
 *  watch via PROVIDER_MODEL_WATCH_EXCLUDE; keep this base list in sync by
 *  importing it there rather than duplicating the regex. */
const CATALOGUE_EXCLUDE_BASE = /\bgemma\b|\brobotics\b|guard|safeguard|nemoguard|content[-\s]?safety|moderation/i;
export function isCatalogueExcludedModelId(id: string): boolean {
  return CATALOGUE_EXCLUDE_BASE.test(id);
}

export interface CustomModelSyncResult {
  endpoints: number;
  /** Models registered for the first time. */
  added: number;
  /** Models already on this endpoint that were skipped. */
  skipped: number;
  /** Models skipped because they matched no free pattern (#746). */
  paidSkipped: number;
  /** Models skipped because the operator deleted them and they must stay deleted (#926). */
  tombstoned: number;
  /** Models skipped because they are discernibly not chat models — embedding,
   *  image, audio, transcription or video ids (#1051). Registering those as
   *  chat models is how they used to 404 forever. */
  nonChatSkipped: number;
  /** Models skipped because they are decision models (advertised output
   *  modality or already registered in media_models for this endpoint). They
   *  belong to the decision registry, never the chat chain. */
  decisionSkipped: number;
  /** Models skipped by this fork's catalogue exclusions (Gemma/robotics, a
   *  known <27B parameter count, or a known <128K context window). */
  excludedSkipped: number;
  failures: Array<{ baseUrl: string; error: string }>;
}

let inFlight: Promise<CustomModelSyncResult> | null = null;

/** Sync every configured custom endpoint once. Exported so tests (and an admin
 *  that wants a manual pass) can run it directly without waiting for the timer.
 *  Concurrent callers share one in-flight pass: a boot run, a manual check and
 *  the daily timer must never scan (and register against) the same endpoints
 *  at the same time. */
export function runCustomModelSync(db: Db): Promise<CustomModelSyncResult> {
  if (inFlight) return inFlight;
  inFlight = runCustomModelSyncOnce(db).finally(() => { inFlight = null; });
  return inFlight;
}

async function runCustomModelSyncOnce(db: Db): Promise<CustomModelSyncResult> {
  const endpoints = listCustomEndpoints(db);
  const result: CustomModelSyncResult = { endpoints: endpoints.length, added: 0, skipped: 0, paidSkipped: 0, tombstoned: 0, nonChatSkipped: 0, decisionSkipped: 0, excludedSkipped: 0, failures: [] };

  for (const endpoint of endpoints) {
    try {
      // A submitted key wins on the manual route; a scheduled pass can only use
      // what the endpoint already has on record. Keyless local servers keep the
      // 'no-key' sentinel, which the provider turns into an anonymous call
      // with no Authorization header (#1331).
      const discovered = await discoverEndpointModels(endpoint.baseUrl, endpoint.apiKey ?? 'no-key');

      const scope = endpointScopeForBaseUrl(endpoint.baseUrl);
      const registeredIds = new Set(
        (db.prepare("SELECT model_id FROM models WHERE platform = 'custom' AND endpoint_scope = ?").all(scope) as { model_id: string }[])
          .map(row => row.model_id),
      );
      // Decision-only ids already registered for THIS endpoint (e.g. AMD Clef on
      // the Radeon gateway). They must never enter the chat chain, even when the
      // upstream /models payload carries no decision hint.
      const decisionIds = new Set(
        (db.prepare("SELECT model_id FROM media_models WHERE platform = 'custom' AND modality = 'decision' AND endpoint_scope = ?").all(scope) as { model_id: string }[])
          .map(row => row.model_id),
      );

      const freePatterns = customModelSyncFreePatterns();
      const fresh: CustomModelEntry[] = [];
      for (const model of discovered) {
        if (registeredIds.has(model.id)) {
          result.skipped += 1;
          continue;
        }
        // #926: the operator deleted this model (or the key that owned it) and
        // expects it to stay gone. The sync's "add only" contract must not turn
        // a deliberate deletion into the next pass's "new model".
        if (isCustomModelTombstoned(db, scope, model.id)) {
          result.tombstoned += 1;
          continue;
        }
        // Free-only policy (#746): when FREE_PATTERNS is configured, a model
        // that matches none of the known-free patterns is presumably paid and
        // is skipped rather than silently registered.
        if (freePatterns.length > 0 && !freePatterns.some(p => patternMatches(p, model.id))) {
          result.paidSkipped += 1;
          continue;
        }
        // Decision models (advertised output modality, or already registered as
        // decisions on this endpoint) answer /systemone or /decide, not chat.
        // Registering them here would put 400-returning rows in the chat chain.
        if (model.decision === true || decisionIds.has(model.id)) {
          result.decisionSkipped += 1;
          continue;
        }
        // #1051: a diffusion/whisper/video/embedding id is not a chat model,
        // and registering it here is how it ends up 404ing in every chain.
        // The sync only ADDS chat models; media and embedding models go
        // through their own explicit registration paths. The id classifier is
        // the fallback when the upstream ships bare ids with no kind metadata.
        if (model.kind !== undefined || classifyModelId(model.id) !== undefined) {
          result.nonChatSkipped += 1;
          continue;
        }
        // This fork's curated-catalogue exclusions, applied identically here and
        // in the provider watch so neither fetch path undoes the cleanup:
        // Gemma/robotics families, a KNOWN parameter count under 27B, or a KNOWN
        // context window under 128K. Unknown size/context is not evidence of
        // smallness (local relays often advertise neither) and still registers.
        const paramB = explicitParamBillion(model.id);
        if (
          isCatalogueExcludedModelId(model.id)
          || (paramB != null && paramB < 27)
          || (model.contextWindow != null && model.contextWindow < 128000)
        ) {
          result.excludedSkipped += 1;
          continue;
        }
        // Bare id plus the metadata discovery actually advertised (context,
        // vision). No display name is invented: it resolves to the id on insert,
        // like the dashboard's bulk "Fetch models" submit.
        fresh.push({ modelId: model.id, displayName: null, contextWindow: model.contextWindow ?? null, supportsVision: model.vision });
      }

      if (fresh.length > 0) {
        const registered = registerCustomModels(db, endpoint.baseUrl, undefined, undefined, endpoint.keyId, fresh);
        result.added += registered.registered.filter(m => m.created).length;
      }
    } catch (err: any) {
      const message = err?.message ?? String(err);
      result.failures.push({ baseUrl: endpoint.baseUrl, error: message });
      console.error(`[custom-model-sync] ${endpoint.baseUrl}: ${message}`);
    }
  }

  return result;
}

/** Register the daily pass on the server's scheduler. Returns null when the
 *  interval is configured to 0 (disabled).
 *
 *  Deliberately NO boot pass here: the provider watch already runs shortly
 *  after boot with this fork's stricter catalogue eligibility (known >=128K
 *  context for priced/unknown custom models, shared exclusions, decision
 *  filtering). Booting this broader upstream sync too would scan every custom
 *  endpoint twice and could register models the watch deliberately skipped.
 *  It remains the daily backstop. */
export function startCustomModelSync(db: Db, scheduler: Scheduler): (() => void) | null {
  const intervalMs = customModelSyncIntervalMs();
  if (intervalMs <= 0) return null;
  return scheduler.every(intervalMs, () => { void runCustomModelSync(db).catch(err => console.error(`[custom-model-sync] ${err?.message ?? err}`)); }, { name: 'custom-model-sync' });
}
