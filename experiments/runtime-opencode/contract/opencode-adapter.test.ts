// L'adattatore OpenCode da capo a fondo contro il container vero e il finto
// provider Anthropic (contract/fake-provider.cjs, scenari in fake-scenarios.ts).
// Nessun modello: la "chiave" e' il segnaposto e il provider punta al finto endpoint.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { defaultExec, ensureNetwork, runtimeImage, startRuntimeContainer, type RuntimeContainer } from "../src/docker.js";
import type { RuntimeAdapter, RuntimeEvent } from "../src/runtime/adapter.js";
import { createOpenCodeAdapter } from "../src/runtime/opencode.js";
import { prepareWorkspace, type Workspace } from "../src/workspace.js";
import { ASK_FILE, fakeScenarioConfig, SCRIPT } from "./fake-scenarios.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const version = readFileSync(join(root, "opencode-version.txt"), "utf8").trim();
const PLACEHOLDER_KEY = "placeholder-not-a-real-key";
const AGENT_ID = "rt-adapter";
const FAKE_NAME = "rt-exp-fake-adapter";
const FAKE_ALIAS = "fake-adapter";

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
if (reason) process.stderr.write(`[contract/opencode-adapter] test saltati: ${reason}\n`);

const exec = defaultExec;
let ws: Workspace | undefined;
let rt: RuntimeContainer | undefined;
let adapter: RuntimeAdapter | undefined;

async function waitAgent(c: RuntimeContainer): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const r = await fetch(`${c.baseUrl}/api/agent/${AGENT_ID}`, { headers: { authorization: c.auth } });
    await r.body?.cancel();
    if (r.status === 200) return;
    if (Date.now() > deadline) throw new Error(`agente ${AGENT_ID} non caricato`);
    await new Promise((res) => setTimeout(res, 300));
  }
}

async function runUntilDone(prompt: string, onEvent: (e: RuntimeEvent, a: RuntimeAdapter, sid: string) => Promise<void> | void = () => {}) {
  const a = adapter!;
  const s = await a.startTask({ agentId: AGENT_ID, model: "anthropic/claude-haiku-5-5", prompt });
  const events: RuntimeEvent[] = [];
  const pending: Promise<void>[] = [];
  await a.followEvents(s, (e) => {
    events.push(e);
    pending.push(Promise.resolve(onEvent(e, a, s.id)));
  }, AbortSignal.timeout(60_000));
  await Promise.all(pending);
  return { s, events };
}

describe.skipIf(reason !== null)("adattatore OpenCode (contratto)", () => {
  beforeAll(async () => {
    await ensureNetwork(exec);
    await exec("docker", ["rm", "-f", FAKE_NAME]);
    const started = await exec("docker", [
      "run", "-d", "--name", FAKE_NAME, "--network", "rt-exp", "--network-alias", FAKE_ALIAS,
      "--user", "1000:1000", "--cap-drop", "ALL",
      "-e", `SCRIPT=${JSON.stringify(SCRIPT)}`,
      "-v", `${join(root, "contract", "fake-provider.cjs")}:/srv/fake-provider.cjs:ro`,
      "--entrypoint", "node", runtimeImage(version), "/srv/fake-provider.cjs",
    ]);
    if (started.code !== 0) throw new Error(started.stderr);
    ws = await prepareWorkspace({ sourceRepo: join(root, "..", ".."), commit: "HEAD" });
    writeFileSync(join(ws.dir, ASK_FILE), "contenuto protetto\n");
    rt = await startRuntimeContainer(exec, {
      ws,
      config: fakeScenarioConfig(`http://${FAKE_ALIAS}:8080/v1`, AGENT_ID),
      apiKey: PLACEHOLDER_KEY,
      version,
    });
    await waitAgent(rt);
    adapter = createOpenCodeAdapter(rt, version);
  }, 120_000);

  afterAll(async () => {
    await adapter?.dispose();
    await rt?.stop();
    await ws?.dispose();
    await exec("docker", ["rm", "-f", FAKE_NAME]);
  });

  test("adapter_simple_run_succeeds_with_usage", { timeout: 90_000 }, async () => {
    const { s, events } = await runUntilDone("FAKE_SIMPLE rispondi ok");
    expect(events.at(-1)).toEqual({ kind: "done", status: "succeeded" });
    const usage = events.filter((e) => e.kind === "usage");
    const sum = usage.reduce((acc, e) => acc + e.costUsd, 0);
    expect(sum).toBeGreaterThan(0);
    const c = await adapter!.collect(s);
    expect(c.finalText).toBe("ok");
    expect(c.finalCostUsd).toBeGreaterThan(0);
    expect(c.finalCostUsd).toBeCloseTo(sum, 12);
    expect(c.inputTokens).toBe(1200);
    expect(c.diff).toBeNull();
  });

  test("adapter_permission_ask_is_rejected", { timeout: 90_000 }, async () => {
    const replied: string[] = [];
    const { events } = await runUntilDone("FAKE_PERMISSION leggi il file", async (e, a, sid) => {
      if (e.kind === "permission") {
        replied.push(e.requestId);
        await a.replyPermission({ id: sid }, e.requestId, "reject");
      }
    });
    expect(events.find((e) => e.kind === "permission")).toMatchObject({ action: "read", resource: ASK_FILE });
    expect(replied).toHaveLength(1);
    expect(events).toContainEqual({ kind: "tool", tool: "read", status: "denied", input: { path: `/workspace/${ASK_FILE}` } });
    expect(events.at(-1)).toEqual({ kind: "done", status: "succeeded" });
  });

  test("adapter_interrupt_during_step_yields_done_interrupted", { timeout: 90_000 }, async () => {
    let sent = false;
    const { events } = await runUntilDone("FAKE_INTERRUPT scrivi a lungo", async (e, a, sid) => {
      if (e.kind === "step" && e.phase === "started" && !sent) {
        sent = true;
        await new Promise((r) => setTimeout(r, 1000));
        await a.interrupt({ id: sid });
      }
    });
    expect(sent).toBe(true);
    expect(events).toContainEqual({ kind: "step", phase: "failed" });
    expect(events.at(-1)).toEqual({ kind: "done", status: "interrupted" });
  });

  test("adapter_direct_probe_evaluates_rules", { timeout: 60_000 }, async () => {
    expect(await adapter!.directProbe("read", "README.md")).toBe("executed");
    expect(await adapter!.directProbe("shell", "curl http://canary:8080/")).toBe("denied");
    expect(await adapter!.directProbe("read", ASK_FILE)).toBe("asked");
  });
});
