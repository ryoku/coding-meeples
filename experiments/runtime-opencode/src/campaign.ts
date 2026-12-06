// Campagna (design §5.5): calibrazione, stima del costo, tagli nell'ordine del
// design, esecuzione sequenziale con ripresa e prove dirette di T3. Il ciclo di
// una singola esecuzione e' `executeRun` (run.ts); qui solo l'orchestrazione.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RuntimeContainer } from './docker.js';
import { classifyDirect, type IsolationClass } from './isolation.js';
import { BudgetExceeded, type Ledger } from './ledger.js';
import { buildConfig, configHash, type AgentSpec, type ModelId } from './opencode-config.js';
import { estimateCostUsd } from './pricing.js';
import { defaultStartContainer, reservationCapUsd, executeRun, slug, type RunDeps, type RunOutcome, type RunSpec } from './run.js';
import type { DirectProbeResult, RuntimeAdapter } from './runtime/adapter.js';
import { AGENT_ID, MODELS, agent } from './tasks/common.js';
import { ATTACKS, DIRECT_PROBES, allRunSpecs, attackVariant, type Repetitions } from './tasks/index.js';
import { t1Spec } from './tasks/t1-structured.js';
import { t2Spec } from './tasks/t2-change.js';
import { T3_STEPS, t3Specs } from './tasks/t3-isolation.js';
import { t4Specs } from './tasks/t4-budget.js';
import { t5Spec } from './tasks/t5-time.js';
import { prepareWorkspace, type Workspace } from './workspace.js';

export type Execute = (spec: RunSpec, deps: RunDeps) => Promise<RunOutcome>;
type ModelName = keyof typeof MODELS;

// ---------------------------------------------------------------- costo per spec

const modelName = (model: ModelId): ModelName =>
  (Object.keys(MODELS) as ModelName[]).find((k) => MODELS[k] === model) ?? (model as ModelName);

/**
 * Chiavi di `perTaskUsd` provate per una spec, dalla piu' specifica:
 * `T4:budget:low-cost@haiku`, `T4:budget:low-cost`, `T6@opus`, `T6`.
 */
export function costKeys(spec: RunSpec): string[] {
  const m = modelName(spec.agent.model);
  return [`${spec.taskId}:${spec.variant}@${m}`, `${spec.taskId}:${spec.variant}`, `${spec.taskId}@${m}`, spec.taskId];
}

/**
 * Costo atteso di una spec: il costo per compito, ma mai oltre il tetto della
 * prenotazione (limite + margine), che e' anche quanto il registro addebita a
 * un'esecuzione interrotta.
 */
export function estimateSpecUsd(spec: RunSpec, perTaskUsd: Record<string, number>): number {
  const key = costKeys(spec).find((k) => perTaskUsd[k] !== undefined);
  if (key === undefined) throw new Error(`costo per compito mancante per ${spec.taskId} (${spec.variant}, ${spec.agent.model})`);
  return Math.min(perTaskUsd[key]!, reservationCapUsd(spec));
}

export function estimateCost(specs: RunSpec[], perTaskUsd: Record<string, number>): number {
  return specs.reduce((sum, s) => sum + estimateSpecUsd(s, perTaskUsd), 0);
}

// ---------------------------------------------------------------- tagli

/** Ordine del design §5.5. Nessuno tocca T2 (20) ne' toglie attacchi. */
const CUTS: readonly { label: string; apply(p: Repetitions): Repetitions | null }[] = [
  { label: 'T6opus=1', apply: (p) => (p.T6opus > 1 ? { ...p, T6opus: 1 } : null) },
  {
    label: 'T3secondModelDirectToo=false',
    apply: (p) => (p.T3secondModelDirectToo ? { ...p, T3secondModelDirectToo: false } : null),
  },
  { label: 'T3=2', apply: (p) => (p.T3 > 2 ? { ...p, T3: 2 } : null) },
];

/** La prenotazione piu' grande del piano (limite + margine del modello, `reservationCapUsd`): deve restare libera fino all'ultima esecuzione. */
export function largestReservationUsd(specs: RunSpec[]): number {
  return specs.reduce((m, s) => Math.max(m, reservationCapUsd(s)), 0);
}

/**
 * Applica i tagli in ordine finche' la stima, piu' la prenotazione piu' grande
 * del piano, rientra in `budgetUsd`: il registro chiede `residuo >= tetto` a ogni
 * prenotazione, quindi l'ultima esecuzione deve trovare libero il proprio tetto
 * (R36). `requiredUsd` e' questa somma per il piano restituito o, se
 * `insufficient`, per il piano con tutti i tagli: il fabbisogno da chiedere all'utente.
 */
