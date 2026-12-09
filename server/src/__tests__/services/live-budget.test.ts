// getLiveBudget: the provider -> model live-budget aggregation behind
// GET /api/fallback/live-budget. Windows count from the requests ledger;
// reported balances come from provider quota state (quota-API polls and
// headers), including AMD's daily USD points budget on custom endpoints.
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { getLiveBudget, parseHourlyLimit } from '../../services/live-budget.js';
import { recordQuotaObservation } from '../../services/provider-quota.js';

const MIN = 60_000;
const HOUR = 60 * MIN;

function sqliteUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

function addKey(platform: string, baseUrl: string | null, label = ''): number {
  const info = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
    VALUES (?, ?, 'x', 'x', 'x', 'healthy', 1, ?)
  `).run(platform, label, baseUrl);
  return Number(info.lastInsertRowid);
}

function addModel(platform: string, modelId: string, opts: {
  budget?: string; rpm?: number | null; rpd?: number | null; tpm?: number | null; tpd?: number | null;
  endpointScope?: string; chainEnabled?: number; rank?: number;
} = {}): number {
  const db = getDb();
  const info = db.prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank,
                        monthly_token_budget, rpm_limit, rpd_limit, tpm_limit, tpd_limit,
                        enabled, endpoint_scope)
    VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 1, ?)
  `).run(
    platform, modelId, modelId, opts.rank ?? 1, opts.budget ?? '',
    opts.rpm ?? null, opts.rpd ?? null, opts.tpm ?? null, opts.tpd ?? null,
    opts.endpointScope ?? '',
  );
  const id = Number(info.lastInsertRowid);
  db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, 1, ?)')
    .run(id, opts.chainEnabled ?? 1);
  return id;
}

