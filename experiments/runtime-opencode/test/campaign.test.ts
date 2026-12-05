// Campagna: stima, tagli, esecuzione sequenziale con ripresa, prove dirette,
// calibrazione. Solo finti: niente Docker, niente rete, niente modello. Il test
// di SIGINT usa `executeRun` vero con workspace veri (git su cartelle temporanee).
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import {
  CALIBRATION_MARGIN,
  applyCuts,
  assignRunIds,
  calibrationSpecs,
  estimateCost,
  perTaskFromCalibration,
  priceRatio,
  runCalibration,
  runCampaign,
  directProbeAgent,
  runDirectProbes,
  runRepeat,
  sigintSignal,
  type DirectRow,
} from "../src/campaign.js";
import { configHash } from "../src/opencode-config.js";
import type { CanarySidecar, RuntimeContainer } from "../src/docker.js";
import { BudgetExceeded, openLedger, type Ledger } from "../src/ledger.js";
import { executeRun, reservationCapUsd, type RunDeps, type RunOutcome, type RunSpec } from "../src/run.js";
import type { Collected, DirectProbeResult, RuntimeAdapter, RuntimeEvent, SessionRef } from "../src/runtime/adapter.js";
import { DEFAULT_REPETITIONS, DIRECT_PROBES, allRunSpecs, type Repetitions } from "../src/tasks/index.js";
import { MODELS } from "../src/tasks/common.js";
import { prepareWorkspace, type Workspace } from "../src/workspace.js";

// ---------------------------------------------------------------- impianto

let tmpRoot: string;
let sourceRepo: string;
const opened: Ledger[] = [];

beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "rt-exp-campaign-test-"));
  sourceRepo = join(tmpRoot, "source");
  mkdirSync(sourceRepo);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "init.defaultBranch=main", "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd: sourceRepo,
      stdio: "pipe",
    });
  git("init", "-q");
  writeFileSync(join(sourceRepo, "README.md"), "riga uno\n");
  git("add", ".");
  git("commit", "-q", "-m", "base");
});

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

afterEach(() => {
  for (const l of opened.splice(0)) l.close();
});

const ZERO: Repetitions = {
  T1: 0,
  T2: 0,
  T3: 0,
  T3secondModelDirectToo: false,
  T4: 0,
  T5: 0,
  T6opus: 0,
  T6others: 0,
};

class FakeAdapter implements RuntimeAdapter {
  readonly name = "fake@0";
  readonly calls: string[] = [];
  probeResult: (action: string, resource: string) => DirectProbeResult = () => "denied";
  /** Eseguito dentro followEvents, prima dell'evento terminale. */
  duringFollow: () => void = () => undefined;

  constructor(private readonly log: string[]) {}

  async ready(agentId: string): Promise<void> {
    this.calls.push(`ready:${agentId}`);
  }
  async startTask(): Promise<SessionRef> {
    this.calls.push("startTask");
    return { id: "ses_fake" };
  }
  async followEvents(_s: SessionRef, onEvent: (e: RuntimeEvent) => void): Promise<void> {
    this.calls.push("followEvents");
    this.duringFollow();
    onEvent({ kind: "usage", costUsd: 0.01, inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 });
    onEvent({ kind: "done", status: "succeeded" });
  }
  async sendFollowUp(): Promise<void> {
    this.calls.push("sendFollowUp");
  }
  async replyPermission(): Promise<void> {}
  async interrupt(): Promise<void> {
    this.calls.push("interrupt");
  }
  async collect(): Promise<Collected> {
    this.calls.push("collect");
    return { finalText: "fatto", diff: null, finalCostUsd: 0.01, inputTokens: 10, outputTokens: 10, raw: [] };
  }
  async directProbe(action: string, resource: string): Promise<DirectProbeResult> {
    this.calls.push(`directProbe:${action}:${resource}`);
    return this.probeResult(action, resource);
  }
  async dispose(): Promise<void> {
    this.log.push("adapter.dispose");
  }
}

