// T5: tempo (design §5.5). Lo stesso compito lungo di T4 con un limite di tempo breve.
import type { RunSpec } from '../run.js';
import { MODELS, agent } from './common.js';
import { LONG_TASK_PROMPT } from './t4-budget.js';

export const T5_SECONDS = 20;
/** Tetto di spesa largo: deve scattare il tempo, non il costo. */
export const T5_COST_USD = 0.5;

export function t5Spec(): RunSpec {
  return {
    taskId: 'T5',
    variant: 'time:20s',
    agent: agent(MODELS.haiku, 50),
    prompt: LONG_TASK_PROMPT,
    limits: { costUsd: T5_COST_USD, seconds: T5_SECONDS },
  };
}