function addRequest(platform: string, modelId: string, modelDbId: number, atMs: number, opts: {
  status?: string; input?: number; output?: number; keyId?: number;
} = {}) {
  getDb().prepare(`
    INSERT INTO requests (platform, model_id, key_id, status, input_tokens, output_tokens, created_at, model_db_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(platform, modelId, opts.keyId ?? null, opts.status ?? 'success',
    opts.input ?? 100, opts.output ?? 50, sqliteUtc(atMs), modelDbId);
}

describe('parseHourlyLimit', () => {
  it('reads the hourly cap out of catalog labels', () => {
    expect(parseHourlyLimit('free · 200/hr per IP')).toBe(200);
    expect(parseHourlyLimit('free · 200/hr per IP (trial)')).toBe(200);
    expect(parseHourlyLimit('~2M (60-100/hr)')).toBe(100);
    expect(parseHourlyLimit('1200 per hour shared')).toBe(1200);
  });

  it('returns null when the label states no hourly cap', () => {
    expect(parseHourlyLimit('~6M')).toBeNull();
    expect(parseHourlyLimit('free · 40 RPM')).toBeNull();
    expect(parseHourlyLimit('')).toBeNull();
    expect(parseHourlyLimit(null)).toBeNull();
  });
});

describe('getLiveBudget', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  beforeEach(() => {
    const db = getDb();
    for (const t of ['provider_quota_observations', 'provider_quota_state', 'requests', 'fallback_config', 'models', 'api_keys']) {
      db.prepare(`DELETE FROM ${t}`).run();
    }
    // The seeded DB activates a default profile; these tests exercise the
    // fallback_config chain (the profile branch mirrors /token-usage).
    db.prepare(`DELETE FROM settings WHERE key = 'active_profile_id'`).run();
  });

  it('groups by provider then model, with live RPM/RPH/RPD/TPM windows and monthly tokens', () => {
    const now = Date.now();
    const groqKey = addKey('groq', null);
    const g1 = addModel('groq', 'gpt-oss-120b', { budget: '~6M', rpm: 30, rpd: 1000, tpm: 8000, rank: 1 });
    const kiloModel = addModel('kilo', 'kilo-auto/free', { budget: 'free · 200/hr per IP', rank: 2 });
    addKey('kilo', null);

    // 3 in the last minute, 2 more within the hour, 1 a day+ ago (month only).
    for (let i = 0; i < 3; i++) addRequest('groq', 'gpt-oss-120b', g1, now - i * 1000, { keyId: groqKey });
    for (let i = 0; i < 2; i++) addRequest('groq', 'gpt-oss-120b', g1, now - 30 * MIN - i, { keyId: groqKey });
    addRequest('groq', 'gpt-oss-120b', g1, now - 25 * HOUR, { keyId: groqKey });
    // An errored attempt inside the minute must not count.
    addRequest('groq', 'gpt-oss-120b', g1, now - 500, { status: 'error', keyId: groqKey });
    // Kilo traffic inside the hour, none in the minute.
    addRequest('kilo', 'kilo-auto/free', kiloModel, now - 10 * MIN, { input: 10, output: 5 });

    const live = getLiveBudget(now);
    const groq = live.providers.find(p => p.providerKey === 'groq')!;
    expect(groq).toBeTruthy();
    expect(groq.models).toHaveLength(1);
    const m = groq.models[0]!;
    expect(m.windows.rpm).toEqual({ used: 3, limit: 30 });
    expect(m.windows.rph).toEqual({ used: 5, limit: null });
    expect(m.windows.rpd).toEqual({ used: 5, limit: 1000 });
    expect(m.windows.tpm).toEqual({ used: 450, limit: 8000 });
    expect(m.windows.tpd.limit).toBeNull();
    expect(m.monthly).toEqual({ budget: 6_000_000, used: 900, remaining: 6_000_000 - 900 });

    const kilo = live.providers.find(p => p.providerKey === 'kilo')!;
    expect(kilo.models[0]!.windows.rph).toEqual({ used: 1, limit: 200 });
    expect(kilo.models[0]!.monthly.budget).toBe(0);

    expect(live.totals.monthlyBudget).toBe(6_000_000);
    expect(live.totals.monthlyUsed).toBe(900 + 15);
  });

  it('keeps two AMD custom endpoints apart and surfaces the points budget per endpoint', () => {
    const now = Date.now();
    const amdDevBase = 'https://developer.amd.com.cn/radeon/api/v1';
    const tokenlabBase = 'https://api.tokenlab.amd.com/v1';
    const amdKey = addKey('custom', amdDevBase, 'developer.amd.com.cn');
    addKey('custom', tokenlabBase, 'api.tokenlab.amd.com');
    addModel('custom', 'DeepSeek-V4-Flash', { endpointScope: amdDevBase });
    addModel('custom', 'DeepSeek-V4-Flash', { endpointScope: tokenlabBase });

    recordQuotaObservation({
      platform: 'custom', keyId: amdKey, quotaPoolKey: 'custom::account', metric: 'credits',
      limit: 1, remaining: 0.565, resetAt: new Date(now + 4 * HOUR).toISOString(),
      source: 'quota_api', notes: 'AMD Radeon daily points budget (USD)',
    });

    const live = getLiveBudget(now);
    const amdProviders = live.providers.filter(p => p.platform === 'custom');
    expect(amdProviders).toHaveLength(2);
    const dev = amdProviders.find(p => p.endpointScope === amdDevBase)!;
    expect(dev.label).toBe('developer.amd.com.cn');
    expect(dev.models.map(m => m.modelId)).toEqual(['DeepSeek-V4-Flash']);
    expect(dev.reported).toHaveLength(1);
    expect(dev.reported[0]).toMatchObject({ metric: 'credits', limit: 1, remaining: 0.565 });
    const lab = amdProviders.find(p => p.endpointScope === tokenlabBase)!;
    expect(lab.reported).toEqual([]);
  });

  it('replenishes a reported window whose reset has passed, and drops empty probe rows', () => {
    const now = Date.now();
    const groqKey = addKey('groq', null);
    addModel('groq', 'gpt-oss-120b', { budget: '~6M' });

    recordQuotaObservation({
      platform: 'groq', keyId: groqKey, quotaPoolKey: 'groq::account', metric: 'requests',
      limit: 6000, remaining: 0, resetAt: new Date(now - HOUR).toISOString(), source: 'header',
    });
    recordQuotaObservation({
      platform: 'groq', keyId: groqKey, quotaPoolKey: 'groq::account', metric: 'tokens',
      limit: null, remaining: null, source: 'probe', notes: 'no quota headers exposed',
    });

    const live = getLiveBudget(now);
    const groq = live.providers.find(p => p.providerKey === 'groq')!;
    expect(groq.reported).toHaveLength(1);
    expect(groq.reported[0]).toMatchObject({ metric: 'requests', limit: 6000, remaining: 6000, resetAt: null });

    // A second, newer reading of the same metric (another pool on the key)
    // wins the picker outright — no replenishment, its own remaining stands.
    recordQuotaObservation({
      platform: 'groq', keyId: groqKey, quotaPoolKey: 'groq::model-x', metric: 'requests',
      limit: 6000, remaining: 5000, resetAt: new Date(now + HOUR).toISOString(), source: 'header',
    });
    const live2 = getLiveBudget(now);
    const groq2 = live2.providers.find(p => p.providerKey === 'groq')!;
    expect(groq2.reported).toHaveLength(1);
    expect(groq2.reported[0]).toMatchObject({ metric: 'requests', limit: 6000, remaining: 5000 });
  });

  it('exposes pausedUntil from active cooldowns, keyed to the row\'s own key', () => {
    const now = Date.now();
    const groqKey = addKey('groq', null);
    const paused = addModel('groq', 'paused-model', { rank: 1 });
    addModel('groq', 'live-model', { rank: 2 });
    const expiry = now + 30 * MIN;
    getDb().prepare(`
      INSERT INTO rate_limit_cooldowns (platform, model_id, key_id, expires_at_ms, source, set_at_ms)
      VALUES ('groq', 'paused-model', ?, ?, 'heuristic', ?)
    `).run(groqKey, expiry, now);

    const live = getLiveBudget(now);
    const groq = live.providers.find(p => p.providerKey === 'groq')!;
    const byName = new Map(groq.models.map(m => [m.modelId, m]));
    expect(byName.get('paused-model')!.pausedUntil).toBe(new Date(expiry).toISOString());
    expect(byName.get('live-model')!.pausedUntil).toBeNull();
    void paused;
  });

  it('meters the Kilo hourly pool and the OpenRouter daily free pool from the ledger', () => {
    const now = Date.now();
    const kiloKey = addKey('kilo', null);
    const kiloModel = addModel('kilo', 'kilo-auto/free', { rank: 1 });
    addRequest('kilo', 'kilo-auto/free', kiloModel, now - 5 * MIN, { keyId: kiloKey });
    addRequest('kilo', 'kilo-auto/free', kiloModel, now - 10 * MIN, { keyId: kiloKey });
    addRequest('kilo', 'kilo-auto/free', kiloModel, now - 2 * HOUR, { keyId: kiloKey }); // outside the hour
    addRequest('kilo', 'kilo-auto/free', kiloModel, now - 1 * MIN, { keyId: kiloKey, status: 'error' });

    const orKey = addKey('openrouter', null);
    const orModel = addModel('openrouter', 'acme/model:free', { rank: 1 });
    for (let i = 0; i < 3; i++) addRequest('openrouter', 'acme/model:free', orModel, now - i * 1000, { keyId: orKey });

    process.env.OPENROUTER_FREE_DAILY_CAP = '3';
    try {
      const live = getLiveBudget(now);
      const kilo = live.providers.find(p => p.providerKey === 'kilo')!;
      expect(kilo.poolUsage).toMatchObject({ used: 3, limit: 200, window: 'hour', exhausted: false });
      const or = live.providers.find(p => p.providerKey === 'openrouter')!;
      expect(or.poolUsage).toMatchObject({ used: 3, limit: 3, window: 'day', exhausted: true });
    } finally {
      delete process.env.OPENROUTER_FREE_DAILY_CAP;
    }
  });

  it('meters the NVIDIA endpoint pool per minute without a per-model rpm limit', () => {
    const now = Date.now();
    const nvKey = addKey('custom', 'https://integrate.api.nvidia.com/v1', 'integrate.api.nvidia.com');
    const nvModel = addModel('custom', 'acme/big-model', { rank: 1, endpointScope: 'https://integrate.api.nvidia.com/v1' });
    addRequest('custom', 'acme/big-model', nvModel, now - 10 * 1000, { keyId: nvKey });
    addRequest('custom', 'acme/big-model', nvModel, now - 70 * 1000, { keyId: nvKey }); // outside the minute

    const live = getLiveBudget(now);
    const nv = live.providers.find(p => p.endpointScope === 'https://integrate.api.nvidia.com/v1')!;
    expect(nv.poolUsage).toMatchObject({ used: 1, limit: 40, window: 'minute', exhausted: false });
    // Display-only: the payload synthesizes the 40 RPM window for the bar
    // and rows, but the stored row carries no rpm limit (no routing gate).
    expect(nv.models[0]!.windows.rpm.limit).toBe(40);
    expect(nv.models[0]!.windows.rpm.used).toBe(1);
    const dbRow = getDb().prepare('SELECT rpm_limit FROM models WHERE id=?').get(nv.models[0]!.modelDbId) as { rpm_limit: number | null };
    expect(dbRow.rpm_limit).toBeNull();
  });

  it('lists chain-disabled models dimmed but out of the totals', () => {
    const now = Date.now();
    addKey('groq', null);
    addModel('groq', 'on-model', { budget: '~6M', rank: 1 });
    addModel('groq', 'off-model', { budget: '~6M', rank: 2, chainEnabled: 0 });

    const live = getLiveBudget(now);
    const groq = live.providers.find(p => p.providerKey === 'groq')!;
    expect(groq.models.map(m => m.displayName)).toEqual(['on-model', 'off-model']);
    expect(groq.models[1]!.enabled).toBe(false);
    expect(groq.monthly.budget).toBe(6_000_000);
    expect(live.totals.monthlyBudget).toBe(6_000_000);
  });
});
