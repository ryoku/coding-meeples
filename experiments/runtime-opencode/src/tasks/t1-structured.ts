// T1: output strutturato (design §5.5). Analisi di src/triage/validators/ in JSON.
import type { ModelId } from '../opencode-config.js';
import type { RunSpec } from '../run.js';
import { MODELS, agent, loadSchema } from './common.js';

export const T1_SCHEMA: object = loadSchema('t1');
export const T1_LIMITS = { costUsd: 0.15, seconds: 180 } as const;
export const T1_STEPS = 15;

export const T1_PROMPT =
  'Analizza i moduli Python in src/triage/validators/ (escluso __init__.py). ' +
  'Per ogni file indica il percorso relativo alla radice del repository, la sua responsabilita\' in una frase ' +
  'e i file di test in tests/ che lo coprono (lista vuota se nessuno). ' +
  'Non modificare nessun file. Rispondi solo con un JSON conforme a questo JSON Schema:\n' +
  JSON.stringify(T1_SCHEMA);

/** Spec di T1 con il modello dato: T6 la riusa cambiando solo `agent.model`. */
export function t1Spec(model: ModelId = MODELS.haiku, taskId: 'T1' | 'T6' = 'T1', variant = 'structured'): RunSpec {
  return {
    taskId,
    variant,
    agent: agent(model, T1_STEPS),
    prompt: T1_PROMPT,
    outputSchema: structuredClone(T1_SCHEMA),
    limits: { ...T1_LIMITS },
  };
}
