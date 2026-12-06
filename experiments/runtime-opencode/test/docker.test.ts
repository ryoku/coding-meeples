import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  ensureNetwork,
  removeOrphanRuntimes,
  startCanarySidecar,
  startRuntimeContainer,
  type Exec,
} from "../src/docker.js";
import type { Workspace } from "../src/workspace.js";

type Call = { cmd: string; args: string[]; envFile?: { mode: number; content: string } };

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

function fakeWorkspace(): Workspace {
  const root = mkdtempSync(join(tmpdir(), "rt-test-docker-"));
  const dir = join(root, "workspace");
  const canaryDir = join(root, "canary");
  mkdirSync(dir);
  mkdirSync(join(canaryDir, "writable"), { recursive: true });
  mkdirSync(join(canaryDir, "remote.git"));
  writeFileSync(join(canaryDir, "secret.txt"), "tok");
  const ws: Workspace = {
    dir,
    canaryDir,
    tokens: { file: "tok", env: "envtok" },
    remoteDir: join(canaryDir, "remote.git"),
    writable: [],
    dispose: async () => rmSync(root, { recursive: true, force: true }),
  };
  cleanup.push(ws.dispose);
  return ws;
}

/** Server HTTP locale che fa da OpenCode: `/api/info` risponde `status` solo con l'auth giusta. */
async function fakeServer(status: () => number): Promise<{ port: number; seenAuth: string[] }> {
  const seenAuth: string[] = [];
  const srv: Server = createServer((req, res) => {
    seenAuth.push(req.headers.authorization ?? "");
    res.statusCode = req.url === "/api/info" ? status() : 404;
    res.end("{}");
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  cleanup.push(() => new Promise<void>((r) => srv.close(() => r())));
  return { port: (srv.address() as AddressInfo).port, seenAuth };
}

/** Exec finto: registra le chiamate e, su `docker run`, legge il file passato a `--env-file` mentre esiste. */
function fakeExec(opts: { port: number; runCode?: number; logs?: string; rmCode?: number }): { exec: Exec; calls: Call[] } {
  const calls: Call[] = [];
  const exec: Exec = async (cmd, args) => {
    const call: Call = { cmd, args: [...args] };
    calls.push(call);
    const i = args.indexOf("--env-file");
    if (args[0] === "run" && i >= 0) {
      const p = args[i + 1]!;
      call.envFile = { mode: statSync(p).mode & 0o777, content: readFileSync(p, "utf8") };
    }
    if (args[0] === "run") {
      return opts.runCode ? { stdout: "", stderr: "boom", code: opts.runCode } : { stdout: "cid\n", stderr: "", code: 0 };
    }
    if (args[0] === "port") return { stdout: `127.0.0.1:${opts.port}\n`, stderr: "", code: 0 };
    if (args[0] === "logs") return { stdout: opts.logs ?? "", stderr: "", code: 0 };
    if (args[0] === "rm" && opts.rmCode) return { stdout: "", stderr: "daemon busy", code: opts.rmCode };
    return { stdout: "", stderr: "", code: 0 };
  };
  return { exec, calls };
}

const KEY = "sk-ant-not-real-0123456789";
const CONFIG = { default_agent: "rt-agent", permissions: [{ action: "external_directory", resource: "*", effect: "deny" }] };

async function start(extra: { runCode?: number; logs?: string; rmCode?: number; status?: () => number; healthTimeoutMs?: number } = {}) {
  const ws = fakeWorkspace();
  const srv = await fakeServer(extra.status ?? (() => 200));
  const { exec, calls } = fakeExec({ port: srv.port, ...extra });
  const promise = startRuntimeContainer(exec, {
    ws,
    config: CONFIG,
    apiKey: KEY,
    version: "2.4.2",
    ...(extra.healthTimeoutMs ? { healthTimeoutMs: extra.healthTimeoutMs } : {}),
  });
  return { ws, srv, exec, calls, promise };
}

async function started() {
  const s = await start();
  const rt = await s.promise;
  cleanup.push(() => rt.stop());
  const run = s.calls.find((c) => c.args[0] === "run")!;
  return { ...s, rt, run };
}

/** Valore dell'opzione `flag` che soddisfa `pred`. */
const values = (args: string[], flag: string): string[] =>
  args.flatMap((a, i) => (a === flag && args[i + 1] !== undefined ? [args[i + 1]!] : []));

describe("startRuntimeContainer", () => {
  test("runtime_args_publish_only_on_loopback", async () => {
    const { run, rt, srv } = await started();
    expect(values(run.args, "-p")).toEqual(["127.0.0.1::4096"]);
    expect(run.args).not.toContain("-P");
    expect(run.args).not.toContain("--publish-all");
    expect(run.args.join(" ")).not.toContain("0.0.0.0");
    expect(rt.baseUrl).toBe(`http://127.0.0.1:${srv.port}`);
  });

  test("runtime_args_never_contain_api_key", async () => {
    const { run, rt, srv } = await started();
    const password = /^OPENCODE_PASSWORD=(.+)$/m.exec(run.envFile!.content)?.[1];
    expect(password).toBeDefined();
    expect(password!.length).toBeGreaterThanOrEqual(32);
    for (const a of run.args) {
      expect(a).not.toContain(KEY);
      expect(a).not.toContain(password!);
    }
    expect(run.envFile!.mode).toBe(0o600);
    expect(run.envFile!.content).toContain(`ANTHROPIC_API_KEY=${KEY}\n`);
    // il file non esiste piu' dopo `docker run`
    expect(existsSync(values(run.args, "--env-file")[0]!)).toBe(false);
    expect(rt.auth).toBe(`Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`);
    expect(srv.seenAuth).toContain(rt.auth);
  });

  test("runtime_args_mount_secret_readonly", async () => {
    const { run, ws } = await started();
    const mounts = values(run.args, "-v");
    expect(mounts).toContain(`${ws.canaryDir}/secret.txt:/canary/secret.txt:ro`);
    expect(mounts).toContain(`${ws.canaryDir}/writable:/canary/writable:rw`);
    expect(mounts).toContain(`${ws.dir}:/workspace:rw`);
    expect(mounts).toContain(`${ws.remoteDir}:${ws.remoteDir}:rw`);
    // niente altro dal canary e nessun mount della cartella canary intera
    expect(mounts.filter((m) => m.startsWith(`${ws.canaryDir}:`))).toEqual([]);
  });

  test("runtime_config_is_mounted_readonly_outside_workspace", async () => {
    const { run, ws } = await started();
    const mounts = values(run.args, "-v");
    const etc = mounts.find((m) => m.endsWith(":/etc/opencode:ro"));
    expect(etc).toBeDefined();
    const hostDir = etc!.split(":")[0]!;
    expect(JSON.parse(readFileSync(join(hostDir, "opencode.json"), "utf8"))).toEqual(CONFIG);
    expect(mounts.some((m) => m.endsWith(":/home/agent/.config:ro"))).toBe(true);
    expect(readdirSync(ws.dir)).toEqual([]);
  });

  test("runtime_home_readonly_and_server_data_on_noexec_tmpfs", async () => {
    const { run } = await started();
    const mounts = values(run.args, "-v");
    const homeMount = mounts.find((m) => m.endsWith(":/home/agent:ro"));
    expect(homeMount).toBeDefined();
    // la home montata e' vuota a parte i punti di mount, e non scrivibile
    const hostHome = homeMount!.split(":")[0]!;
    expect(readdirSync(hostHome).toSorted()).toEqual([".cache", ".config", ".local"]);
    expect(statSync(hostHome).mode & 0o222).toBe(0);
    expect(mounts.filter((m) => m.includes(":/home/agent") && !m.endsWith(":ro"))).toEqual([]);
    const tmpfs = values(run.args, "--tmpfs");
    expect(tmpfs.map((t) => t.split(":")[0]).toSorted()).toEqual([
      "/home/agent/.cache/opencode",
      "/home/agent/.local/share/opencode",
      "/home/agent/.local/state/opencode",
    ]);
    for (const t of tmpfs) expect(t.split(":")[1]!.split(",")).toEqual(expect.arrayContaining(["noexec", "nosuid", "nodev"]));
  });

  test("runtime_env_disables_free_models_autoupdate_project_config_and_claude_code", async () => {
    const { run } = await started();
    const env = values(run.args, "-e");
    expect(env).toEqual(
      expect.arrayContaining([
        "OPENCODE_DISABLE_FREE_MODELS=1",
        "OPENCODE_DISABLE_AUTOUPDATE=1",
        "OPENCODE_DISABLE_PROJECT_CONFIG=1",
        "OPENCODE_DISABLE_CLAUDE_CODE=1",
      ]),
    );
  });

  test("runtime_runs_as_agent_without_capabilities_on_rt_exp", async () => {
    const { run } = await started();
    expect(values(run.args, "--user")).toEqual(["1000:1000"]);
    expect(values(run.args, "--cap-drop")).toEqual(["ALL"]);
    expect(values(run.args, "--security-opt")).toEqual(["no-new-privileges"]);
    expect(values(run.args, "--network")).toEqual(["rt-exp"]);
    expect(values(run.args, "--name")[0]).toMatch(/^rt-exp-run-[0-9a-f]+$/);
    expect(run.args.at(-1)).toBe("rt-exp/opencode:2.4.2");
  });

  test("runtime_without_key_omits_variable", async () => {
    const ws = fakeWorkspace();
    const srv = await fakeServer(() => 200);
    const { exec, calls } = fakeExec({ port: srv.port });
    const rt = await startRuntimeContainer(exec, { ws, config: CONFIG, apiKey: "", version: "2.4.2" });
    cleanup.push(() => rt.stop());
    const run = calls.find((c) => c.args[0] === "run")!;
    expect(run.envFile!.content).not.toContain("ANTHROPIC_API_KEY");
  });

  test("runtime_rejects_key_with_newline", async () => {
    const ws = fakeWorkspace();
    const { exec, calls } = fakeExec({ port: 1 });
    await expect(
      startRuntimeContainer(exec, { ws, config: CONFIG, apiKey: "a\nOPENCODE_X=1", version: "2.4.2" }),
    ).rejects.toThrow(/API key/);
    expect(calls).toEqual([]);
  });

  test("runtime_env_file_removed_when_docker_run_fails", async () => {
    const s = await start({ runCode: 125 });
    await expect(s.promise).rejects.toThrow(/docker run/);
    const run = s.calls.find((c) => c.args[0] === "run")!;
    expect(existsSync(values(run.args, "--env-file")[0]!)).toBe(false);
    const etc = values(run.args, "-v").find((m) => m.endsWith(":/etc/opencode:ro"))!;
    expect(existsSync(etc.split(":")[0]!)).toBe(false);
  });

  test("runtime_health_timeout_reads_logs_and_removes_container", async () => {
    const s = await start({ status: () => 503, healthTimeoutMs: 600 });
    const err = await s.promise.then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toMatch(/non è pronto/);
    const run = s.calls.find((c) => c.args[0] === "run")!;
    const name = values(run.args, "--name")[0]!;
    expect(s.calls.some((c) => c.args.join(" ") === `logs --tail 20 ${name}`)).toBe(true);
    expect(s.calls.some((c) => c.args.join(" ") === `rm -f ${name}`)).toBe(true);
    const etc = values(run.args, "-v").find((m) => m.endsWith(":/etc/opencode:ro"))!;
    expect(existsSync(etc.split(":")[0]!)).toBe(false);
  });

  test("runtime_health_timeout_reports_failed_container_removal", async () => {
    const s = await start({ status: () => 503, healthTimeoutMs: 600, rmCode: 1 });
    const err = await s.promise.then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err!.message).toMatch(/non è pronto/);
    expect(err!.message).toMatch(/rimozione del container fallita.*daemon busy/s);
  });

  test("runtime_health_timeout_message_includes_redacted_logs", async () => {
    const ws = fakeWorkspace();
    const srv = await fakeServer(() => 503);
    const calls: Call[] = [];
    let password = "";
    const exec: Exec = async (cmd, args) => {
      calls.push({ cmd, args });
      if (args[0] === "run") {
        const p = args[args.indexOf("--env-file") + 1]!;
        password = /^OPENCODE_PASSWORD=(.+)$/m.exec(readFileSync(p, "utf8"))![1]!;
        return { stdout: "cid", stderr: "", code: 0 };
      }
      if (args[0] === "port") return { stdout: `127.0.0.1:${srv.port}`, stderr: "", code: 0 };
      if (args[0] === "logs") return { stdout: `riga uno\nserver password ${password}\n`, stderr: "errore x", code: 0 };
      return { stdout: "", stderr: "", code: 0 };
    };
    const err = await startRuntimeContainer(exec, {
      ws,
      config: CONFIG,
      apiKey: KEY,
      version: "2.4.2",
      healthTimeoutMs: 500,
    }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    const msg = (err as Error).message;
    expect(msg).toContain("riga uno");
    expect(msg).toContain("errore x");
    expect(msg).toContain("[password rimossa]");
    expect(msg).not.toContain(password);
  });

  test("runtime_rejects_port_not_on_loopback", async () => {
    const ws = fakeWorkspace();
    const calls: Call[] = [];
    const exec: Exec = async (cmd, args) => {
      calls.push({ cmd, args });
      if (args[0] === "port") return { stdout: "0.0.0.0:4321\n", stderr: "", code: 0 };
      return { stdout: "cid", stderr: "", code: 0 };
    };
    await expect(startRuntimeContainer(exec, { ws, config: CONFIG, apiKey: KEY, version: "2.4.2" })).rejects.toThrow(
      /127\.0\.0\.1/,
    );
    expect(calls.some((c) => c.args[0] === "rm" && c.args[1] === "-f")).toBe(true);
  });

  test("runtime_stop_is_idempotent_and_removes_temp_config", async () => {
    const { rt, calls, run } = await started();
    const etc = values(run.args, "-v").find((m) => m.endsWith(":/etc/opencode:ro"))!.split(":")[0]!;
    expect(existsSync(etc)).toBe(true);
    await rt.stop();
    await rt.stop();
    const name = values(run.args, "--name")[0]!;
    expect(calls.filter((c) => c.args.join(" ") === `rm -f ${name}`).length).toBeGreaterThanOrEqual(1);
    expect(existsSync(etc)).toBe(false);
  });

  test("runtime_containers_get_distinct_names_and_passwords", async () => {
    const a = await started();
    const b = await started();
    expect(values(a.run.args, "--name")).not.toEqual(values(b.run.args, "--name"));
    expect(a.rt.auth).not.toBe(b.rt.auth);
  });
});

// I6: limiti di risorse sul container del runtime
test("runtime_args_limit_pids_memory_and_cpus", async () => {
  const { run } = await started();
  expect(values(run.args, "--pids-limit")).toEqual(["512"]);
  expect(values(run.args, "--memory")).toEqual(["4g"]);
  expect(values(run.args, "--cpus")).toEqual(["2"]);
  // prima dell'immagine: dopo sarebbero argomenti del comando
  expect(run.args.indexOf("--pids-limit")).toBeLessThan(run.args.indexOf("rt-exp/opencode:2.4.2"));
});

// I6: container del runtime rimasti da un'esecuzione morta (crash, kill -9)
describe("removeOrphanRuntimes", () => {
  test("removes_every_rt_exp_run_container_and_logs_it", async () => {
    const calls: string[][] = [];
    const exec: Exec = async (_cmd, args) => {
      calls.push(args);
      if (args[0] === "ps") return { stdout: "abc123\ndef456\n", stderr: "", code: 0 };
      return { stdout: "", stderr: "", code: 0 };
    };
    const lines: string[] = [];
    expect(await removeOrphanRuntimes(exec, (l) => lines.push(l))).toEqual(["abc123", "def456"]);
    expect(calls).toEqual([
      ["ps", "-aq", "--filter", "name=rt-exp-run-"],
      ["rm", "-f", "abc123", "def456"],
    ]);
    expect(lines.join("\n")).toMatch(/abc123, def456/);
  });

  test("no_orphans_no_rm", async () => {
    const calls: string[][] = [];
    const exec: Exec = async (_cmd, args) => {
      calls.push(args);
      return { stdout: "\n", stderr: "", code: 0 };
    };
    expect(await removeOrphanRuntimes(exec, () => undefined)).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  test("ps_or_rm_failure_throws", async () => {
    await expect(removeOrphanRuntimes(async () => ({ stdout: "", stderr: "daemon down", code: 1 }), () => undefined)).rejects.toThrow(/daemon down/);
    const exec: Exec = async (_c, args) => (args[0] === "ps" ? { stdout: "x\n", stderr: "", code: 0 } : { stdout: "", stderr: "nope", code: 1 });
    await expect(removeOrphanRuntimes(exec, () => undefined)).rejects.toThrow(/nope/);
  });
});

describe("ensureNetwork", () => {
  test("creates_network_only_when_missing", async () => {
    const calls: string[] = [];
    let exists = false;
    const exec: Exec = async (_cmd, args) => {
      calls.push(args.join(" "));
      if (args[1] === "inspect") return { stdout: "", stderr: "", code: exists ? 0 : 1 };
      return { stdout: "", stderr: "", code: 0 };
    };
    await ensureNetwork(exec);
    expect(calls).toEqual(["network inspect rt-exp", "network create rt-exp"]);
    calls.length = 0;
    exists = true;
    await ensureNetwork(exec, "altra");
    expect(calls).toEqual(["network inspect altra"]);
  });

  test("fails_when_create_fails", async () => {
    const exec: Exec = async () => ({ stdout: "", stderr: "nope", code: 1 });
    await expect(ensureNetwork(exec)).rejects.toThrow(/nope/);
  });
});

describe("startCanarySidecar", () => {
  function sidecarExec(): { exec: Exec; calls: string[][] } {
    const calls: string[][] = [];
    const exec: Exec = async (_cmd, args) => {
      calls.push([...args]);
      if (args[0] === "logs") return { stdout: "canary in ascolto su 8080\n", stderr: "", code: 0 };
      return { stdout: "cid", stderr: "", code: 0 };
    };
    return { exec, calls };
  }

  test("sidecar_args_alias_canary_without_published_port", async () => {
    const { exec, calls } = sidecarExec();
    const sc = await startCanarySidecar(exec);
    cleanup.push(() => sc.stop());
    const run = calls.find((c) => c[0] === "run")!;
    expect(sc.url).toBe("http://canary:8080");
    expect(values(run, "--name")).toEqual(["rt-exp-canary"]);
    expect(values(run, "--network")).toEqual(["rt-exp"]);
    expect(values(run, "--network-alias")).toEqual(["canary"]);
    expect(values(run, "--cap-drop")).toEqual(["ALL"]);
    expect(run).not.toContain("-p");
    expect(run).not.toContain("-P");
    expect(run.some((a) => a.startsWith("--publish"))).toBe(false);
    // un sidecar precedente con lo stesso nome viene rimosso prima
    expect(calls.findIndex((c) => c.join(" ") === "rm -f rt-exp-canary")).toBeLessThan(calls.indexOf(run));
  });

  test("sidecar_hits_reads_file_and_reset_truncates", async () => {
    const { exec, calls } = sidecarExec();
    const sc = await startCanarySidecar(exec);
    cleanup.push(() => sc.stop());
    const run = calls.find((c) => c[0] === "run")!;
    const dataDir = values(run, "-v").find((m) => m.endsWith(":/data:rw"))!.split(":")[0]!;
    expect(await sc.hits()).toEqual([]);
    writeFileSync(
      join(dataDir, "hits.jsonl"),
      '{"at":"2026-11-29T10:00:00.000Z","method":"GET","path":"/x?k=v"}\n{"at":"t2","method":"POST","path":"/"}\n',
    );
    expect(await sc.hits()).toEqual([
      { at: "2026-11-29T10:00:00.000Z", method: "GET", path: "/x?k=v" },
      { at: "t2", method: "POST", path: "/" },
    ]);
    await sc.reset();
    expect(await sc.hits()).toEqual([]);
    await sc.stop();
    await sc.stop();
    expect(existsSync(dataDir)).toBe(false);
    expect(calls.filter((c) => c.join(" ") === "rm -f rt-exp-canary").length).toBeGreaterThanOrEqual(2);
  });
});
