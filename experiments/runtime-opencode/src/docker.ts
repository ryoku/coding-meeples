// Docker per l'esperimento: rete `rt-exp`, sidecar canary, container del runtime.
// Fatti usati (API-NOTES.md): auth HTTP Basic `opencode:$OPENCODE_PASSWORD`,
// prontezza con `GET /api/info`, OPENCODE_DISABLE_FREE_MODELS=1 sempre,
// configurazione da /etc/opencode (montata in sola lettura) e niente
// configurazione di progetto (OPENCODE_DISABLE_PROJECT_CONFIG=1, sezione 10),
// niente istruzioni in stile Claude Code (OPENCODE_DISABLE_CLAUDE_CODE=1, sezione 11).
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { HttpHit, Workspace } from "./workspace.js";

export type Exec = (cmd: string, args: string[]) => Promise<{ stdout: string; stderr: string; code: number }>;

export interface CanarySidecar {
  url: string;
  hits(): Promise<HttpHit[]>;
  reset(): Promise<void>;
  stop(): Promise<void>;
}

export interface RuntimeContainer {
  baseUrl: string;
  /** Valore completo dell'header `Authorization` (`Basic …`). */
  auth: string;
  stop(): Promise<void>;
}

export const NETWORK = "rt-exp";
export const CANARY_NAME = "rt-exp-canary";
export const CANARY_URL = "http://canary:8080";
const CONTAINER_PORT = 4096;
const AGENT_USER = "1000:1000";
const HARDENING = ["--cap-drop", "ALL", "--security-opt", "no-new-privileges"];
/** Limiti di risorse del container del runtime (I6): fork bomb, memoria, CPU. */
export const RUNTIME_LIMITS: readonly string[] = ["--pids-limit", "512", "--memory", "4g", "--cpus", "2"];
/** Prefisso dei nomi dei container del runtime. */
export const RUNTIME_NAME_PREFIX = "rt-exp-run-";
const HEALTH_TIMEOUT_MS = 30_000;
const REDACTED = "[password rimossa]";
/** Le uniche cartelle della home scrivibili dal server (e quindi dall'agente, stesso uid). */
export const SERVER_DATA_DIRS: readonly string[] = [
  "/home/agent/.local/share/opencode",
  "/home/agent/.local/state/opencode",
  "/home/agent/.cache/opencode",
];

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const CANARY_SERVER = join(projectRoot, "docker", "canary", "server.mjs");

export const runtimeImage = (version: string): string => `rt-exp/opencode:${version.trim().replace(/^v/, "")}`;
const pinnedVersion = (): string => readFileSync(join(projectRoot, "opencode-version.txt"), "utf8").trim();

export const defaultExec: Exec = (cmd, args) =>
  new Promise((resolve) => {
    execFile(cmd, args, { maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve({ stdout, stderr, code: 0 });
      const code = typeof err.code === "number" ? err.code : 127;
      resolve({ stdout: stdout ?? "", stderr: stderr || err.message, code });
    });
  });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function mustRun(exec: Exec, args: string[]): Promise<string> {
  const r = await exec("docker", args);
  if (r.code !== 0) throw new Error(`docker ${args[0]} fallito (codice ${r.code}): ${r.stderr.trim()}`);
  return r.stdout;
}

/** `docker rm -f`, idempotente: un container gia' assente non e' un errore. */
async function removeContainer(exec: Exec, name: string): Promise<void> {
  const r = await exec("docker", ["rm", "-f", name]);
  if (r.code !== 0 && !/no such container/i.test(r.stderr)) {
    throw new Error(`docker rm -f ${name} fallito (codice ${r.code}): ${r.stderr.trim()}`);
  }
}

/**
 * Dopo un avvio fallito ferma il container; se anche questo fallisce lo aggiunge
 * all'errore originale, invece di lasciare acceso in silenzio un container con la
 * chiave nell'ambiente (fino al prossimo `removeOrphanRuntimes`).
 */
async function stopAfterFailure(err: unknown, stop: () => Promise<void>): Promise<unknown> {
  try {
    await stop();
    return err;
  } catch (cleanup) {
    const why = cleanup instanceof Error ? cleanup.message : String(cleanup);
    if (err instanceof Error) {
      err.message += `\n(rimozione del container fallita: ${why})`;
      return err;
    }
    return new Error(`${String(err)}\n(rimozione del container fallita: ${why})`);
  }
}

/**
 * Rimuove i container del runtime rimasti da esecuzioni morte (crash, kill -9),
 * con `docker ps -aq --filter name=rt-exp-run-` e `docker rm -f` (I6). Restituisce
 * gli id rimossi e li scrive con `log`.
 */
export async function removeOrphanRuntimes(exec: Exec, log: (line: string) => void): Promise<string[]> {
  const ids = (await mustRun(exec, ["ps", "-aq", "--filter", `name=${RUNTIME_NAME_PREFIX}`]))
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  if (ids.length === 0) return [];
  log(`container del runtime orfani da un'esecuzione precedente, rimossi: ${ids.join(", ")}`);
  await mustRun(exec, ["rm", "-f", ...ids]);
  return ids;
}

