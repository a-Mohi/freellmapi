import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import {
  runProviderModelWatch,
  listWatchedModels,
  startProviderModelWatch,
  providerModelWatchIntervalMs,
} from '../../services/provider-model-watch.js';
import { discoverProviderModels } from '../../services/model-discovery.js';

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
  });

  it('does nothing with no configured keys', async () => {
    const result = await runProviderModelWatch(getDb());
    expect(result.platforms).toBe(0);
    expect(result.unseen).toBe(0);
    expect(discover).not.toHaveBeenCalled();
  });

  it('records unregistered models and never writes to the models table', async () => {
    addCustomKey('https://relay.example');
    discover.mockResolvedValue([
      { id: 'brand-new-chat', ownedBy: null },
      { id: 'text-embedding-3', ownedBy: null, kind: 'embedding' },
    ]);

    const result = await runProviderModelWatch(getDb());

    expect(result.platforms).toBe(1);
    expect(result.unseen).toBe(1); // the embedding id is skipped
    expect(result.new).toBe(1);
    expect(listWatchedModels(getDb()).map(m => m.modelId)).toEqual(['brand-new-chat']);
    // Notify-only: nothing became routable.
    expect(registeredIds()).toEqual([]);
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

  it('a failing provider does not stop the others and clears nothing', async () => {
    addBuiltinKey('groq');
    addBuiltinKey('mistral');
    discover
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce([{ id: 'm1', ownedBy: null }]);

    const result = await runProviderModelWatch(getDb());

    expect(result.failures.some(f => f.error === 'boom')).toBe(true);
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
    const every = vi.fn(() => () => {});
    const stop = startProviderModelWatch(getDb(), { every } as never);
    expect(every).toHaveBeenCalledOnce();
    expect(typeof stop).toBe('function');
  });

  it('returns null from the scheduler when disabled', () => {
    process.env.PROVIDER_MODEL_WATCH = 'off';
    expect(startProviderModelWatch(getDb(), { every: vi.fn() } as never)).toBeNull();
  });
});
