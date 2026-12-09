import { Router } from 'express';
import type { Request, Response } from 'express';
import { getDb } from '../db/index.js';
import {
  listWatchedModels,
  runProviderModelWatch,
  providerModelWatchEnabled,
  providerModelWatchIntervalMs,
} from '../services/provider-model-watch.js';

// ── Provider model watch (#custom fork feature) ─────────────────────────────
//
// Notify-only view of models the operator's providers serve that the local
// catalog has not registered yet. The periodic pass runs in the background;
// POST /check runs one on demand (dashboard "Check now"), so an operator does
// not have to wait for the timer.
export const providerWatchRouter = Router();

providerWatchRouter.get('/', (req: Request, res: Response) => {
  const includeGone = req.query.includeGone === '1' || req.query.includeGone === 'true';
  // Price filter. `free` (default) keeps only models the upstream marks free;
  // `free-or-unknown` adds models with no advertised price (Zhipu, apinex and
  // some others); `all` returns everything, including clearly paid models. The
  // dashboard needs the full set to show accurate tab counts, so it asks `all`.
  const priceRaw = String(req.query.price ?? 'free');
  const price = priceRaw === 'all' || priceRaw === 'free-or-unknown' ? priceRaw : 'free';
  const models = listWatchedModels(getDb(), { includeGone }).filter(m =>
    price === 'all' ? true : price === 'free-or-unknown' ? m.isFree !== false : m.isFree === true,
  );
  res.json({
    enabled: providerModelWatchEnabled(),
    intervalMs: providerModelWatchIntervalMs(),
    price,
    models,
  });
});

// One synchronous pass. Bounded by the per-endpoint timeout in discovery, so a
// handful of configured providers finishes in seconds.
providerWatchRouter.post('/check', async (_req: Request, res: Response) => {
  try {
    const result = await runProviderModelWatch(getDb());
    res.json({ result, models: listWatchedModels(getDb()) });
  } catch (err: any) {
    res.status(502).json({ error: { message: err?.message ?? String(err), type: 'provider_watch_error' } });
  }
});
