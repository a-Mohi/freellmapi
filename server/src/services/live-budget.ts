/**
 * Live budget: monthly token usage plus dynamic rate windows (RPM / RPH /
 * RPD / TPM / TPD), grouped by provider and then by model inside each
 * provider, plus whatever balance the provider itself reports (quota-API
 * polls and response headers — e.g. AMD's daily USD "points" budget, which
 * arrives as `credits` observations from its /usage probe and its
 * x-ratelimit-*-usd headers).
 *
 * Everything here is computed when the dashboard polls (30s): no new tables,
 * no upstream calls. Windows are counted from the local `requests` ledger
 * (90-day default retention, so the current month is always covered) against
 * the per-model limits the catalog carries; the monthly figure uses the same
 * published-budget math as /token-usage (effectiveMonthlyBudget, scaled by
 * usable keys, endpoint caps split across uncapped custom models) so the two
 * panels can never disagree about the pool total.
 */
import { getDb } from '../db/index.js';
import { effectiveMonthlyBudget } from '../lib/budget.js';
import { endpointScopeForBaseUrl } from '../lib/endpoint-scope.js';
import { pacificMidnight } from './ratelimit.js';
import { getQuotaStateForKeys, type QuotaObservationView } from './provider-quota.js';

export interface LiveBudgetWindow {
  /** Requests (or tokens, for TPM/TPD) served inside the window. */
  used: number;
  /** The model's configured limit for the window, or null when none is known. */
  limit: number | null;
}

export interface LiveBudgetModel {
  modelDbId: number;
  displayName: string;
  platform: string;
  modelId: string;
  intelligenceRank: number;
  /** False when the chain row is switched off: still listed (dimmed), but its
   *  budget is not part of the provider/overall totals. */
  enabled: boolean;
  /** Soonest active cooldown expiry (ISO) when this model is currently
   *  benched on its key, else null. A paused model has no headroom however
   *  idle its window counters look — the bar must show it depleted. */
  pausedUntil: string | null;
  monthly: { budget: number; used: number; remaining: number };
  windows: {
    rpm: LiveBudgetWindow;
    rph: LiveBudgetWindow;
    rpd: LiveBudgetWindow;
    tpm: LiveBudgetWindow;
    tpd: LiveBudgetWindow;
  };
}

/** One provider-reported balance (quota API or response headers), tightest
 *  reading per metric. `credits` is the provider's own currency (AMD points
 *  in USD, OpenRouter USD credit); `notes` names it when known. */
export interface LiveBudgetReported {
  metric: string;
  limit: number | null;
  remaining: number | null;
  resetAt: string | null;
  source: string;
  observedAt: string | null;
  notes: string | null;
}

/** A shared-pool allowance metered across every model of a provider, counted
 *  from this gateway's own request ledger: Kilo's anonymous 200 requests/hour
 *  per IP, OpenRouter's free-models-per-day pool. `exhausted` also reflects
 *  an active pool bench, which can trip before the local count reaches the
 *  cap (other callers behind the same IP/account count too). */
export interface LiveBudgetPoolUsage {
  used: number;
  limit: number;
  window: 'minute' | 'hour' | 'day';
  exhausted: boolean;
}

export interface LiveBudgetProvider {
  /** Stable identity: the platform, or `custom:<endpoint scope>` per custom
   *  endpoint so two AMD gateways never merge into one bucket. */
  providerKey: string;
  platform: string;
  label: string;
  endpointScope: string | null;
  monthly: { budget: number; used: number; remaining: number };
  reported: LiveBudgetReported[];
  /** Present only for providers with a known shared pool (kilo, openrouter). */
  poolUsage?: LiveBudgetPoolUsage;
  models: LiveBudgetModel[];
}

