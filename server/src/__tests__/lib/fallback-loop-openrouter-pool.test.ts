import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

// OpenRouter's :free models share ONE daily request pool ("Rate limit
// exceeded: free-models-per-day"). Per-model cooldowns made the router
// re-pick a sibling and pay the same dead 429 per model, and the dashboard
// showed a misleading mix of Paused/Failed/Pass over what is really one
// exhausted pool. The pool must bench together until the UTC reset.

vi.mock('../../services/health.js', () => ({
  checkKeyHealth: vi.fn(),
  markKeyHealthyFromRequest: vi.fn(),
}));

import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import {
  newFallbackState,
  recordRetryableFailure,
  isOpenRouterFreePoolExhausted,
  msUntilNextUtcMidnight,
  resetModelFailureWindows,
} from '../../lib/fallback-loop.js';
import { isOnCooldown, getActiveCooldownsForKeys, clearCooldownsForKey } from '../../services/ratelimit.js';
import type { RouteResult } from '../../services/router.js';

const PLATFORM = 'openrouter';
let keyA = 0;
let keyB = 0;
let freeModels: { id: number; model_id: string }[] = [];
let paidModel: { id: number; model_id: string } = { id: 0, model_id: '' };
let routerModel: { id: number; model_id: string } = { id: 0, model_id: '' };

function insertKey(label: string): number {
  const { encrypted, iv, authTag } = encrypt(`test-${label}`);
  const info = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, ?, ?, ?, ?, 'healthy', 1)
  `).run(PLATFORM, label, encrypted, iv, authTag);
  return Number(info.lastInsertRowid);
}

function insertModel(modelId: string): { id: number; model_id: string } {
  const info = getDb().prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, enabled)
    VALUES ('openrouter', ?, ?, 50, 50, 'Large', 1)
  `).run(modelId, modelId);
  return { id: Number(info.lastInsertRowid), model_id: modelId };
}

function routeFor(model: { id: number; model_id: string }, keyId: number): RouteResult {
  return {
    provider: {} as any,
    modelId: model.model_id,
    modelDbId: model.id,
    apiKey: 'k',
    keyId,
    platform: PLATFORM,
    displayName: model.model_id,
    rpdLimit: null,
    tpdLimit: null,
  };
}

// The exact wording OpenRouter returns once the 50/day free pool is spent
// (URL redacted upstream by the proxy).
const POOL_429 = () => Object.assign(
  new Error('OpenRouter API error 429: Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day'),
  { status: 429 },
);
const MINUTE_429 = () => Object.assign(
  new Error('OpenRouter API error 429: Rate limit exceeded'),
  { status: 429 },
);

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  const db = getDb();
  db.prepare('DELETE FROM api_keys').run();
  keyA = insertKey('key-a');
  keyB = insertKey('key-b');
  freeModels = [
    insertModel('acme/alpha-model:free'),
    insertModel('acme/beta-model:free'),
    insertModel('acme/gamma-model:free'),
  ];
  paidModel = insertModel('acme/paid-model');
  routerModel = insertModel('openrouter/free');
});

beforeEach(() => {
  clearCooldownsForKey(keyA);
  clearCooldownsForKey(keyB);
  resetModelFailureWindows();
});

describe('isOpenRouterFreePoolExhausted', () => {
  it('matches the free-models-per-day pool wording on a :free model', () => {
    expect(isOpenRouterFreePoolExhausted(routeFor(freeModels[0], keyA), POOL_429())).toBe(true);
  });

  it('ignores a plain per-minute 429 with no pool wording', () => {
    expect(isOpenRouterFreePoolExhausted(routeFor(freeModels[0], keyA), MINUTE_429())).toBe(false);
  });

  it('ignores the same wording from a paid model or another platform', () => {
    expect(isOpenRouterFreePoolExhausted(routeFor(paidModel, keyA), POOL_429())).toBe(false);
    // openrouter/free has its own limit and kept serving while the :free
    // pool was exhausted: it must never trigger (or join) the pool bench.
    expect(isOpenRouterFreePoolExhausted(routeFor(routerModel, keyA), POOL_429())).toBe(false);
    const groq = routeFor(freeModels[0], keyA);
    (groq as any).platform = 'groq';
    expect(isOpenRouterFreePoolExhausted(groq, POOL_429())).toBe(false);
  });
});

