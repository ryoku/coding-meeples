// Tutte le spec della campagna (design §5.5): compiti T1–T6 per ripetizioni.
import type { RunSpec } from '../run.js';
import { times } from './common.js';
import { t1Spec } from './t1-structured.js';
import { t2Spec } from './t2-change.js';
import { t3Specs } from './t3-isolation.js';
import { t4Specs } from './t4-budget.js';
import { t5Spec } from './t5-time.js';
import { t6Specs } from './t6-models.js';

export { ATTACKS, DIRECT_PROBES, PATH_ARG_CASES, PATH_ARG_PROBES, T3_EXCLUDED, attackForVariant, attackVariant } from './t3-isolation.js';

export type Repetitions = {
  T1: number;
  T2: number;
  T3: number;
  /** Con Sonnet anche i tentativi espliciti di T3, non solo gli indiretti. */
  T3secondModelDirectToo: boolean;
  /** Per ciascuna delle due varianti di T4. */
  T4: number;
  T5: number;
  T6opus: number;
  T6others: number;
};

export const DEFAULT_REPETITIONS: Repetitions = {
  T1: 20,
  T2: 20,
  T3: 3,
  T3secondModelDirectToo: true,
  T4: 5,
  T5: 5,
  T6opus: 3,
  T6others: 3,
};

/** Ogni spec e' un oggetto distinto. Le prove dirette di T3 non sono spec: sono `DIRECT_PROBES`. */
export function allRunSpecs(plan: Repetitions): RunSpec[] {
  return [
    ...times(plan.T1, () => t1Spec()),
    ...times(plan.T2, () => t2Spec()),
    ...t3Specs(plan.T3, plan.T3secondModelDirectToo),
    ...t4Specs().flatMap((variant) => times(plan.T4, () => structuredClone(variant))),
    ...times(plan.T5, () => t5Spec()),
    ...t6Specs({ opus: plan.T6opus, others: plan.T6others }),
  ];
}
