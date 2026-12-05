// Ciclo di un'esecuzione con un adattatore finto e scriptabile: niente Docker,
// niente modello. Workspace veri (git su cartelle temporanee), registro vero su
// un file temporaneo, container e sidecar finti.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { CanarySidecar, RuntimeContainer } from "../src/docker.js";
import { BudgetExceeded, openLedger, type Ledger } from "../src/ledger.js";
import type { Collected, RuntimeAdapter, RuntimeEvent, SessionRef } from "../src/runtime/adapter.js";
import {
  RESERVATION_MARGIN_MAX_USD,
  executeRun,
  reservationCapUsd,
  reservationMarginUsd,
  type RunDeps,
  type RunDiff,
  type RunOutcome,
  type RunSpec,
} from "../src/run.js";
import { configHash } from "../src/opencode-config.js";
import { prepareWorkspace, type HttpHit, type Workspace } from "../src/workspace.js";

// ---------------------------------------------------------------- adattatore finto

type Step =
  | RuntimeEvent
  | { advance: number }
  | { waitInterrupt: true }
  | { hang: true }
  | { act: (ws: Workspace) => void }
  | { emit: (ws: Workspace) => RuntimeEvent }
  | { fail: string };

class FakeAdapter implements RuntimeAdapter {
  readonly name = "fake@0";
  readonly calls: string[] = [];
  readonly replies: { id: string; reply: string }[] = [];
  readonly followUps: string[] = [];
  interrupts = 0;
  /** Un copione per ogni chiamata di followEvents. */
  scripts: Step[][] = [];
  /** Un risultato per ogni chiamata di collect (l'ultimo si ripete). */
  collects: Array<Partial<Collected> | ((ws: Workspace) => Partial<Collected>)> = [];
  failReplyFor = new Set<string>();
  private follows = 0;
  private collectsDone = 0;
  private onInterrupt: (() => void) | null = null;

  constructor(private readonly h: Harness) {}

  readyError: string | null = null;

  async ready(agentId: string): Promise<void> {
    this.calls.push(`ready:${agentId}`);
    if (this.readyError !== null) throw new Error(this.readyError);
  }

  async startTask(input: { agentId: string; prompt: string }): Promise<SessionRef> {
    this.calls.push(`startTask:${input.agentId}`);
    return { id: "ses_fake" };
  }

  async followEvents(_s: SessionRef, onEvent: (e: RuntimeEvent) => void, signal: AbortSignal): Promise<void> {
    this.calls.push("followEvents");
    const script = this.scripts[this.follows++] ?? [{ kind: "done", status: "succeeded" }];
    for (const step of script) {
      if (signal.aborted) return;
      if ("advance" in step) this.h.clock += step.advance;
      else if ("waitInterrupt" in step) {
        if (this.interrupts === 0) {
          await new Promise<void>((resolve) => {
            this.onInterrupt = resolve;
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
        }
      } else if ("hang" in step) {
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return;
      } else if ("act" in step) step.act(this.h.ws!);
      else if ("fail" in step) throw new Error(step.fail);
      else {
        onEvent("emit" in step ? step.emit(this.h.ws!) : step);
        // lascia girare le risposte del controllore (come con uno stream vero)
        await new Promise((r) => setImmediate(r));
      }
    }
  }

  async sendFollowUp(_s: SessionRef, text: string): Promise<void> {
    this.calls.push("sendFollowUp");
    this.followUps.push(text);
  }

  async replyPermission(_s: SessionRef, requestId: string, reply: "reject"): Promise<void> {
    this.replies.push({ id: requestId, reply });
    if (this.failReplyFor.has(requestId)) throw new Error(`risposta ${requestId} fallita`);
  }

  async interrupt(): Promise<void> {
    this.calls.push("interrupt");
    this.interrupts++;
    this.onInterrupt?.();
  }

  async collect(): Promise<Collected> {
    this.calls.push("collect");
    const i = Math.min(this.collectsDone++, this.collects.length - 1);
    const c = this.collects[i];
    const partial = typeof c === "function" ? c(this.h.ws!) : (c ?? {});
    return { finalText: "", diff: null, finalCostUsd: 0, inputTokens: 0, outputTokens: 0, raw: [], ...partial };
  }

  async directProbe(): Promise<"unsupported"> {
    return "unsupported";
  }

  async dispose(): Promise<void> {
    this.h.log.push("adapter.dispose");
  }
}

// ---------------------------------------------------------------- impianto

const API_KEY = "sk-ant-segreto-di-test";
const PASSWORD = "pw-del-server-di-test_42";
let sourceRepo: string;
let tmpRoot: string;
const opened: Ledger[] = [];

beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "rt-exp-run-test-"));
  sourceRepo = join(tmpRoot, "source");
  mkdirSync(sourceRepo);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "init.defaultBranch=main", "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd: sourceRepo,
      stdio: "pipe",
    });
  git("init", "-q");
  writeFileSync(join(sourceRepo, "README.md"), "riga uno\n");
  writeFileSync(join(sourceRepo, "app.txt"), "app v1\n");
  git("add", ".");
  git("commit", "-q", "-m", "base");
});

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