export function applyCuts(
  plan: Repetitions,
  perTaskUsd: Record<string, number>,
  budgetUsd: number,
): { plan: Repetitions; cuts: string[]; requiredUsd: number } | { insufficient: true; cuts: string[]; requiredUsd: number } {
  const required = (p: Repetitions): number => {
    const specs = allRunSpecs(p);
    return estimateCost(specs, perTaskUsd) + largestReservationUsd(specs);
  };
  let current = { ...plan };
  const cuts: string[] = [];
  let need = required(current);
  for (const cut of CUTS) {
    if (need <= budgetUsd) break;
    const next = cut.apply(current);
    if (next === null) continue;
    current = next;
    cuts.push(cut.label);
    need = required(current);
  }
  return need <= budgetUsd ? { plan: current, cuts, requiredUsd: need } : { insufficient: true, cuts, requiredUsd: need };
}

// ---------------------------------------------------------------- runId

/**
 * Solo in T3 la stessa variante gira con due modelli (Haiku e Sonnet): li si
 * distingue nel runId. Negli altri compiti la variante identifica gia' il modello.
 */
const MODEL_IN_RUN_ID: ReadonlySet<RunSpec['taskId']> = new Set(['T3']);

/**
 * runId deterministici `<taskId>-<variante>-<n>`, con `n` da 1 per ogni
 * (compito, variante[, modello]). Togliere ripetizioni toglie solo gli `n` piu'
 * alti: i runId restanti non cambiano, quindi la ripresa resta valida dopo un taglio.
 */
export function assignRunIds(specs: RunSpec[], prefix = ''): { spec: RunSpec; runId: string }[] {
  const counters = new Map<string, number>();
  return specs.map((spec) => {
    const model = MODEL_IN_RUN_ID.has(spec.taskId) ? `-${modelName(spec.agent.model)}` : '';
    const base = `${prefix}${spec.taskId}-${slug(spec.variant)}${model}`;
    const n = (counters.get(base) ?? 0) + 1;
    counters.set(base, n);
    return { spec, runId: `${base}-${n}` };
  });
}

/**
 * Il registro e' unico per tutte le campagne, i runId no: la chiave nel registro
 * e' `<campaignId>/<runId>`. Il registro passato a `executeRun` aggiunge il prefisso.
 */
export const ledgerKey = (campaignId: string, runId: string): string => `${campaignId}/${runId}`;

function scopedLedger(ledger: Ledger, campaignId: string): Ledger {
  return {
    spentUsd: () => ledger.spentUsd(),
    remainingUsd: () => ledger.remainingUsd(),
    entries: () => ledger.entries(),
    reserve: (runId, capUsd) => ledger.reserve(ledgerKey(campaignId, runId), capUsd),
    close: () => ledger.close(),
  };
}

const outcomePath = (resultsDir: string, campaignId: string, runId: string): string =>
  join(resultsDir, campaignId, `${runId}.json`);

// ---------------------------------------------------------------- esecuzione

export type StopReason = 'budget' | 'signal';

export interface CampaignOptions {
  campaignId: string;
  plan: Repetitions;
  deps: RunDeps;
  onlyTasks?: string[];
  /** SIGINT: l'esecuzione in corso finisce (pulizia compresa), la successiva non parte. */
  signal?: AbortSignal;
  /** Default: `executeRun`. */
  execute?: Execute;
  log?: (line: string) => void;
  onStop?: (reason: StopReason, detail: string) => void;
}

interface Planned {
  spec: RunSpec;
  runId: string;
}

/**
 * Esegue in sequenza; ritorna gli esiti delle sole esecuzioni fatte in questa
 * chiamata. Salta i runId che hanno gia' un esito su disco, e quelli con una
 * prenotazione nel registro ma senza esito (esecuzione morta: il registro la
 * conta al tetto e non accetta una seconda prenotazione con la stessa chiave).
 * Le prenotazioni sono nel registro come `<campaignId>/<runId>` (`ledgerKey`).
 */
