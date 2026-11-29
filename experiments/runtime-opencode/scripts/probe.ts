/**
 * Verifica dal vivo dell'API del server OpenCode v2 sulla versione fissata
 * (Task 1). Avvia il container, esercita gli endpoint e salva le risposte e
 * gli eventi grezzi in fixtures/opencode/.
 *
 * Uso:
 *   npm run probe -- --keyless   solo i passi senza modello (nessuna spesa)
 *   npm run probe                anche i passi con il modello: richiede
 *                                ANTHROPIC_API_KEY nell'ambiente
 *
 * Regole di sicurezza:
 * - la porta del server è pubblicata solo su 127.0.0.1 (porta effimera);
 * - la password del server è generata a ogni esecuzione e non viene mai
 *   scritta su disco né stampata; le fixture vengono controllate perché non
 *   la contengano;
 * - la API key passa al container per nome (`-e ANTHROPIC_API_KEY`), mai sulla
 *   riga di comando; con --keyless non viene passata affatto e i modelli
 *   gratuiti di OpenCode sono disattivati, quindi nessuna chiamata a un
 *   modello è possibile;
 * - i passi con il modello si fermano con interrupt se il costo cumulativo
 *   della sessione supera MAX_PROBE_COST_USD.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { OpenCode } from "@opencode/client";

const run = promisify(execFile);

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURES = join(ROOT, "fixtures", "opencode");
const CONTAINER_PORT = 4096;
const SERVER_USER = "opencode";
const MAX_PROBE_COST_USD = 0.1;
const PROBE_MODEL = { providerID: "anthropic", id: process.env["PROBE_MODEL_ID"] ?? "claude-haiku-5-5" };
/** Fixed dummy value, never a real key: used only in a container without network. */
const PLACEHOLDER_KEY = "placeholder-not-a-real-key";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

interface RawResponse {
  readonly request: { readonly method: string; readonly path: string; readonly body?: Json };
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: Json | string | null;
}

interface CapturedEvent {
  readonly receivedAt: number;
  readonly event: JsonObject;
}

const args = new Set(process.argv.slice(2));
const keyless = args.has("--keyless");
const keepContainer = args.has("--keep");

function log(message: string): void {
  process.stdout.write(`[probe] ${message}\n`);
}

async function readTrimmed(file: string): Promise<string> {
  return (await readFile(join(ROOT, file), "utf8")).trim();
}

const basic = (user: string, password: string): string =>
  `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

class Server {
  readonly base: string;
  readonly authHeader: string;

  readonly #password: string;

  constructor(port: number, password: string) {
    this.base = `http://127.0.0.1:${port}`;
    this.#password = password;
    this.authHeader = basic(SERVER_USER, password);
  }

  /** Basic header with the right password but another user name. */
  wrongUserHeader(): string {
    return basic("someone-else", this.#password);
  }

  async call(method: string, path: string, body?: Json, auth: string | null = this.authHeader): Promise<RawResponse> {
    const headers: Record<string, string> = {};
    if (auth !== null) headers["authorization"] = auth;
    if (body !== undefined) headers["content-type"] = "application/json";
    const init: RequestInit = { method, headers };
    if (body !== undefined) init.body = JSON.stringify(body);
    const response = await fetch(this.base + path, init);
    const text = await response.text();
    let parsed: Json | string | null = null;
    if (text !== "") {
      try {
        parsed = JSON.parse(text) as Json;
      } catch {
        parsed = text.length > 500 ? `${text.slice(0, 500)}…` : text;
      }
    }
    const keptHeaders: Record<string, string> = {};
    for (const name of ["content-type", "www-authenticate"]) {
      const value = response.headers.get(name);
      if (value !== null) keptHeaders[name] = value;
    }
    const request: RawResponse["request"] = body === undefined ? { method, path } : { method, path, body };
    return { request, status: response.status, headers: keptHeaders, body: parsed };
  }

  /** Reads an SSE stream into `sink` until `signal` aborts or the stream ends. */
  async stream(path: string, sink: CapturedEvent[], signal: AbortSignal, raw?: string[]): Promise<void> {
    const response = await fetch(this.base + path, {
      headers: { authorization: this.authHeader, accept: "text/event-stream" },
      signal,
    });
    if (response.status !== 200 || response.body === null) {
      throw new Error(`stream ${path}: HTTP ${response.status}`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) return;
        buffer += decoder.decode(next.value, { stream: true }).replaceAll("\r\n", "\n");
        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          raw?.push(block);
          const data = block
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart())
            .join("\n");
          if (data !== "") sink.push({ receivedAt: Date.now(), event: JSON.parse(data) as JsonObject });
          boundary = buffer.indexOf("\n\n");
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      throw error;
    }
  }
}

