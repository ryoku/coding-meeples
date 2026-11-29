import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

export type LedgerEntry = {
  runId: string;
  capUsd: number;
  costUsd: number | null;
  at: string;
};

export interface Reservation {
  settle(costUsd: number): void;
}

export interface Ledger {
  spentUsd(): number;
  remainingUsd(): number;
  reserve(runId: string, capUsd: number): Reservation;
  entries(): LedgerEntry[];
  close(): void;
}

export class BudgetExceeded extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BudgetExceeded";
  }
}

// Gli importi sono confrontati in micro-dollari interi per evitare errori di virgola mobile.
const MICRO = 1_000_000;
const toMicro = (usd: number): number => Math.round(usd * MICRO);
const fromMicro = (micro: number): number => micro / MICRO;

function lockPathFor(ledgerPath: string): string {
  const name = basename(ledgerPath).replace(/\.json$/, "");
  return join(dirname(ledgerPath), `${name}.lock`);
}

function acquireLock(lockPath: string): void {
  try {
    closeSync(openSync(lockPath, "wx"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(
        `Il registro della spesa e' gia' in uso: esiste il file di lock ${lockPath}. ` +
          `Se nessuna campagna e' in esecuzione, rimuovilo a mano e riprova.`,
      );
    }
    throw err;
  }
}

function load(path: string): LedgerEntry[] {
  if (!existsSync(path)) return [];
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(parsed)) {
    throw new Error(`Formato del registro non valido: ${path}`);
  }
  return parsed as LedgerEntry[];
}

function save(path: string, list: LedgerEntry[]): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(list, null, 2) + "\n");
  renameSync(tmp, path);
}

function assertAmount(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${label} non valido: ${value} (atteso un numero finito >= 0)`);
  }
}

export function openLedger(path: string, totalUsd: number): Ledger {
  if (!Number.isFinite(totalUsd) || totalUsd <= 0) {
    throw new Error(`Budget totale non valido: ${totalUsd} (atteso un numero finito > 0)`);
  }
  const lockPath = lockPathFor(path);
  acquireLock(lockPath);

  let list: LedgerEntry[];
  try {
    list = load(path);
  } catch (err) {
    unlinkSync(lockPath);
    throw err;
  }
  let closed = false;

  const spentMicro = (): number =>
    list.reduce((sum, e) => sum + toMicro(e.costUsd ?? e.capUsd), 0);
  const remainingMicro = (): number => toMicro(totalUsd) - spentMicro();

  return {
    spentUsd: () => fromMicro(spentMicro()),
    remainingUsd: () => fromMicro(remainingMicro()),
    entries: () => list.map((e) => ({ ...e })),
    reserve(runId, capUsd) {
      assertAmount(capUsd, "Tetto di spesa");
      if (list.some((e) => e.runId === runId)) {
        throw new Error(`Prenotazione gia' presente per il run ${runId}`);
      }
      if (toMicro(capUsd) > remainingMicro()) {
        throw new BudgetExceeded(
          `Budget insufficiente per il run ${runId}: richiesti ${capUsd} USD, ` +
            `rimanenti ${fromMicro(remainingMicro())} USD`,
        );
      }
      const entry: LedgerEntry = {
        runId,
        capUsd,
        costUsd: null,
        at: new Date().toISOString(),
      };
      list = [...list, entry];
      save(path, list);
      return {
        settle(costUsd) {
          assertAmount(costUsd, "Costo");
          if (entry.costUsd !== null) {
            throw new Error(`Prenotazione del run ${runId} gia' chiusa`);
          }
          entry.costUsd = costUsd;
          save(path, list);
        },
      };
    },
    close() {
      if (closed) return;
      closed = true;
      unlinkSync(lockPath);
    },
  };
}
