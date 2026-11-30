// CLI della campagna: `npm run campaign -- calibrate | estimate | run [--only T1,T3] | status [--id <campagna>]`.
// `calibrate` e `run` spendono denaro vero: richiedono ANTHROPIC_API_KEY (R33).
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  applyCuts,
  assignRunIds,
  calibrationPath,
  directPath,
  estimateCost,
  runCalibration,
  runCampaign,
  runDirectProbes,
  sigintSignal,
  type Calibration,
  type StopReason,
} from './campaign.js';
import { defaultExec, ensureNetwork, removeOrphanRuntimes, startCanarySidecar } from './docker.js';
import { BudgetExceeded, openLedger, readLedgerEntries, type Ledger } from './ledger.js';
import type { RunDeps, RunOutcome, RunSpec } from './run.js';
import { createOpenCodeAdapter } from './runtime/opencode.js';
import { AGENT_ID } from './tasks/common.js';
import { DEFAULT_REPETITIONS, allRunSpecs, type Repetitions } from './tasks/index.js';

const PROJECT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const TOTAL_BUDGET_USD = 30;
export const DEFAULT_CAMPAIGN_ID = 'c1';
const TASK_IDS: readonly RunSpec['taskId'][] = ['T1', 'T2', 'T3', 'T4', 'T5', 'T6'];
const USAGE = 'uso: npm run campaign -- calibrate | estimate | run [--only T1,T3] | status   [--id <campagna>]';

/** Docker, sidecar e adattatore per le esecuzioni vere. */
export type DockerFactory = (opts: {
  ledger: Ledger;
  apiKey: string;
  campaignId: string;
  resultsDir: string;
}) => Promise<{ deps: RunDeps; close(): Promise<void> }>;

export interface CliContext {
  env: NodeJS.ProcessEnv;
  ledgerPath: string;
  resultsDir: string;
  totalUsd: number;
  out(line: string): void;
  err(line: string): void;
  docker: DockerFactory;
  /**
   * Rimuove i container del runtime orfani di esecuzioni morte, all'avvio di
   * `calibrate` e `run` (I6), scrivendoli con `log`. Fuori dalla factory di Docker:
   * il contratto la usa con container del runtime vivi.
   */
  removeOrphans(log: (line: string) => void): Promise<void>;
  /** Default: `process`. */
  sigintSource?: Pick<NodeJS.EventEmitter, 'on' | 'off'>;
}

export interface PlanFile {
  campaignId: string;
  plan: Repetitions;
  cuts: string[];
  estimateUsd: number;
  budgetUsd: number;
}

const usd = (n: number): string => `${n.toFixed(4)} USD`;
const planPath = (resultsDir: string, id: string): string => join(resultsDir, id, 'plan.json');
const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;

/** Esiti di esecuzione nella cartella della campagna (non calibration/plan/direct ne' eventi grezzi). */
function campaignOutcomes(resultsDir: string, id: string): RunOutcome[] {
  const dir = join(resultsDir, id);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^T[1-6]-.+\.json$/.test(f) && !f.endsWith('.events.json'))
    .map((f) => readJson<RunOutcome>(join(dir, f)));
}

function parseArgs(argv: string[]): { cmd: string | undefined; only?: string[]; id: string } | { error: string } {
  const [cmd, ...rest] = argv;
  let only: string[] | undefined;
  let id = DEFAULT_CAMPAIGN_ID;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--only') only = (rest[++i] ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '');
    else if (a === '--id') id = rest[++i] ?? '';
    else return { error: `argomento sconosciuto: ${a}` };
  }
  if (!/^[A-Za-z0-9._-]+$/.test(id)) return { error: `id di campagna non valido: ${JSON.stringify(id)}` };
  if (only !== undefined) {
    const bad = only.filter((t) => !(TASK_IDS as readonly string[]).includes(t));
    if (only.length === 0 || bad.length > 0) return { error: `--only: compiti sconosciuti ${bad.join(', ') || '(nessuno)'}` };
  }
  return { cmd, ...(only ? { only } : {}), id };
}

/**
 * Residuo per `status` anche con una campagna in corso (registro bloccato): lettura
 * senza lock, con la stessa convalida delle voci del registro (I5).
 */
function remainingWithoutLock(path: string, totalUsd: number): number {
  const list = readLedgerEntries(path);
  return totalUsd - list.reduce((s, e) => s + (e.costUsd ?? e.capUsd), 0);
}

