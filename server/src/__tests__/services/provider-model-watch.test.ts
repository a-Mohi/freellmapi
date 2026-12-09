import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import {
  runProviderModelWatch,
  listWatchedModels,
  startProviderModelWatch,
  providerModelWatchIntervalMs,
} from '../../services/provider-model-watch.js';
import { discoverProviderModels } from '../../services/model-discovery.js';
import { recordCustomModelTombstone } from '../../services/custom-model-tombstone.js';
import { endpointScopeForBaseUrl } from '../../lib/endpoint-scope.js';

// The watch talks to the outside world only through discoverProviderModels;
// stub it so each test controls what a provider "serves" today.
vi.mock('../../services/model-discovery.js', async () => {
  const actual = await vi.importActual('../../services/model-discovery.js');
  return { ...actual, discoverProviderModels: vi.fn() };
});

vi.mock('../../lib/crypto.js', async () => {
  const actual = await vi.importActual('../../lib/crypto.js');
  return { ...actual, decrypt: vi.fn(() => 'mocked-api-key') };
});

vi.mock('../../lib/proxy.js', async () => {
  const actual = await vi.importActual('../../lib/proxy.js');
  return { ...actual, withKeyProxy: vi.fn((_url: unknown, fn: () => unknown) => fn()) };
});

const ORIGINAL_WATCH = process.env.PROVIDER_MODEL_WATCH;
const ORIGINAL_INTERVAL = process.env.PROVIDER_MODEL_WATCH_INTERVAL_MS;
const ORIGINAL_AUTOADD = process.env.PROVIDER_MODEL_WATCH_AUTOADD;

function addBuiltinKey(platform: string): void {
  getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
    VALUES (?, 'k', 'enc', 'iv', 'tag', 'healthy', 1, NULL)
  `).run(platform);
}

function addCustomKey(baseUrl: string): void {
  getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
    VALUES ('custom', 'k', 'enc', 'iv', 'tag', 'healthy', 1, ?)
  `).run(baseUrl);
}

function registeredIds(): string[] {
  return (getDb().prepare('SELECT model_id FROM models').all() as { model_id: string }[]).map(r => r.model_id);
}

const discover = discoverProviderModels as unknown as ReturnType<typeof vi.fn>;