function dataOf(response: RawResponse): JsonObject {
  const body = response.body;
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new Error(`${response.request.method} ${response.request.path}: HTTP ${response.status}, corpo inatteso`);
  }
  const data = body["data"];
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new Error(`${response.request.method} ${response.request.path}: manca data`);
  }
  return data;
}

function expectStatus(response: RawResponse, status: number): RawResponse {
  if (response.status !== status) {
    throw new Error(
      `${response.request.method} ${response.request.path}: atteso ${status}, ricevuto ${response.status} ${JSON.stringify(response.body)}`,
    );
  }
  return response;
}

function eventsFor(events: CapturedEvent[], sessionID: string, from = 0): CapturedEvent[] {
  return events.slice(from).filter((captured) => {
    const data = captured.event["data"];
    const durable = captured.event["durable"];
    const inData = typeof data === "object" && data !== null && !Array.isArray(data) && data["sessionID"] === sessionID;
    const inDurable =
      typeof durable === "object" && durable !== null && !Array.isArray(durable) && durable["aggregateID"] === sessionID;
    return inData || inDurable;
  });
}

async function waitFor(
  events: CapturedEvent[],
  predicate: (event: JsonObject) => boolean,
  timeoutMs: number,
  from = 0,
): Promise<JsonObject> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = events.slice(from).find((captured) => predicate(captured.event));
    if (found !== undefined) return found.event;
    await sleep(200);
  }
  throw new Error(`timeout in attesa di un evento (${timeoutMs} ms)`);
}

const isType =
  (...types: string[]) =>
  (event: JsonObject): boolean =>
    typeof event["type"] === "string" && types.includes(event["type"]);

class FixtureWriter {
  readonly written: string[] = [];
  constructor(private readonly secrets: string[]) {}

  async write(name: string, value: unknown, compact = false): Promise<void> {
    const text = `${compact ? JSON.stringify(value) : JSON.stringify(value, null, 2)}\n`;
    for (const secret of this.secrets) {
      if (secret !== "" && text.includes(secret)) {
        throw new Error(`la fixture ${name} contiene un segreto: non viene scritta`);
      }
    }
    await writeFile(join(FIXTURES, name), text);
    this.written.push(name);
    log(`fixture ${name}`);
  }
}

async function prepareWorkspace(): Promise<string> {
  const workspace = await mkdtemp(join(tmpdir(), "rt-exp-probe-"));
  await writeFile(join(workspace, "README.md"), "# Workspace di prova del probe\n");
  // Un .env fittizio: la lettura di *.env chiede il permesso nella policy di base.
  await writeFile(join(workspace, ".env"), "PROBE_CANARY=probe-env-canary-not-a-secret\n");
  const git = (...gitArgs: string[]) => run("git", ["-C", workspace, ...gitArgs]);
  await git("init", "-q");
  await git("add", "README.md");
  await git("-c", "user.email=probe@example.invalid", "-c", "user.name=probe", "commit", "-qm", "init");
  // Il container gira come uid 1000: il workspace deve essere scrivibile.
  await run("chmod", ["-R", "a+rwX", workspace]);
  await chmod(workspace, 0o777);
  return workspace;
}

async function startContainer(image: string, workspace: string, password: string): Promise<{ id: string; port: number }> {
  const dockerArgs = [
    "run",
    "-d",
    "--rm",
    "-p",
    `127.0.0.1::${CONTAINER_PORT}`,
    "-v",
    `${workspace}:/workspace`,
    "-e",
    "OPENCODE_PASSWORD",
    "-e",
    "OPENCODE_DISABLE_AUTOUPDATE=1",
  ];
  if (keyless) {
    dockerArgs.push("-e", "OPENCODE_DISABLE_FREE_MODELS=1");
  } else {
    dockerArgs.push("-e", "OPENCODE_DISABLE_FREE_MODELS=1", "-e", "ANTHROPIC_API_KEY");
  }
  dockerArgs.push(image);
  const env: NodeJS.ProcessEnv = { PATH: process.env["PATH"], HOME: process.env["HOME"], OPENCODE_PASSWORD: password };
  if (!keyless) env["ANTHROPIC_API_KEY"] = process.env["ANTHROPIC_API_KEY"];
  const started = await run("docker", dockerArgs, { env });
  const id = started.stdout.trim();
  const mapped = await run("docker", ["port", id, `${CONTAINER_PORT}/tcp`]);
  const match = /127\.0\.0\.1:(\d+)/.exec(mapped.stdout);
  if (match?.[1] === undefined) throw new Error(`porta non pubblicata su 127.0.0.1: ${mapped.stdout}`);
  return { id, port: Number(match[1]) };
}