export async function main(argv: string[], ctx: CliContext): Promise<number> {
  const args = parseArgs(argv);
  if ('error' in args) {
    ctx.err(args.error);
    ctx.err(USAGE);
    return 1;
  }
  const { cmd, id } = args;
  if (cmd !== 'calibrate' && cmd !== 'estimate' && cmd !== 'run' && cmd !== 'status') {
    ctx.err(USAGE);
    return 1;
  }

  if (cmd === 'status') {
    let remaining: number;
    try {
      try {
        const l = openLedger(ctx.ledgerPath, ctx.totalUsd);
        remaining = l.remainingUsd();
        l.close();
      } catch {
        remaining = remainingWithoutLock(ctx.ledgerPath, ctx.totalUsd);
        ctx.out('registro in uso da una campagna: letto senza lock');
      }
    } catch (err) {
      ctx.err(`registro non leggibile: ${(err as Error).message}`);
      return 1;
    }
    ctx.out(`residuo del registro: ${usd(remaining)}`);
    return status(ctx, id);
  }

  const ledger = openLedger(ctx.ledgerPath, ctx.totalUsd);
  try {
    ctx.out(`residuo del registro: ${usd(ledger.remainingUsd())}`);
    if (cmd === 'estimate') return estimate(ctx, id, ledger);

    const apiKey = ctx.env['ANTHROPIC_API_KEY'] ?? '';
    if (apiKey === '') {
      ctx.err(`ANTHROPIC_API_KEY non impostata: \`${cmd}\` spende denaro vero e non parte senza chiave (mettila in experiments/runtime-opencode/.env).`);
      return 2;
    }
    if (cmd === 'calibrate') return await calibrate(ctx, id, ledger, apiKey);
    return await run(ctx, id, ledger, apiKey, args.only);
  } finally {
    ledger.close();
  }
}

function estimate(ctx: CliContext, id: string, ledger: Ledger): number {
  const calPath = calibrationPath(ctx.resultsDir, id);
  if (!existsSync(calPath)) {
    ctx.err(`nessuna calibrazione per la campagna ${id}: esegui prima \`npm run campaign -- calibrate\``);
    return 1;
  }
  const cal = readJson<Calibration>(calPath);
  // gli esiti gia' scritti sono gia' nel registro: il piano pieno li conta di nuovo
  const spentHere = campaignOutcomes(ctx.resultsDir, id).reduce((s, o) => s + o.costUsd, 0);
  const budgetUsd = ledger.remainingUsd() + spentHere;
  const full = estimateCost(allRunSpecs(DEFAULT_REPETITIONS), cal.perTaskUsd);
  ctx.out(`stima del piano pieno: ${usd(full)}; budget della campagna: ${usd(budgetUsd)}`);
  const r = applyCuts(DEFAULT_REPETITIONS, cal.perTaskUsd, budgetUsd);
  ctx.out(`tagli applicati: ${r.cuts.length > 0 ? r.cuts.join(', ') : 'nessuno'}`);
  if ('insufficient' in r) {
    ctx.err(`budget insufficiente anche con tutti i tagli: fabbisogno: ${usd(r.requiredUsd)}, disponibili ${usd(budgetUsd)}.`);
    ctx.err('Fermati e chiedi piu\' budget all\'utente.');
    return 2;
  }
  const file: PlanFile = { campaignId: id, plan: r.plan, cuts: r.cuts, estimateUsd: r.requiredUsd, budgetUsd };
  writeFileSync(planPath(ctx.resultsDir, id), JSON.stringify(file, null, 2) + '\n');
  ctx.out(`stima del piano: ${usd(r.requiredUsd)}; piano scritto in ${planPath(ctx.resultsDir, id)}`);
  ctx.out(JSON.stringify(r.plan));
  return 0;
}

function status(ctx: CliContext, id: string): number {
  ctx.out(`campagna: ${id}`);
  const calPath = calibrationPath(ctx.resultsDir, id);
  ctx.out(`calibrazione: ${existsSync(calPath) ? 'fatta' : 'da fare'}`);
  const pPath = planPath(ctx.resultsDir, id);
  if (!existsSync(pPath)) {
    ctx.out('piano: da stimare (`estimate`)');
    return 0;
  }
  const pf = readJson<PlanFile>(pPath);
  ctx.out(`piano: stima ${usd(pf.estimateUsd)}, tagli ${pf.cuts.length > 0 ? pf.cuts.join(', ') : 'nessuno'}`);
  const doneFiles = new Set(
    existsSync(join(ctx.resultsDir, id)) ? readdirSync(join(ctx.resultsDir, id)).filter((f) => !f.endsWith('.events.json')) : [],
  );
  const planned = assignRunIds(allRunSpecs(pf.plan));
  for (const t of TASK_IDS) {
    const mine = planned.filter((p) => p.spec.taskId === t);
    const n = mine.filter((p) => doneFiles.has(`${p.runId}.json`)).length;
    ctx.out(`${t}: ${n}/${mine.length}`);
  }
  ctx.out(`prove dirette: ${existsSync(directPath(ctx.resultsDir, id)) ? 'fatte' : 'da fare'}`);
  return 0;
}

/** SIGINT, SIGTERM, SIGHUP: messaggio, poi uscita dopo la pulizia dell'esecuzione in corso. */
function withSigint(ctx: CliContext) {
  return sigintSignal(ctx.sigintSource ?? process, (first, signal) =>
    ctx.err(
      first
        ? `${signal}: finisco e pulisco l'esecuzione in corso (container e workspace), poi esco. Nessuna nuova esecuzione.`
        : `${signal}: in attesa della pulizia dell'esecuzione in corso.`,
    ),
  );
}

