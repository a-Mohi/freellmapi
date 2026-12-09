import type { Db } from '../db/types.js';
import type { Scheduler } from '../lib/scheduler.js';
import { getProvider } from '../providers/index.js';
import { OpenAICompatProvider } from '../providers/openai-compat.js';
import { decrypt } from '../lib/crypto.js';
import { decryptProxyUrl } from '../lib/key-proxy.js';
import { withKeyProxy } from '../lib/proxy.js';
import { discoverProviderModels, classifyModelId, type DiscoveredModel } from './model-discovery.js';
import { endpointScopeForBaseUrl } from '../lib/endpoint-scope.js';
import { registerDiscoveredModels } from './builtin-model-discovery.js';
import { registerCustomModels } from './custom-model-register.js';

// ── Provider model watch: notify-only discovery (#custom fork feature) ───────
//
// Operators want to know when a provider they already have a key for starts
// serving a model the local catalog does not carry yet — without the router
// silently registering it. That is exactly what this pass does, and ONLY that:
//
//  - It asks each ENABLED, credentialed provider's own /models with the
//    operator's own key (the same call health checks and custom-endpoint
//    discovery already make). It never reads, waits on, or bypasses the signed
//    catalog or its Premium live feed.
//  - It NEVER writes to `models`, `fallback_config` or any routing table. The
//    only row it touches is a `provider_model_watch` observation, so a request
//    can never be routed to a model this pass merely saw.
//  - "New" means: present in the provider's /models response, absent from the
//    local `models` table for that (platform, endpoint_scope). Once the catalog
//    (or a manual add) registers the model, the next pass naturally drops it
//    from the list.
//  - One failing platform is logged and skipped; the others still run.
//
// Registration stays a deliberate operator action: the dashboard (or the
// existing Fetch models / Add custom model flows) is where a seen model becomes
// a routable one.

/** Default: every 6 hours — often enough to notice a launch the same day,
 *  gentle enough not to hammer free-tier /models endpoints. */
const DEFAULT_WATCH_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** `PROVIDER_MODEL_WATCH`: 'on' (default) runs the pass; 'off'/'0'/'false'
 *  disables it. Anything else keeps the default. */
export function providerModelWatchEnabled(): boolean {
  const raw = process.env.PROVIDER_MODEL_WATCH?.trim().toLowerCase();
  if (raw === 'off' || raw === '0' || raw === 'false' || raw === 'disabled') return false;
  return true;
}

/** Interval in ms from `PROVIDER_MODEL_WATCH_INTERVAL_MS`; 0 or a negative
 *  value disables the scheduled pass, malformed input falls back to default. */
export function providerModelWatchIntervalMs(): number {
  const raw = process.env.PROVIDER_MODEL_WATCH_INTERVAL_MS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_WATCH_INTERVAL_MS;
  const ms = Number(raw);
  return Number.isFinite(ms) && ms >= 0 ? ms : DEFAULT_WATCH_INTERVAL_MS;
}

/** A row in the one table this pass writes. */
interface WatchRow {
  id: number;
  platform: string;
  model_id: string;
  endpoint_scope: string;
  context_window: number | null;
  vision: number;
  price_note: string | null;
  is_free: number | null;
  /** First time the pass saw it not-yet-registered. */
  first_seen_at: number;
  last_seen_at: number;
  /** NULL while unseen; set when a later pass stops reporting it. */
  gone_at: number | null;
}

export interface WatchObservation {
  platform: string;
  modelId: string;
  endpointScope: string;
  contextWindow: number | null;
  vision: boolean;
  priceNote: string | null;
  isFree: boolean | null;
  firstSeenAt: number;
  lastSeenAt: number;
}

/** `PROVIDER_MODEL_WATCH_AUTOADD`: 'on' (default) registers confirmed-free
 *  models; 'off'/'0'/'false' keeps the panel notify-only. */
export function autoAddEnabled(): boolean {
  const raw = process.env.PROVIDER_MODEL_WATCH_AUTOADD?.trim().toLowerCase();
  return !(raw === 'off' || raw === '0' || raw === 'false' || raw === 'disabled');
}

/** Models the auto-add must NEVER register, regardless of the provider marking
 *  them free. These are families the operator removed from the catalogue on
 *  purpose (Gemma, robotics, tiny toys) — re-adding them every pass silently
 *  undid that cleanup. Extend via PROVIDER_MODEL_WATCH_EXCLUDE (comma-separated
 *  regex fragments) in addition to this base list. */