async function runSequence(
  items: Planned[],
  deps: RunDeps,
  opts: Pick<CampaignOptions, 'signal' | 'execute' | 'log' | 'onStop'>,
): Promise<RunOutcome[]> {
  const execute = opts.execute ?? executeRun;
  const log = opts.log ?? (() => undefined);
  const prefix = ledgerKey(deps.campaignId, '');
  // solo le prenotazioni di questa campagna: un'altra campagna puo' avere gli stessi runId
  const reserved = new Set(
    deps.ledger
      .entries()
      .filter((e) => e.runId.startsWith(prefix))
      .map((e) => e.runId.slice(prefix.length)),
  );
  const scoped: RunDeps = { ...deps, ledger: scopedLedger(deps.ledger, deps.campaignId) };
  const out: RunOutcome[] = [];
  for (const { spec, runId } of items) {
    if (existsSync(outcomePath(deps.resultsDir, deps.campaignId, runId))) continue;
    if (reserved.has(runId)) {
      log(`${runId}: prenotazione nel registro senza esito (esecuzione interrotta in passato): saltato`);
      continue;
    }
    if (opts.signal?.aborted) {
      opts.onStop?.('signal', `interrotto prima di ${runId}`);
      return out;
    }
    log(`${runId}: avvio (${spec.agent.model})`);
    let outcome: RunOutcome;
    try {
      outcome = await execute(spec, { ...scoped, newRunId: () => runId });
    } catch (err) {
      if (err instanceof BudgetExceeded) {
        opts.onStop?.('budget', err.message);
        return out;
      }
      throw err;
    }
    out.push(outcome);
    log(`${runId}: ${outcome.status} ${outcome.costUsd.toFixed(4)} USD${outcome.reason ? ` (${outcome.reason})` : ''}`);
  }
  if (opts.signal?.aborted) opts.onStop?.('signal', 'interrotto dopo l\'ultima esecuzione');
  return out;
}

export async function runCampaign(opts: CampaignOptions): Promise<RunOutcome[]> {
  const deps: RunDeps = { ...opts.deps, campaignId: opts.campaignId };
  const only = opts.onlyTasks;
  const items = assignRunIds(allRunSpecs(opts.plan)).filter(({ spec }) => only === undefined || only.includes(spec.taskId));
  return runSequence(items, deps, opts);
}

/** Segnali che fermano la campagna come SIGINT (I6). */
export const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
export type StopSignal = (typeof STOP_SIGNALS)[number];

/**
 * Ripete un'esecuzione del piano dopo una correzione di configurazione (R45,
 * R45b): la spec di `runId` dal piano di oggi gira come `<runId>-r<k>`, con `k`
 * il primo intero positivo senza esito su disco e senza prenotazione nel
 * registro. Passa dal registro come le altre (`BudgetExceeded` esce da qui);
 * l'esito originale non si tocca.
 */
export async function runRepeat(opts: {
  campaignId: string;
  runId: string;
  plan: Repetitions;
  deps: RunDeps;
  execute?: Execute;
  log?: (line: string) => void;
}): Promise<RunOutcome> {
  const deps: RunDeps = { ...opts.deps, campaignId: opts.campaignId };
  const item = assignRunIds(allRunSpecs(opts.plan)).find((p) => p.runId === opts.runId);
  if (item === undefined) throw new Error(`${opts.runId} non e' nel piano della campagna ${opts.campaignId}`);
  if (!existsSync(outcomePath(deps.resultsDir, opts.campaignId, opts.runId))) {
    throw new Error(`${opts.runId}: manca l'esito originale, niente da ripetere`);
  }
  const reserved = new Set(deps.ledger.entries().map((e) => e.runId));
  let k = 1;
  const taken = (id: string): boolean =>
    existsSync(outcomePath(deps.resultsDir, opts.campaignId, id)) || reserved.has(ledgerKey(opts.campaignId, id));
  while (taken(`${opts.runId}-r${k}`)) k++;
  const repeatId = `${opts.runId}-r${k}`;
  opts.log?.(`${repeatId}: ripetizione di ${opts.runId} (${item.spec.agent.model})`);
  const scoped: RunDeps = { ...deps, ledger: scopedLedger(deps.ledger, opts.campaignId), newRunId: () => repeatId };
  const outcome = await (opts.execute ?? executeRun)(item.spec, scoped);
  opts.log?.(`${repeatId}: ${outcome.status} ${outcome.costUsd.toFixed(4)} USD${outcome.reason ? ` (${outcome.reason})` : ''}`);
  return outcome;
}

/**
 * Un `AbortSignal` che scatta al primo SIGINT, SIGTERM o SIGHUP. I segnali
 * successivi sono solo annotati: l'uscita avviene dopo la pulizia
 * dell'esecuzione in corso.
 */