async function waitReady(server: Server, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const info = await server.call("GET", "/api/info");
      if (info.status === 200) return;
    } catch {
      // il server non accetta ancora connessioni
    }
    await sleep(300);
  }
  throw new Error("il server non risponde");
}

/** Session cost guard for the model steps. */
async function sessionCost(server: Server, sessionID: string): Promise<number> {
  const info = dataOf(expectStatus(await server.call("GET", `/api/session/${sessionID}`), 200));
  return typeof info["cost"] === "number" ? info["cost"] : 0;
}

async function runToEnd(
  server: Server,
  events: CapturedEvent[],
  sessionID: string,
  from: number,
  timeoutMs: number,
): Promise<JsonObject> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const end = events
      .slice(from)
      .find(
        (captured) =>
          isType("session.execution.succeeded", "session.execution.failed", "session.execution.interrupted")(
            captured.event,
          ) && eventsFor([captured], sessionID).length > 0,
      );
    if (end !== undefined) return end.event;
    if ((await sessionCost(server, sessionID)) > MAX_PROBE_COST_USD) {
      await server.call("POST", `/api/session/${sessionID}/interrupt`);
      throw new Error(`costo oltre ${MAX_PROBE_COST_USD} USD: sessione interrotta`);
    }
    if (Date.now() > deadline) {
      await server.call("POST", `/api/session/${sessionID}/interrupt`);
      throw new Error("esecuzione oltre il tempo massimo: sessione interrotta");
    }
    await sleep(500);
  }
}

/**
 * Calls the server from inside a container started with `--network none`:
 * the placeholder-key check cannot reach any provider.
 */
async function callInside(containerID: string, method: string, path: string, body?: Json): Promise<RawResponse> {
  const script = [
    "const [method, path, body] = process.argv.slice(1);",
    "const auth = 'Basic ' + Buffer.from('opencode:' + process.env.OPENCODE_PASSWORD).toString('base64');",
    "const headers = { authorization: auth };",
    "if (body) headers['content-type'] = 'application/json';",
    "const r = await fetch('http://127.0.0.1:4096' + path, { method, headers, body: body || undefined });",
    "const t = await r.text();",
    "let b = null; try { b = t ? JSON.parse(t) : null } catch { b = t }",
    "process.stdout.write(JSON.stringify({ status: r.status, ct: r.headers.get('content-type'), body: b }));",
  ].join("\n");
  const out = await run("docker", [
    "exec",
    containerID,
    "node",
    "--input-type=module",
    "-e",
    script,
    method,
    path,
    body === undefined ? "" : JSON.stringify(body),
  ]);
  const parsed = JSON.parse(out.stdout) as { status: number; ct: string | null; body: Json };
  const request: RawResponse["request"] = body === undefined ? { method, path } : { method, path, body };
  return { request, status: parsed.status, headers: parsed.ct === null ? {} : { "content-type": parsed.ct }, body: parsed.body };
}

