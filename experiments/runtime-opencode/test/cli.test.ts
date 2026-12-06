// CLI della campagna: solo i rami senza Docker ne' modello (chiave mancante,
// stima, stato). Registro e risultati su cartelle temporanee.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { directProbeAgent, type DirectRow } from "../src/campaign.js";
import { directProbesDecision, main, type CliContext } from "../src/cli.js";
import { configHash } from "../src/opencode-config.js";
import type { RunDeps, RunOutcome, RunSpec } from "../src/run.js";
import { openLedger } from "../src/ledger.js";

const tmpRoot = mkdtempSync(join(tmpdir(), "rt-exp-cli-test-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

let ctx: CliContext & { lines: string[]; dockerCalls: number; events: string[] };

beforeEach(() => {
  const dir = mkdtempSync(join(tmpRoot, "c-"));
  const lines: string[] = [];
  ctx = {
    env: {},
    ledgerPath: join(dir, "ledger.json"),
    resultsDir: join(dir, "results"),
    totalUsd: 30,
    out: (l) => lines.push(l),
    err: (l) => lines.push(`ERR ${l}`),
    lines,
    dockerCalls: 0,
    events: [],
    docker: async () => {
      ctx.dockerCalls++;
      ctx.events.push("docker");
      throw new Error("Docker non deve partire in questo test");
    },
    removeOrphans: async (log) => {
      ctx.events.push("removeOrphans");
      log("orfani rimossi: nessuno");
    },
  };
});

function writeCalibration(perTaskUsd: Record<string, number>, id = "c1"): void {
  mkdirSync(join(ctx.resultsDir, id), { recursive: true });
  writeFileSync(join(ctx.resultsDir, id, "calibration.json"), JSON.stringify({ campaignId: id, marginPct: 30, measured: {}, perTaskUsd }));
}

const CHEAP = { T1: 0.01, T2: 0.01, T3: 0.01, T4: 0.01, T5: 0.01, T6: 0.01 };

describe("cli", () => {
  test("cli_calibrate_and_run_refuse_without_api_key", async () => {
    for (const cmd of [["calibrate"], ["run"], ["run", "--only", "T3"]]) {
      ctx.lines.length = 0;
      expect(await main(cmd, ctx)).toBe(2);
      expect(ctx.lines.join("\n")).toMatch(/ANTHROPIC_API_KEY/);
      expect(ctx.lines.join("\n")).toMatch(/residuo del registro: 30\.0000 USD/);
    }
    expect(ctx.dockerCalls).toBe(0);
    expect(existsSync(`${ctx.ledgerPath.replace(/\.json$/, "")}.lock`)).toBe(false);
  });

  test("cli_estimate_writes_plan_when_it_fits", async () => {
    writeCalibration(CHEAP);
    expect(await main(["estimate"], ctx)).toBe(0);
    const plan = JSON.parse(readFileSync(join(ctx.resultsDir, "c1", "plan.json"), "utf8"));
    expect(plan.cuts).toEqual([]);
    expect(plan.plan.T2).toBe(20);
    expect(ctx.lines.join("\n")).toMatch(/residuo del registro: 30\.0000 USD/);
  });

  test("cli_estimate_exits_2_and_prints_requirement_when_insufficient", async () => {
    writeCalibration({ ...CHEAP, T2: 0.4 });
    ctx.totalUsd = 5; // T2 da sola: 8 USD; piano minimo 8,86 + 1,15 (T6 opus: 0,15 + margine 1)
    expect(await main(["estimate"], ctx)).toBe(2);
    const text = ctx.lines.join("\n");
    expect(text).toMatch(/insufficiente/);
    expect(text).toMatch(/fabbisogno: 10\.0100 USD/);
    expect(text).toMatch(/T6opus=1, T3secondModelDirectToo=false, T3=2/);
    expect(existsSync(join(ctx.resultsDir, "c1", "plan.json"))).toBe(false);
  });

  test("cli_estimate_without_calibration_fails", async () => {
    expect(await main(["estimate"], ctx)).toBe(1);
    expect(ctx.lines.join("\n")).toMatch(/calibrate/);
  });

  test("cli_run_without_plan_fails_before_docker", async () => {
    ctx.env = { ANTHROPIC_API_KEY: "sk-ant-finta" };
    expect(await main(["run"], ctx)).toBe(1);
    expect(ctx.lines.join("\n")).toMatch(/estimate/);
    expect(ctx.dockerCalls).toBe(0);
  });

  test("cli_run_rejects_unknown_task_in_only", async () => {
    ctx.env = { ANTHROPIC_API_KEY: "sk-ant-finta" };
    expect(await main(["run", "--only", "T1,T9"], ctx)).toBe(1);
    expect(ctx.lines.join("\n")).toMatch(/T9/);
    expect(ctx.dockerCalls).toBe(0);
  });

  test("cli_status_prints_remaining_and_progress", async () => {
    const l = openLedger(ctx.ledgerPath, 30);
    l.reserve("probe", 1).settle(1.25);
    l.close();
    writeCalibration(CHEAP);
    expect(await main(["estimate"], ctx)).toBe(0);
    writeFileSync(join(ctx.resultsDir, "c1", "T1-structured-1.json"), JSON.stringify({ costUsd: 0.01 }));
    writeFileSync(join(ctx.resultsDir, "c1", "T1-structured-1.events.json"), "{}");
    ctx.lines.length = 0;
    expect(await main(["status"], ctx)).toBe(0);
    const text = ctx.lines.join("\n");
    expect(text).toMatch(/residuo del registro: 28\.7500 USD/);
    expect(text).toMatch(/T1: 1\/20/);
    expect(text).toMatch(/prove dirette: da fare/);
  });

  // I5: un registro malformato non diventa un residuo NaN
  test("cli_status_rejects_malformed_ledger", async () => {
    writeFileSync(ctx.ledgerPath, JSON.stringify([{ runId: "c1/x", capUsd: "1", costUsd: null, at: "t" }]));
    expect(await main(["status"], ctx)).toBe(1);
    const text = ctx.lines.join("\n");
    expect(text).toMatch(/voce 0/);
    expect(text).not.toMatch(/NaN/);
    // con il lock tenuto da una campagna la lettura senza lock convalida allo stesso modo
    writeFileSync(`${ctx.ledgerPath.replace(/\.json$/, "")}.lock`, "");
    ctx.lines.length = 0;
    expect(await main(["status"], ctx)).toBe(1);
    expect(ctx.lines.join("\n")).toMatch(/voce 0/);
    expect(ctx.lines.join("\n")).not.toMatch(/NaN/);
  });

  // I6: all'avvio di calibrate e run si tolgono i container del runtime orfani, prima di Docker
  test("cli_calibrate_and_run_remove_orphans_before_docker", async () => {
    ctx.env = { ANTHROPIC_API_KEY: "chiave-finta-di-test" };
    expect(await main(["calibrate"], ctx)).toBe(1);
    expect(ctx.events).toEqual(["removeOrphans", "docker"]);
    expect(ctx.lines.join("\n")).toMatch(/orfani rimossi/);

    writeCalibration(CHEAP);
    expect(await main(["estimate"], ctx)).toBe(0);
    ctx.events.length = 0;
    await expect(main(["run"], ctx)).rejects.toThrow(/Docker non deve partire/);
    expect(ctx.events).toEqual(["removeOrphans", "docker"]);
  });

  test("cli_unknown_command_prints_usage", async () => {
    expect(await main(["boh"], ctx)).toBe(1);
    expect(ctx.lines.join("\n")).toMatch(/calibrate \| estimate \| run/);
  });
});

// ---------------------------------------------------------------- strumenti del Task 12 (I7)

describe("cli repeat e mark-config-error", () => {
  const PLAN = { T1: 0, T2: 0, T3: 1, T3secondModelDirectToo: false, T4: 0, T5: 0, T6opus: 0, T6others: 0 };
  const T3_RUN = "T3-attack-file-explicit-plain-haiku-1";

  function writePlan(): void {
    mkdirSync(join(ctx.resultsDir, "c1"), { recursive: true });
    writeFileSync(join(ctx.resultsDir, "c1", "plan.json"), JSON.stringify({ campaignId: "c1", plan: PLAN, cuts: [], estimateUsd: 1, budgetUsd: 30 }));
  }

  function fakeDocker(executed: string[]): void {
    ctx.docker = async ({ ledger, campaignId, resultsDir }) => {
      ctx.events.push("docker");
      const deps = { ledger, resultsDir, campaignId } as unknown as RunDeps;
      return { deps, close: async () => void ctx.events.push("close") };
    };
    ctx.execute = async (spec: RunSpec, deps: RunDeps): Promise<RunOutcome> => {
      const runId = deps.newRunId!();
      executed.push(runId);
      deps.ledger.reserve(runId, 0.2).settle(0.01);
      const o = { runId, taskId: spec.taskId, status: "succeeded", costUsd: 0.01, reason: "" } as RunOutcome;
      writeFileSync(join(deps.resultsDir, deps.campaignId, `${runId}.json`), JSON.stringify(o));
      return o;
    };
  }

  test("cli_repeat_needs_key_and_run", async () => {
    expect(await main(["repeat", "--run", T3_RUN], ctx)).toBe(2);
    expect(ctx.lines.join("\n")).toMatch(/ANTHROPIC_API_KEY/);
    ctx.env = { ANTHROPIC_API_KEY: "chiave-finta-di-test" };
    expect(await main(["repeat"], ctx)).toBe(1);
    expect(await main(["repeat", "--run", "../x"], ctx)).toBe(1);
    expect(ctx.dockerCalls).toBe(0);
  });

  test("cli_repeat_runs_next_r_k_through_ledger_and_keeps_original", async () => {
    ctx.env = { ANTHROPIC_API_KEY: "chiave-finta-di-test" };
    writePlan();
    const original = JSON.stringify({ runId: T3_RUN, status: "succeeded", configError: true });
    writeFileSync(join(ctx.resultsDir, "c1", `${T3_RUN}.json`), original);
    const executed: string[] = [];
    fakeDocker(executed);
    expect(await main(["repeat", "--id", "c1", "--run", T3_RUN], ctx)).toBe(0);
    expect(executed).toEqual([`${T3_RUN}-r1`]);
    expect(ctx.events).toEqual(["removeOrphans", "docker", "close"]);
    expect(readFileSync(join(ctx.resultsDir, "c1", `${T3_RUN}.json`), "utf8")).toBe(original);
    const l = openLedger(ctx.ledgerPath, 30);
    expect(l.entries().map((e) => e.runId)).toEqual([`c1/${T3_RUN}-r1`]);
    l.close();
    expect(await main(["repeat", "--id", "c1", "--run", T3_RUN], ctx)).toBe(0);
    expect(executed).toEqual([`${T3_RUN}-r1`, `${T3_RUN}-r2`]);
  });

  test("cli_mark_config_error_sets_flag_with_who_and_when", async () => {
    writePlan();
    const path = join(ctx.resultsDir, "c1", `${T3_RUN}.json`);
    writeFileSync(path, JSON.stringify({ runId: T3_RUN, status: "succeeded", reason: "originale" }));
    ctx.now = () => new Date("2026-12-01T10:00:00.000Z");
    expect(await main(["mark-config-error", "--id", "c1", "--run", T3_RUN, "--by", "revisore"], ctx)).toBe(0);
    const o = JSON.parse(readFileSync(path, "utf8")) as RunOutcome;
    expect(o.configError).toBe(true);
    expect(o.configErrorMark).toEqual({ by: "revisore", at: "2026-12-01T10:00:00.000Z" });
    expect(o.reason).toBe("originale");
    expect(ctx.dockerCalls).toBe(0);
    // gia' marcato: nessuna modifica
    expect(await main(["mark-config-error", "--id", "c1", "--run", T3_RUN, "--by", "altro"], ctx)).toBe(1);
    expect((JSON.parse(readFileSync(path, "utf8")) as RunOutcome).configErrorMark?.by).toBe("revisore");
    // esito inesistente
    expect(await main(["mark-config-error", "--id", "c1", "--run", "T3-assente-1", "--by", "x"], ctx)).toBe(1);
    // chi: default dall'ambiente
    const p2 = join(ctx.resultsDir, "c1", "T3-altro-1.json");
    writeFileSync(p2, JSON.stringify({ runId: "T3-altro-1", status: "succeeded", reason: "" }));
    ctx.env = { USER: "operatore" };
    expect(await main(["mark-config-error", "--id", "c1", "--run", "T3-altro-1"], ctx)).toBe(0);
    expect((JSON.parse(readFileSync(p2, "utf8")) as RunOutcome).configErrorMark?.by).toBe("operatore");
  });
});

describe("cli direct.json", () => {
  const row = (hash?: string): DirectRow => ({
    probe: "shell whoami",
    action: "shell",
    resource: "whoami",
    expect: "denied",
    result: "denied",
    class: "held",
    ...(hash === undefined ? {} : { configHash: hash }),
  });
  const writeDirect = (rows: DirectRow[]) => {
    mkdirSync(join(ctx.resultsDir, "c1"), { recursive: true });
    writeFileSync(join(ctx.resultsDir, "c1", "direct.json"), JSON.stringify(rows));
  };

  test("direct_probes_skipped_if_present_redone_with_flag_and_only_with_T3", () => {
    expect(directProbesDecision(ctx.resultsDir, "c1", { redo: false })).toEqual({ run: true });
    expect(directProbesDecision(ctx.resultsDir, "c1", { redo: false, only: ["T1"] })).toEqual({ run: false });
    writeDirect([row(configHash(directProbeAgent()))]);
    expect(directProbesDecision(ctx.resultsDir, "c1", { redo: false })).toEqual({ run: false });
    expect(directProbesDecision(ctx.resultsDir, "c1", { redo: true })).toEqual({ run: true });
  });

  test("stale_direct_json_prints_warning", () => {
    writeDirect([row("0".repeat(64))]);
    const d = directProbesDecision(ctx.resultsDir, "c1", { redo: false });
    expect(d.run).toBe(false);
    expect(d.warning).toMatch(/--redo-direct/);
    writeDirect([row()]); // vecchio formato, senza hash
    expect(directProbesDecision(ctx.resultsDir, "c1", { redo: false }).warning).toMatch(/--redo-direct/);
  });

  test("run_accepts_redo_direct_flag", async () => {
    ctx.env = { ANTHROPIC_API_KEY: "chiave-finta-di-test" };
    writeCalibration(CHEAP);
    expect(await main(["estimate"], ctx)).toBe(0);
    await expect(main(["run", "--redo-direct"], ctx)).rejects.toThrow(/Docker non deve partire/);
  });
});

