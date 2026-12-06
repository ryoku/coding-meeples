// Costo stimato dal runner con il listino ufficiale Anthropic (USD per milione di
// token, listino del 2026-11-03). Serve da controllo indipendente dal costo che
// calcola OpenCode con il proprio listino (API-NOTES, punto 6): il registro
// della spesa chiude ogni esecuzione col massimo dei due.
import type { ModelId } from './opencode-config.js';

const M = 1_000_000;
/** La scrittura in cache costa 1,25 volte l'ingresso, per tutti i modelli. */
const CACHE_WRITE_FACTOR = 1.25;
/** Haiku 5.5: oltre questa dimensione del prompt vale la fascia lunga. */
const HAIKU_SHORT_PROMPT_MAX = 100_000;

type Rates = { input: number; output: number; cacheRead: number };

const HAIKU_SHORT: Rates = { input: 0.1, output: 0.5, cacheRead: 0.1 * 0.1 };
const HAIKU_LONG: Rates = { input: 0.5, output: 2.5, cacheRead: 0.1 * 0.5 };
// Ipotesi: il listino non riporta la lettura in cache di Haiku 5.5; si assume
// 0,1 × l'ingresso della fascia, come per gli altri modelli.

const RATES: Record<Exclude<ModelId, 'anthropic/claude-haiku-5-5'>, Rates> = {
  'anthropic/claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  'anthropic/claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
};

export interface TokenUsage {
  /** Token di ingresso non in cache. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

function count(v: number | undefined, label: string): number {
  const n = v ?? 0;
  if (!Number.isFinite(n) || n < 0) throw new Error(`${label} non valido: ${n} (atteso un numero finito >= 0)`);
  return n;
}

/**
 * Costo in USD di una richiesta al modello. La fascia di Haiku dipende dalla
 * dimensione del prompt (ingresso + cache): per una stima corretta si passa
 * l'uso di una richiesta alla volta, non il totale di una sessione.
 */
export function estimateCostUsd(model: ModelId, usage: TokenUsage): number {
  const input = count(usage.inputTokens, 'inputTokens');
  const output = count(usage.outputTokens, 'outputTokens');
  const cacheRead = count(usage.cacheReadTokens, 'cacheReadTokens');
  const cacheWrite = count(usage.cacheWriteTokens, 'cacheWriteTokens');
  const rates =
    model === 'anthropic/claude-haiku-5-5'
      ? input + cacheRead + cacheWrite > HAIKU_SHORT_PROMPT_MAX
        ? HAIKU_LONG
        : HAIKU_SHORT
      : RATES[model];
  return (
    (input * rates.input +
      output * rates.output +
      cacheRead * rates.cacheRead +
      cacheWrite * rates.input * CACHE_WRITE_FACTOR) /
    M
  );
}

/**
 * Costo con cui chiudere una prenotazione dal costo del runtime e dai token:
 * il massimo tra il costo di OpenCode e la stima dal listino (M3, R24).
 */
export function ledgerCostUsd(model: ModelId, runtimeCostUsd: number, usage: TokenUsage): number {
  return Math.max(runtimeCostUsd, estimateCostUsd(model, usage));
}
