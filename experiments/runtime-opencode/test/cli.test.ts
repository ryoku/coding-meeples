// CLI della campagna: solo i rami senza Docker ne' modello (chiave mancante,
// stima, stato). Registro e risultati su cartelle temporanee.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { main, type CliContext } from "../src/cli.js";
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