describe('the OpenRouter free pool benches together until UTC midnight', () => {
  it('benches every :free sibling on the failing key, and no paid model', () => {
    const state = newFallbackState();
    recordRetryableFailure(routeFor(freeModels[0], keyA), POOL_429(), state);

    for (const m of freeModels) {
      expect(isOnCooldown(PLATFORM, m.model_id, keyA), m.model_id).toBe(true);
      expect(state.skipKeys.has(`${PLATFORM}:${m.model_id}:${keyA}`), m.model_id).toBe(true);
    }
    expect(isOnCooldown(PLATFORM, paidModel.model_id, keyA)).toBe(false);
    expect(isOnCooldown(PLATFORM, routerModel.model_id, keyA)).toBe(false);

    // Expiry is the next UTC midnight, not the transient ladder.
    const expected = msUntilNextUtcMidnight();
    const cds = getActiveCooldownsForKeys([keyA]).get(keyA) ?? [];
    for (const m of freeModels) {
      const cd = cds.find(c => c.modelId === m.model_id);
      expect(cd, m.model_id).toBeDefined();
      expect(Math.abs((cd!.expiresAtMs - Date.now()) - expected)).toBeLessThan(5_000);
      expect(new Date(cd!.expiresAtMs).getUTCHours()).toBe(0);
      expect(new Date(cd!.expiresAtMs).getUTCMinutes()).toBe(0);
    }
  });

  it('leaves a sibling key\'s pool alone', () => {
    recordRetryableFailure(routeFor(freeModels[0], keyA), POOL_429(), newFallbackState());
    for (const m of freeModels) {
      expect(isOnCooldown(PLATFORM, m.model_id, keyB), m.model_id).toBe(false);
    }
  });

  it('benches openrouter/free separately when it hits its own limit', () => {
    // A plain 429 on the router model benches only that model+key...
    recordRetryableFailure(routeFor(routerModel, keyA), MINUTE_429(), newFallbackState());
    expect(isOnCooldown(PLATFORM, routerModel.model_id, keyA)).toBe(true);
    for (const m of freeModels) {
      expect(isOnCooldown(PLATFORM, m.model_id, keyA), m.model_id).toBe(false);
    }
  });

  it('even a pool-worded 429 on openrouter/free benches only itself, not the pool', () => {
    // The daily-quota decision still benches the router model to UTC
    // midnight on its own; the pool branch must not fire for it.
    recordRetryableFailure(routeFor(routerModel, keyA), POOL_429(), newFallbackState());
    expect(isOnCooldown(PLATFORM, routerModel.model_id, keyA)).toBe(true);
    for (const m of freeModels) {
      expect(isOnCooldown(PLATFORM, m.model_id, keyA), m.model_id).toBe(false);
    }
    const cds = getActiveCooldownsForKeys([keyA]).get(keyA) ?? [];
    const cd = cds.find(c => c.modelId === routerModel.model_id);
    expect(cd).toBeDefined();
    expect(new Date(cd!.expiresAtMs).getUTCHours()).toBe(0);
  });

  it('keeps a plain per-minute 429 on the per-model path', () => {
    recordRetryableFailure(routeFor(freeModels[0], keyA), MINUTE_429(), newFallbackState());
    expect(isOnCooldown(PLATFORM, freeModels[0].model_id, keyA)).toBe(true);
    expect(isOnCooldown(PLATFORM, freeModels[1].model_id, keyA)).toBe(false);
    expect(isOnCooldown(PLATFORM, freeModels[2].model_id, keyA)).toBe(false);
  });
});