export interface LiveBudgetResponse {
  generatedAtMs: number;
  totals: { monthlyBudget: number; monthlyUsed: number; monthlyRemaining: number };
  providers: LiveBudgetProvider[];
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** SQLite UTC string ('YYYY-MM-DD HH:MM:SS') for an epoch-ms instant — the
 *  format `requests.created_at` is stored in, so string compares stay valid. */
function sqliteUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

/** Parse a stored quota timestamp (ISO or sqlite 'YYYY-MM-DD HH:MM:SS', both
 *  UTC) without falling into local-time parsing. */
function utcMillis(value: string | null): number {
  if (!value) return NaN;
  return Date.parse(value.includes('T') ? value : value.replace(' ', 'T') + 'Z');
}

/** The requests-per-hour limit a catalog label states, if any: '200/hr per
 *  IP', '~2M (60-100/hr)', '1200 per hour'. There is no rph_limit column, so
 *  the label is the only place an hourly cap is recorded; a range reads as
 *  its upper bound, matching parseBudget's monthly convention. */
export function parseHourlyLimit(label: string | null | undefined): number | null {
  if (!label) return null;
  const s = label.toLowerCase();
  const range = s.match(/(\d[\d,]*)\s*-\s*(\d[\d,]*)\s*\/\s*h(?:r|our)?\b/);
  if (range) return Number(range[2]!.replace(/,/g, '')) || null;
  const single = s.match(/(\d[\d,]*)\s*(?:\/\s*h(?:r|our)?\b|per\s+hour\b)/);
  if (single) return Number(single[1]!.replace(/,/g, '')) || null;
  return null;
}

interface ModelRow {
  model_db_id: number;
  platform: string;
  model_id: string;
  display_name: string;
  monthly_token_budget: string;
  enabled: number;
  intelligence_rank: number;
  rpm_limit: number | null;
  rpd_limit: number | null;
  tpm_limit: number | null;
  tpd_limit: number | null;
  endpoint_scope: string;
  key_id: number | null;
}

interface WindowRow {
  model_db_id: number;
  rpm_used: number;
  rph_used: number;
  rpd_used: number;
  tpm_used: number;
  tpd_used: number;
  month_tokens: number;
}

function providerKeyFor(platform: string, endpointScope: string | null): string {
  return platform === 'custom' && endpointScope ? `custom:${endpointScope}` : platform;
}

/** Collapse the state rows of one provider to the tightest reading per metric.
 *  Rows with nothing measured (limit and remaining both null — the passive
 *  "no quota headers exposed" probes) are dropped: they say nothing a panel
 *  could show. A window whose reset has passed is replenished, mirroring
 *  getQuotaStateForKeys' normalisation but keeping the observation age. */
function reportedForProvider(rows: QuotaObservationView[], now: number): LiveBudgetReported[] {
  const byMetric = new Map<string, QuotaObservationView>();
  const usable = rows.filter(r => r.remaining != null || r.limit != null);
  for (const row of usable) {
    const prev = byMetric.get(row.metric);
    if (!prev) { byMetric.set(row.metric, row); continue; }
    // Prefer a reading with both numbers, then the newest observation.
    const rank = (r: QuotaObservationView) =>
      (r.limit != null && r.remaining != null ? 2 : r.remaining != null ? 1 : 0);
    const newer = (row.observedAt ?? '') >= (prev.observedAt ?? '');
    if (rank(row) > rank(prev) || (rank(row) === rank(prev) && newer)) byMetric.set(row.metric, row);
  }
  const order: Record<string, number> = { credits: 0, requests: 1, tokens: 2, neurons: 3 };
  return [...byMetric.values()]
    .sort((a, b) => (order[a.metric] ?? 9) - (order[b.metric] ?? 9) || a.metric.localeCompare(b.metric))
    .map(row => {
      let { limit, remaining, resetAt } = row;
      if (resetAt && limit != null && utcMillis(resetAt) <= now) {
        remaining = limit;
        resetAt = null;
      }
      const resetMs = resetAt ? utcMillis(resetAt) : NaN;
      return {
        metric: row.metric,
        limit,
        remaining,
        resetAt: Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : null,
        source: row.source,
        observedAt: row.observedAt,
        notes: row.notes,
      };
    });
}

export function getLiveBudget(now = Date.now()): LiveBudgetResponse {
  const db = getDb();

  // ── Keys: provider identity, labels, usable-key counts, endpoint caps ──
  const keyRows = db.prepare(`
    SELECT id, platform, label, base_url, status, COALESCE(monthly_token_cap, 0) AS monthly_token_cap
      FROM api_keys WHERE enabled = 1
  `).all() as Array<{
    id: number; platform: string; label: string | null; base_url: string | null;
    status: string; monthly_token_cap: number;
  }>;

  interface ProviderInfo {
    providerKey: string;
    platform: string;
    label: string;
    endpointScope: string | null;
    usableKeys: number;
    tokenCap: number;
    keyIds: Set<number>;
  }
  const providersByKey = new Map<string, ProviderInfo>();
  const providerByKeyId = new Map<number, ProviderInfo>();
  const platformProvider = new Map<string, ProviderInfo>();
  for (const k of keyRows) {
    const scope = k.platform === 'custom' ? endpointScopeForBaseUrl(k.base_url) : null;
    const pkey = providerKeyFor(k.platform, scope);
    let info = providersByKey.get(pkey);
    if (!info) {
      let label = k.platform;
      if (k.platform === 'custom') {
        label = k.label?.trim() || '';
        if (!label && scope) {
          try { label = new URL(scope).host; } catch { label = scope; }
        }
        if (!label) label = 'custom';
      }
      info = {
        providerKey: pkey, platform: k.platform, label, endpointScope: scope,
        usableKeys: 0, tokenCap: 0, keyIds: new Set(),
      };
      providersByKey.set(pkey, info);
      if (k.platform !== 'custom') platformProvider.set(k.platform, info);
    }
    // A later key row may carry the operator's label for this endpoint.
    if (k.platform === 'custom' && k.label?.trim()) info.label = k.label.trim();
    info.keyIds.add(k.id);
    if (k.status === 'healthy' || k.status === 'unknown') {
      info.usableKeys += 1;
      if (k.monthly_token_cap > 0) info.tokenCap += k.monthly_token_cap;
    }
  }

  // ── Chain models (same selection as /token-usage) ──
  const settingRow = db.prepare(`SELECT value FROM settings WHERE key = 'active_profile_id'`).get() as { value: string } | undefined;
  const activeProfileId = settingRow ? (parseInt(settingRow.value) || null) : null;
  const activeProfile = activeProfileId
    ? db.prepare('SELECT id FROM profiles WHERE id = ?').get(activeProfileId) as { id: number } | undefined
    : null;

  const rawModels = (activeProfile
    ? db.prepare(`
        SELECT m.id as model_db_id, m.platform, m.model_id, m.display_name, m.monthly_token_budget,
               pm.enabled, m.intelligence_rank,
               m.rpm_limit, m.rpd_limit, m.tpm_limit, m.tpd_limit, m.endpoint_scope, m.key_id
          FROM profile_models pm
          JOIN models m ON m.id = pm.model_db_id
         WHERE pm.profile_id = ? AND m.enabled = 1
         ORDER BY m.intelligence_rank ASC, pm.priority ASC
      `).all(activeProfile.id)
    : db.prepare(`
        SELECT m.id as model_db_id, m.platform, m.model_id, m.display_name, m.monthly_token_budget,
               fc.enabled, m.intelligence_rank,
               m.rpm_limit, m.rpd_limit, m.tpm_limit, m.tpd_limit, m.endpoint_scope, m.key_id
          FROM fallback_config fc
          JOIN models m ON m.id = fc.model_db_id
         WHERE m.enabled = 1
         ORDER BY m.intelligence_rank ASC, fc.priority ASC
      `).all()) as ModelRow[];

  // ── Live windows + monthly tokens from the request ledger, one scan ──
  // Day window mirrors dailyWindowMs: Google resets at midnight Pacific,
  // everyone else slides 24h. Month is the UTC calendar month (the same
  // window key_monthly_usage settles into).
  const monthStart = `${new Date(now).toISOString().slice(0, 7)}-01 00:00:00`;
  const windowRows = db.prepare(`
    SELECT model_db_id,
      SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS rpm_used,
      SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS rph_used,
      SUM(CASE WHEN (platform = 'google' AND created_at >= ?) OR (platform <> 'google' AND created_at >= ?) THEN 1 ELSE 0 END) AS rpd_used,
      SUM(CASE WHEN created_at >= ? THEN COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) ELSE 0 END) AS tpm_used,
      SUM(CASE WHEN (platform = 'google' AND created_at >= ?) OR (platform <> 'google' AND created_at >= ?) THEN COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) ELSE 0 END) AS tpd_used,
      SUM(CASE WHEN created_at >= ? THEN COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) ELSE 0 END) AS month_tokens
      FROM requests
     WHERE status = 'success' AND model_db_id IS NOT NULL AND created_at >= ?
     GROUP BY model_db_id
  `).all(
    sqliteUtc(now - MINUTE_MS),
    sqliteUtc(now - HOUR_MS),
    sqliteUtc(pacificMidnight(now)),
    sqliteUtc(now - DAY_MS),
    sqliteUtc(now - MINUTE_MS),
    sqliteUtc(pacificMidnight(now)),
    sqliteUtc(now - DAY_MS),
    monthStart,
    monthStart,
  ) as WindowRow[];
  const windowsByModel = new Map(windowRows.map(r => [r.model_db_id, r]));

  // ── Active cooldowns: a benched model has no headroom, whatever its
  // window counters say (the OpenRouter :free pool bench is the archetype:
  // window ratios look idle while every :free model is paused to midnight).
  const cooldownByModelKey = new Map<string, number>();
  const cooldownByModel = new Map<string, number>();
  for (const r of db.prepare(`
    SELECT platform, model_id, key_id, MIN(expires_at_ms) AS exp
      FROM rate_limit_cooldowns WHERE expires_at_ms > ?
     GROUP BY platform, model_id, key_id
  `).all(now) as { platform: string; model_id: string; key_id: number; exp: number }[]) {
    const mk = `${r.platform}:${r.model_id}:${r.key_id}`;
    cooldownByModelKey.set(mk, Math.min(cooldownByModelKey.get(mk) ?? Infinity, r.exp));
    const ak = `${r.platform}:${r.model_id}`;
    cooldownByModel.set(ak, Math.min(cooldownByModel.get(ak) ?? Infinity, r.exp));
  }
  const pausedUntilFor = (m: ModelRow): string | null => {
    const exp = m.key_id != null
      ? cooldownByModelKey.get(`${m.platform}:${m.model_id}:${m.key_id}`)
      : cooldownByModel.get(`${m.platform}:${m.model_id}`);
    return exp != null ? new Date(exp).toISOString() : null;
  };

  // ── Shared-pool usage from the request ledger ──
  const countRequests = (where: string, ...params: unknown[]): number =>
    (db.prepare(`SELECT COUNT(*) AS c FROM requests WHERE ${where}`).get(...params) as { c: number }).c;
  const kiloPoolUsed = countRequests(
    "platform = 'kilo' AND status IN ('success', 'error') AND created_at >= ?",
    sqliteUtc(now - HOUR_MS),
  );
  const orPoolUsed = countRequests(
    "platform = 'openrouter' AND model_id LIKE '%:free' AND status IN ('success', 'error') AND created_at >= ?",
    `${new Date(now).toISOString().slice(0, 10)} 00:00:00`,
  );
  const orCapRaw = Number(process.env.OPENROUTER_FREE_DAILY_CAP);
  const orCap = Number.isFinite(orCapRaw) && orCapRaw > 0 ? Math.floor(orCapRaw) : 50;
  const orPoolBenched = [...cooldownByModel.entries()].some(([k]) => k.startsWith('openrouter:') && k.endsWith(':free'));
  // NVIDIA NIM free tier: 40 requests/minute. Display-only meter (counted
  // across the endpoint's models): deliberately NOT recorded as per-model
  // rpm_limit, which the router enforces — the operator asked for the limit
  // shown in the panel without it becoming a routing bottleneck.
  const nvidiaPoolUsed = (db.prepare(`
    SELECT COUNT(*) AS c FROM requests r
    JOIN models m ON m.id = r.model_db_id
     WHERE m.endpoint_scope = 'https://integrate.api.nvidia.com/v1'
       AND r.status IN ('success', 'error') AND r.created_at >= ?
  `).get(sqliteUtc(now - MINUTE_MS)) as { c: number }).c;

  // ── Monthly budgets: identical math to /token-usage ──
  const modelsForProvider = (m: ModelRow): ProviderInfo | undefined => {
    if (m.platform === 'custom' && m.endpoint_scope) {
      return providersByKey.get(`custom:${m.endpoint_scope}`);
    }
    return platformProvider.get(m.platform);
  };

  const prelim = new Map<number, { m: ModelRow; info: ProviderInfo; budget: number }>();
  const uncappedByProvider = new Map<string, number>();
  for (const m of rawModels) {
    const info = modelsForProvider(m);
    if (!info) continue;
    const keys = Math.max(1, info.usableKeys);
    const budget = effectiveMonthlyBudget(m) * keys;
    prelim.set(m.model_db_id, { m, info, budget });
    if (budget === 0 && m.platform === 'custom' && info.tokenCap > 0) {
      uncappedByProvider.set(info.providerKey, (uncappedByProvider.get(info.providerKey) ?? 0) + 1);
    }
  }
  const seenUncapped = new Map<string, number>();
  const providerBudget = (modelDbId: number): number => {
    const { m, info, budget } = prelim.get(modelDbId)!;
    if (budget > 0) return budget;
    if (m.platform !== 'custom' || info.tokenCap <= 0) return 0;
    const count = uncappedByProvider.get(info.providerKey) ?? 0;
    if (count <= 0) return 0;
    const idx = seenUncapped.get(info.providerKey) ?? 0;
    seenUncapped.set(info.providerKey, idx + 1);
    return Math.floor(info.tokenCap / count) + (idx === 0 ? info.tokenCap % count : 0);
  };

  // ── Provider-reported balances, keyed to the provider's keys ──
  const quotaRows = getQuotaStateForKeys({ normalizeExpired: false });
  const reportedByProvider = new Map<string, QuotaObservationView[]>();
  for (const row of quotaRows) {
    const info = row.keyId > 0
      ? providerByKeyIdGet(row.keyId)
      : (row.platform === 'custom' ? undefined : platformProvider.get(row.platform));
    if (!info) continue;
    const list = reportedByProvider.get(info.providerKey) ?? [];
    list.push(row);
    reportedByProvider.set(info.providerKey, list);
  }
  function providerByKeyIdGet(keyId: number): ProviderInfo | undefined {
    for (const info of providersByKey.values()) if (info.keyIds.has(keyId)) return info;
    return undefined;
  }

  // ── Assemble ──
  const providers = new Map<string, LiveBudgetProvider>();
  const providerFor = (info: ProviderInfo): LiveBudgetProvider => {
    let p = providers.get(info.providerKey);
    if (!p) {
      p = {
        providerKey: info.providerKey,
        platform: info.platform,
        label: info.label,
        endpointScope: info.endpointScope,
        monthly: { budget: 0, used: 0, remaining: 0 },
        reported: reportedForProvider(reportedByProvider.get(info.providerKey) ?? [], now),
        // Shared pools metered across the provider's models (see header):
        // Kilo's anonymous 200 req/hour per IP, OpenRouter's :free daily cap.
        poolUsage: info.platform === 'kilo'
          ? { used: kiloPoolUsed, limit: 200, window: 'hour', exhausted: kiloPoolUsed >= 200 }
          : info.platform === 'openrouter'
            ? { used: orPoolUsed, limit: orCap, window: 'day', exhausted: orPoolUsed >= orCap || orPoolBenched }
            : info.endpointScope === 'https://integrate.api.nvidia.com/v1'
              ? { used: nvidiaPoolUsed, limit: 40, window: 'minute', exhausted: nvidiaPoolUsed >= 40 }
              : undefined,
        models: [],
      };
      providers.set(info.providerKey, p);
    }
    return p;
  };

  let totalBudget = 0;
  let totalUsed = 0;
  let totalRemaining = 0;

  for (const { m, info } of prelim.values()) {
    const budget = providerBudget(m.model_db_id);
    const w = windowsByModel.get(m.model_db_id);
    const used = w ? Number(w.month_tokens) : 0;
    const remaining = Math.max(0, budget - used);
    const enabled = m.enabled === 1;
    const model: LiveBudgetModel = {
      modelDbId: m.model_db_id,
      displayName: m.display_name,
      platform: m.platform,
      modelId: m.model_id,
      intelligenceRank: m.intelligence_rank,
      enabled,
      pausedUntil: pausedUntilFor(m),
      monthly: { budget, used, remaining },
      windows: {
        // NVIDIA NIM's 40 RPM is display-only here: synthesized into the
        // window when the row carries no stored limit, so the panel meters
        // it without the router enforcing it as a per-model bottleneck.
        rpm: { used: w ? Number(w.rpm_used) : 0, limit: m.rpm_limit ?? (m.endpoint_scope === 'https://integrate.api.nvidia.com/v1' ? 40 : null) },
        rph: { used: w ? Number(w.rph_used) : 0, limit: parseHourlyLimit(m.monthly_token_budget) },
        rpd: { used: w ? Number(w.rpd_used) : 0, limit: m.rpd_limit },
        tpm: { used: w ? Number(w.tpm_used) : 0, limit: m.tpm_limit },
        tpd: { used: w ? Number(w.tpd_used) : 0, limit: m.tpd_limit },
      },
    };
    const provider = providerFor(info);
    provider.models.push(model);
    if (enabled) {
      provider.monthly.budget += budget;
      provider.monthly.used += used;
      provider.monthly.remaining += remaining;
      totalBudget += budget;
      totalUsed += used;
      totalRemaining += remaining;
    }
  }

  const providerList = [...providers.values()];
  for (const p of providerList) {
    // Enabled models first (smartest first within each half, stable), then
    // providers by monthly budget so the biggest pools lead.
    p.models.sort((a, b) =>
      Number(b.enabled) - Number(a.enabled)
      || a.intelligenceRank - b.intelligenceRank
      || a.displayName.localeCompare(b.displayName));
  }
  providerList.sort((a, b) =>
    b.monthly.budget - a.monthly.budget
    || Number(b.reported.length > 0) - Number(a.reported.length > 0)
    || a.label.localeCompare(b.label));

  return {
    generatedAtMs: now,
    totals: { monthlyBudget: totalBudget, monthlyUsed: totalUsed, monthlyRemaining: totalRemaining },
    providers: providerList,
  };
}