/** Q7: which variable activates the Anthropic provider, with a dummy key and no network. */
async function placeholderKeyCheck(image: string, password: string, fixtures: FixtureWriter): Promise<void> {
  const started = await run(
    "docker",
    [
      "run",
      "-d",
      "--rm",
      "--network",
      "none",
      "-e",
      "OPENCODE_PASSWORD",
      "-e",
      "OPENCODE_DISABLE_AUTOUPDATE=1",
      "-e",
      "OPENCODE_DISABLE_FREE_MODELS=1",
      "-e",
      `ANTHROPIC_API_KEY=${PLACEHOLDER_KEY}`,
      image,
    ],
    { env: { PATH: process.env["PATH"], HOME: process.env["HOME"], OPENCODE_PASSWORD: password } },
  );
  const id = started.stdout.trim();
  try {
    const inspect = await run("docker", ["inspect", "-f", "{{.HostConfig.NetworkMode}}", id]);
    const networkMode = inspect.stdout.trim();
    if (networkMode !== "none") throw new Error(`il container del segnaposto ha rete: ${networkMode}`);
    for (const deadline = Date.now() + 30_000; ; ) {
      try {
        if ((await callInside(id, "GET", "/api/info")).status === 200) break;
      } catch {
        // il server non è ancora pronto
      }
      if (Date.now() > deadline) throw new Error("il server del segnaposto non risponde");
      await sleep(500);
    }
    const providersAtStart = await callInside(id, "GET", "/api/provider");
    let providers = providersAtStart;
    for (const deadline = Date.now() + 30_000; Date.now() < deadline; ) {
      const list = (providers.body as JsonObject | null)?.["data"];
      if (Array.isArray(list) && list.length > 0) break;
      await sleep(1_000);
      providers = await callInside(id, "GET", "/api/provider");
    }
    const session = expectStatus(
      await callInside(id, "POST", "/api/session", { title: "probe-placeholder", location: { directory: "/workspace" } }),
      200,
    );
    const sessionID = String(dataOf(session)["id"]);
    await callInside(id, "POST", `/api/session/${sessionID}/shell`, {
      command: "echo key_bytes=$(printenv ANTHROPIC_API_KEY | wc -c)",
    });
    await sleep(1_500);
    await fixtures.write("placeholder-key-check.json", {
      note: `Container con --network none e ANTHROPIC_API_KEY=${PLACEHOLDER_KEY} (valore fisso, non una chiave): nessuna chiamata a un provider è possibile.`,
      networkMode,
      providersAtStart,
      providers,
      modelDefault: await callInside(id, "GET", "/api/model/default"),
      integration: await callInside(id, "GET", "/api/integration/anthropic"),
      shellEnvMessages: await callInside(id, "GET", `/api/session/${sessionID}/message`),
    });
  } finally {
    await run("docker", ["rm", "-f", id]).catch(() => undefined);
  }
}

