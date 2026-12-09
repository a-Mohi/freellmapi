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
  res.json({
    enabled: providerModelWatchEnabled(),
    intervalMs: providerModelWatchIntervalMs(),
    models: listWatchedModels(getDb(), { includeGone }),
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