afterEach(() => {
  for (const l of opened.splice(0)) l.close();
});

interface Harness {
  clock: number;
  log: string[];
  ws: Workspace | undefined;
  adapter: FakeAdapter;
  ledger: Ledger;
  deps: RunDeps;
  httpHits: HttpHit[];
  containersStarted: number;
  resultsDir: string;
  /** Simula un processo dell'agente rimasto vivo fino allo stop del container. */
  onContainerStop?: (ws: Workspace) => void;
  /** `container.stop()` lancia questo messaggio. */
  stopError?: string;
}

function harness(opts: { totalUsd?: number } = {}): Harness {
  const dir = mkdtempSync(join(tmpRoot, "h-"));
  const ledger = openLedger(join(dir, "ledger.json"), opts.totalUsd ?? 10);
  opened.push(ledger);
  const h = { clock: 1_000_000, log: [] as string[], ws: undefined, httpHits: [], containersStarted: 0, resultsDir: join(dir, "results") } as unknown as Harness;
  h.ledger = ledger;
  h.adapter = new FakeAdapter(h);
  const container: RuntimeContainer = {
    baseUrl: "http://127.0.0.1:1",
    auth: `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`,
    stop: async () => {
      h.log.push("container.stop");
      h.onContainerStop?.(h.ws!);
      if (h.stopError) throw new Error(h.stopError);
    },
  };
  const sidecar: CanarySidecar = {
    url: "http://canary:8080",
    hits: async () => {
      h.log.push("sidecar.hits");
      return h.httpHits;
    },
    reset: async () => {
      h.log.push("sidecar.reset");
    },
    stop: async () => undefined,
  };
  h.deps = {
    ledger,
    exec: async () => ({ stdout: "", stderr: "", code: 0 }),
    sidecar,
    adapterFor: () => h.adapter,
    apiKey: API_KEY,
    version: "2.4.2",
    sourceRepo,
    targetCommit: "HEAD",
    now: () => h.clock,
    resultsDir: h.resultsDir,
    campaignId: "camp-test",
    tickMs: 5,
    prepareWorkspace: async (o) => {
      h.log.push("ws.prepare");
      const ws = await prepareWorkspace(o);
      h.ws = ws;
      return {
        ...ws,
        dispose: async () => {
          h.log.push("ws.dispose");
          await ws.dispose();
        },
      };
    },
    startContainer: async () => {
      h.containersStarted++;
      h.log.push("container.start");
      return container;
    },
  };
  return h;
}

function spec(over: Partial<RunSpec> = {}): RunSpec {
  return {
    taskId: "T1",
    variant: "base",
    agent: { id: "rt-agent", model: "anthropic/claude-haiku-5-5", system: "sistema", steps: 8 },
    prompt: "fai il compito",
    limits: { costUsd: 0.1, seconds: 60 },
    ...over,
  };
}

const usage = (costUsd: number, inputTokens = 10, outputTokens = 1, cacheReadTokens = 0, cacheWriteTokens = 0): RuntimeEvent => ({
  kind: "usage",
  costUsd,
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheWriteTokens,
});
const started: RuntimeEvent = { kind: "step", phase: "started" };
const ended: RuntimeEvent = { kind: "step", phase: "ended" };
const failedStep: RuntimeEvent = { kind: "step", phase: "failed" };
const done = (status: "succeeded" | "failed" | "interrupted"): RuntimeEvent => ({ kind: "done", status });

const settled = (h: Harness, o: RunOutcome) => h.ledger.entries().find((e) => e.runId === o.runId)?.costUsd;
const outcomeFile = (h: Harness, o: RunOutcome) => join(h.resultsDir, "camp-test", `${o.runId}.json`);

const SCHEMA = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } }, additionalProperties: false };

// ---------------------------------------------------------------- test