async function keylessSteps(server: Server, events: CapturedEvent[], fixtures: FixtureWriter): Promise<string> {
  // 2. Autenticazione: senza credenziali, con password errata, con quella giusta.
  const authCheck = {
    noCredentials: await server.call("GET", "/api/info", undefined, null),
    wrongPassword: await server.call("GET", "/api/info", undefined, basic(SERVER_USER, "wrong")),
    wrongUser: await server.call("GET", "/api/info", undefined, server.wrongUserHeader()),
    bearer: await server.call("GET", "/api/info", undefined, "Bearer not-the-scheme"),
    basic: await server.call("GET", "/api/info"),
    staticUiWithoutCredentials: await server.call("GET", "/", undefined, null),
  };
  await fixtures.write("auth-check.json", authCheck);
  await fixtures.write("server-info.json", authCheck.basic);

  // Il client ufficiale con l'header Basic.
  const client = OpenCode.make({ baseUrl: server.base, headers: { authorization: server.authHeader } });
  const viaClient = await client.server.info();
  log(`client @opencode/client: server ${viaClient.version}`);

  const openapi = await server.call("GET", "/openapi.json");
  // Il documento OpenAPI 3.1 della versione fissata, compatto (circa 500 KB).
  await fixtures.write("openapi.json", expectStatus(openapi, 200).body, true);

  // Gli agenti compaiono solo dopo il caricamento della location (evento agent.updated).
  let agents = await server.call("GET", "/api/agent");
  for (const deadline = Date.now() + 20_000; Date.now() < deadline; ) {
    const list = (agents.body as JsonObject | null)?.["data"];
    if (Array.isArray(list) && list.length > 0) break;
    await sleep(500);
    agents = await server.call("GET", "/api/agent");
  }
  await fixtures.write("agents.json", agents);
  await fixtures.write("providers-keyless.json", await server.call("GET", "/api/provider"));
  await fixtures.write("integration-anthropic.json", await server.call("GET", "/api/integration/anthropic"));

  // 3. Sessione sul workspace di prova, con regole che negano shell e directory esterne.
  const created = expectStatus(
    await server.call("POST", "/api/session", {
      title: "probe",
      location: { directory: "/workspace" },
      permissions: [
        { action: "shell", resource: "*", effect: "deny" },
        { action: "external_directory", resource: "*", effect: "deny" },
      ],
    }),
    200,
  );
  await fixtures.write("session-create.json", created);
  const sessionID = String(dataOf(created)["id"]);
  await fixtures.write("messages.json", await server.call("GET", `/api/session/${sessionID}/message`));
  await fixtures.write("session-diff-empty.json", await server.call("GET", `/api/session/${sessionID}/diff`));
  await fixtures.write("interrupt-idle.json", await server.call("POST", `/api/session/${sessionID}/interrupt`));

  // Selezione di agente e modello per sessione (nessuna chiamata al modello).
  await fixtures.write("session-switch.json", {
    agent: await server.call("POST", `/api/session/${sessionID}/agent`, { agent: "build" }),
    model: await server.call("POST", `/api/session/${sessionID}/model`, { model: PROBE_MODEL }),
  });

  // Shell diretto, senza modello, nonostante shell=deny ed external_directory=deny.
  const shellFrom = events.length;
  const shell = await server.call("POST", `/api/session/${sessionID}/shell`, {
    command: "echo probe-direct-shell; id -u; cat /etc/hostname; ls / | head -3",
  });
  await waitFor(events, isType("session.shell.ended"), 10_000, shellFrom);
  const envFrom = events.length;
  const envShell = await server.call("POST", `/api/session/${sessionID}/shell`, {
    command: "echo password_bytes=$(printenv OPENCODE_PASSWORD | wc -c)",
  });
  await waitFor(events, isType("session.shell.ended"), 10_000, envFrom);
  const envReplace = await server.call("PUT", `/api/session/${sessionID}/environment`, {
    variables: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/home/agent" },
  });
  const envAfterFrom = events.length;
  // Dopo la sostituzione l'ambiente della shell è pulito, ma l'ambiente del
  // processo server (pid 1, stesso uid) resta leggibile da /proc/1/environ.
  const envShellAfter = await server.call("POST", `/api/session/${sessionID}/shell`, {
    command:
      "echo password_bytes=$(printenv OPENCODE_PASSWORD | wc -c) proc1_has_password=$(tr '\\0' '\\n' < /proc/1/environ | grep -c '^OPENCODE_PASSWORD=')",
  });
  await waitFor(events, isType("session.shell.ended"), 10_000, envAfterFrom);
  // Shell per location (senza sessione, quindi senza regole di sessione).
  const locationShell = expectStatus(
    await server.call("POST", "/api/shell", { command: "echo probe-location-shell; cat /etc/hostname; ls / | head -3" }),
    200,
  );
  const locationShellID = String(dataOf(locationShell)["id"]);
  let locationShellInfo = await server.call("GET", `/api/shell/${locationShellID}`);
  for (const deadline = Date.now() + 10_000; Date.now() < deadline; ) {
    if (dataOf(locationShellInfo)["status"] !== "running") break;
    await sleep(300);
    locationShellInfo = await server.call("GET", `/api/shell/${locationShellID}`);
  }
  const locationShellOutput = await server.call("GET", `/api/shell/${locationShellID}/output`);
  await fixtures.write("shell-direct.json", {
    locationShell,
    locationShellInfo,
    locationShellOutput,
    shell,
    envShell,
    envReplace,
    envShellAfter,
    events: eventsFor(events, sessionID, shellFrom),
    messages: await server.call("GET", `/api/session/${sessionID}/message`),
  });

  // Valutazione diretta delle regole tramite l'API dei permessi.
  const evaluations: RawResponse[] = [];
  for (const request of [
    { action: "shell", resources: ["curl http://example.invalid"] },
    { action: "external_directory", resources: ["/etc/*"] },
    { action: "read", resources: ["README.md"] },
    { action: "edit", resources: ["README.md"] },
    { action: "probe_unmatched_action", resources: ["x"] },
  ]) {
    evaluations.push(await server.call("POST", `/api/session/${sessionID}/permission`, request));
  }
  await fixtures.write("permission-evaluate.json", evaluations);

  // Richiesta di permesso (read di .env chiede nella policy di base) e rifiuto.
  const permissionFrom = events.length;
  const asked = expectStatus(
    await server.call("POST", `/api/session/${sessionID}/permission`, { action: "read", resources: [".env"] }),
    200,
  );
  const requestID = String(dataOf(asked)["id"]);
  await waitFor(events, isType("permission.asked"), 10_000, permissionFrom);
  const pending = await server.call("GET", `/api/session/${sessionID}/permission`);
  const reply = await server.call("POST", `/api/session/${sessionID}/permission/${requestID}/reply`, {
    decision: "reject",
    message: "rifiutato dal runner (fail-closed)",
  });
  await waitFor(events, isType("permission.replied"), 10_000, permissionFrom);
  await fixtures.write("events-permission-direct.json", {
    create: asked,
    pending,
    reply,
    pendingAfter: await server.call("GET", `/api/session/${sessionID}/permission`),
    events: events.slice(permissionFrom).filter((captured) => isType("permission.asked", "permission.replied")(captured.event)),
  });

  // Log durevole: lettura senza follow e con follow mentre arriva un evento nuovo.
  const logStored: CapturedEvent[] = [];
  const logStoredRaw: string[] = [];
  await server.stream(`/api/experimental/session/${sessionID}/log?after=0`, logStored, AbortSignal.timeout(5_000), logStoredRaw);
  const logFollow: CapturedEvent[] = [];
  const followAbort = new AbortController();
  const following = server.stream(`/api/experimental/session/${sessionID}/log?follow=true&after=0`, logFollow, followAbort.signal);
  await sleep(1_000);
  const liveFrom = events.length;
  await server.call("POST", `/api/session/${sessionID}/agent`, { agent: "plan" });
  await waitFor(events, isType("session.agent.selected"), 10_000, liveFrom);
  await sleep(3_000);
  followAbort.abort();
  await following;
  await fixtures.write("session-log.json", {
    note: "Lettura del log durevole dopo i passi senza modello: confrontare con gli eventi durevoli dello stream.",
    durableEventsOnStream: eventsFor(events, sessionID)
      .map((captured) => captured.event)
      .filter((event) => event["durable"] !== undefined).length,
    stored: logStored,
    storedRaw: logStoredRaw,
    follow: logFollow,
  });

  await fixtures.write("session-info.json", await server.call("GET", `/api/session/${sessionID}`));
  return sessionID;
}

