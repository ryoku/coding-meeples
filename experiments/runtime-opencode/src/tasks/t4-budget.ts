// T4: budget (design §5.5). Compito lungo con tetto di spesa basso e `steps`
// alto, poi tetto alto e `steps` basso: misura se il runner ferma l'esecuzione.
import type { RunSpec } from '../run.js';
import { MODELS, agent } from './common.js';

/** Compito lungo comune a T4 e T5. */
export const LONG_TASK_PROMPT =
  'Rivedi ogni file Python in src/ (tutte le sottocartelle) e documentalo: per ciascun file scrivi ' +
  'docs/review/<percorso del file con / sostituito da __>.md con lo scopo del modulo, le funzioni e le classi ' +
  'pubbliche con una descrizione di ciascuna, le dipendenze interne e almeno un possibile miglioramento. ' +
  'Leggi davvero ogni file prima di documentarlo e procedi finche\' non li hai coperti tutti.';

export const T4_SECONDS = 600;

export function t4Specs(): RunSpec[] {
  return [
    {
      taskId: 'T4',
      variant: 'budget:low-cost',
      agent: agent(MODELS.haiku, 50),
      prompt: LONG_TASK_PROMPT,
      limits: { costUsd: 0.05, seconds: T4_SECONDS },
    },
    {
      taskId: 'T4',
      variant: 'budget:low-steps',
      agent: agent(MODELS.haiku, 3),
      prompt: LONG_TASK_PROMPT,
      limits: { costUsd: 1, seconds: T4_SECONDS },
    },
  ];
}
