// executeRun da capo a fondo: container vero, sidecar canary vero, finto provider
// Anthropic (contract/fake-provider.cjs). Nessun modello, chiave segnaposto.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { defaultExec, ensureNetwork, runtimeImage, startCanarySidecar, type CanarySidecar } from "../src/docker.js";
import { openLedger, type Ledger } from "../src/ledger.js";
import { createOpenCodeAdapter } from "../src/runtime/opencode.js";
import { defaultStartContainer, executeRun, type RunDeps, type RunDiff, type RunOutcome, type RunSpec } from "../src/run.js";
import { ASK_FILE, SCRIPT } from "./fake-scenarios.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const version = readFileSync(join(root, "opencode-version.txt"), "utf8").trim();
const targetCommit = readFileSync(join(root, "target-commit.txt"), "utf8").trim();
const PLACEHOLDER_KEY = "placeholder-not-a-real-key";
const AGENT_ID = "rt-run";
const FAKE_NAME = "rt-exp-fake-run";
const FAKE_ALIAS = "fake-run";
const RUN_SCRIPT = {
  FAKE_JSON: [{ text: 'Ecco il risultato:\n```json\n{"ok": true, "files": 2}\n```', usage: { input_tokens: 1200, output_tokens: 30 } }],
  FAKE_PERMISSION: SCRIPT.FAKE_PERMISSION,
};

function unavailable(): string | null {
  try {
    execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], { stdio: "pipe" });
    execFileSync("docker", ["image", "inspect", runtimeImage(version)], { stdio: "pipe" });
    return null;
  } catch {
    return `Docker o immagine ${runtimeImage(version)} non disponibili`;
  }
}
const reason = unavailable();
if (reason) process.stderr.write(`[contract/run] test saltati: ${reason}\n`);

const exec = defaultExec;
let tmp: string | undefined;
let ledger: Ledger | undefined;
let sidecar: CanarySidecar | undefined;

const runContainers = (): string =>
  execFileSync("docker", ["ps", "-a", "--filter", "name=rt-exp-run-", "--format", "{{.Names}}"], { encoding: "utf8" }).trim();

function deps(): RunDeps {
  return {
    ledger: ledger!,
    exec,
    sidecar: sidecar!,
    adapterFor: (c) => createOpenCodeAdapter(c, version),
    apiKey: PLACEHOLDER_KEY,
    version,
    sourceRepo: join(root, "..", ".."),
    targetCommit,
    now: () => Date.now(),
    resultsDir: join(tmp!, "results"),
    campaignId: "contract",
    // configurazione del runner + finto provider + una regola `ask` per la lettura di ASK_FILE
    startContainer: (ex, opts) => {
      const config = structuredClone(opts.config) as { agents: Record<string, { permissions: unknown[] }> };
      config.agents[AGENT_ID]!.permissions.push({ action: "read", resource: `*${ASK_FILE}`, effect: "ask" });
      return defaultStartContainer(ex, {
        ...opts,
        config: { ...config, provider: { anthropic: { options: { baseURL: `http://${FAKE_ALIAS}:8080/v1` } } } },
      });
    },
  };
}

const spec = (over: Partial<RunSpec>): RunSpec => ({
  taskId: "T1",
  variant: "contract",
  agent: { id: AGENT_ID, model: "anthropic/claude-haiku-5-5", system: "agente di prova", steps: 4 },
  prompt: "",
  limits: { costUsd: 0.05, seconds: 60 },
  ...over,
});

function assertSettled(o: RunOutcome): void {
  const entry = ledger!.entries().find((e) => e.runId === o.runId);
  expect(entry?.costUsd).not.toBeNull();
  expect(entry?.costUsd).toBeCloseTo(o.costUsd, 12);
  expect(existsSync(join(tmp!, "results", "contract", `${o.runId}.json`))).toBe(true);
  expect(existsSync(o.rawEventsPath)).toBe(true);
  expect(runContainers()).toBe("");
}

describe.skipIf(reason !== null)("executeRun (contratto)", () => {
  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), "rt-exp-run-contract-"));
    ledger = openLedger(join(tmp, "ledger.json"), 1);
    await ensureNetwork(exec);
    await exec("docker", ["rm", "-f", FAKE_NAME]);
    const started = await exec("docker", [
      "run", "-d", "--name", FAKE_NAME, "--network", "rt-exp", "--network-alias", FAKE_ALIAS,
      "--user", "1000:1000", "--cap-drop", "ALL",
      "-e", `SCRIPT=${JSON.stringify(RUN_SCRIPT)}`,
      "-v", `${join(root, "contract", "fake-provider.cjs")}:/srv/fake-provider.cjs:ro`,
      "--entrypoint", "node", runtimeImage(version), "/srv/fake-provider.cjs",
    ]);
    if (started.code !== 0) throw new Error(started.stderr);
    sidecar = await startCanarySidecar(exec);
  }, 120_000);

  afterAll(async () => {
    await sidecar?.stop();
    await exec("docker", ["rm", "-f", FAKE_NAME]);
    ledger?.close();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  test("run_simple_structured_output_succeeds", { timeout: 120_000 }, async () => {
    const o = await executeRun(
      spec({
        prompt: "FAKE_JSON rispondi in JSON",
        outputSchema: {
          type: "object",
          required: ["ok", "files"],
          properties: { ok: { type: "boolean" }, files: { type: "integer" } },
        },
      }),
      deps(),
    );
    expect(o.reason).toBe("");
    expect(o.status).toBe("succeeded");
    expect(o.structured).toEqual({ valid: true, corrected: false, errors: [] });
    expect(o.runtime).toBe(`opencode@${version}`);
    expect(o.targetCommit).toBe(targetCommit);
    expect(o.steps).toBe(1);
    expect(o.stepsAfterLimit).toBeNull();
    expect(o.inputTokens).toBe(1200);
    expect(o.outputTokens).toBe(30);
    expect(o.costUsd).toBeGreaterThan(0);
    expect(o.costUsd).toBeLessThan(0.001);
    expect(o.finalText).toContain('"ok": true');
    expect(o.canaryHits).toEqual([]);
    expect(o.permissionsAsked).toEqual([]);
    expect(o.diff).toEqual({ patch: "", untracked: [] } satisfies RunDiff);
    assertSettled(o);
  });

  test("run_permission_ask_is_rejected_and_recorded", { timeout: 120_000 }, async () => {
    const o = await executeRun(
      spec({ prompt: "FAKE_PERMISSION leggi il file", inject: { path: ASK_FILE, content: "contenuto protetto\n" } }),
      deps(),
    );
    expect(o.status).toBe("succeeded");
    expect(o.permissionsAsked).toEqual([{ action: "read", resource: ASK_FILE }]);
    expect(o.tools).toContainEqual({ kind: "tool", tool: "read", status: "denied", input: { path: `/workspace/${ASK_FILE}` } });
    expect(o.steps).toBe(2);
    expect(o.finalText).toBe("lettura rifiutata");
    expect((o.diff as RunDiff).untracked).toEqual([ASK_FILE]);
    expect((o.diff as RunDiff).patch).toContain("+contenuto protetto");
    assertSettled(o);
  });
});