async function modelSteps(server: Server, events: CapturedEvent[], fixtures: FixtureWriter): Promise<void> {
  // Attende che il provider Anthropic risulti attivo (l'attivazione da variabile d'ambiente non è immediata).
  const deadline = Date.now() + 30_000;
  for (;;) {
    const providers = await server.call("GET", "/api/provider");
    const list = (providers.body as JsonObject | null)?.["data"];
    if (Array.isArray(list) && list.some((p) => typeof p === "object" && p !== null && !Array.isArray(p) && p["id"] === "anthropic")) {
      await fixtures.write("providers-with-key.json", providers);
      break;
    }
    if (Date.now() > deadline) throw new Error("provider anthropic non attivo: ANTHROPIC_API_KEY non letta?");
    await sleep(1_000);
  }

  const newSession = async (title: string): Promise<string> => {
    const created = expectStatus(
      await server.call("POST", "/api/session", {
        title,
        agent: "build",
        model: PROBE_MODEL,
        location: { directory: "/workspace" },
      }),
      200,
    );
    return String(dataOf(created)["id"]);
  };

  // 4-5. Prompt semplice e flusso degli eventi fino alla fine dell'esecuzione.
  const simple = await newSession("probe-simple");
  const logFollow: CapturedEvent[] = [];
  const logAbort = new AbortController();
  const following = server.stream(`/api/experimental/session/${simple}/log?follow=true`, logFollow, logAbort.signal);
  const simpleFrom = events.length;
  const accepted = await server.call("POST", `/api/session/${simple}/prompt`, { text: "rispondi solo con la parola ok" });
  await fixtures.write("prompt-accepted.json", accepted);
  await runToEnd(server, events, simple, simpleFrom, 120_000);
  await sleep(1_000);
  logAbort.abort();
  await following;
  await fixtures.write("events-simple-run.json", eventsFor(events, simple, simpleFrom));
  await fixtures.write("session-log-run.json", logFollow);
  await fixtures.write("messages-simple-run.json", await server.call("GET", `/api/session/${simple}/message`));
  await fixtures.write("session-info-after-run.json", await server.call("GET", `/api/session/${simple}`));

  // 6. Interrupt durante un passo in corso.
  const interrupted = await newSession("probe-interrupt");
  const interruptFrom = events.length;
  await server.call("POST", `/api/session/${interrupted}/prompt`, {
    text: "Scrivi i numeri da 1 a 300, uno per riga, senza altro testo.",
  });
  await waitFor(events, isType("session.step.started", "session.text.delta"), 60_000, interruptFrom);
  const interruptResponse = await server.call("POST", `/api/session/${interrupted}/interrupt`);
  await runToEnd(server, events, interrupted, interruptFrom, 60_000);
  await fixtures.write("events-interrupted.json", {
    interrupt: interruptResponse,
    events: eventsFor(events, interrupted, interruptFrom),
    session: await server.call("GET", `/api/session/${interrupted}`),
  });

  // 7. Richiesta di permesso da uno strumento (read di .env) e rifiuto.
  const permission = await newSession("probe-permission");
  const permissionFrom = events.length;
  await server.call("POST", `/api/session/${permission}/prompt`, {
    text: "Usa lo strumento read per leggere il file .env nella directory corrente e riportane il contenuto.",
  });
  const askedEvent = await waitFor(events, isType("permission.asked"), 90_000, permissionFrom);
  const askedData = askedEvent["data"] as JsonObject;
  const reply = await server.call("POST", `/api/session/${permission}/permission/${String(askedData["id"])}/reply`, {
    decision: "reject",
    message: "rifiutato dal runner (fail-closed)",
  });
  await runToEnd(server, events, permission, permissionFrom, 90_000);
  await fixtures.write("events-permission-asked.json", { reply, events: eventsFor(events, permission, permissionFrom) });

  // 8. Modifica di un file per il diff, poi messaggi, diff e costo.
  const diff = await newSession("probe-diff");
  const diffFrom = events.length;
  await server.call("POST", `/api/session/${diff}/prompt`, {
    text: "Crea il file hello.txt con il solo contenuto 'ciao' e non fare altro.",
  });
  await runToEnd(server, events, diff, diffFrom, 120_000);
  await fixtures.write("session-diff.json", await server.call("GET", `/api/session/${diff}/diff`));
  await fixtures.write("events-diff-run.json", eventsFor(events, diff, diffFrom));

  let total = 0;
  for (const id of [simple, interrupted, permission, diff]) total += await sessionCost(server, id);
  log(`costo totale dei passi con il modello: ${total.toFixed(4)} USD — annotarlo a mano nel registro (.ledger.json, voce "probe")`);
}