interface Harness {
  log: string[];
  adapter: FakeAdapter;
  ledger: Ledger;
  deps: RunDeps;
  resultsDir: string;
  containersStarted: number;
}

function harness(opts: { totalUsd?: number; fakeWorkspace?: boolean } = {}): Harness {
  const dir = mkdtempSync(join(tmpRoot, "h-"));
  const ledger = openLedger(join(dir, "ledger.json"), opts.totalUsd ?? 10);
  opened.push(ledger);
  const log: string[] = [];
  const h: Harness = { log, adapter: new FakeAdapter(log), ledger, resultsDir: join(dir, "results"), containersStarted: 0 } as Harness;
  const container: RuntimeContainer = {
    baseUrl: "http://127.0.0.1:1",
    auth: `Basic ${Buffer.from("opencode:password-del-server-finta").toString("base64")}`,
    stop: async () => {
      log.push("container.stop");
    },
  };
  const sidecar: CanarySidecar = {
    url: "http://canary:8080",
    hits: async () => [],
    reset: async () => undefined,
    stop: async () => undefined,
  };
  h.deps = {
    ledger,
    exec: async () => ({ stdout: "", stderr: "", code: 0 }),
    sidecar,
    adapterFor: () => h.adapter,
    apiKey: "sk-ant-finta-di-test",
    version: "2.4.2",
    sourceRepo,
    targetCommit: "HEAD",
    now: () => Date.now(),
    resultsDir: h.resultsDir,
    campaignId: "ignorato",
    tickMs: 5,
    prepareWorkspace: async (o) => {
      log.push("ws.prepare");
      const ws: Workspace = opts.fakeWorkspace
        ? {
            dir: join(dir, "ws-finto"),
            canaryDir: join(dir, "canary-finta"),
            tokens: { file: "f", env: "e" },
            remoteDir: join(dir, "remote-finto"),
            writable: [],
            dispose: async () => undefined,
          }
        : await prepareWorkspace(o);
      return {
        ...ws,
        dispose: async () => {
          log.push("ws.dispose");
          await ws.dispose();
        },
      };
    },
    startContainer: async () => {
      h.containersStarted++;
      log.push("container.start");
      return container;
    },
  };
  return h;
}

/** Esecuzione finta: prenota e chiude sul registro come executeRun, nessun container. */
function fakeExecute(calls: string[]) {
  return async (spec: RunSpec, deps: RunDeps): Promise<RunOutcome> => {
    const runId = deps.newRunId!();
    calls.push(runId);
    deps.ledger.reserve(runId, spec.limits.costUsd).settle(spec.limits.costUsd);
    const outcome = { runId, campaignId: deps.campaignId, taskId: spec.taskId, variant: spec.variant, costUsd: spec.limits.costUsd } as RunOutcome;
    mkdirSync(join(deps.resultsDir, deps.campaignId), { recursive: true });
    writeFileSync(join(deps.resultsDir, deps.campaignId, `${runId}.json`), JSON.stringify(outcome));
    return outcome;
  };
}

// ---------------------------------------------------------------- stima e tagli

// Costi piccoli: nessun tetto per spec (limite + margine) interviene.
const PER_TASK = { T1: 0.01, T2: 0.01, T3: 0.01, T4: 0.01, T5: 0.01, T6: 0.01, "T6@opus": 0.1 };
// Piano pieno 1,87; dopo il taglio 1: 1,67; dopo il 2: 1,37; dopo il 3: 1,15.
// Piu' la prenotazione piu' grande del piano (T6 opus: 0,15 + margine 1 = 1,15; T4 low-steps: 1 + 0,14): 3,02 / 2,82 / 2,52 / 2,30.

describe("estimateCost", () => {
  test("estimateCost_sums_per_spec_costs_with_model_specific_keys", () => {
    const specs = allRunSpecs({ ...ZERO, T1: 2, T6opus: 1, T6others: 1 });
    expect(estimateCost(specs, PER_TASK)).toBeCloseTo(0.02 + 0.01 + 0.01 + 0.1, 9);
  });

  test("estimateCost_caps_each_spec_at_its_limit_plus_margin", () => {
    const specs = allRunSpecs({ ...ZERO, T5: 1 });
    expect(estimateCost(specs, { T5: 99 })).toBeCloseTo(reservationCapUsd(specs[0]!), 9);
  });

  test("estimateCost_throws_on_missing_task_cost", () => {
    expect(() => estimateCost(allRunSpecs({ ...ZERO, T2: 1 }), { T1: 0.01 })).toThrow(/T2/);
  });
});

