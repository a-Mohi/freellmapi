import { Router } from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { listDecisionModels, runDecision, setDecisionModelEnabled, DecisionError } from '../services/decision.js';
import { discoverDecisionModels } from '../services/decision-discovery.js';

// Dashboard: the Models → Decision page. Models come from the catalog's
// decisionModels registry; this lists them with key and usage counts, lets the
// operator switch one off, and runs a test decision from the page.
export const decisionsRouter = Router();

decisionsRouter.get('/models', (_req: Request, res: Response) => {
  res.json(listDecisionModels());
});

// Discover decision models on a custom OpenAI-compatible endpoint (read-only).
// POST /api/decisions/discover { baseUrl, apiKey } probes each /models id against
// System One and /decide and returns what answered, with its format. The
// operator then registers the ones they want via POST /api/media/custom.
const discoverSchema = z.object({
  baseUrl: z.string().url('baseUrl must be a valid URL'),
  apiKey: z.string().min(1, 'apiKey is required'),
});

decisionsRouter.post('/discover', async (req: Request, res: Response) => {
  const parsed = discoverSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: parsed.error.issues.map(i => i.message).join(', ') } });
    return;
  }
  try {
    const result = await discoverDecisionModels(parsed.data.baseUrl, parsed.data.apiKey);
    res.json(result);
  } catch (err: any) {
    res.status(502).json({ error: { message: err?.message ?? String(err) } });
  }
});


const patchSchema = z.object({ enabled: z.boolean() });

decisionsRouter.patch('/models/:id', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: { message: 'Invalid model id' } });
    return;
  }
  const parsed = patchSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: 'Provide enabled' } });
    return;
  }
  if (!setDecisionModelEnabled(id, parsed.data.enabled)) {
    res.status(404).json({ error: { message: 'Decision model not found' } });
    return;
  }
  res.json(listDecisionModels().find(m => m.id === id));
});

// Per-card "Test": one fixed choice question, pinned to that row. The "Try it"
// box below answers whatever the operator typed and may fall through the chain;
// this answers a constant question against one row, which is the only way to
// tell a working model from a working chain. Pin by row id: two rows can share
// a model id (a custom relay next to its catalog entry).
const TEST_DECISION = {
  state: 'Ordered Tuesday, arrived Thursday. Packaging was clean and nothing was missing.',
  questions: {
    answer: {
      type: 'choice' as const,
      instructions: 'Is this review positive or negative?',
      // Non-null descriptions: AI SENSE rejects a null criterion with
      // "criterion must be nonempty text" (its adapter forwards criteria
      // verbatim), and a bare label reads as an empty criterion to several
      // other adapters too. Meaningful text keeps every backend happy.
      criteria: { positive: 'a positive review', negative: 'a negative review' },
    },
  },
};

// A yes/no question for the fallback. Several decision models (Respan, some
// HAL-X/aisense configs) accept ONLY noul questions and reject a choice one, so
// a choice-only Test would wrongly paint them broken. When the choice test
// fails, retry with this and report success if it answers.
const TEST_NOUL = {
  state: 'The sky is clear and blue today.',
  questions: {
    answer: {
      type: 'noul' as const,
      instructions: 'Is this sentence about the sky?',
    },
  },
};

decisionsRouter.post('/models/:id/test', async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: { message: 'Invalid model id' } });
    return;
  }
  const target = listDecisionModels().find(m => m.id === id);
  if (!target) {
    res.status(404).json({ error: { message: 'Decision model not found' } });
    return;
  }
  const started = Date.now();
  try {
    const probe = target.platform === 'nyckel' ? {
      state: 'This camera is excellent!',
      questions: { answer: { type: 'choice' as const, instructions: 'Classify sentiment', criteria: { positive: null, negative: null, neutral: null } } },
    } : TEST_DECISION;
    const result = await runDecision(probe, { rowId: id, clientAgent: 'dashboard' });
    res.json({
      success: true,
      model: result.model,
      provider: result.provider,
      latencyMs: Date.now() - started,
      answer: (result.answers.answer as { choice?: string } | undefined)?.choice ?? null,
      questionType: 'choice',
    });
    return;
  } catch (choiceErr: any) {
    // Fall back to a noul (yes/no) question before declaring the model broken.
    try {
      const result = await runDecision(TEST_NOUL, { rowId: id, clientAgent: 'dashboard' });
      res.json({
        success: true,
        model: result.model,
        provider: result.provider,
        latencyMs: Date.now() - started,
        // Report the yes/no probability as a readable answer.
        answer: typeof (result.answers.answer as { noul?: number })?.noul === 'number'
          ? `yes ${Math.round(((result.answers.answer as { noul: number }).noul) * 100)}%`
          : 'yes/no',
        questionType: 'noul',
      });
      return;
    } catch {
      // Both failed: surface the ORIGINAL choice error (the more general one).
      const status = choiceErr instanceof DecisionError ? choiceErr.status : 502;
      res.status(status).json({ error: { message: choiceErr?.message ?? 'Decision test failed', ...(choiceErr?.code ? { code: choiceErr.code } : {}) } });
    }
  }
});

// "Try it" on the page: one choice question over the text the user typed.
const trySchema = z.object({
  model: z.string().min(1).optional(),
  state: z.string().min(1).max(20_000),
  question: z.string().min(1).max(2_000),
  options: z.array(z.string().min(1).max(200)).min(2).max(20),
});

decisionsRouter.post('/try', async (req: Request, res: Response) => {
  const parsed = trySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: 'Provide text, a question and at least two options' } });
    return;
  }
  const { model, state, question, options } = parsed.data;
  try {
    const result = await runDecision(
      {
        state,
        questions: {
          answer: { type: 'choice', instructions: question, criteria: Object.fromEntries(options.map(o => [o, null])) },
        },
      },
      { model, clientAgent: 'dashboard' },
    );
    res.json(result);
  } catch (err: any) {
    const status = err instanceof DecisionError ? err.status : 502;
    res.status(status).json({ error: { message: err?.message ?? 'Decision failed', ...(err?.code ? { code: err.code } : {}) } });
  }
});