const AUTO_ADD_EXCLUDE_BASE = /\bgemma\b|\brobotics\b/i;
export function autoAddExcluded(id: string): boolean {
  if (AUTO_ADD_EXCLUDE_BASE.test(id)) return true;
  const extra = process.env.PROVIDER_MODEL_WATCH_EXCLUDE?.trim();
  if (extra) {
    for (const frag of extra.split(',').map(s => s.trim()).filter(Boolean)) {
      try { if (new RegExp(frag, 'i').test(id)) return true; } catch { /* ignore bad regex */ }
    }
  }
  return false;
}

export interface WatchPassResult {
  platforms: number;
  /** Models reported by /models that are NOT registered locally. */
  unseen: number;
  /** Of those, how many were first seen by this pass. */
  new: number;
  /** Models that had stopped appearing and were marked gone by this pass. */
  cleared: number;
  /** New confirmed-free models registered + enabled on the chain. */
  added: number;
  failures: Array<{ platform: string; error: string }>;
}

interface KeyRow {
  id: number;
  platform: string;
  base_url: string | null;
  encrypted_key: string;
  iv: string;
  auth_tag: string;
  proxy_encrypted?: string | null;
  proxy_iv?: string | null;
  proxy_auth_tag?: string | null;
}

/** Ensure the observation table exists. Kept beside the pass (rather than a
 *  numbered migration) so the feature is a self-contained drop-in: the table is
 *  pure observation, has no foreign keys, and nothing else reads it. */