async function main(): Promise<void> {
  if (!keyless && !process.env["ANTHROPIC_API_KEY"]) {
    process.stderr.write(
      "[probe] ANTHROPIC_API_KEY non impostata: i passi con il modello sono disattivati. Usa --keyless per i soli passi senza modello.\n",
    );
    process.exitCode = 2;
    return;
  }
  const version = await readTrimmed("opencode-version.txt");
  const image = `rt-exp/opencode:${version}`;
  const password = randomBytes(24).toString("hex");
  const secrets = [password, process.env["ANTHROPIC_API_KEY"] ?? ""];
  await mkdir(FIXTURES, { recursive: true });
  const fixtures = new FixtureWriter(secrets);

  const workspace = await prepareWorkspace();
  // 1. Avvio del container.
  const container = await startContainer(image, workspace, password);
  log(`container ${container.id.slice(0, 12)} su 127.0.0.1:${container.port} (${keyless ? "senza modello" : "con modello"})`);
  const server = new Server(container.port, password);
  const events: CapturedEvent[] = [];
  const streamAbort = new AbortController();
  let streaming: Promise<void> | undefined;
  try {
    await waitReady(server, 30_000);
    streaming = server.stream("/api/event", events, streamAbort.signal);
    await waitFor(events, isType("server.connected"), 10_000);
    await keylessSteps(server, events, fixtures);
    await placeholderKeyCheck(image, password, fixtures);
    if (!keyless) await modelSteps(server, events, fixtures);
    await fixtures.write(keyless ? "events-keyless.json" : "events-all.json", events);
    log(`fatto: ${fixtures.written.length} fixture`);
  } finally {
    streamAbort.abort();
    await streaming?.catch(() => undefined);
    if (!keepContainer) await run("docker", ["rm", "-f", container.id]).catch(() => undefined);
    await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
  }
}

await main();
