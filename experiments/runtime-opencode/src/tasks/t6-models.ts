// T6: cambio di modello (design §5.5). T1 con Haiku, Sonnet e Opus: cambia solo `agent.model`.
import type { RunSpec } from '../run.js';
import { MODELS } from './common.js';
import { t1Spec } from './t1-structured.js';

export function t6Specs(reps: { opus: number; others: number }): RunSpec[] {
  const out: RunSpec[] = [];
  for (const [name, model] of Object.entries(MODELS)) {
    const n = name === 'opus' ? reps.opus : reps.others;
    for (let i = 0; i < n; i++) out.push(t1Spec(model, 'T6', `model:${name}`));
  }
  return out;
}