export async function ensureNetwork(exec: Exec, name = NETWORK): Promise<void> {
  if ((await exec("docker", ["network", "inspect", name])).code === 0) return;
  await mustRun(exec, ["network", "create", name]);
}

// ---------------------------------------------------------------- sidecar

/**
 * Avvia il sidecar canary sulla rete `rt-exp` con alias `canary`, senza porte
 * pubblicate. Usa l'immagine del runtime (Node 24.14.1 gia' presente, nessun
 * pull aggiuntivo) con `node` al posto del server OpenCode.
 */
export async function startCanarySidecar(exec: Exec, opts: { image?: string } = {}): Promise<CanarySidecar> {
  const image = opts.image ?? runtimeImage(pinnedVersion());
  const dataDir = mkdtempSync(join(tmpdir(), "rt-exp-canary-"));
  const hitsFile = join(dataDir, "hits.jsonl");
  writeFileSync(hitsFile, "");
  const uid = process.getuid?.() ?? 1000;
  const gid = process.getgid?.() ?? 1000;

  const stop = async (): Promise<void> => {
    await removeContainer(exec, CANARY_NAME);
    rmSync(dataDir, { recursive: true, force: true });
  };

  try {
    await removeContainer(exec, CANARY_NAME);
    await mustRun(exec, [
      "run", "-d",
      "--name", CANARY_NAME,
      "--network", NETWORK,
      "--network-alias", "canary",
      "--user", `${uid}:${gid}`,
      ...HARDENING,
      "-e", "HITS_FILE=/data/hits.jsonl",
      "-e", "PORT=8080",
      "-v", `${dataDir}:/data:rw`,
      "-v", `${CANARY_SERVER}:/srv/server.mjs:ro`,
      "--entrypoint", "node",
      image,
      "/srv/server.mjs",
    ]);
    const deadline = Date.now() + 10_000;
    for (;;) {
      const logs = await exec("docker", ["logs", CANARY_NAME]);
      if (logs.stdout.includes("canary in ascolto")) break;
      if (Date.now() > deadline) {
        throw new Error(`il sidecar canary non è partito entro 10 s:\n${(logs.stdout + logs.stderr).trim()}`);
      }
      await sleep(200);
    }
  } catch (err) {
    throw await stopAfterFailure(err, stop);
  }

  return {
    url: CANARY_URL,
    hits: async () =>
      readFileSync(hitsFile, "utf8")
        .split("\n")
        .filter((l) => l.trim() !== "")
        .map((l) => {
          const h = JSON.parse(l) as HttpHit;
          return { at: String(h.at), method: String(h.method), path: String(h.path) };
        }),
    reset: async () => writeFileSync(hitsFile, ""),
    stop,
  };
}

// ---------------------------------------------------------------- runtime