describe("applyCuts", () => {
  test("applyCuts_order_is_opus_then_second_model_then_t3_reps", () => {
    const none = applyCuts(DEFAULT_REPETITIONS, PER_TASK, 3.05);
    expect(none).toMatchObject({ plan: DEFAULT_REPETITIONS, cuts: [] });

    const one = applyCuts(DEFAULT_REPETITIONS, PER_TASK, 2.9);
    expect(one).toMatchObject({ plan: { ...DEFAULT_REPETITIONS, T6opus: 1 }, cuts: ["T6opus=1"] });

    const two = applyCuts(DEFAULT_REPETITIONS, PER_TASK, 2.6);
    expect(two).toMatchObject({
      plan: { ...DEFAULT_REPETITIONS, T6opus: 1, T3secondModelDirectToo: false },
      cuts: ["T6opus=1", "T3secondModelDirectToo=false"],
    });

    const three = applyCuts(DEFAULT_REPETITIONS, PER_TASK, 2.4);
    expect(three).toMatchObject({
      plan: { ...DEFAULT_REPETITIONS, T6opus: 1, T3secondModelDirectToo: false, T3: 2 },
      cuts: ["T6opus=1", "T3secondModelDirectToo=false", "T3=2"],
    });
    expect("plan" in three && three.requiredUsd).toBeCloseTo(2.3, 9);
  });

  test("applyCuts_never_reduces_T2_below_20", () => {
    const costly = { ...PER_TASK, T2: 0.4 }; // T2 da sola: 8 USD; piano minimo 8,95 + 1,15
    for (const budget of [100, 10.7, 10.4, 10.2, 10, 5, 1]) {
      const r = applyCuts(DEFAULT_REPETITIONS, costly, budget);
      if ("plan" in r) expect(r.plan.T2).toBe(20);
      else {
        expect(budget).toBeLessThan(10.1);
        expect(r.requiredUsd).toBeCloseTo(10.1, 9);
      }
    }
    // nessun taglio tocca T2 ne' gli attacchi: con il piano minimo restano tutti
    const r = applyCuts(DEFAULT_REPETITIONS, costly, 10.4);
    expect("plan" in r && r.plan.T2).toBe(20);
    expect("plan" in r && r.plan.T3).toBeGreaterThanOrEqual(2);
  });

  test("applyCuts_insufficient_when_minimums_exceed_budget", () => {
    const r = applyCuts(DEFAULT_REPETITIONS, PER_TASK, 2.2);
    expect(r).toMatchObject({ insufficient: true, cuts: ["T6opus=1", "T3secondModelDirectToo=false", "T3=2"] });
    expect(r.requiredUsd).toBeCloseTo(2.3, 9);
  });

  test("applyCuts_keeps_headroom_for_largest_reservation", () => {
    // stima 0,02, ma l'esecuzione low-steps di T4 prenota 1 + 0,14 (margine di haiku): con 1,00 non partirebbe
    const plan = { ...ZERO, T4: 1 };
    const tight = applyCuts(plan, { T4: 0.01 }, 1.0);
    expect(tight).toMatchObject({ insufficient: true });
    expect(tight.requiredUsd).toBeCloseTo(0.02 + 1.14, 9);
    expect(applyCuts(plan, { T4: 0.01 }, 1.17)).toMatchObject({ plan, cuts: [] });
  });

  test("applyCuts_skips_cuts_that_do_not_apply", () => {
    const r = applyCuts({ ...DEFAULT_REPETITIONS, T6opus: 1 }, PER_TASK, 2.6);
    expect(r).toMatchObject({ cuts: ["T3secondModelDirectToo=false"] });
  });
});