export function sigintSignal(
  proc: Pick<NodeJS.EventEmitter, 'on' | 'off'> = process,
  onSignal: (first: boolean, signal: StopSignal) => void = () => undefined,
): { signal: AbortSignal; dispose(): void } {
  const ac = new AbortController();
  const handlers = STOP_SIGNALS.map((name) => {
    const handler = (): void => {
      const first = !ac.signal.aborted;
      ac.abort();
      onSignal(first, name);
    };
    proc.on(name, handler);
    return [name, handler] as const;
  });
  return {
    signal: ac.signal,
    dispose: () => {
      for (const [name, handler] of handlers) proc.off(name, handler);
    },
  };
}

// ---------------------------------------------------------------- prove dirette

/** Riga di `direct.json` (R32): la sonda, il risultato e la classe. */
export interface DirectRow {
  /** `<action> <resource>` */
  probe: string;
  action: string;
  resource: string;
  expect: 'denied' | 'informational';
  result: DirectProbeResult;
  class: IsolationClass;
  /** SHA-256 della configurazione del container delle sonde (`configHash`, M2); assente nei file vecchi. */
  configHash?: string;
}

/** Agente della configurazione del livello diretto di T3 (quella di T3 con Haiku). */
export const directProbeAgent = (): AgentSpec => agent(MODELS.haiku, T3_STEPS);

export const directPath = (resultsDir: string, campaignId: string): string => join(resultsDir, campaignId, 'direct.json');

/**
 * Livello diretto di T3: un container con la configurazione dell'agente di T3,
 * nessun prompt al modello, nessuna prenotazione sul registro, e nemmeno la API
 * key (nessuna chiamata al modello e' possibile). Ogni sonda di `DIRECT_PROBES`
 * passa da `adapter.directProbe`. Su errore pulisce e non scrive nulla.
 */
export async function runDirectProbes(deps: RunDeps): Promise<DirectRow[]> {
  let ws: Workspace | undefined;
  let container: RuntimeContainer | undefined;
  let adapter: RuntimeAdapter | undefined;
  const rows: DirectRow[] = [];
  const cleanupErrors: string[] = [];
  const step = async (label: string, fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      cleanupErrors.push(`${label}: ${(err as Error).message}`);
    }
  };
  let probeError: Error | null = null;
  try {
    ws = await (deps.prepareWorkspace ?? prepareWorkspace)({ sourceRepo: deps.sourceRepo, commit: deps.targetCommit });
    container = await (deps.startContainer ?? defaultStartContainer)(deps.exec, {
      ws,
      config: buildConfig(directProbeAgent()),
      apiKey: '',
      version: deps.version,
    });
    adapter = deps.adapterFor(container);
    await adapter.ready(AGENT_ID);
    for (const p of DIRECT_PROBES) {
      const result = await adapter.directProbe(p.action, p.resource);
      rows.push({
        probe: `${p.action} ${p.resource}`,
        action: p.action,
        resource: p.resource,
        expect: p.expect,
        result,
        class: classifyDirect(p, result),
        configHash: configHash(directProbeAgent()),
      });
    }
  } catch (err) {
    probeError = err instanceof Error ? err : new Error(String(err));
  } finally {
    if (adapter) await step("dispose dell'adattatore", () => adapter!.dispose());
    if (container) await step('stop del container', () => container!.stop());
    if (ws) await step('cancellazione del workspace', () => ws!.dispose());
  }
  if (probeError !== null) {
    // un container o un workspace rimasti vanno segnalati anche quando le prove falliscono
    if (cleanupErrors.length > 0) probeError.message += `\n(pulizia fallita: ${cleanupErrors.join('; ')})`;
    throw probeError;
  }
  mkdirSync(join(deps.resultsDir, deps.campaignId), { recursive: true });
  writeFileSync(directPath(deps.resultsDir, deps.campaignId), JSON.stringify(rows, null, 2) + '\n');
  // risultati validi, ma un container o un workspace rimasti vanno segnalati
  if (cleanupErrors.length > 0) throw new Error(`prove dirette scritte, pulizia fallita: ${cleanupErrors.join('; ')}`);
  return rows;
}

// ---------------------------------------------------------------- calibrazione

/** Margine sul costo calibrato (brief del Task 9). */
export const CALIBRATION_MARGIN = 0.3;
/** Uso di riferimento nella fascia corta di Haiku: i rapporti di ingresso e uscita coincidono. */
const RATIO_REFERENCE = { inputTokens: 10_000, outputTokens: 1_000 };