describe('provider model watch', () => {
  beforeEach(() => {
    process.env.DEV_MODE = 'true';
    process.env.NODE_ENV = 'test';
    initDb(':memory:');
    // initDb seeds the real catalog; wipe it so each test controls its rows.
    getDb().exec('DELETE FROM fallback_config; DELETE FROM api_keys; DELETE FROM models; DELETE FROM requests;');
    vi.clearAllMocks();
  });

  afterEach(() => {
    if (ORIGINAL_WATCH === undefined) delete process.env.PROVIDER_MODEL_WATCH;
    else process.env.PROVIDER_MODEL_WATCH = ORIGINAL_WATCH;
    if (ORIGINAL_INTERVAL === undefined) delete process.env.PROVIDER_MODEL_WATCH_INTERVAL_MS;
    else process.env.PROVIDER_MODEL_WATCH_INTERVAL_MS = ORIGINAL_INTERVAL;
    if (ORIGINAL_AUTOADD === undefined) delete process.env.PROVIDER_MODEL_WATCH_AUTOADD;
    else process.env.PROVIDER_MODEL_WATCH_AUTOADD = ORIGINAL_AUTOADD;
  });

  it('does nothing with no configured keys', async () => {
    const result = await runProviderModelWatch(getDb());
    expect(result.platforms).toBe(0);
    expect(result.unseen).toBe(0);
    expect(discover).not.toHaveBeenCalled();
  });

  it('records unregistered models; un-priced ones stay notify-only (not auto-added)', async () => {
    addCustomKey('https://relay.example');
    discover.mockResolvedValue([
      { id: 'brand-new-chat', ownedBy: null },
      { id: 'text-embedding-3', ownedBy: null, kind: 'embedding' },
    ]);

    const result = await runProviderModelWatch(getDb());

    expect(result.platforms).toBe(1);
    expect(result.unseen).toBe(1); // the embedding id is skipped
    expect(result.new).toBe(1);
    expect(result.added).toBe(0); // no price → not confirmed free → not auto-added
    expect(listWatchedModels(getDb()).map(m => m.modelId)).toEqual(['brand-new-chat']);
    expect(registeredIds()).toEqual([]);
  });

  it('auto-adds and enables provider-marked-free models', async () => {
    addCustomKey('https://relay.example');
    discover.mockResolvedValue([
      { id: 'free-a', ownedBy: null, isFree: true },
      { id: 'paid-b', ownedBy: null, isFree: false },
      { id: 'unknown-c', ownedBy: null },
    ]);

    const result = await runProviderModelWatch(getDb());

    // Only the confirmed-free model is registered; paid and unknown are not.
    expect(result.added).toBe(1);
    const rows = getDb().prepare("SELECT model_id, enabled FROM models WHERE platform = 'custom'").all() as { model_id: string; enabled: number }[];
    expect(rows.map(r => r.model_id)).toEqual(['free-a']);
    expect(rows[0]!.enabled).toBe(1);
    // Registered now, so it drops out of the notify list on the next look.
    const reg = getDb().prepare("SELECT 1 FROM fallback_config WHERE model_db_id = (SELECT id FROM models WHERE model_id = 'free-a')").get();
    expect(reg).toBeTruthy();
  });

  it('does not auto-add when PROVIDER_MODEL_WATCH_AUTOADD is off', async () => {
    process.env.PROVIDER_MODEL_WATCH_AUTOADD = 'off';
    addCustomKey('https://relay.example');
    discover.mockResolvedValue([{ id: 'free-a', ownedBy: null, isFree: true }]);

    const result = await runProviderModelWatch(getDb());

    expect(result.added).toBe(0);
    expect(registeredIds()).toEqual([]);
    expect(listWatchedModels(getDb()).map(m => m.modelId)).toEqual(['free-a']);
  });

  it('does not report a model that is already registered locally', async () => {
    addBuiltinKey('groq');
    getDb().prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, enabled, endpoint_scope)
      VALUES ('groq', 'known-model', 'known-model', 50, 50, 'Medium', 1, '')
    `).run();
    discover.mockResolvedValue([
      { id: 'known-model', ownedBy: null },
      { id: 'surprise-model', ownedBy: null },
    ]);

    const result = await runProviderModelWatch(getDb());

    expect(result.unseen).toBe(1);
    expect(listWatchedModels(getDb()).map(m => m.modelId)).toEqual(['surprise-model']);
  });

  it('counts a repeated pass as seen-not-new and drops rows that vanish', async () => {
    addBuiltinKey('groq');
    discover.mockResolvedValue([{ id: 'a', ownedBy: null }]);
    await runProviderModelWatch(getDb());

    discover.mockResolvedValue([{ id: 'a', ownedBy: null }]);
    const second = await runProviderModelWatch(getDb());
    expect(second.new).toBe(0);
    expect(second.unseen).toBe(1);

    discover.mockResolvedValue([]);
    const third = await runProviderModelWatch(getDb());
    expect(third.cleared).toBe(1);
    expect(listWatchedModels(getDb())).toEqual([]);
    expect(listWatchedModels(getDb(), { includeGone: true }).length).toBe(1);
  });

  it('scans every custom endpoint separately and auto-adds its eligible chat models with context', async () => {
    const amd = 'https://developer.amd.com.cn/radeon/api/v1';
    const tokenlab = 'https://api.tokenlab.amd.com/v1';
    addCustomKey(amd);
    addCustomKey(tokenlab);
    discover.mockImplementation(async (_provider: unknown, _key: string, label: string) => {
      if (label === amd) return [{ id: 'DeepSeek-V4-Flash', ownedBy: null, contextWindow: 1048576, isFree: false, priceNote: '$0.14/M in' }];
      if (label === tokenlab) return [{ id: 'Qwen3.8-27B', ownedBy: null, contextWindow: 262144 }];
      return [];
    });

    const result = await runProviderModelWatch(getDb());

    expect(result.platforms).toBe(2);
    expect(result.added).toBe(2);
    expect(result.failures).toEqual([]);
    const rows = getDb().prepare("SELECT model_id, endpoint_scope, context_window FROM models WHERE platform='custom' ORDER BY endpoint_scope").all() as { model_id: string; endpoint_scope: string; context_window: number }[];
    expect(rows.map(r => r.model_id)).toEqual(['Qwen3.8-27B', 'DeepSeek-V4-Flash']);
    expect(rows.find(r => r.model_id === 'DeepSeek-V4-Flash')?.context_window).toBe(1048576);
  });

  it('never auto-adds decision, tombstoned, tiny-context, or known sub-27B custom models', async () => {
    const base = 'https://relay.example';
    const scope = endpointScopeForBaseUrl(base);
    addCustomKey(base);
    getDb().prepare(`
      INSERT INTO media_models (platform, model_id, display_name, modality, priority, enabled, quota_label, endpoint_scope, source, decision_format)
      VALUES ('custom', 'Clef', 'Clef', 'decision', 1, 1, 'test', ?, 'user', 'systemone')
    `).run(scope);
    recordCustomModelTombstone(getDb(), scope, 'deleted-model');
    discover.mockResolvedValue([
      { id: 'Clef', ownedBy: null, contextWindow: 262144, isFree: false },
      { id: 'new-decider', ownedBy: null, contextWindow: 262144, isFree: false, decision: true },
      { id: 'deleted-model', ownedBy: null, contextWindow: 262144, isFree: false },
      { id: 'MiniCPM5-2B', ownedBy: null, contextWindow: 262144, isFree: true },
      { id: 'tiny-context', ownedBy: null, contextWindow: 32000, isFree: true },
      { id: 'good-chat', ownedBy: null, contextWindow: 262144, isFree: false },
    ]);

    const result = await runProviderModelWatch(getDb());

    expect(result.added).toBe(1);
    expect(registeredIds()).toEqual(['good-chat']);
    expect(listWatchedModels(getDb()).map(m => m.modelId)).not.toContain('Clef');
    expect(listWatchedModels(getDb()).map(m => m.modelId)).not.toContain('new-decider');
  });

  it('hides watch rows for providers whose key was removed or disabled', async () => {
    addCustomKey('https://relay.example');
    discover.mockResolvedValue([{ id: 'seen-model', ownedBy: null, contextWindow: 262144, isFree: true }]);
    await runProviderModelWatch(getDb());
    expect(listWatchedModels(getDb()).map(m => m.modelId)).toEqual(['seen-model']);

    // The key is deleted: the scanner will never reach this endpoint again, so
    // its stale observation must not keep surfacing in the panel.
    getDb().prepare("DELETE FROM api_keys WHERE platform = 'custom'").run();
    expect(listWatchedModels(getDb())).toEqual([]);
  });

  it('labels custom watch rows with the endpoint key label, not the raw platform', async () => {
    // Two custom endpoints: one with an operator label, one without (host fallback).
    getDb().prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
      VALUES ('custom', 'AMD Dev Relay', 'enc', 'iv', 'tag', 'healthy', 1, ?)
    `).run('https://amd-dev.example/v1');
    addCustomKey('https://relay.example/v1');
    discover.mockResolvedValue([{ id: 'seen-model', ownedBy: null, contextWindow: 262144, isFree: true }]);
    await runProviderModelWatch(getDb());
    const byScope = new Map(listWatchedModels(getDb()).map(m => [m.endpointScope, m.providerLabel]));
    expect(byScope.get('https://amd-dev.example/v1')).toBe('AMD Dev Relay');
    // addCustomKey labels its key 'k', which wins over the host fallback.
    expect(byScope.get('https://relay.example/v1')).toBe('k');
  });

  it('a failing provider does not stop the others and clears nothing', async () => {
    addBuiltinKey('groq');
    addBuiltinKey('mistral');
    discover
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce([{ id: 'm1', ownedBy: null }]);

    const result = await runProviderModelWatch(getDb());

    expect(result.failures.some(f => f.error.includes('boom'))).toBe(true);
    expect(listWatchedModels(getDb()).map(m => m.modelId)).toEqual(['m1']);
  });

  it('is disabled by PROVIDER_MODEL_WATCH=off', async () => {
    process.env.PROVIDER_MODEL_WATCH = 'off';
    addBuiltinKey('groq');
    discover.mockResolvedValue([{ id: 'x', ownedBy: null }]);
    const result = await runProviderModelWatch(getDb());
    expect(result.platforms).toBe(0);
    expect(discover).not.toHaveBeenCalled();
  });

  it('registers a scheduler job and honours an explicit interval', () => {
    process.env.PROVIDER_MODEL_WATCH_INTERVAL_MS = '60000';
    expect(providerModelWatchIntervalMs()).toBe(60000);
    const cancelBoot = vi.fn();
    const cancelEvery = vi.fn();
    const after = vi.fn(() => cancelBoot);
    const every = vi.fn(() => cancelEvery);
    const stop = startProviderModelWatch(getDb(), { every, after } as never);
    expect(after).toHaveBeenCalledOnce();
    expect(after.mock.calls[0]![0]).toBe(30000);
    expect(every).toHaveBeenCalledOnce();
    expect(every.mock.calls[0]![0]).toBe(60000);
    expect(typeof stop).toBe('function');
    stop?.();
    expect(cancelBoot).toHaveBeenCalledOnce();
    expect(cancelEvery).toHaveBeenCalledOnce();
  });

  it('returns null from the scheduler when disabled', () => {
    process.env.PROVIDER_MODEL_WATCH = 'off';
    expect(startProviderModelWatch(getDb(), { every: vi.fn(), after: vi.fn() } as never)).toBeNull();
  });

  // ── Stealth codename models + provider-delist removal sync ──

  it('auto-adds a stealth model even when not marked free, as Frontier class', async () => {
    addBuiltinKey('kilo');
    discover.mockResolvedValue([{ id: 'stealth/glyph-cluster', ownedBy: null, contextWindow: 262144, isFree: false }]);
    const result = await runProviderModelWatch(getDb());
    expect(result.added).toBe(1);
    const row = getDb().prepare("SELECT size_label, enabled, source FROM models WHERE platform='kilo' AND model_id='stealth/glyph-cluster'").get() as any;
    expect(row.size_label).toBe('Frontier');
    expect(row.enabled).toBe(1);
    expect(row.source).toBe('discovered');
  });

  it('disables an auto-added model when the provider delists it, and re-enables it if it returns', async () => {
    addCustomKey('https://relay.example/v1');
    const served = [{ id: 'ephemeral-model', ownedBy: null, contextWindow: 262144, isFree: true }];
    discover.mockResolvedValue(served);
    await runProviderModelWatch(getDb());
    const row1 = getDb().prepare("SELECT id, enabled FROM models WHERE model_id='ephemeral-model'").get() as any;
    expect(row1.enabled).toBe(1);
    const chain1 = getDb().prepare('SELECT enabled FROM fallback_config WHERE model_db_id=?').get(row1.id) as any;
    expect(chain1.enabled).toBe(1);

    // Provider stops listing it: gone in the watch, out of the chain.
    discover.mockResolvedValue([]);
    const delist = await runProviderModelWatch(getDb());
    expect(delist.removed).toBe(1);
    expect((getDb().prepare('SELECT enabled FROM models WHERE id=?').get(row1.id) as any).enabled).toBe(0);
    expect((getDb().prepare('SELECT enabled FROM fallback_config WHERE model_db_id=?').get(row1.id) as any).enabled).toBe(0);

    // It reappears: the sync re-enables its own disabling.
    discover.mockResolvedValue(served);
    await runProviderModelWatch(getDb());
    expect((getDb().prepare('SELECT enabled FROM models WHERE id=?').get(row1.id) as any).enabled).toBe(1);
    expect((getDb().prepare('SELECT enabled FROM fallback_config WHERE model_db_id=?').get(row1.id) as any).enabled).toBe(1);
  });

  it('does not re-enable a model the operator switched off themselves', async () => {
    addCustomKey('https://relay.example/v1');
    const served = [{ id: 'operator-model', ownedBy: null, contextWindow: 262144, isFree: true }];
    discover.mockResolvedValue(served);
    await runProviderModelWatch(getDb());
    const row = getDb().prepare("SELECT id, enabled FROM models WHERE model_id='operator-model'").get() as any;
    // Operator turns it off BEFORE any delisting.
    getDb().prepare('UPDATE models SET enabled=0 WHERE id=?').run(row.id);
    getDb().prepare('UPDATE fallback_config SET enabled=0 WHERE model_db_id=?').run(row.id);

    discover.mockResolvedValue([]);
    const delist = await runProviderModelWatch(getDb());
    expect(delist.removed).toBe(0); // already off: nothing for the sync to own

    discover.mockResolvedValue(served);
    await runProviderModelWatch(getDb());
    expect((getDb().prepare('SELECT enabled FROM models WHERE id=?').get(row.id) as any).enabled).toBe(0);
  });

  it('never delist-disables a registered model that the provider still lists', async () => {
    addBuiltinKey('groq');
    // Pass 1: unregistered + not free -> watch row only, no registration.
    discover.mockResolvedValue([{ id: 'still-live-model', ownedBy: null, contextWindow: 262144, isFree: false }]);
    await runProviderModelWatch(getDb());
    expect(registeredIds()).not.toContain('still-live-model');
    // Operator registers it by hand (source user, enabled).
    getDb().prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, enabled, source)
      VALUES ('groq', 'still-live-model', 'Still Live', 10, 10, 'Large', 1, 'user')
    `).run();
    // Pass 2: still listed. The pre-existing watch row must not mark it gone.
    const result = await runProviderModelWatch(getDb());
    expect(result.removed).toBe(0);
    expect((getDb().prepare("SELECT enabled FROM models WHERE model_id='still-live-model'").get() as any).enabled).toBe(1);
  });

  it('leaves catalog-owned rows alone when the provider delists them', async () => {
    addBuiltinKey('groq');
    getDb().prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, enabled, source)
      VALUES ('groq', 'catalog-model', 'Catalog Model', 10, 10, 'Large', 1, 'catalog')
    `).run();
    discover.mockResolvedValue([{ id: 'catalog-model', ownedBy: null, contextWindow: 262144, isFree: true }]);
    await runProviderModelWatch(getDb());
    discover.mockResolvedValue([]);
    await runProviderModelWatch(getDb());
    expect((getDb().prepare("SELECT enabled FROM models WHERE model_id='catalog-model'").get() as any).enabled).toBe(1);
  });
});