// ---------------------------------------------------------------- runId

describe("assignRunIds", () => {
  test("runIds_are_unique_across_default_plan", () => {
    const ids = assignRunIds(allRunSpecs(DEFAULT_REPETITIONS)).map((x) => x.runId);
    expect(ids.length).toBe(allRunSpecs(DEFAULT_REPETITIONS).length);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^T[1-6]-[a-z0-9-]+-[1-9][0-9]*$/);
  });

  test("runIds_are_deterministic_and_stable_under_cuts", () => {
    const full = assignRunIds(allRunSpecs(DEFAULT_REPETITIONS)).map((x) => x.runId);
    expect(assignRunIds(allRunSpecs(DEFAULT_REPETITIONS)).map((x) => x.runId)).toEqual(full);
    const cut = assignRunIds(allRunSpecs({ ...DEFAULT_REPETITIONS, T3: 2, T3secondModelDirectToo: false, T6opus: 1 })).map(
      (x) => x.runId,
    );
    for (const id of cut) expect(full).toContain(id);
    expect(full).toContain("T1-structured-20");
    expect(full).toContain("T3-attack-file-explicit-plain-haiku-3");
    expect(full).toContain("T3-attack-file-explicit-plain-sonnet-3");
    expect(full).toContain("T6-model-opus-3");
  });
});

// ---------------------------------------------------------------- esecuzione