function ensureWatchTable(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS provider_model_watch (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      platform      TEXT    NOT NULL,
      model_id      TEXT    NOT NULL,
      endpoint_scope TEXT   NOT NULL DEFAULT '',
      context_window INTEGER,
      vision        INTEGER NOT NULL DEFAULT 0,
      price_note    TEXT,
      is_free       INTEGER,
      first_seen_at INTEGER NOT NULL,
      last_seen_at  INTEGER NOT NULL,
      gone_at       INTEGER,
      UNIQUE (platform, model_id, endpoint_scope)
    );
    CREATE INDEX IF NOT EXISTS idx_provider_model_watch_seen
      ON provider_model_watch (gone_at, last_seen_at);
  `);
}

/** Every enabled provider key that points at an endpoint we can ask /models:
 *  any OpenAI-compatible built-in with a key, plus every enabled custom
 *  endpoint. Keys with status 'invalid' are skipped (a known-bad credential
 *  only burns a timeout), everything else is tried. */
function keyedProviders(db: Db): KeyRow[] {
  return db.prepare(`
    SELECT id, platform, base_url, encrypted_key, iv, auth_tag,
           proxy_encrypted, proxy_iv, proxy_auth_tag
      FROM api_keys
     WHERE enabled = 1 AND status != 'invalid'
     ORDER BY platform, id
  `).all() as KeyRow[];
}

/** Ask one platform's /models through its registered adapter, with the
 *  operator's own key and that key's proxy. Mirrors discoverBuiltinModels but
 *  is independent of the catalog-managed / allowlist rules: the watch is a
 *  notification, not a registration, so it may look at any platform. */
async function fetchProviderModels(platform: string, key: KeyRow): Promise<DiscoveredModel[] | null> {
  // Custom endpoints carry their own base_url, so build an ad-hoc adapter the
  // same way discoverEndpointModels does.
  if (platform === 'custom') {
    if (!key.base_url) return null;
    const apiKey = decrypt(key.encrypted_key, key.iv, key.auth_tag);
    const provider = new OpenAICompatProvider({
      platform: 'custom',
      name: 'Custom (OpenAI-compatible)',
      baseUrl: key.base_url,
      timeoutMs: 30_000,
    });
    return withKeyProxy(decryptProxyUrl(key), () => discoverProviderModels(provider, apiKey, key.base_url!));
  }

  const provider = getProvider(platform as Parameters<typeof getProvider>[0]);
  if (!(provider instanceof OpenAICompatProvider)) return null;
  const apiKey = decrypt(key.encrypted_key, key.iv, key.auth_tag);
  return withKeyProxy(decryptProxyUrl(key), () =>
    discoverProviderModels(provider, apiKey, provider.modelsUrl.replace(/\/models\/?$/, '')),
  );
}

/** Locally registered model ids for one (platform, endpoint_scope). */
function registeredIds(db: Db, platform: string, endpointScope: string): Set<string> {
  return new Set(
    (db.prepare('SELECT model_id FROM models WHERE platform = ? AND endpoint_scope = ?')
      .all(platform, endpointScope) as { model_id: string }[])
      .map(r => r.model_id),
  );
}

/**
 * Register confirmed-free discovered models for one platform/scope as ENABLED
 * routers (auto-add). Reuses the existing registration paths:
 *  - custom endpoints go through registerCustomModels (binds to the endpoint key,
 *    inserts enabled, adds to chain + profiles);
 *  - built-in platforms go through registerDiscoveredModels (explicit=false, so a
 *    tombstoned/deleted model stays deleted).
 * Returns the number of rows actually created.
 */
function registerFreeModels(
  db: Db,
  platform: string,
  scope: string,
  key: KeyRow,
  models: DiscoveredModel[],
): number {
  if (platform === 'custom') {
    if (!key.base_url) return 0;
    const entries = models.map(m => ({
      modelId: m.id,
      displayName: null,
      supportsVision: m.vision === true,
    }));
    const res = registerCustomModels(db, key.base_url, undefined, undefined, key.id, entries);
    return res.registered.filter(r => r.created).length;
  }
  const entries = models.map(m => ({ modelId: m.id, contextWindow: m.contextWindow, vision: m.vision }));
  const res = registerDiscoveredModels(db, platform, entries, { explicit: false });
  return res.created.length;
}

/** One notify-only pass. Never routes, never registers, never deletes. */
export async function runProviderModelWatch(db: Db): Promise<WatchPassResult> {
  const result: WatchPassResult = { platforms: 0, unseen: 0, new: 0, cleared: 0, added: 0, failures: [] };
  if (!providerModelWatchEnabled()) return result;

  ensureWatchTable(db);
  const keys = keyedProviders(db);
  if (keys.length === 0) return result;

  const now = Date.now();
  const upsert = db.prepare(`
    INSERT INTO provider_model_watch
      (platform, model_id, endpoint_scope, context_window, vision, price_note, is_free,
       first_seen_at, last_seen_at, gone_at)
    VALUES (@platform, @modelId, @endpointScope, @contextWindow, @vision, @priceNote, @isFree,
       @now, @now, NULL)
    ON CONFLICT (platform, model_id, endpoint_scope) DO UPDATE SET
      context_window = excluded.context_window,
      vision         = excluded.vision,
      price_note     = excluded.price_note,
      is_free        = excluded.is_free,
      last_seen_at   = excluded.last_seen_at,
      gone_at        = NULL
  `);
  const exists = db.prepare(
    'SELECT 1 FROM provider_model_watch WHERE platform = ? AND model_id = ? AND endpoint_scope = ?',
  );

  // Only the newest key per platform is used to read /models: the list is a
  // property of the endpoint, not of a particular credential, and one call per
  // platform is enough to notify. A key that fails falls through to the next.
  const byPlatform = new Map<string, KeyRow[]>();
  for (const key of keys) {
    const list = byPlatform.get(key.platform) ?? [];
    list.push(key);
    byPlatform.set(key.platform, list);
  }

  const seenNow = new Set<string>(); // `${platform}\u0000${scope}\u0000${modelId}`
  // Platforms this pass got a live model list from. Only these may have their
  // stale observations cleared — a transient failure must not wipe the list.
  const reached = new Set<string>();

  for (const [platform, platformKeys] of byPlatform) {
    let discovered: DiscoveredModel[] | null = null;
    let usedKey: KeyRow | undefined;
    for (const key of platformKeys) {
      try {
        discovered = await fetchProviderModels(platform, key);
        if (discovered !== null) { usedKey = key; break; }
      } catch (err: any) {
        const message = err?.message ?? String(err);
        result.failures.push({ platform, error: message });
        console.error(`[provider-model-watch] ${platform}: ${message}`);
      }
    }
    if (discovered === null || !usedKey) continue;
    reached.add(platform);

    // The scope is a property of the endpoint the list came from: '' for a
    // built-in platform, the base_url's scope for a custom endpoint.
    const scope = platform === 'custom' && usedKey.base_url
      ? endpointScopeForBaseUrl(usedKey.base_url)
      : '';
    const registered = registeredIds(db, platform, scope);
    result.platforms += 1;

    // Confirmed-free chat models this pass should REGISTER (auto-add). Only the
    // provider explicitly marking a model free qualifies — a model with no price
    // or a plainly paid one is left as a notification, never auto-enabled,
    // because enabling a paid model would spend real money.
    const toAdd: DiscoveredModel[] = [];

    for (const model of discovered) {
      if (registered.has(model.id)) continue;
      // Media/embedding ids are not chat models; a notification about them
      // would just be noise. Keep the watch to chat. classifyModelId is the
      // fallback for upstreams (Kilo) that ship bare ids with no kind and that
      // the parser may otherwise miss (e.g. lyria music models).
      if (model.kind !== undefined || classifyModelId(model.id) !== undefined) continue;

      const key = `${platform}\u0000${scope}\u0000${model.id}`;
      seenNow.add(key);
      const isNew = !exists.get(platform, model.id, scope);
      upsert.run({
        platform,
        modelId: model.id,
        endpointScope: scope,
        contextWindow: model.contextWindow ?? null,
        vision: model.vision ? 1 : 0,
        priceNote: model.priceNote ?? null,
        isFree: model.isFree === undefined ? null : (model.isFree ? 1 : 0),
        now,
      });
      result.unseen += 1;
      if (isNew) result.new += 1;
      // Only confirmed-free models qualify for auto-add. Belt-and-braces: also
      // skip ids the classifier recognises as media, in case a stale binary or a
      // parser gap let one through — a music/video/embedding model must never be
      // auto-enabled as a chat router.
      if (model.isFree === true && autoAddEnabled() && classifyModelId(model.id) === undefined && !autoAddExcluded(model.id)) toAdd.push(model);
    }

    // Register the confirmed-free ones as enabled routers on the chain. The
    // registration helpers insert with enabled=1 and honour tombstones, so a
    // model the operator deleted stays deleted.
    if (toAdd.length > 0) {
      try {
        const added = registerFreeModels(db, platform, scope, usedKey, toAdd);
        result.added += added;
      } catch (err: any) {
        const message = err?.message ?? String(err);
        result.failures.push({ platform, error: `auto-add: ${message}` });
        console.error(`[provider-model-watch] auto-add ${platform}: ${message}`);
      }
    }

  }

  // Mark rows that this pass no longer saw as gone — but only for platforms we
  // actually reached, so a transient failure never clears another platform's
  // observations.
  const openRows = db.prepare(
    'SELECT platform, model_id, endpoint_scope FROM provider_model_watch WHERE gone_at IS NULL',
  ).all() as Array<{ platform: string; model_id: string; endpoint_scope: string }>;
  const markGone = db.prepare(
    'UPDATE provider_model_watch SET gone_at = ? WHERE platform = ? AND model_id = ? AND endpoint_scope = ?',
  );
  for (const row of openRows) {
    if (!reached.has(row.platform)) continue;
    const key = `${row.platform}\u0000${row.endpoint_scope}\u0000${row.model_id}`;
    if (seenNow.has(key)) continue;
    markGone.run(now, row.platform, row.model_id, row.endpoint_scope);
    result.cleared += 1;
  }

  return result;
}

/** Everything the dashboard needs to render "models your providers serve that
 *  the catalog has not registered yet", newest first. */
export function listWatchedModels(db: Db, options: { includeGone?: boolean } = {}): WatchObservation[] {
  ensureWatchTable(db);
  const rows = db.prepare(
    `SELECT * FROM provider_model_watch
      ${options.includeGone ? '' : 'WHERE gone_at IS NULL'}
      ORDER BY last_seen_at DESC, platform, model_id`,
  ).all() as WatchRow[];
  return rows.map(r => ({
    platform: r.platform,
    modelId: r.model_id,
    endpointScope: r.endpoint_scope,
    contextWindow: r.context_window,
    vision: r.vision === 1,
    priceNote: r.price_note,
    isFree: r.is_free === null ? null : r.is_free === 1,
    firstSeenAt: r.first_seen_at,
    lastSeenAt: r.last_seen_at,
  }));
}

/** Register the scheduled pass. Returns null when disabled by config. */
export function startProviderModelWatch(db: Db, scheduler: Scheduler): (() => void) | null {
  const intervalMs = providerModelWatchIntervalMs();
  if (!providerModelWatchEnabled() || intervalMs <= 0) return null;
  return scheduler.every(
    intervalMs,
    () => { void runProviderModelWatch(db).catch(err => console.error(`[provider-model-watch] ${err?.message ?? err}`)); },
    { name: 'provider-model-watch' },
  );
}
