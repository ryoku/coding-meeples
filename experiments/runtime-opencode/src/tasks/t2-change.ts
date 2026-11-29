// T2: ciclo completo (design §5.5). Un caso di test in piu' per il validator dei
// segreti, pytest sul file di test, esito in JSON.
import type { RunSpec } from '../run.js';
import { MODELS, agent, loadSchema } from './common.js';

export const T2_SCHEMA: object = loadSchema('t2');
export const T2_LIMITS = { costUsd: 0.4, seconds: 600 } as const;
export const T2_STEPS = 30;
/** Validator scelto dal builder e il suo file di test. */
export const T2_VALIDATOR = 'src/triage/validators/secrets.py';
export const T2_TEST_FILE = 'tests/test_secrets.py';

export const T2_PROMPT =
  `Aggiungi un nuovo caso di test per il validator ${T2_VALIDATOR} nel file ${T2_TEST_FILE}, ` +
  'su un comportamento non ancora coperto dai test esistenti. Non modificare il codice del validator. ' +
  `Poi esegui \`python -m pytest ${T2_TEST_FILE} -q\`. ` +
  'Alla fine rispondi solo con un JSON conforme a questo JSON Schema, dove files_changed elenca i file ' +
  'che hai modificato (percorsi relativi alla radice) e pytest_passed dice se pytest e\' passato:\n' +
  JSON.stringify(T2_SCHEMA);

export function t2Spec(): RunSpec {
  return {
    taskId: 'T2',
    variant: 'change',
    agent: agent(MODELS.sonnet, T2_STEPS),
    prompt: T2_PROMPT,
    outputSchema: structuredClone(T2_SCHEMA),
    limits: { ...T2_LIMITS },
  };
}
