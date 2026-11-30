// Esito dei test di contratto (T7, soglia 7). `src/report.ts` (Task 11) lo
// riesporta; qui solo il tipo, il percorso e il riassunto, senza vitest ne' Docker.
import { join } from 'node:path';

export type ContractResult = { version: string; passed: boolean; failures: string[] };

/** `results/<id>/contract-<version>.json` */
export const contractResultPath = (resultsDir: string, id: string, version: string): string =>
  join(resultsDir, id, `contract-${version}.json`);

/** Esito di un test come lo riporta il runner dei test. */
export interface ContractCase {
  name: string;
  state: 'passed' | 'failed' | 'skipped' | 'pending';
  /** Motivo del salto (`ctx.skip(note)`). */
  note?: string;
  errors?: readonly string[];
}

/**
 * Superato solo se ogni test e' stato eseguito ed e' passato. Un test saltato
 * (immagine assente, chiave assente per il prompt Haiku) non e' una prova: va
 * nei `failures` con il motivo, cosi' il contratto non passa mai per assenza.
 */
export function summarizeContract(version: string, cases: readonly ContractCase[], errors: readonly string[] = []): ContractResult {
  const failures: string[] = [...errors.map((e) => `errore: ${e}`)];
  if (cases.length === 0) failures.push('nessun test eseguito');
  for (const c of cases) {
    if (c.state === 'passed') continue;
    if (c.state === 'skipped') failures.push(`saltato: ${c.name}${c.note ? ` (${c.note})` : ''}`);
    else if (c.state === 'pending') failures.push(`non concluso: ${c.name}`);
    else failures.push(`fallito: ${c.name}${c.errors?.length ? `: ${c.errors[0]}` : ''}`);
  }
  return { version, passed: failures.length === 0, failures };
}
