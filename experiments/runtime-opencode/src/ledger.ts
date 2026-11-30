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

const isAmount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/**
 * Voci del registro convalidate (I5): `runId` stringa, `capUsd` finito e >= 0,
 * `costUsd` null oppure finito e >= 0. Una voce malformata renderebbe NaN la spesa
 * e farebbe passare ogni prenotazione: si lancia con il numero della voce.
 */
export function validateLedgerEntries(parsed: unknown, path: string): LedgerEntry[] {
  if (!Array.isArray(parsed)) {
    throw new Error(`Formato del registro non valido: ${path} (atteso un array di voci)`);
  }
  parsed.forEach((e: unknown, i) => {
    const bad = (why: string): never => {
      throw new Error(`Registro della spesa non valido (${path}), voce ${i}: ${why}. Correggi il file a mano prima di riprendere.`);
    };
    if (e === null || typeof e !== "object") bad("non e' un oggetto");
    const v = e as Record<string, unknown>;
    if (typeof v["runId"] !== "string") bad("runId non e' una stringa");
    if (!isAmount(v["capUsd"])) bad(`capUsd non valido (${JSON.stringify(v["capUsd"]) ?? "assente"}), atteso un numero finito >= 0`);
    if (v["costUsd"] !== null && !isAmount(v["costUsd"])) {
      bad(`costUsd non valido (${JSON.stringify(v["costUsd"]) ?? "assente"}), atteso null o un numero finito >= 0`);
    }
  });
  return parsed as LedgerEntry[];
}

/** Voci del registro su disco, convalidate, senza prendere il lock; `[]` se il file non c'e'. */
export function readLedgerEntries(path: string): LedgerEntry[] {
  if (!existsSync(path)) return [];
  return validateLedgerEntries(JSON.parse(readFileSync(path, "utf8")) as unknown, path);
}

function load(path: string): LedgerEntry[] {
  return readLedgerEntries(path);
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