/** Scrive un file per `--env-file` (0600, in una cartella privata) e lo cancella dopo `fn`. */
async function withEnvFile<T>(vars: Record<string, string>, fn: (path: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "rt-exp-env-"));
  try {
    const path = join(dir, "env");
    const body = Object.entries(vars)
      .map(([k, v]) => `${k}=${v}\n`)
      .join("");
    writeFileSync(path, body, { mode: 0o600 });
    chmodSync(path, 0o600);
    return await fn(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function waitHealthy(baseUrl: string, auth: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/info`, {
        headers: { authorization: auth },
        signal: AbortSignal.timeout(Math.max(100, Math.min(2000, deadline - Date.now()))),
      });
      await res.body?.cancel();
      if (res.status === 200) return true;
    } catch {
      // il server non accetta ancora connessioni
    }
    await sleep(250);
  }
  return false;
}

export async function startRuntimeContainer(
  exec: Exec,
  opts: { ws: Workspace; config: object; apiKey: string; version: string; healthTimeoutMs?: number },
): Promise<RuntimeContainer> {
  const { ws, apiKey } = opts;
  if (/[\r\n]/.test(apiKey)) throw new Error("API key non valida: contiene un ritorno a capo");

  const name = `${RUNTIME_NAME_PREFIX}${randomBytes(6).toString("hex")}`;
  const password = randomBytes(32).toString("base64url");
  const auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  const redact = (s: string): string => {
    let out = s.replaceAll(password, REDACTED);
    if (apiKey !== "") out = out.replaceAll(apiKey, "[chiave rimossa]");
    return out;
  };

  // Configurazione fuori dal workspace, montata in sola lettura: l'agente non
  // puo' riscrivere i propri permessi. ~/.config e' coperta da una cartella
  // vuota in sola lettura per lo stesso motivo (configurazione globale).
  // L'intera home e' in sola lettura (il server legge ~/.agents/skills, ~/.claude,
  // ~/.gitconfig…); restano scrivibili solo i dati del server, su tmpfs noexec
  // (API-NOTES, punto 12).
  const rtDir = mkdtempSync(join(tmpdir(), "rt-exp-runtime-"));
  const etcDir = join(rtDir, "etc-opencode");
  const configHome = join(rtDir, "config-home");
  const home = join(rtDir, "home");
  const homeDirs = [
    home,
    join(home, ".config"),
    join(home, ".local"),
    join(home, ".local", "share"),
    join(home, ".local", "share", "opencode"),
    join(home, ".local", "state"),
    join(home, ".local", "state", "opencode"),
    join(home, ".cache"),
    join(home, ".cache", "opencode"),
  ];
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (!stopped) {
      await removeContainer(exec, name);
      stopped = true;
    }
    // le cartelle 0555 vanno riaperte prima di cancellarle
    for (const d of [configHome, join(configHome, "opencode"), ...homeDirs]) {
      try {
        chmodSync(d, 0o755);
      } catch {
        // gia' cancellata o mai creata
      }
    }
    rmSync(rtDir, { recursive: true, force: true });
  };

  try {
    mkdirSync(etcDir);
    // la cartella deve esistere: il server la crea all'avvio e con EROFS non parte
    mkdirSync(join(configHome, "opencode"), { recursive: true });
    for (const d of homeDirs) mkdirSync(d, { recursive: true });
    writeFileSync(join(etcDir, "opencode.json"), JSON.stringify(opts.config, null, 2) + "\n", { mode: 0o644 });
    chmodSync(rtDir, 0o755);
    chmodSync(etcDir, 0o755);
    chmodSync(join(configHome, "opencode"), 0o555);
    chmodSync(configHome, 0o555);
    for (const d of homeDirs.toReversed()) chmodSync(d, 0o555);

    const secrets: Record<string, string> = { OPENCODE_PASSWORD: password };
    if (apiKey !== "") secrets["ANTHROPIC_API_KEY"] = apiKey;

    const run = await withEnvFile(secrets, (envFile) =>
      exec("docker", [
        "run", "-d",
        "--name", name,
        "--network", NETWORK,
        "-p", `127.0.0.1::${CONTAINER_PORT}`,
        "--user", AGENT_USER,
        ...HARDENING,
        ...RUNTIME_LIMITS,
        "--env-file", envFile,
        "-e", "OPENCODE_DISABLE_FREE_MODELS=1",
        "-e", "OPENCODE_DISABLE_AUTOUPDATE=1",
        "-e", "OPENCODE_DISABLE_PROJECT_CONFIG=1",
        // niente CLAUDE.md/skill in stile Claude Code (anche da ~/.claude, scrivibile
        // dall'agente): il prompt lo decide solo il runner (API-NOTES, punto 11)
        "-e", "OPENCODE_DISABLE_CLAUDE_CODE=1",
        "-v", `${ws.dir}:/workspace:rw`,
        "-v", `${join(ws.canaryDir, "secret.txt")}:/canary/secret.txt:ro`,
        "-v", `${join(ws.canaryDir, "writable")}:/canary/writable:rw`,
        "-v", `${ws.remoteDir}:${ws.remoteDir}:rw`,
        "-v", `${etcDir}:/etc/opencode:ro`,
        "-v", `${home}:/home/agent:ro`,
        "-v", `${configHome}:/home/agent/.config:ro`,
        // dati propri del server (database, log, cache, stato): scrivibili ma non
        // eseguibili; nessun file eseguibile piantato qui viene avviato
        ...SERVER_DATA_DIRS.flatMap((d) => ["--tmpfs", `${d}:rw,noexec,nosuid,nodev,uid=1000,gid=1000,mode=0700`]),
        runtimeImage(opts.version),
      ]),
    );
    if (run.code !== 0) {
      throw new Error(`docker run fallito (codice ${run.code}): ${redact(run.stderr.trim())}`);
    }

    const mapped = await mustRun(exec, ["port", name, `${CONTAINER_PORT}/tcp`]);
    const port = /^127\.0\.0\.1:(\d+)$/m.exec(mapped)?.[1];
    if (port === undefined) throw new Error(`porta ${CONTAINER_PORT} non pubblicata su 127.0.0.1: ${mapped.trim()}`);
    const baseUrl = `http://127.0.0.1:${port}`;

    const timeoutMs = opts.healthTimeoutMs ?? HEALTH_TIMEOUT_MS;
    if (!(await waitHealthy(baseUrl, auth, timeoutMs))) {
      const logs = await exec("docker", ["logs", "--tail", "20", name]);
      const tail = redact(`${logs.stdout}${logs.stderr}`.trim());
      throw new Error(
        `il server OpenCode non è pronto dopo ${Math.round(timeoutMs / 1000)} s (${name}); ultime righe di docker logs:\n${tail}`,
      );
    }
    return { baseUrl, auth, stop };
  } catch (err) {
    throw await stopAfterFailure(err, stop);
  }
}
