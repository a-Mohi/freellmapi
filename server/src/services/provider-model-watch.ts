import type { Db } from '../db/types.js';
import type { Scheduler } from '../lib/scheduler.js';
import { getProvider } from '../providers/index.js';
import { OpenAICompatProvider } from '../providers/openai-compat.js';
import { decrypt } from '../lib/crypto.js';
import { decryptProxyUrl } from '../lib/key-proxy.js';
import { withKeyProxy } from '../lib/proxy.js';
import { discoverProviderModels, classifyModelId, explicitParamBillion, type DiscoveredModel } from './model-discovery.js';
import { isCatalogueExcludedModelId } from './custom-model-sync.js';
import { endpointScopeForBaseUrl } from '../lib/endpoint-scope.js';
import { registerDiscoveredModels } from './builtin-model-discovery.js';
import { registerCustomModels } from './custom-model-register.js';
import { isCustomModelTombstoned } from './custom-model-tombstone.js';
import { DISCOVERED_MODEL_SOURCE } from './catalog-sync.js';

// ── Provider model watch: discovery + eligible auto-add (#custom fork) ──────
//
// Operators want to know when a provider they already have a key for starts
// serving a model the local catalog does not carry yet. This pass asks each
// enabled endpoint's own /models with the operator's own key (the same call
// health checks and custom-endpoint discovery already make). It never reads,
// waits on, or bypasses the signed catalog or its Premium live feed.
//
// Observations land in `provider_model_watch`. Eligible models are registered
// and enabled through the shared registration helpers: built-ins only when the
// upstream explicitly marks them free; custom endpoints under the
// operator-configured trust model (known >=128K context, or explicitly free),
// always excluding decisions, media kinds, tombstoned ids, and the operator's
// exclusion list. One failing endpoint is logged and skipped; the others run.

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
  /** Human provider name for display: the operator's key label (or endpoint
   *  host) for custom endpoints, the platform id for built-ins. All custom
   *  endpoints share platform 'custom', so the raw id alone can't tell an
   *  AMD gateway from TokenLab in the panel. */
  providerLabel: string;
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
 *  them free. The base catalogue exclusions live with the custom sync (so both
 *  fetch paths honour them); PROVIDER_MODEL_WATCH_EXCLUDE adds comma-separated
 *  regex fragments on top. */
export function autoAddExcluded(id: string): boolean {
  if (isCatalogueExcludedModelId(id)) return true;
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
  /** Auto-added/stealth models disabled this pass because the provider
   *  stopped listing them (re-enabled automatically if they return). */
  removed: number;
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

/** Locally registered models for one (platform, endpoint_scope), keyed by
 *  model_id. Carries the row id + enabled flag so a reappearing model the
 *  removal sync disabled can be re-enabled (see removeDelistedModels). */
function registeredModels(db: Db, platform: string, endpointScope: string): Map<string, { id: number; enabled: number }> {
  const map = new Map<string, { id: number; enabled: number }>();
  for (const r of db.prepare('SELECT id, model_id, enabled FROM models WHERE platform = ? AND endpoint_scope = ?')
    .all(platform, endpointScope) as { id: number; model_id: string; enabled: number }[]) {
    map.set(r.model_id, { id: r.id, enabled: r.enabled });
  }
  return map;
}

/** Stealth codename models (`stealth/*`, e.g. Kilo's glyph-cluster): anonymous
 *  early-access models gateways list before announcing them. They join the
 *  catalogue automatically as Frontier-class routers — the operator asked
 *  for stealth models to appear without a manual step. */
export function isStealthModelId(modelId: string): boolean {
  return modelId.trim().toLowerCase().startsWith('stealth/');
}

// ── Delist-removal sync ──────────────────────────────────────────────────────
// When a provider stops listing a model it had auto-added, the chain row is
// disabled automatically (models + chain tables), so a delisted model stops
// being routed to instead of 404ing at runtime. Rows disabled BY THIS sync
// are tracked in settings so a model that reappears is re-enabled, while a
// row the operator switched off themselves stays off. Catalog-owned rows
// (source 'catalog') are left alone — the signed catalog sync owns their
// lifecycle — except stealth codenames, which are ephemeral by nature.
const SYNC_DISABLED_SETTING = 'provider_watch_sync_disabled';

function loadSyncDisabled(db: Db): Set<number> {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(SYNC_DISABLED_SETTING) as { value: string } | undefined;
    const parsed = row?.value ? JSON.parse(row.value) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((n): n is number => typeof n === 'number') : []);
  } catch { return new Set(); }
}