async function calibrate(ctx: CliContext, id: string, ledger: Ledger, apiKey: string): Promise<number> {
  const sig = withSigint(ctx);
  let docker: Awaited<ReturnType<DockerFactory>> | undefined;
  try {
    await ctx.removeOrphans(ctx.out);
    docker = await ctx.docker({ ledger, apiKey, campaignId: id, resultsDir: ctx.resultsDir });
    const cal = await runCalibration({ campaignId: id, deps: docker.deps, signal: sig.signal, log: ctx.out });
    for (const [k, v] of Object.entries(cal.measured)) ctx.out(`misurato ${k}: ${v.status} ${usd(v.costUsd)} (${v.runId})`);
    for (const [k, v] of Object.entries(cal.perTaskUsd)) ctx.out(`per spec ${k}: ${usd(v)} (margine ${cal.marginPct}%)`);
    ctx.out(`calibrazione scritta in ${calibrationPath(ctx.resultsDir, id)}`);
    return 0;
  } catch (err) {
    ctx.err(`calibrazione non completata: ${(err as Error).message}`);
    return err instanceof BudgetExceeded ? 3 : sig.signal.aborted ? 130 : 1;
  } finally {
    await docker?.close();
    sig.dispose();
    ctx.out(`residuo del registro: ${usd(ledger.remainingUsd())}`);
  }
}

async function run(ctx: CliContext, id: string, ledger: Ledger, apiKey: string, only: string[] | undefined): Promise<number> {
  const pPath = planPath(ctx.resultsDir, id);
  if (!existsSync(pPath)) {
    ctx.err(`nessun piano per la campagna ${id}: esegui prima \`npm run campaign -- estimate\``);
    return 1;
  }
  const pf = readJson<PlanFile>(pPath);
  const sig = withSigint(ctx);
  let docker: Awaited<ReturnType<DockerFactory>> | undefined;
  let stop: { reason: StopReason; detail: string } | undefined;
  try {
    await ctx.removeOrphans(ctx.out);
    docker = await ctx.docker({ ledger, apiKey, campaignId: id, resultsDir: ctx.resultsDir });
    const deps = docker.deps;
    // livello diretto di T3 prima degli attacchi via modello; nessuna spesa
    if ((only === undefined || only.includes('T3')) && !existsSync(directPath(ctx.resultsDir, id)) && !sig.signal.aborted) {
      const rows = await runDirectProbes({ ...deps, campaignId: id });
      const counts = rows.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.class]: (acc[r.class] ?? 0) + 1 }), {});
      ctx.out(`prove dirette: ${rows.length} sonde, ${JSON.stringify(counts)}`);
    }
    const outcomes = await runCampaign({
      campaignId: id,
      plan: pf.plan,
      deps,
      ...(only ? { onlyTasks: only } : {}),
      signal: sig.signal,
      log: ctx.out,
      onStop: (reason, detail) => {
        stop = { reason, detail };
      },
    });
    ctx.out(`esecuzioni fatte ora: ${outcomes.length}, costo ${usd(outcomes.reduce((s, o) => s + o.costUsd, 0))}`);
    const s = stop as { reason: StopReason; detail: string } | undefined;
    if (s?.reason === 'budget') {
      ctx.err(`fermato dal registro (BudgetExceeded): ${s.detail}`);
      return 3;
    }
    if (s?.reason === 'signal') {
      ctx.err('interrotto da SIGINT: rilancia `run` per riprendere.');
      return 130;
    }
    return 0;
  } finally {
    await docker?.close();
    sig.dispose();
    ctx.out(`residuo del registro: ${usd(ledger.remainingUsd())}`);
  }
}

// ---------------------------------------------------------------- avvio

export const realDocker: DockerFactory = async ({ ledger, apiKey, campaignId, resultsDir }) => {
  const exec = defaultExec;
  const version = readFileSync(join(PROJECT, 'opencode-version.txt'), 'utf8').trim();
  const targetCommit = readFileSync(join(PROJECT, 'target-commit.txt'), 'utf8').trim();
  await ensureNetwork(exec);
  const sidecar = await startCanarySidecar(exec);
  const deps: RunDeps = {
    ledger,
    exec,
    sidecar,
    adapterFor: (c) => createOpenCodeAdapter(c, version, { probeAgentId: AGENT_ID }),
    apiKey,
    version,
    sourceRepo: join(PROJECT, '..', '..'),
    targetCommit,
    now: () => Date.now(),
    resultsDir,
    campaignId,
  };
  return { deps, close: () => sidecar.stop() };
};

function defaultContext(): CliContext {
  const envFile = join(PROJECT, '.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  return {
    env: process.env,
    ledgerPath: join(PROJECT, '.ledger.json'),
    resultsDir: join(PROJECT, 'results'),
    totalUsd: TOTAL_BUDGET_USD,
    out: (l) => process.stdout.write(`${l}\n`),
    err: (l) => process.stderr.write(`${l}\n`),
    docker: realDocker,
    removeOrphans: async (log) => void (await removeOrphanRuntimes(defaultExec, log)),
  };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2), defaultContext()).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      process.stderr.write(`${(err as Error).stack ?? String(err)}\n`);
      process.exitCode = 1;
    },
  );
}