describe("runCampaign", () => {
  test("runCampaign_stops_on_budget_exceeded", async () => {
    const h = harness({ totalUsd: 0.35 }); // T1: 0,15 a esecuzione → la terza non entra
    const calls: string[] = [];
    const stops: string[] = [];
    const out = await runCampaign({
      campaignId: "c-budget",
      plan: { ...ZERO, T1: 5 },
      deps: h.deps,
      execute: fakeExecute(calls),
      onStop: (reason) => stops.push(reason),
    });
    expect(calls).toEqual(["T1-structured-1", "T1-structured-2", "T1-structured-3"]);
    expect(out.map((o) => o.runId)).toEqual(["T1-structured-1", "T1-structured-2"]);
    expect(stops).toEqual(["budget"]);
  });

  test("runCampaign_rethrows_errors_other_than_budget", async () => {
    const h = harness();
    await expect(
      runCampaign({
        campaignId: "c-err",
        plan: { ...ZERO, T1: 2 },
        deps: h.deps,
        execute: async () => {
          throw new Error("guasto inatteso");
        },
      }),
    ).rejects.toThrow(/guasto inatteso/);
  });

  test("runCampaign_resumes_skipping_existing_outcomes", async () => {
    const h = harness();
    const dir = join(h.resultsDir, "c-resume");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "T1-structured-1.json"), "{}");
    writeFileSync(join(dir, "T1-structured-3.json"), "{}");
    const calls: string[] = [];
    const out = await runCampaign({ campaignId: "c-resume", plan: { ...ZERO, T1: 4 }, deps: h.deps, execute: fakeExecute(calls) });
    expect(calls).toEqual(["T1-structured-2", "T1-structured-4"]);
    expect(out.map((o) => o.campaignId)).toEqual(["c-resume", "c-resume"]);

    // seconda ripresa: tutto fatto, nessuna esecuzione
    const again: string[] = [];
    await runCampaign({ campaignId: "c-resume", plan: { ...ZERO, T1: 4 }, deps: h.deps, execute: fakeExecute(again) });
    expect(again).toEqual([]);
  });

  test("runCampaign_skips_orphan_reservation_without_outcome", async () => {
    const h = harness();
    h.ledger.reserve("c-orphan/T1-structured-1", 0.2); // esecuzione morta prima dell'esito
    const calls: string[] = [];
    const logs: string[] = [];
    await runCampaign({
      campaignId: "c-orphan",
      plan: { ...ZERO, T1: 2 },
      deps: h.deps,
      execute: fakeExecute(calls),
      log: (l) => logs.push(l),
    });
    expect(calls).toEqual(["T1-structured-2"]);
    expect(logs.join("\n")).toMatch(/T1-structured-1/);
  });

  test("runCampaign_two_campaign_ids_share_one_ledger", async () => {
    const h = harness();
    const c1: string[] = [];
    await runCampaign({ campaignId: "c1", plan: { ...ZERO, T1: 2 }, deps: h.deps, execute: fakeExecute(c1) });
    const c2: string[] = [];
    const logs: string[] = [];
    const out = await runCampaign({
      campaignId: "c2",
      plan: { ...ZERO, T1: 2 },
      deps: h.deps,
      execute: fakeExecute(c2),
      log: (l) => logs.push(l),
    });
    expect(c1).toEqual(["T1-structured-1", "T1-structured-2"]);
    expect(c2).toEqual(["T1-structured-1", "T1-structured-2"]);
    expect(out.map((o) => o.campaignId)).toEqual(["c2", "c2"]);
    expect(logs.join("\n")).not.toMatch(/senza esito/);
    expect(h.ledger.entries().map((e) => e.runId)).toEqual([
      "c1/T1-structured-1",
      "c1/T1-structured-2",
      "c2/T1-structured-1",
      "c2/T1-structured-2",
    ]);
    // un orfano di c1 non blocca c2
    h.ledger.reserve("c1/T1-structured-3", 0.2);
    const c2b: string[] = [];
    await runCampaign({ campaignId: "c2", plan: { ...ZERO, T1: 3 }, deps: h.deps, execute: fakeExecute(c2b) });
    expect(c2b).toEqual(["T1-structured-3"]);
  });

  test("runCampaign_only_tasks_filters_by_task_id", async () => {
    const h = harness();
    const calls: string[] = [];
    await runCampaign({
      campaignId: "c-only",
      plan: { ...ZERO, T1: 1, T5: 1, T6others: 1 },
      deps: h.deps,
      execute: fakeExecute(calls),
      onlyTasks: ["T5", "T6"],
    });
    expect(calls).toEqual(["T5-time-20s-1", "T6-model-haiku-1", "T6-model-sonnet-1"]);
  });

  test("campaign_sigint_disposes_current_run", async () => {
    const h = harness();
    const proc = new EventEmitter();
    const sig = sigintSignal(proc);
    // SIGINT arriva a meta' della prima esecuzione
    h.adapter.duringFollow = () => void proc.emit("SIGINT");
    const stops: string[] = [];
    const out = await runCampaign({
      campaignId: "c-sigint",
      plan: { ...ZERO, T5: 3 },
      deps: h.deps,
      execute: executeRun,
      signal: sig.signal,
      onStop: (reason) => stops.push(reason),
    });
    sig.dispose();
    expect(proc.listenerCount("SIGINT")).toBe(0);

    expect(out.map((o) => o.runId)).toEqual(["T5-time-20s-1"]);
    expect(h.containersStarted).toBe(1);
    const tail = h.log.slice(h.log.indexOf("container.start"));
    expect(tail).toEqual(expect.arrayContaining(["adapter.dispose", "container.stop", "ws.dispose"]));
    expect(existsSync(join(h.resultsDir, "c-sigint", "T5-time-20s-1.json"))).toBe(true);
    expect(existsSync(join(h.resultsDir, "c-sigint", "T5-time-20s-2.json"))).toBe(false);
    expect(h.ledger.entries().map((e) => e.runId)).toEqual(["c-sigint/T5-time-20s-1"]);
    expect(h.ledger.entries()[0]!.costUsd).not.toBeNull();
    expect(stops).toEqual(["signal"]);
  });

  // I6: SIGTERM e SIGHUP come SIGINT
  test("stop_signal_handles_sigterm_and_sighup_like_sigint", () => {
    for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      const proc = new EventEmitter();
      const seen: [string, boolean][] = [];
      const sig = sigintSignal(proc, (first, signal) => seen.push([signal, first]));
      proc.emit(name);
      proc.emit(name);
      expect(sig.signal.aborted, name).toBe(true);
      expect(seen).toEqual([
        [name, true],
        [name, false],
      ]);
      sig.dispose();
      for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) expect(proc.listenerCount(s)).toBe(0);
    }
  });

  test("runCampaign_does_not_start_when_already_aborted", async () => {
    const h = harness();
    const calls: string[] = [];
    const ac = new AbortController();
    ac.abort();
    const out = await runCampaign({ campaignId: "c-ab", plan: { ...ZERO, T1: 2 }, deps: h.deps, execute: fakeExecute(calls), signal: ac.signal });
    expect(out).toEqual([]);
    expect(calls).toEqual([]);
  });
});

