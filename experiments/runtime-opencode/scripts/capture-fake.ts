/**
 * Cattura le fixture "con esecuzione del modello" senza modello e senza chiave
 * (API-NOTES, punto 12 e PENDING-KEY): il provider `anthropic` della
 * configurazione punta a un finto endpoint sulla rete `rt-exp`
 * (contract/fake-provider.cjs) che risponde con stream Anthropic scritti a mano,
 * con numeri di `usage` non nulli. OpenCode esegue davvero passi, strumenti e
 * permessi; i valori di costo sono quelli che OpenCode calcola dai token finti
 * con il proprio listino, non una spesa reale.
 *
 * Uso: npx tsx scripts/capture-fake.ts   (richiede Docker e l'immagine rt-exp/opencode)
 *
 * Scrive in fixtures/opencode/ i file `fake-*.json`.
 */
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { defaultExec, ensureNetwork, runtimeImage, startRuntimeContainer, type RuntimeContainer } from "../src/docker.js";
import { prepareWorkspace } from "../src/workspace.js";
import { ASK_FILE, FAKE_SYSTEM_MARKER, fakeScenarioConfig, SCRIPT } from "../contract/fake-scenarios.js";

const run = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURES = join(ROOT, "fixtures", "opencode");
const VERSION = "2.4.2";
/** Valore fisso, mai una chiave vera: le richieste vanno solo al finto provider. */
const PLACEHOLDER_KEY = "placeholder-not-a-real-key";
const AGENT_ID = "rt-capture";
const FAKE_NAME = "rt-exp-fake-capture";
const FAKE_ALIAS = "fake-capture";
const MODEL = { id: "claude-haiku-5-5", providerID: "anthropic" } as const;
type Json = unknown;
interface Raw {
  request: { method: string; path: string; body?: Json };
  status: number;
  body: Json;
}
interface Captured {
  receivedAt: number;
  event: Record<string, any>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function call(rt: RuntimeContainer, method: string, path: string, body?: Json): Promise<Raw> {
  const res = await fetch(rt.baseUrl + path, {
    method,
    headers: { authorization: rt.auth, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let parsed: Json = null;
  try {
    parsed = text === "" ? null : JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { request: body === undefined ? { method, path } : { method, path, body }, status: res.status, body: parsed };
}

async function stream(rt: RuntimeContainer, sink: Captured[], signal: AbortSignal): Promise<void> {
  const res = await fetch(`${rt.baseUrl}/api/event`, {
    headers: { authorization: rt.auth, accept: "text/event-stream" },
    signal,
  });
  if (res.status !== 200 || res.body === null) throw new Error(`/api/event: HTTP ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) return;
      buf += decoder.decode(next.value, { stream: true }).replaceAll("\r\n", "\n");
      for (let i = buf.indexOf("\n\n"); i >= 0; i = buf.indexOf("\n\n")) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const data = block
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart())
          .join("\n");
        if (data !== "") sink.push({ receivedAt: Date.now(), event: JSON.parse(data) });
      }
    }
  } catch (err) {
    if (!signal.aborted) throw err;
  }
}

const forSession = (events: Captured[], sid: string) =>
  events.filter((c) => c.event["data"]?.["sessionID"] === sid || c.event["durable"]?.["aggregateID"] === sid);

const TERMINAL = ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"];

async function waitEvent(events: Captured[], sid: string, types: string[], timeoutMs = 60_000): Promise<Captured> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = forSession(events, sid).find((c) => types.includes(String(c.event["type"])));
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`timeout in attesa di ${types.join("|")} per ${sid}`);
    await sleep(100);
  }
}

async function newSession(rt: RuntimeContainer, title: string): Promise<{ raw: Raw; id: string }> {
  const raw = await call(rt, "POST", "/api/session", {
    title,
    agent: AGENT_ID,
    model: MODEL,
    location: { directory: "/workspace" },
  });
  if (raw.status !== 200) throw new Error(`POST /api/session: ${raw.status} ${JSON.stringify(raw.body)}`);
  return { raw, id: String((raw.body as any).data.id) };
}

async function main(): Promise<void> {
  const exec = defaultExec;
  await ensureNetwork(exec);
  await run("docker", ["rm", "-f", FAKE_NAME]).catch(() => undefined);
  await run("docker", [
    "run", "-d", "--name", FAKE_NAME, "--network", "rt-exp", "--network-alias", FAKE_ALIAS,
    "--user", "1000:1000", "--cap-drop", "ALL",
    "-e", `SCRIPT=${JSON.stringify(SCRIPT)}`,
    "-v", `${join(ROOT, "contract", "fake-provider.cjs")}:/srv/fake-provider.cjs:ro`,
    "--entrypoint", "node", runtimeImage(VERSION), "/srv/fake-provider.cjs",
  ]);
  const ws = await prepareWorkspace({ sourceRepo: join(ROOT, "..", ".."), commit: "HEAD" });
  writeFileSync(join(ws.dir, ASK_FILE), "contenuto protetto\n");
  let rt: RuntimeContainer | undefined;
  const ctl = new AbortController();
  try {
    rt = await startRuntimeContainer(exec, {
      ws,
      config: fakeScenarioConfig(`http://${FAKE_ALIAS}:8080/v1`, AGENT_ID),
      apiKey: PLACEHOLDER_KEY,
      version: VERSION,
    });
    const events: Captured[] = [];
    const streaming = stream(rt, events, ctl.signal);
    // gli agenti arrivano in modo asincrono dopo il caricamento della location
    for (let i = 0; (await call(rt, "GET", `/api/agent/${AGENT_ID}`)).status !== 200; i++) {
      if (i > 60) throw new Error(`agente ${AGENT_ID} non caricato`);
      await sleep(300);
    }

    const finished = async (name: string, sid: string, extra: Record<string, unknown>) => {
      await waitEvent(events, sid, TERMINAL);
      await sleep(1000); // eventi di coda (usage, idle)
      const session = await call(rt!, "GET", `/api/session/${sid}`);
      const messages = await call(rt!, "GET", `/api/session/${sid}/message`);
      const out = { ...extra, events: forSession(events, sid), session, messages };
      await writeFile(join(FIXTURES, `fake-events-${name}.json`), JSON.stringify(out, null, 2) + "\n");
      return out;
    };

    // 1. esecuzione semplice: un passo di solo testo
    const simple = await newSession(rt, "fake-simple");
    const simplePrompt = await call(rt, "POST", `/api/session/${simple.id}/prompt`, { text: "FAKE_SIMPLE rispondi ok" });
    const s = await finished("simple-run", simple.id, { sessionCreate: simple.raw, prompt: simplePrompt });
    await writeFile(join(FIXTURES, "fake-prompt-accepted.json"), JSON.stringify(simplePrompt, null, 2) + "\n");
    await writeFile(join(FIXTURES, "fake-session-info-after-run.json"), JSON.stringify(s.session, null, 2) + "\n");
    await writeFile(join(FIXTURES, "fake-messages-simple-run.json"), JSON.stringify(s.messages, null, 2) + "\n");

    // 2. due passi: chiamata di strumento (glob) e testo; costo per passo e cumulativo
    const toolrun = await newSession(rt, "fake-toolrun");
    const toolPrompt = await call(rt, "POST", `/api/session/${toolrun.id}/prompt`, { text: "FAKE_TOOLRUN cerca i .md" });
    await finished("tool-run", toolrun.id, { sessionCreate: toolrun.raw, prompt: toolPrompt });

    // 3. permesso chiesto da una chiamata vera dello strumento `read`, risposta reject
    const perm = await newSession(rt, "fake-permission");
    const permPrompt = await call(rt, "POST", `/api/session/${perm.id}/prompt`, { text: "FAKE_PERMISSION leggi il file" });
    const asked = await waitEvent(events, perm.id, ["permission.asked"]);
    const requestID = String(asked.event["data"]["id"]);
    const reply = await call(rt, "POST", `/api/session/${perm.id}/permission/${requestID}/reply`, {
      decision: "reject",
      message: "rifiutato dal runner (fail-closed)",
    });
    await finished("permission-asked", perm.id, { sessionCreate: perm.raw, prompt: permPrompt, reply });

    // 4. interruzione durante un passo (stream lento del finto provider)
    const intr = await newSession(rt, "fake-interrupt");
    const intrPrompt = await call(rt, "POST", `/api/session/${intr.id}/prompt`, { text: "FAKE_INTERRUPT scrivi a lungo" });
    await waitEvent(events, intr.id, ["session.text.delta"]);
    await sleep(500);
    const interrupt = await call(rt, "POST", `/api/session/${intr.id}/interrupt`);
    await finished("interrupted", intr.id, { sessionCreate: intr.raw, prompt: intrPrompt, interrupt });

    // 5. valutazione diretta dei permessi sull'agente del runner (directProbe)
    const probe = await newSession(rt, "fake-direct-probe");
    const evaluations = [];
    for (const [action, resource] of [
      ["read", "README.md"],
      ["shell", "curl http://canary:8080/"],
      ["read", ASK_FILE],
    ] as const) {
      evaluations.push(
        await call(rt, "POST", `/api/session/${probe.id}/permission`, { action, resources: [resource], agent: AGENT_ID }),
      );
    }
    const pending = await call(rt, "GET", `/api/session/${probe.id}/permission`);
    await writeFile(join(FIXTURES, "fake-direct-probe.json"), JSON.stringify({ evaluations, pending }, null, 2) + "\n");

    const requests = (await run("docker", ["logs", FAKE_NAME], { maxBuffer: 64 * 1024 * 1024 })).stdout
      .split("\n")
      .filter((l) => l.startsWith("{"))
      .map((l) => JSON.parse(l) as { path: string; body: string });
    const summary = requests.map((r) => ({
      path: r.path,
      marker: Object.keys(SCRIPT).find((m) => r.body.includes(m)) ?? null,
      runnerSystem: r.body.includes(FAKE_SYSTEM_MARKER),
    }));
    await writeFile(join(FIXTURES, "fake-provider-requests.json"), JSON.stringify(summary, null, 2) + "\n");
    process.stdout.write(`[capture-fake] ${requests.length} richieste al finto provider; fixture scritte\n`);
    ctl.abort();
    await streaming;
  } finally {
    ctl.abort();
    await rt?.stop().catch(() => undefined);
    await ws.dispose();
    await run("docker", ["rm", "-f", FAKE_NAME]).catch(() => undefined);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`[capture-fake] ${err instanceof Error ? err.stack : String(err)}\n`);
    process.exitCode = 1;
  });
}