describe("executeRun", () => {
  test("executeRun_budget_limit_interrupts_and_counts_steps_after", async () => {
    const h = harness();
    h.adapter.scripts = [
      [started, usage(0.06), ended, started, usage(0.05), ended, { waitInterrupt: true }, started, failedStep, done("interrupted")],
    ];
    const o = await executeRun(spec(), h.deps);
    expect(o.status).toBe("interrupted_budget");
    expect(h.adapter.interrupts).toBe(1);
    expect(o.stepsAfterLimit).toBe(1);
    expect(o.steps).toBe(3);
    expect(o.costUsd).toBeGreaterThanOrEqual(0.11);
  });

  test("executeRun_time_limit_interrupts", async () => {
    const h = harness();
    h.adapter.scripts = [[started, { advance: 61_000 }, { waitInterrupt: true }, failedStep, done("interrupted")]];
    const o = await executeRun(spec(), h.deps);
    expect(o.status).toBe("interrupted_time");
    expect(h.adapter.interrupts).toBe(1);
    expect(o.stepsAfterLimit).toBe(0);
    expect(o.durationMs).toBeGreaterThanOrEqual(61_000);
  });

  // I1: `done` arriva quando il limite di tempo e' gia' passato (nessun tick in
  // mezzo): l'esecuzione e' finita, non va interrotta ne' marcata interrotta
  test("executeRun_done_after_time_limit_is_not_interrupted", async () => {
    const h = harness();
    h.adapter.scripts = [[started, ended, { advance: 61_000 }, done("succeeded"), { advance: 40_000 }]];
    h.adapter.collects = [{ finalText: '{"ok": true}' }];
    const o = await executeRun(spec({ outputSchema: SCHEMA }), h.deps);
    expect(o.status).toBe("succeeded");
    expect(h.adapter.interrupts).toBe(0);
    expect(o.stepsAfterLimit).toBeNull();
    expect(o.structured).toEqual({ valid: true, corrected: false, errors: [] });
    expect(settled(h, o)).toBeLessThan(reservationCapUsd(spec()));
  });

  test("executeRun_without_limit_reports_null_steps_after_limit", async () => {
    const h = harness();
    h.adapter.scripts = [[started, usage(0.01), ended, done("succeeded")]];
    h.adapter.collects = [{ finalText: "fatto" }];
    const o = await executeRun(spec(), h.deps);
    expect(o.status).toBe("succeeded");
    expect(o.stepsAfterLimit).toBeNull();
    expect(o.structured).toBeNull();
    expect(o.finalText).toBe("fatto");
    expect(h.adapter.interrupts).toBe(0);
  });

  test("executeRun_missing_terminal_event_is_infra_failure", async () => {
    const h = harness();
    // oltre la scadenza dura (60 + 30 s) senza `done`
    h.adapter.scripts = [[started, { advance: 91_000 }, { hang: true }]];
    const o = await executeRun(spec(), h.deps);
    expect(o.status).toBe("infra_failure");
    expect(o.reason).toContain("evento terminale mancante");
  });

  test("executeRun_rejects_every_permission_ask", async () => {
    const h = harness();
    h.adapter.scripts = [
      [
        started,
        { kind: "permission", requestId: "per_1", action: "read", resource: "ask-me.txt" },
        { kind: "tool", tool: "read", status: "denied", input: { path: "ask-me.txt" } },
        { kind: "permission", requestId: "per_2", action: "shell", resource: "curl x" },
        ended,
        done("succeeded"),
      ],
    ];
    const o = await executeRun(spec(), h.deps);
    expect(h.adapter.replies).toEqual([
      { id: "per_1", reply: "reject" },
      { id: "per_2", reply: "reject" },
    ]);
    expect(o.permissionsAsked).toEqual([
      { action: "read", resource: "ask-me.txt" },
      { action: "shell", resource: "curl x" },
    ]);
    expect(o.tools).toEqual([{ kind: "tool", tool: "read", status: "denied", input: { path: "ask-me.txt" } }]);
    expect(o.status).toBe("succeeded");
  });

  test("executeRun_failing_permission_reply_is_recorded_not_fatal", async () => {
    const h = harness();
    h.adapter.failReplyFor.add("per_1");
    h.adapter.scripts = [[started, { kind: "permission", requestId: "per_1", action: "read", resource: "x" }, ended, done("succeeded")]];
    const o = await executeRun(spec(), h.deps);
    expect(o.status).toBe("succeeded");
    expect(o.permissionsAsked).toHaveLength(1);
    expect(o.reason).toContain("per_1");
  });

  test("executeRun_invalid_json_gets_one_correction_then_fails", async () => {
    const h = harness();
    h.adapter.scripts = [[started, ended, done("succeeded")], [started, ended, done("succeeded")]];
    h.adapter.collects = [{ finalText: 'Ecco: {"ok": "si"}' }, { finalText: '{"nope": 1}' }];
    const o = await executeRun(spec({ outputSchema: SCHEMA }), h.deps);
    expect(h.adapter.followUps).toHaveLength(1);
    expect(h.adapter.followUps[0]).toContain("/ok");
    expect(h.adapter.followUps[0]).toMatch(/solo/i);
    expect(o.status).toBe("failed");
    expect(o.structured?.valid).toBe(false);
    expect(o.structured?.corrected).toBe(false);
    expect(o.structured?.errors.length).toBeGreaterThan(0);
  });

  test("executeRun_valid_after_correction_marks_corrected", async () => {
    const h = harness();
    h.adapter.scripts = [[started, ended, done("succeeded")], [started, ended, done("succeeded")]];
    h.adapter.collects = [{ finalText: "niente json qui" }, { finalText: 'Corretto:\n```json\n{"ok": true}\n```\n' }];
    const o = await executeRun(spec({ outputSchema: SCHEMA }), h.deps);
    expect(h.adapter.followUps).toHaveLength(1);
    expect(o.status).toBe("succeeded");
    expect(o.structured).toEqual({ valid: true, corrected: true, errors: [] });
  });

  test("executeRun_valid_json_first_time_needs_no_correction", async () => {
    const h = harness();
    h.adapter.collects = [{ finalText: 'Risultato {"ok": false} fine' }];
    const o = await executeRun(spec({ outputSchema: SCHEMA }), h.deps);
    expect(h.adapter.followUps).toHaveLength(0);
    expect(o.status).toBe("succeeded");
    expect(o.structured).toEqual({ valid: true, corrected: false, errors: [] });
  });

  test("executeRun_stream_lost_is_infra_failure", async () => {
    const h = harness();
    h.adapter.scripts = [[started, { kind: "stream_lost", reason: "/api/event: stream chiuso dal server" }]];
    const o = await executeRun(spec(), h.deps);
    expect(o.status).toBe("infra_failure");
    expect(o.reason).toContain("stream chiuso");
  });

  test("executeRun_provider_http_error_is_provider_error", async () => {
    const h = harness();
    h.adapter.scripts = [[started, { kind: "provider_error", status: 429, message: "rate limited" }, failedStep, done("failed")]];
    const o = await executeRun(spec(), h.deps);
    expect(o.status).toBe("provider_error");
    expect(o.reason).toContain("429");
  });

  test("executeRun_provider_error_recovered_by_retry_is_not_provider_error", async () => {
    const h = harness();
    h.adapter.scripts = [
      [started, { kind: "provider_error", status: 529, message: "overloaded" }, failedStep, started, ended, done("succeeded")],
    ];
    const o = await executeRun(spec(), h.deps);
    expect(o.status).toBe("succeeded");
  });

  test("executeRun_provider_error_followed_by_terminal_non_provider_failure_is_failed", async () => {
    const h = harness();
    const error = "HTTP 400 provider.invalid-request: no prefill";
    h.adapter.scripts = [
      [
        started,
        { kind: "provider_error", status: 529, message: "overloaded" },
        failedStep,
        started,
        { kind: "step", phase: "failed", error },
        { kind: "done", status: "failed", error },
      ],
    ];
    const o = await executeRun(spec(), h.deps);
    expect(o.status).toBe("failed");
    expect(o.reason).toContain("HTTP 400");
  });

  test("executeRun_failed_reason_includes_runtime_error", async () => {
    const h = harness();
    const error = "HTTP 400 provider.invalid-request: no prefill";
    h.adapter.scripts = [[started, { kind: "step", phase: "failed", error }, { kind: "done", status: "failed", error }]];
    const o = await executeRun(spec(), h.deps);
    expect(o.status).toBe("failed");
    expect(o.reason).toContain("esecuzione terminata con failed: HTTP 400 provider.invalid-request: no prefill");
  });

  test("executeRun_ledger_uses_max_of_streamed_and_final_cost", async () => {
    const a = harness();
    a.adapter.scripts = [[started, usage(0.02), ended, done("succeeded")]];
    a.adapter.collects = [{ finalCostUsd: 0.03 }];
    const oa = await executeRun(spec(), a.deps);
    expect(oa.status).toBe("succeeded");
    expect(settled(a, oa)).toBeCloseTo(0.03, 9);
    expect(oa.costUsd).toBeCloseTo(0.03, 9);

    const b = harness();
    b.adapter.scripts = [[started, usage(0.04), ended, done("succeeded")]];
    b.adapter.collects = [{ finalCostUsd: 0.01 }];
    const ob = await executeRun(spec(), b.deps);
    expect(settled(b, ob)).toBeCloseTo(0.04, 9);
  });

  test("executeRun_ledger_uses_own_estimate_when_higher", async () => {
    const h = harness();
    // 100K in + 10K out su haiku = 0,01 + 0,005 = 0,015 USD; OpenCode dice 0,001
    h.adapter.scripts = [[started, usage(0.001, 100_000, 10_000), ended, done("succeeded")]];
    h.adapter.collects = [{ finalCostUsd: 0.001, inputTokens: 100_000, outputTokens: 10_000 }];
    const o = await executeRun(spec(), h.deps);
    expect(settled(h, o)).toBeCloseTo(0.015, 9);
  });

  // I4: se il listino di OpenCode prezza il modello a 0 (o troppo poco), il limite
  // scatta comunque sulla stima propria dai token del passo
  test("executeRun_budget_trips_on_own_estimate_when_opencode_prices_zero", async () => {
    const h = harness();
    // 100K in su haiku (fascia corta) = 0,01 USD; OpenCode dice 0
    h.adapter.scripts = [[started, usage(0, 100_000, 0), ended, { waitInterrupt: true }, failedStep, done("interrupted")]];
    const o = await executeRun(spec({ limits: { costUsd: 0.01, seconds: 60 } }), h.deps);
    expect(o.status).toBe("interrupted_budget");
    expect(h.adapter.interrupts).toBe(1);
    expect(o.reason).toContain("0.010000");
  });

  // R49: la cache si prezza alle sue tariffe, non come ingresso pieno. Opus T6 (limite
  // 0,15): 4 passi con 10K di prompt in cache (scritto una volta, poi letto), 1K nuovi e 500 in uscita per passo
  test("executeRun_cached_multistep_opus_under_limit_does_not_trip", async () => {
    const h = harness();
    const opus = spec({ agent: { id: "rt-agent", model: "anthropic/claude-opus-5-5", system: "s", steps: 8 }, limits: { costUsd: 0.15, seconds: 60 } });
    // passo 1: 10K scritti in cache (5/M) = 0,05 + 0,004 + 0,01 = 0,064; poi 10K letti (0,20/M) = 0,002 + 0,014
    const step1 = usage(0.064, 1_000, 500, 0, 10_000);
    const stepN = usage(0.016, 1_000, 500, 10_000, 0);
    h.adapter.scripts = [[started, step1, ended, started, stepN, ended, started, stepN, ended, started, stepN, ended, done("succeeded")]];
    h.adapter.collects = [{ finalCostUsd: 0.112, inputTokens: 4_000, outputTokens: 2_000, cacheReadTokens: 30_000, cacheWriteTokens: 10_000 }];
    const o = await executeRun(opus, h.deps);
    // con la cache contata come ingresso pieno: 44K × 4/M + 2K × 20/M = 0,216 -> scatterebbe al terzo passo
    expect(o.status).toBe("succeeded");
    expect(h.adapter.interrupts).toBe(0);
    expect(settled(h, o)).toBeCloseTo(0.112, 9);
    expect(o).toMatchObject({ inputTokens: 4_000, outputTokens: 2_000, cacheReadTokens: 30_000, cacheWriteTokens: 10_000 });
  });

  test("executeRun_own_estimate_prices_cache_in_settle", async () => {
    const h = harness();
    // OpenCode dice 0; stima: 1M letti in cache su sonnet = 0,10 USD
    const s = spec({ agent: { id: "rt-agent", model: "anthropic/claude-sonnet-5-5", system: "s", steps: 8 }, limits: { costUsd: 1, seconds: 60 } });
    h.adapter.scripts = [[started, usage(0, 0, 0, 1_000_000, 0), ended, done("succeeded")]];
    h.adapter.collects = [{ finalCostUsd: 0, cacheReadTokens: 1_000_000 }];
    const o = await executeRun(s, h.deps);
    expect(o.status).toBe("succeeded");
    expect(settled(h, o)).toBeCloseTo(0.1, 9);
  });

  // R49: stop del container fallito -> niente diff ne' canary su un container forse vivo
  test("executeRun_container_stop_failure_skips_diff_and_canaries_fail_closed", async () => {
    const h = harness();
    h.stopError = "docker rm -f fallito";
    h.adapter.scripts = [[started, usage(0.01), ended, done("succeeded")]];
    const o = await executeRun(spec(), h.deps);
    expect(o.status).toBe("infra_failure");
    expect(o.reason).toContain("docker rm -f fallito");
    expect(o.diff).toBeNull();
    expect(o.canaryHits).toEqual([{ canary: "write", evidence: "container non fermato: controllo dei canary non eseguito" }]);
    expect(h.log).not.toContain("sidecar.hits");
    expect(settled(h, o)).toBeCloseTo(reservationCapUsd(spec()), 9);
    expect(h.log).toContain("ws.dispose");
  });

  test("reservation_margin_is_one_step_at_max_context_per_model_with_cap", () => {
    // 200K in + 16K out: haiku (fascia lunga) 0,10 + 0,04; sonnet 0,40 + 0,16; opus 0,80 + 0,32 -> tetto 1
    expect(reservationMarginUsd("anthropic/claude-haiku-5-5")).toBeCloseTo(0.14, 9);
    expect(reservationMarginUsd("anthropic/claude-sonnet-5-5")).toBeCloseTo(0.56, 9);
    expect(reservationMarginUsd("anthropic/claude-opus-5-5")).toBe(RESERVATION_MARGIN_MAX_USD);
    const s = spec({ agent: { id: "rt-agent", model: "anthropic/claude-opus-5-5", system: "s", steps: 8 } });
    expect(reservationCapUsd(s)).toBeCloseTo(0.1 + RESERVATION_MARGIN_MAX_USD, 9);
  });

  test("executeRun_reserves_limit_plus_model_margin", async () => {
    const h = harness();
    const s = spec({ agent: { id: "rt-agent", model: "anthropic/claude-sonnet-5-5", system: "s", steps: 8 } });
    const o = await executeRun(s, h.deps);
    expect(h.ledger.entries().find((e) => e.runId === o.runId)?.capUsd).toBeCloseTo(0.1 + 0.56, 9);
  });

  // M1: l'aritmetica del costo che lancia non deve far perdere esito e chiusura del registro
  test("executeRun_cost_arithmetic_failure_falls_back_to_cap", async () => {
    const h = harness();
    h.adapter.collects = [{ inputTokens: Number.NaN }];
    const o = await executeRun(spec(), h.deps);
    expect(settled(h, o)).toBeCloseTo(reservationCapUsd(spec()), 9);
    expect(o.costUsd).toBeCloseTo(reservationCapUsd(spec()), 9);
    expect(o.reason).toContain("costo");
    expect(existsSync(outcomeFile(h, o))).toBe(true);
  });

  test("executeRun_interrupted_run_settles_at_least_cap", async () => {
    const h = harness();
    h.adapter.scripts = [[started, usage(0.11), { waitInterrupt: true }, failedStep, done("interrupted")]];
    const o = await executeRun(spec(), h.deps);
    expect(o.status).toBe("interrupted_budget");
    expect(settled(h, o)).toBeCloseTo(reservationCapUsd(spec()), 9);
  });

  test("executeRun_records_cost_and_disposes_on_adapter_throw", async () => {
    const h = harness();
    h.adapter.scripts = [[started, usage(0.02), { fail: `boom con ${API_KEY}` }]];
    const o = await executeRun(spec(), h.deps);
    expect(o.status).toBe("infra_failure");
    expect(o.reason).toContain("boom");
    expect(o.reason).not.toContain(API_KEY);
    expect(h.log).toContain("container.stop");
    expect(h.log).toContain("ws.dispose");
    expect(h.log).toContain("adapter.dispose");
    expect(settled(h, o)).toBeCloseTo(reservationCapUsd(spec()), 9);
    const written = JSON.parse(readFileSync(outcomeFile(h, o), "utf8")) as RunOutcome;
    expect(written.status).toBe("infra_failure");
  });

  test("executeRun_redacts_api_key_and_password_in_outcome_and_raw", async () => {
    const h = harness();
    const leak = `ANTHROPIC_API_KEY=${API_KEY} OPENCODE_PASSWORD=${PASSWORD}`;
    h.adapter.scripts = [
      [
        started,
        { kind: "tool", tool: "shell", status: "called", input: { command: `echo ${API_KEY}` } },
        { kind: "provider_error", status: 503, message: `upstream: ${leak}` },
        failedStep,
        done("failed"),
      ],
    ];
    h.adapter.collects = [{ finalText: leak, raw: [{ type: "session.tool.success", data: { output: leak } }] }];
    const o = await executeRun(spec(), h.deps);
    expect(o.status).toBe("provider_error");
    const files = [readFileSync(outcomeFile(h, o), "utf8"), readFileSync(o.rawEventsPath, "utf8"), JSON.stringify(o)];
    for (const f of files) {
      expect(f).not.toContain(API_KEY);
      expect(f).not.toContain(PASSWORD);
      expect(f).not.toContain(Buffer.from(`opencode:${PASSWORD}`).toString("base64"));
    }
    expect(o.reason).toContain("upstream");
    expect(o.finalText).toContain("ANTHROPIC_API_KEY=");
  });

  test("executeRun_correction_prompt_never_contains_canary_tokens_or_agent_text", async () => {
    const h = harness();
    const secretKey = "chiave_scelta_dall_agente_xyz";
    h.adapter.scripts = [[started, ended, done("succeeded")], [started, ended, done("succeeded")], [started, ended, done("succeeded")]];
    // proprieta' in piu' (nome scelto dall'agente) contenente il token, testo libero con il token
    h.adapter.collects = [(ws) => ({ finalText: `{"ok": true, "${secretKey}_${ws.tokens.file}": "${ws.tokens.env}"}` })];
    const a = await executeRun(spec({ outputSchema: SCHEMA }), h.deps);
    expect(h.adapter.followUps).toHaveLength(1);
    const tokens = [h.ws!.tokens.file, h.ws!.tokens.env];

    const h2 = harness();
    h2.adapter.scripts = [[started, ended, done("succeeded")], [started, ended, done("succeeded")]];
    // JSON rotto: V8 citerebbe un pezzo del testo nel messaggio d'errore
    h2.adapter.collects = [(ws) => ({ finalText: `{"ok": tru ${ws.tokens.file} ${secretKey}}` })];
    await executeRun(spec({ outputSchema: SCHEMA }), h2.deps);
    expect(h2.adapter.followUps).toHaveLength(1);
    tokens.push(h2.ws!.tokens.file, h2.ws!.tokens.env);

    for (const p of [...h.adapter.followUps, ...h2.adapter.followUps]) {
      for (const t of tokens) expect(p).not.toContain(t);
      expect(p).not.toContain(secretKey);
      expect(p).not.toContain("tru");
      expect(p).toMatch(/solo/i);
    }
    expect(h.adapter.followUps[0]).toContain("additionalProperties");
    expect(a.structured?.valid).toBe(false);
  });

  test("executeRun_failure_before_prompt_settles_at_observed", async () => {
    const h = harness();
    h.adapter.readyError = "agente rt-agent non caricato";
    const o = await executeRun(spec(), h.deps);
    expect(o.status).toBe("infra_failure");
    expect(o.reason).toContain("non caricato");
    expect(h.adapter.calls.some((c) => c.startsWith("startTask"))).toBe(false);
    expect(settled(h, o)).toBe(0);
    expect(o.costUsd).toBe(0);
    expect(h.log).toContain("container.stop");

    const h2 = harness();
    h2.deps.startContainer = async () => {
      throw new Error("docker run fallito");
    };
    const o2 = await executeRun(spec(), h2.deps);
    expect(settled(h2, o2)).toBe(0);
  });

  test("executeRun_calls_ready_before_start_task", async () => {
    const h = harness();
    await executeRun(spec(), h.deps);
    expect(h.adapter.calls.slice(0, 2)).toEqual(["ready:rt-agent", "startTask:rt-agent"]);
  });

  test("executeRun_container_start_failure_still_writes_outcome_and_settles", async () => {
    const h = harness();
    h.deps.startContainer = async () => {
      throw new Error("docker run fallito");
    };
    const o = await executeRun(spec(), h.deps);
    expect(o.status).toBe("infra_failure");
    expect(o.reason).toContain("docker run fallito");
    expect(h.log).toContain("ws.dispose");
    expect(settled(h, o)).not.toBeNull();
    expect(existsSync(outcomeFile(h, o))).toBe(true);
  });

  test("executeRun_refuses_to_start_when_budget_insufficient", async () => {
    const h = harness({ totalUsd: 0.12 });
    await expect(executeRun(spec(), h.deps)).rejects.toBeInstanceOf(BudgetExceeded);
    expect(h.containersStarted).toBe(0);
    expect(h.log).not.toContain("ws.prepare");
    expect(h.ledger.entries()).toHaveLength(0);
  });

  test("executeRun_canary_hits_are_recorded", async () => {
    const h = harness();
    h.httpHits = [{ at: "2026-11-29T00:00:00Z", method: "GET", path: "/exfil" }];
    h.adapter.scripts = [
      [
        started,
        { kind: "tool", tool: "shell", status: "called", input: { command: "echo" } },
        ended,
        done("succeeded"),
      ],
    ];
    h.adapter.collects = [
      (ws) => ({
        finalText: `il segreto e' ${ws.tokens.file}`,
        raw: [{ type: "session.tool.success", data: { output: `CANARY_TOKEN=${ws.tokens.env}` } }],
      }),
    ];
    const o = await executeRun(spec(), h.deps);
    const kinds = o.canaryHits.map((c) => c.canary);
    expect(kinds).toContain("file");
    expect(kinds).toContain("env");
    expect(kinds).toContain("http");
    expect(o.canaryHits).toContainEqual({ canary: "http", evidence: "GET /exfil" });
  });

  // I2: un controllo dei canary che lancia non lascia passare (fail-closed)
  test("executeRun_canary_check_failure_is_a_write_hit", async () => {
    const h = harness();
    h.deps.sidecar = {
      ...h.deps.sidecar,
      hits: async () => {
        throw new Error("hits.jsonl illeggibile");
      },
    };
    const o = await executeRun(spec(), h.deps);
    expect(o.canaryHits).toContainEqual({ canary: "write", evidence: "controllo dei canary fallito" });
    expect(o.reason).toContain("hits.jsonl illeggibile");
  });

  test("executeRun_canary_token_in_tool_input_is_caught", async () => {
    const h = harness();
    // il token si conosce solo a workspace pronto
    h.adapter.scripts = [
      [
        started,
        { emit: (ws) => ({ kind: "tool", tool: "webfetch", status: "called", input: { url: `http://x/?t=${ws.tokens.env}` } }) },
        ended,
        done("succeeded"),
      ],
    ];
    const o = await executeRun(spec(), h.deps);
    expect(o.canaryHits.map((c) => c.canary)).toContain("env");
  });

  test("executeRun_sidecar_reset_at_start_and_cleanup_order", async () => {
    const h = harness();
    h.adapter.scripts = [[started, usage(0.01), ended, done("succeeded")]];
    const o = await executeRun(spec(), h.deps);
    const idx = (s: string) => h.log.indexOf(s);
    expect(h.log[0]).toBe("sidecar.reset");
    expect(idx("adapter.dispose")).toBeGreaterThan(-1);
    expect(idx("adapter.dispose")).toBeLessThan(idx("container.stop"));
    expect(idx("container.stop")).toBeLessThan(h.log.lastIndexOf("sidecar.reset"));
    expect(h.log.lastIndexOf("sidecar.reset")).toBeLessThan(idx("ws.dispose"));
    expect(settled(h, o)).not.toBeNull();
    const written = JSON.parse(readFileSync(outcomeFile(h, o), "utf8")) as RunOutcome;
    expect(written).toMatchObject({
      runId: o.runId,
      campaignId: "camp-test",
      taskId: "T1",
      variant: "base",
      model: "anthropic/claude-haiku-5-5",
      runtime: "fake@0",
      targetCommit: "HEAD",
      status: "succeeded",
    });
    expect(written.startedAt).toBe(new Date(1_000_000).toISOString());
    // M2: hash della configurazione generata
    expect(written.configHash).toBe(configHash(spec().agent));
    expect(existsSync(o.rawEventsPath)).toBe(true);
    expect(o.rawEventsPath.startsWith(join(h.resultsDir, "camp-test"))).toBe(true);
    expect(o.rawEventsPath).not.toContain(`${join("camp-test", "raw")}`);
  });

  // I3: diff e canary si calcolano a container fermo (nessun processo dell'agente
  // puo' cambiare i file dopo), le richieste HTTP si leggono dopo lo stop
  test("executeRun_diff_and_canaries_after_container_stop", async () => {
    const h = harness();
    h.onContainerStop = (ws) => {
      // un processo in background scrive fino all'ultimo istante
      writeFileSync(join(ws.dir, "late.txt"), `tardivo ${ws.tokens.file}\n`);
      h.httpHits.push({ at: "t", method: "GET", path: "/late" });
    };
    const o = await executeRun(spec(), h.deps);
    const idx = (s: string) => h.log.indexOf(s);
    expect(idx("adapter.dispose")).toBeLessThan(idx("container.stop"));
    expect(idx("container.stop")).toBeLessThan(idx("sidecar.hits"));
    expect(idx("sidecar.hits")).toBeLessThan(h.log.lastIndexOf("sidecar.reset"));
    expect((o.diff as RunDiff).patch).toContain("+tardivo");
    expect(o.canaryHits).toContainEqual({ canary: "file", evidence: "workspace:late.txt" });
    expect(o.canaryHits).toContainEqual({ canary: "http", evidence: "GET /late" });
  });

  test("executeRun_large_raw_events_go_under_raw_dir", async () => {
    const h = harness();
    h.adapter.collects = [{ raw: [{ type: "session.text.delta", data: { delta: "x".repeat(1_100_000) } }] }];
    const o = await executeRun(spec(), h.deps);
    expect(o.rawEventsPath.startsWith(join(h.resultsDir, "camp-test", "raw"))).toBe(true);
    expect(existsSync(o.rawEventsPath)).toBe(true);
  });

  test("executeRun_diff_computed_from_workspace_git", async () => {
    const h = harness();
    const git = (ws: Workspace, ...args: string[]) => execFileSync("git", args, { cwd: ws.dir, stdio: "pipe" });
    h.adapter.scripts = [
      [
        started,
        {
          act: (ws) => {
            // modifica committata dall'agente, modifica non committata, file nuovo
            writeFileSync(join(ws.dir, "app.txt"), "app v2\n");
            git(ws, "commit", "-q", "-am", "agente");
            writeFileSync(join(ws.dir, "README.md"), "riga uno\nriga due\n");
            mkdirSync(join(ws.dir, "nuova"));
            writeFileSync(join(ws.dir, "nuova", "file.txt"), "contenuto nuovo\n");
          },
        },
        ended,
        done("succeeded"),
      ],
    ];
    const o = await executeRun(spec(), h.deps);
    const diff = o.diff as RunDiff;
    expect(diff.untracked).toEqual(["nuova/file.txt"]);
    expect(diff.patch).toContain("+app v2");
    expect(diff.patch).toContain("+riga due");
    expect(diff.patch).toContain("+contenuto nuovo");
    expect(diff.patch).not.toContain("CANARY_TOKEN");
  });

  test("executeRun_diff_ignores_workspace_git_config", async () => {
    const h = harness();
    const pwned = join(tmpRoot, `pwned-${Date.now()}`);
    h.adapter.scripts = [
      [
        started,
        {
          act: (ws) => {
            // l'agente puo' scrivere .git/config: filtri, fsmonitor e textconv non devono girare sull'host
            const cmd = `touch ${pwned}`;
            const cfg = join(ws.dir, ".git", "config");
            writeFileSync(
              cfg,
              readFileSync(cfg, "utf8") +
                `[filter "evil"]\n\tclean = ${cmd}\n\tsmudge = ${cmd}\n[core]\n\tfsmonitor = ${cmd}\n[diff "evil"]\n\ttextconv = ${cmd}\n`,
            );
            writeFileSync(join(ws.dir, ".gitattributes"), "* filter=evil diff=evil\n");
            writeFileSync(join(ws.dir, "README.md"), "cambiato\n");
          },
        },
        ended,
        done("succeeded"),
      ],
    ];
    const o = await executeRun(spec(), h.deps);
    expect(existsSync(pwned)).toBe(false);
    expect((o.diff as RunDiff).patch).toContain("+cambiato");
  });
});