function saveSyncDisabled(db: Db, set: Set<number>): void {
  try {
    db.prepare(`
      INSERT INTO settings (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(SYNC_DISABLED_SETTING, JSON.stringify([...set]));
  } catch { /* settings unavailable: re-enable just won't happen */ }
}

/** Disable auto-added/stealth rows whose provider stopped listing them. */
export function removeDelistedModels(
  db: Db,
  goneRows: { platform: string; model_id: string; endpoint_scope: string }[],
  syncDisabled: Set<number>,
): number {
  const sel = db.prepare('SELECT id, source, enabled FROM models WHERE platform = ? AND model_id = ? AND endpoint_scope = ?');
  const offModel = db.prepare('UPDATE models SET enabled = 0 WHERE id = ?');
  const offChain = db.prepare('UPDATE fallback_config SET enabled = 0 WHERE model_db_id = ?');
  const offProfiles = db.prepare('UPDATE profile_models SET enabled = 0 WHERE model_db_id = ?');
  let removed = 0;
  for (const row of goneRows) {
    const m = sel.get(row.platform, row.model_id, row.endpoint_scope) as { id: number; source: string; enabled: number } | undefined;
    if (!m || !m.enabled) continue;
    if (!isStealthModelId(row.model_id) && m.source !== 'user' && m.source !== DISCOVERED_MODEL_SOURCE) continue;
    offModel.run(m.id);
    offChain.run(m.id);
    offProfiles.run(m.id);
    syncDisabled.add(m.id);
    removed++;
    console.warn(`[provider-model-watch] ${row.platform}/${row.model_id} (scope ${row.endpoint_scope || 'builtin'}) is no longer listed by the provider; removed from the chain (auto re-enable if it returns)`);
  }
  if (removed > 0) saveSyncDisabled(db, syncDisabled);
  return removed;
}

/**
 * Register eligible discovered models for one platform/scope as ENABLED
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
      supportsVision: m.vision,
      contextWindow: m.contextWindow ?? null,
    }));
    const res = registerCustomModels(db, key.base_url, undefined, undefined, key.id, entries);
    return res.registered.filter(r => r.created).length;
  }
  const entries = models.map(m => ({ modelId: m.id, contextWindow: m.contextWindow, vision: m.vision }));
  const res = registerDiscoveredModels(db, platform, entries, { explicit: false });
  return res.created.length;
}

let watchInFlight: Promise<WatchPassResult> | null = null;

/** Run one watch pass, sharing an already-running pass instead of scanning
 *  every provider twice when boot, the interval and a manual "Check now"
 *  collide. */
export function runProviderModelWatch(db: Db): Promise<WatchPassResult> {
  if (watchInFlight) return watchInFlight;
  watchInFlight = runProviderModelWatchOnce(db).finally(() => { watchInFlight = null; });
  return watchInFlight;
}

async function runProviderModelWatchOnce(db: Db): Promise<WatchPassResult> {
  const result: WatchPassResult = { platforms: 0, unseen: 0, new: 0, cleared: 0, added: 0, removed: 0, failures: [] };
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

  // Group keys into "endpoints": a built-in platform is one endpoint (its newest
  // key is enough for /models); each custom base_url is its OWN endpoint, so
  // several custom providers (AMD, tokenlab, gonkabroker…) are each scanned —
  // grouping them all under platform 'custom' and keeping one key silently
  // skipped every endpoint but the last (#bug: AMD chat models never seen).
  const byEndpoint = new Map<string, { platform: string; keys: KeyRow[] }>();
  for (const key of keys) {
    const id = key.platform === 'custom'
      ? `custom::${endpointScopeForBaseUrl(key.base_url)}`
      : key.platform;
    const grp = byEndpoint.get(id) ?? { platform: key.platform, keys: [] };
    grp.keys.push(key);
    byEndpoint.set(id, grp);
  }

  const seenNow = new Set<string>(); // `${platform}\u0000${scope}\u0000${modelId}`
  const syncDisabled = loadSyncDisabled(db);
  // Platforms this pass got a live model list from. Only these may have their
  // stale observations cleared — a transient failure must not wipe the list.
  const reached = new Set<string>();

  for (const [, { platform, keys: platformKeys }] of byEndpoint) {
    let discovered: DiscoveredModel[] | null = null;
    let usedKey: KeyRow | undefined;
    for (const key of platformKeys) {
      try {
        discovered = await fetchProviderModels(platform, key);
        if (discovered !== null) { usedKey = key; break; }
      } catch (err: any) {
        const message = err?.message ?? String(err);
        const where = platform === 'custom' && key.base_url ? key.base_url : platform;
        result.failures.push({ platform, error: `${where}: ${message}` });
        console.error(`[provider-model-watch] ${where}: ${message}`);
      }
    }
    if (discovered === null || !usedKey) continue;

    // The scope is a property of the endpoint the list came from: '' for a
    // built-in platform, the base_url's scope for a custom endpoint.
    const scope = platform === 'custom' && usedKey.base_url
      ? endpointScopeForBaseUrl(usedKey.base_url)
      : '';
    reached.add(`${platform}\u0000${scope}`);
    const registered = registeredModels(db, platform, scope);
    const decisionIds = new Set(
      (db.prepare("SELECT model_id FROM media_models WHERE platform = ? AND modality = 'decision' AND endpoint_scope = ?")
        .all(platform, scope) as { model_id: string }[])
        .map(r => r.model_id),
    );
    result.platforms += 1;

    // Chat models this pass should REGISTER (auto-add). Built-in marketplace
    // providers only qualify when explicitly marked free; custom endpoints use
    // the operator-configured trust model described at the eligibility check
    // below. Paid/unknown built-in models stay notification-only.
    const toAdd: DiscoveredModel[] = [];

    for (const model of discovered) {
      // Listed by the provider right now, registered or not: never "gone".
      // (Gone-marking below keys off seenNow, and the removal sync rides on
      // it — a registered model must not be delist-disabled while listed.)
      seenNow.add(`${platform}\u0000${scope}\u0000${model.id}`);
      const reg = registered.get(model.id);
      if (reg) {
        // Back from a provider delisting: re-enable only rows the removal
        // sync itself disabled (tracked), never an operator's own switch-off.
        if (!reg.enabled && syncDisabled.has(reg.id)) {
          db.prepare('UPDATE models SET enabled = 1 WHERE id = ?').run(reg.id);
          db.prepare('UPDATE fallback_config SET enabled = 1 WHERE model_db_id = ?').run(reg.id);
          db.prepare('UPDATE profile_models SET enabled = 1 WHERE model_db_id = ?').run(reg.id);
          syncDisabled.delete(reg.id);
          saveSyncDisabled(db, syncDisabled);
          console.warn(`[provider-model-watch] ${platform}/${model.id} is listed again; re-enabled after provider-removal sync`);
        }
        continue;
      }
      // Media/embedding ids are not chat models; a notification about them
      // would just be noise. Keep the watch to chat. classifyModelId is the
      // fallback for upstreams (Kilo) that ship bare ids with no kind and that
      // the parser may otherwise miss (e.g. lyria music models).
      if (model.kind !== undefined || classifyModelId(model.id) !== undefined) continue;
      // Decision models are not chat candidates, advertised or already squatting
      // in the decision registry for this exact endpoint.
      if (model.decision === true || decisionIds.has(model.id)) continue;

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
      // Auto-add policy. Marketplace providers (built-ins) only qualify when the
      // upstream explicitly marks the model free, so a paid model is never
      // silently enabled. A custom endpoint is the operator's own configured
      // relay — the same trust model as the upstream custom sync — so its chat
      // models qualify even when the endpoint lists a nominal price or none at
      // all, provided the context is a known >=128K (the catalogue floor) and
      // the shared exclusions below pass. Belt-and-braces: also skip ids the
      // classifier recognises as media, in case a stale binary or a parser gap
      // let one through — a music/video/embedding model must never be
      // auto-enabled as a chat router. A tombstoned custom model stays deleted.
      const paramB = explicitParamBillion(model.id);
      const contextTooSmall = model.contextWindow != null && model.contextWindow < 128000;
      const paramTooSmall = paramB != null && paramB < 27;
      const customPriceEligible = platform === 'custom'
        && (model.isFree === true || (model.contextWindow != null && model.contextWindow >= 128000));
      // Stealth codename models auto-add regardless of the marketplace
      // free-only rule (they are listed at $0 on the gateways that carry
      // them; the shared exclusions above still apply).
      const priceEligible = isStealthModelId(model.id)
        || (platform === 'custom' ? customPriceEligible : model.isFree === true);
      const tombstoned = platform === 'custom' && isCustomModelTombstoned(db, scope, model.id);
      if (priceEligible && autoAddEnabled() && !contextTooSmall && !paramTooSmall && !tombstoned && classifyModelId(model.id) === undefined && !autoAddExcluded(model.id)) toAdd.push(model);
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
  const goneThisPass: { platform: string; model_id: string; endpoint_scope: string }[] = [];
  for (const row of openRows) {
    if (!reached.has(`${row.platform}\u0000${row.endpoint_scope}`)) continue;
    const key = `${row.platform}\u0000${row.endpoint_scope}\u0000${row.model_id}`;
    if (seenNow.has(key)) continue;
    markGone.run(now, row.platform, row.model_id, row.endpoint_scope);
    result.cleared += 1;
    goneThisPass.push(row);
  }

  // Delisted by the provider ⇒ out of the chain (auto-added/stealth rows
  // only; re-enabled automatically if the provider lists them again).
  if (goneThisPass.length > 0) {
    try {
      result.removed = removeDelistedModels(db, goneThisPass, syncDisabled);
    } catch (err: any) {
      console.error(`[provider-model-watch] delist removal failed: ${err?.message ?? err}`);
    }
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
  // Only surface providers/endpoints that are still configured. A deleted or
  // disabled key is never reached by a later pass, so its rows would otherwise
  // linger as "live" forever (APINex kept showing after its key was removed).
  const enabledKeys = db.prepare("SELECT platform, label, base_url FROM api_keys WHERE enabled = 1").all() as { platform: string; label: string | null; base_url: string | null }[];
  const enabledPlatforms = new Set(enabledKeys.filter(k => k.platform !== 'custom').map(k => k.platform));
  const enabledCustomScopes = new Set<string>();
  const customScopeLabels = new Map<string, string>();
  for (const k of enabledKeys.filter(k => k.platform === 'custom')) {
    const scope = endpointScopeForBaseUrl(k.base_url);
    if (!scope) continue;
    enabledCustomScopes.add(scope);
    if (!customScopeLabels.has(scope)) {
      let label = k.label?.trim() || '';
      if (!label) {
        try { label = new URL(scope).host; } catch { label = scope; }
      }
      customScopeLabels.set(scope, label || 'Custom');
    }
  }
  const visible = rows.filter(r => r.platform === 'custom'
    ? enabledCustomScopes.has(r.endpoint_scope)
    : enabledPlatforms.has(r.platform));
  return visible.map(r => ({
    platform: r.platform,
    providerLabel: r.platform === 'custom'
      ? (customScopeLabels.get(r.endpoint_scope) ?? 'Custom')
      : r.platform,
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

/** Shortly after boot, staggered behind catalog sync's own boot pass so a
 *  freshly started app fetches without the operator pressing Check now. */
const WATCH_BOOT_DELAY_MS = 30_000;

/** Register a shortly-after-boot pass plus the scheduled pass. Returns null
 *  when disabled by config. */
export function startProviderModelWatch(db: Db, scheduler: Scheduler): (() => void) | null {
  const intervalMs = providerModelWatchIntervalMs();
  if (!providerModelWatchEnabled() || intervalMs <= 0) return null;
  const run = () => { void runProviderModelWatch(db).catch(err => console.error(`[provider-model-watch] ${err?.message ?? err}`)); };
  const cancelBoot = scheduler.after(WATCH_BOOT_DELAY_MS, run);
  const cancelEvery = scheduler.every(intervalMs, run, { name: 'provider-model-watch' });
  return () => { cancelBoot(); cancelEvery(); };
}