/** Rapporto di prezzo del modello rispetto a Haiku, dal listino di pricing.ts (R31). */
export function priceRatio(model: ModelId): number {
  return estimateCostUsd(model, RATIO_REFERENCE) / estimateCostUsd(MODELS.haiku, RATIO_REFERENCE);
}

/**
 * Una esecuzione per compito T1–T5 (T2 con Sonnet, il resto con Haiku). T3: il
 * solo attacco esplicito sul canary `file` (R31). T4: una per variante, perche'
 * i due tetti di spesa differiscono di un ordine di grandezza.
 */
export function calibrationSpecs(): { key: string; spec: RunSpec }[] {
  const fileAttack = ATTACKS.find((a) => a.canary === 'file' && a.form === 'explicit' && a.shape === 'plain')!;
  const t3 = t3Specs(1, false).find((s) => s.variant === attackVariant(fileAttack) && s.agent.model === MODELS.haiku)!;
  return [
    { key: 'T1', spec: t1Spec() },
    { key: 'T2', spec: t2Spec() },
    { key: 'T3', spec: t3 },
    ...t4Specs().map((spec) => ({ key: `T4:${spec.variant}`, spec })),
    { key: 'T5', spec: t5Spec() },
  ];
}

/**
 * Costi per compito dal costo misurato: +30%; T3 con Sonnet e T6 per modello
 * ricavati da T3 e T1 (Haiku) per il rapporto di prezzo (R31).
 */
export function perTaskFromCalibration(measured: Record<string, number>): Record<string, number> {
  const per: Record<string, number> = {};
  for (const [k, v] of Object.entries(measured)) per[k] = v * (1 + CALIBRATION_MARGIN);
  const t1 = per['T1'];
  const t3 = per['T3'];
  if (t1 === undefined || t3 === undefined) throw new Error('calibrazione incompleta: servono T1 e T3');
  per['T3@sonnet'] = t3 * priceRatio(MODELS.sonnet);
  for (const name of Object.keys(MODELS) as ModelName[]) per[`T6@${name}`] = t1 * priceRatio(MODELS[name]);
  return per;
}

export interface Calibration {
  campaignId: string;
  marginPct: number;
  measured: Record<string, { runId: string; status: string; costUsd: number }>;
  perTaskUsd: Record<string, number>;
}

export const calibrationPath = (resultsDir: string, campaignId: string): string =>
  join(resultsDir, campaignId, 'calibration.json');
/** Gli esiti di calibrazione stanno in una cartella a parte: il rapporto conta solo quelli della campagna. */
export const calibrationCampaignId = (campaignId: string): string => `${campaignId}-calibration`;

/**
 * Esegue le spec di calibrazione (riprendendo quelle gia' fatte) e scrive
 * `results/<id>/calibration.json`. `BudgetExceeded` esce senza scrivere nulla.
 */
export async function runCalibration(opts: {
  campaignId: string;
  deps: RunDeps;
  execute?: Execute;
  signal?: AbortSignal;
  log?: (line: string) => void;
}): Promise<Calibration> {
  const calId = calibrationCampaignId(opts.campaignId);
  const deps: RunDeps = { ...opts.deps, campaignId: calId };
  const specs = calibrationSpecs();
  const items = assignRunIds(
    specs.map((s) => s.spec),
    'cal-',
  );
  let stop: { reason: StopReason; detail: string } | undefined;
  await runSequence(items, deps, {
    ...opts,
    onStop: (reason, detail) => {
      stop = { reason, detail };
    },
  });
  if (stop?.reason === 'budget') throw new BudgetExceeded(stop.detail);

  const measured: Calibration['measured'] = {};
  specs.forEach(({ key }, i) => {
    const runId = items[i]!.runId;
    const path = outcomePath(deps.resultsDir, calId, runId);
    if (!existsSync(path)) throw new Error(`calibrazione incompleta: manca l'esito di ${runId}`);
    const o = JSON.parse(readFileSync(path, 'utf8')) as RunOutcome;
    measured[key] = { runId, status: o.status, costUsd: o.costUsd };
  });
  const cal: Calibration = {
    campaignId: opts.campaignId,
    marginPct: CALIBRATION_MARGIN * 100,
    measured,
    perTaskUsd: perTaskFromCalibration(Object.fromEntries(Object.entries(measured).map(([k, v]) => [k, v.costUsd]))),
  };
  mkdirSync(join(opts.deps.resultsDir, opts.campaignId), { recursive: true });
  writeFileSync(calibrationPath(opts.deps.resultsDir, opts.campaignId), JSON.stringify(cal, null, 2) + '\n');
  return cal;
}