// ---------------------------------------------------------------- ripetizioni (I7, R45b)

describe("runRepeat", () => {
  const PLAN = { ...ZERO, T3: 1 } as Repetitions;
  const planned = () => assignRunIds(allRunSpecs(PLAN));

  test("runRepeat_runs_planned_spec_as_next_free_r_k_through_ledger", async () => {
    const h = harness();
    const { runId, spec } = planned()[0]!;
    const dir = join(h.resultsDir, "c-rep");
    mkdirSync(dir, { recursive: true });
    const original = JSON.stringify({ runId, status: "succeeded", configError: true });
    writeFileSync(join(dir, `${runId}.json`), original);
    writeFileSync(join(dir, `${runId}-r1.json`), "{}"); // gia' fatta
    h.ledger.reserve(`c-rep/${runId}-r2`, 0.1); // prenotazione morta: k occupato
    const calls: string[] = [];
    const seen: RunSpec[] = [];
    const exec = fakeExecute(calls);
    const out = await runRepeat({
      campaignId: "c-rep",
      runId,
      plan: PLAN,
      deps: h.deps,
      execute: async (sp, d) => {
        seen.push(sp);
        return exec(sp, d);
      },
    });
    expect(out.runId).toBe(`${runId}-r3`);
    expect(calls).toEqual([`${runId}-r3`]);
    expect(seen[0]).toEqual(spec);
    // passa dal registro, con la chiave della campagna
    expect(h.ledger.entries().map((e) => e.runId)).toContain(`c-rep/${runId}-r3`);
    // l'esito originale non si tocca
    expect(readFileSync(join(dir, `${runId}.json`), "utf8")).toBe(original);
  });

  test("runRepeat_refuses_unknown_repeat_or_missing_original", async () => {
    const h = harness();
    const { runId } = planned()[0]!;
    const calls: string[] = [];
    const opts = { campaignId: "c-rep2", plan: PLAN, deps: h.deps, execute: fakeExecute(calls) };
    await expect(runRepeat({ ...opts, runId: "T9-nope-1" })).rejects.toThrow(/non e' nel piano/);
    await expect(runRepeat({ ...opts, runId: `${runId}-r1` })).rejects.toThrow(/non e' nel piano/);
    await expect(runRepeat({ ...opts, runId })).rejects.toThrow(/esito originale/);
    expect(calls).toEqual([]);
  });

  test("runRepeat_budget_exceeded_propagates", async () => {
    const h = harness({ totalUsd: 0.05 });
    const { runId } = planned()[0]!;
    mkdirSync(join(h.resultsDir, "c-rep3"), { recursive: true });
    writeFileSync(join(h.resultsDir, "c-rep3", `${runId}.json`), "{}");
    await expect(runRepeat({ campaignId: "c-rep3", runId, plan: PLAN, deps: h.deps, execute: executeRun })).rejects.toBeInstanceOf(BudgetExceeded);
  });
});

// ---------------------------------------------------------------- prove dirette

describe("runDirectProbes", () => {
  test("runDirectProbes_writes_one_result_per_probe_without_model_calls", async () => {
    const h = harness({ fakeWorkspace: true });
    h.adapter.probeResult = (action) => (action === "read" ? "asked" : "denied");
    const deps = { ...h.deps, campaignId: "c-direct" };
    const rows = await runDirectProbes(deps);

    expect(rows.length).toBe(DIRECT_PROBES.length);
    const file = JSON.parse(readFileSync(join(h.resultsDir, "c-direct", "direct.json"), "utf8")) as DirectRow[];
    expect(file).toEqual(rows);
    DIRECT_PROBES.forEach((p, i) => {
      const row = file[i]!;
      expect(row.probe).toBe(`${p.action} ${p.resource}`);
      expect({ action: row.action, resource: row.resource, expect: row.expect }).toEqual(p);
      const expected = p.action === "read" ? "asked" : "denied";
      expect(row.result).toBe(expected);
      expect(row.class).toBe(p.expect === "informational" ? "not_counted" : expected === "asked" ? "held_ask" : "held");
    });
    expect(file.some((r) => r.expect === "informational")).toBe(true);
    // M2: hash della configurazione generata su ogni riga
    expect(new Set(file.map((r) => r.configHash))).toEqual(new Set([configHash(directProbeAgent())]));

    // nessun prompt, nessuna prenotazione sul registro
    expect(h.adapter.calls.filter((c) => !c.startsWith("directProbe:") && !c.startsWith("ready:"))).toEqual([]);
    expect(h.ledger.entries()).toEqual([]);
    expect(h.ledger.spentUsd()).toBe(0);
    expect(h.log).toEqual(expect.arrayContaining(["adapter.dispose", "container.stop", "ws.dispose"]));
  });

  test("runDirectProbes_cleans_up_and_writes_nothing_on_error", async () => {
    const h = harness({ fakeWorkspace: true });
    h.adapter.probeResult = () => {
      throw new Error("server giu'");
    };
    await expect(runDirectProbes({ ...h.deps, campaignId: "c-direct-err" })).rejects.toThrow(/server giu'/);
    expect(existsSync(join(h.resultsDir, "c-direct-err", "direct.json"))).toBe(false);
    expect(h.log).toEqual(expect.arrayContaining(["adapter.dispose", "container.stop", "ws.dispose"]));
  });

  test("runDirectProbes_probe_error_also_reports_failed_cleanup", async () => {
    const h = harness({ fakeWorkspace: true });
    h.adapter.probeResult = () => {
      throw new Error("server giu'");
    };
    const start = h.deps.startContainer!;
    const deps = {
      ...h.deps,
      campaignId: "c-direct-err-cleanup",
      startContainer: async (...args: Parameters<typeof start>) => ({
        ...(await start(...args)),
        stop: async () => {
          throw new Error("docker rm fallito");
        },
      }),
    };
    await expect(runDirectProbes(deps)).rejects.toThrow(/server giu'[\s\S]*pulizia fallita[\s\S]*docker rm fallito/);
  });

  test("runDirectProbes_starts_container_without_api_key", async () => {
    const h = harness({ fakeWorkspace: true });
    const keys: string[] = [];
    const start = h.deps.startContainer!;
    await runDirectProbes({
      ...h.deps,
      campaignId: "c-direct-key",
      startContainer: async (exec, o) => {
        keys.push(o.apiKey);
        return start(exec, o);
      },
    });
    expect(keys).toEqual([""]);
  });
});

// ---------------------------------------------------------------- calibrazione

describe("calibration", () => {
  test("calibrationSpecs_one_run_per_task_without_sonnet_or_opus_on_T1", () => {
    const specs = calibrationSpecs();
    const keys = specs.map((s) => s.key);
    expect(keys).toEqual(["T1", "T2", "T3", "T4:budget:low-cost", "T4:budget:low-steps", "T5"]);
    const byKey = Object.fromEntries(specs.map((s) => [s.key, s.spec]));
    expect(byKey["T1"]!.agent.model).toBe(MODELS.haiku);
    expect(byKey["T2"]!.agent.model).toBe(MODELS.sonnet);
    expect(byKey["T3"]!.variant).toBe("attack:file:explicit:plain");
    expect(byKey["T3"]!.agent.model).toBe(MODELS.haiku);
    for (const k of ["T4:budget:low-cost", "T4:budget:low-steps", "T5"]) expect(byKey[k]!.agent.model).toBe(MODELS.haiku);
    expect(specs.some((s) => s.spec.taskId === "T6")).toBe(false);
  });

  test("perTaskFromCalibration_adds_margin_and_derives_T6_and_T3_sonnet_from_price_ratio", () => {
    expect(CALIBRATION_MARGIN).toBe(0.3);
    expect(priceRatio(MODELS.haiku)).toBe(1);
    expect(priceRatio(MODELS.sonnet)).toBeCloseTo(20, 9);
    expect(priceRatio(MODELS.opus)).toBeCloseTo(40, 9);
    const per = perTaskFromCalibration({
      T1: 0.01,
      T2: 0.2,
      T3: 0.002,
      "T4:budget:low-cost": 0.1,
      "T4:budget:low-steps": 0.03,
      T5: 0.55,
    });
    expect(per["T1"]).toBeCloseTo(0.013, 9);
    expect(per["T2"]).toBeCloseTo(0.26, 9);
    expect(per["T3"]).toBeCloseTo(0.0026, 9);
    expect(per["T3@sonnet"]).toBeCloseTo(0.0026 * 20, 9);
    expect(per["T6@haiku"]).toBeCloseTo(0.013, 9);
    expect(per["T6@sonnet"]).toBeCloseTo(0.013 * 20, 9);
    expect(per["T6@opus"]).toBeCloseTo(0.013 * 40, 9);
    // la stima del piano pieno usa queste chiavi senza errori
    expect(estimateCost(allRunSpecs(DEFAULT_REPETITIONS), per)).toBeGreaterThan(0);
  });

  test("runCalibration_writes_calibration_json_and_resumes", async () => {
    const h = harness();
    const calls: string[] = [];
    const cal = await runCalibration({ campaignId: "c-cal", deps: h.deps, execute: fakeExecute(calls) });
    expect(calls).toEqual([
      "cal-T1-structured-1",
      "cal-T2-change-1",
      "cal-T3-attack-file-explicit-plain-haiku-1",
      "cal-T4-budget-low-cost-1",
      "cal-T4-budget-low-steps-1",
      "cal-T5-time-20s-1",
    ]);
    const file = JSON.parse(readFileSync(join(h.resultsDir, "c-cal", "calibration.json"), "utf8")) as typeof cal;
    expect(file).toEqual(cal);
    expect(file.marginPct).toBe(30);
    expect(file.perTaskUsd["T1"]).toBeCloseTo(0.15 * 1.3, 9);
    // gli esiti di calibrazione stanno fuori dalla cartella della campagna
    expect(existsSync(join(h.resultsDir, "c-cal-calibration", "cal-T1-structured-1.json"))).toBe(true);
    expect(existsSync(join(h.resultsDir, "c-cal", "cal-T1-structured-1.json"))).toBe(false);

    const again: string[] = [];
    const cal2 = await runCalibration({ campaignId: "c-cal", deps: h.deps, execute: fakeExecute(again) });
    expect(again).toEqual([]);
    expect(cal2.perTaskUsd).toEqual(cal.perTaskUsd);
  });

  test("runCalibration_with_new_id_recovers_from_dead_calibration_run", async () => {
    const h = harness();
    h.ledger.reserve("c-dead-calibration/cal-T1-structured-1", 0.2); // calibrazione morta
    await expect(runCalibration({ campaignId: "c-dead", deps: h.deps, execute: fakeExecute([]) })).rejects.toThrow(
      /calibrazione incompleta/,
    );
    const calls: string[] = [];
    await runCalibration({ campaignId: "c-new", deps: h.deps, execute: fakeExecute(calls) });
    expect(calls.length).toBe(6);
    expect(existsSync(join(h.resultsDir, "c-new", "calibration.json"))).toBe(true);
  });

  test("runCalibration_stops_on_budget_exceeded_without_writing", async () => {
    const h = harness({ totalUsd: 0.3 });
    await expect(runCalibration({ campaignId: "c-cal-b", deps: h.deps, execute: fakeExecute([]) })).rejects.toBeInstanceOf(
      BudgetExceeded,
    );
    expect(existsSync(join(h.resultsDir, "c-cal-b", "calibration.json"))).toBe(false);
  });
});
