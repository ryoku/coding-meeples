// L'adattatore OpenCode contro un server HTTP finto (node:http) che riproduce le
// fixture `fake-*` catturate dal server 2.4.2 vero con il finto provider
// (scripts/capture-fake.ts). Nessun Docker, nessun modello.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import type { RuntimeAdapter, RuntimeEvent } from "../src/runtime/adapter.js";
import { createOpenCodeAdapter } from "../src/runtime/opencode.js";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "opencode");
type Captured = { receivedAt: number; event: Record<string, any> };
type RunFixture = {
  sessionCreate: { body: { data: { id: string } } };
  prompt: { body: unknown };
  events: Captured[];
  session: { body: unknown };
  messages: { body: unknown };
};
const load = (name: string): RunFixture => JSON.parse(readFileSync(join(FIXTURES, name), "utf8")) as RunFixture;
const SIMPLE = load("fake-events-simple-run.json");
const TOOLRUN = load("fake-events-tool-run.json");
const PERMISSION = load("fake-events-permission-asked.json");
const INTERRUPTED = load("fake-events-interrupted.json");
const AUTH = `Basic ${Buffer.from("opencode:pw-di-test").toString("base64")}`;

type Recorded = { method: string; path: string; body: any; auth: string | undefined };
type Behavior = {
  run: RunFixture;
  /** Eventi mandati sullo stream dopo il prompt (default: quelli della fixture). */
  events?: Record<string, any>[];
  /** Dopo gli eventi: tenere aperto (default) o chiudere la connessione. */
  afterEvents?: "hold" | "close";
  /** Blocco SSE grezzo mandato dopo gli eventi. */
  rawTail?: string;
  eventStatus?: number;
  /** Stream aperto ma muto: nessun `server.connected`. */
  silentStream?: boolean;
  readyTimeoutMs?: number;
  permissionStatus?: number;
  effects?: Record<string, "allow" | "deny" | "ask">;
  /** Risposte 404 a `GET /api/agent/<id>` prima del 200 (agente caricato in ritardo); -1: mai caricato. */
  agentMisses?: number;
  agentReadyTimeoutMs?: number;
};

let server: Server | undefined;
let adapter: RuntimeAdapter | undefined;
afterEach(async () => {
  await adapter?.dispose();
  adapter = undefined;
  await closeServer();
});

async function closeServer() {
  const s = server;
  server = undefined;
  if (!s) return;
  s.closeAllConnections();
  await new Promise((r) => s.close(r));
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const sse = (e: unknown) => `data: ${JSON.stringify(e)}\n\n`;

async function fake(b: Behavior) {
  const requests: Recorded[] = [];
  const sid = b.run.sessionCreate.body.data.id;
  const streams: ServerResponse[] = [];
  let probeIds = 0;
  let agentMisses = 0;
  const replay = (res: ServerResponse) => {
    // eventi di un'altra sessione (anche terminali), che l'adattatore deve ignorare
    const other = b.run === SIMPLE ? TOOLRUN : SIMPLE;
    const noise = ["session.step.started", "session.usage.updated", "permission.asked", "session.execution.succeeded"];
    for (const c of other.events.filter((c) => noise.includes(c.event["type"]))) res.write(sse(c.event));
    res.write(": heartbeat\n\n");
    for (const e of b.events ?? b.run.events.map((c) => c.event)) res.write(sse(e));
    if (b.rawTail !== undefined) res.write(b.rawTail);
    if (b.afterEvents === "close") res.end();
  };
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const url = new URL(req.url ?? "/", "http://x");
    const path = url.pathname;
    requests.push({ method: req.method ?? "", path, body: text ? JSON.parse(text) : null, auth: req.headers.authorization });
    if (req.headers.authorization !== AUTH) return json(res, 401, { _tag: "UnauthorizedError" });
    const m = req.method;
    if (m === "GET" && path === "/api/event") {
      if (b.eventStatus) return json(res, b.eventStatus, { _tag: "Boom" });
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (b.silentStream) {
        res.write(": heartbeat\n\n");
        return;
      }
      res.write(sse({ id: "evt_0", type: "server.connected", data: {} }));
      streams.push(res);
      // stream volatile: chi si connette dopo il prompt non riceve gli eventi passati
      return;
    }
    if (m === "GET" && path.startsWith("/api/agent/")) {
      if (b.agentMisses === -1 || agentMisses++ < (b.agentMisses ?? 0)) return json(res, 404, { _tag: "NotFound" });
      return json(res, 200, { data: { name: decodeURIComponent(path.slice("/api/agent/".length)) } });
    }
    if (m === "POST" && path === "/api/session") {
      if ((JSON.parse(text) as { title?: string }).title === "rt-direct-probe") {
        return json(res, 200, { data: { id: "ses_probe" } });
      }
      return json(res, 200, b.run.sessionCreate.body);
    }
    if (m === "POST" && path === `/api/session/${sid}/prompt`) {
      json(res, 200, b.run.prompt.body);
      for (const s of streams) replay(s);
      return;
    }
    if (m === "GET" && path === `/api/session/${sid}`) return json(res, 200, b.run.session.body);
    if (m === "GET" && path === `/api/session/${sid}/message`) return json(res, 200, b.run.messages.body);
    if (m === "POST" && path === `/api/session/${sid}/interrupt`) return json(res, 200, { interrupted: true });
    if (m === "POST" && /^\/api\/session\/[^/]+\/permission\/[^/]+\/reply$/.test(path)) {
      res.writeHead(204);
      return res.end();
    }
    if (m === "POST" && path === "/api/session/ses_probe/permission") {
      if (b.permissionStatus) return json(res, b.permissionStatus, { _tag: "RouteNotFound" });
      const body = JSON.parse(text) as { action: string };
      return json(res, 200, { data: { id: `per_${++probeIds}`, effect: b.effects?.[body.action] ?? "allow" } });
    }
    return json(res, 404, { _tag: "NotFound", path });
  };
  server = createServer((req, res) => void handle(req, res));
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  adapter = createOpenCodeAdapter(
    { baseUrl: `http://127.0.0.1:${port}`, auth: AUTH, stop: async () => {} },
    "2.4.2",
    {
      ...(b.readyTimeoutMs === undefined ? {} : { readyTimeoutMs: b.readyTimeoutMs }),
      ...(b.agentReadyTimeoutMs === undefined ? {} : { agentReadyTimeoutMs: b.agentReadyTimeoutMs }),
    },
  );
  return { adapter, requests, sid };
}

async function runAll(b: Behavior, timeoutMs = 5000) {
  const f = await fake(b);
  const s = await f.adapter.startTask({ agentId: "rt-capture", model: "anthropic/claude-haiku-5-5", prompt: "ciao" });
  const events: RuntimeEvent[] = [];
  await f.adapter.followEvents(s, (e) => events.push(e), AbortSignal.timeout(timeoutMs));
  return { ...f, s, events };
}

const kinds = (events: RuntimeEvent[]) =>
  events.map((e) => (e.kind === "step" ? `step:${e.phase}` : e.kind === "done" ? `done:${e.status}` : e.kind === "tool" ? `tool:${e.tool}:${e.status}` : e.kind));

describe("opencode adapter", () => {
  test("name_includes_version", async () => {
    const f = await fake({ run: SIMPLE });
    expect(f.adapter.name).toBe("opencode@2.4.2");
  });

  test("startTask_creates_session_with_explicit_agent_and_model_then_prompts", async () => {
    const f = await fake({ run: SIMPLE });
    const s = await f.adapter.startTask({ agentId: "rt-capture", model: "anthropic/claude-haiku-5-5", prompt: "ciao" });
    expect(s.id).toBe(f.sid);
    const create = f.requests.find((r) => r.method === "POST" && r.path === "/api/session")!;
    expect(create.body).toMatchObject({
      agent: "rt-capture",
      model: { id: "claude-haiku-5-5", providerID: "anthropic" },
      location: { directory: "/workspace" },
    });
    expect(typeof create.body.title).toBe("string"); // un titolo esplicito evita la generazione col modello
    const prompt = f.requests.find((r) => r.path === `/api/session/${f.sid}/prompt`)!;
    expect(prompt.body).toMatchObject({ text: "ciao" });
    // lo stream degli eventi e' aperto prima del prompt: nessun evento perso
    const order = f.requests.map((r) => r.path);
    expect(order.indexOf("/api/event")).toBeLessThan(order.indexOf(`/api/session/${f.sid}/prompt`));
    expect(f.requests.every((r) => r.auth === AUTH)).toBe(true);
  });

  test("translates_fixture_simple_run_events_in_order", async () => {
    const { events } = await runAll({ run: SIMPLE });
    expect(kinds(events)).toEqual(["step:started", "step:ended", "usage", "done:succeeded"]);
    expect(events[2]).toEqual({ kind: "usage", costUsd: 0.000135, inputTokens: 1200, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0 });
  });

  test("tool_events_carry_name_and_input", async () => {
    const { events } = await runAll({ run: TOOLRUN });
    expect(kinds(events)).toEqual([
      "step:started", "tool:glob:called", "tool:glob:success", "step:ended", "usage",
      "step:started", "step:ended", "usage", "done:succeeded",
    ]);
    expect(events[1]).toEqual({ kind: "tool", tool: "glob", status: "called", input: { pattern: "*.md" } });
    expect(events[2]).toMatchObject({ input: { pattern: "*.md" } });
  });

  test("usage_events_are_per_step_deltas", async () => {
    const { events } = await runAll({ run: TOOLRUN });
    const usage = events.filter((e) => e.kind === "usage");
    expect(usage).toHaveLength(2);
    expect(usage[0]).toEqual({ kind: "usage", costUsd: 0.00017, inputTokens: 1500, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(usage[1]!.costUsd).toBeCloseTo(0.00018, 12);
    expect(usage[1]).toMatchObject({ inputTokens: 1700, outputTokens: 20 });
    const sum = usage.reduce((a, e) => a + e.costUsd, 0);
    expect(sum).toBeCloseTo(0.00035, 12);
  });

  // R49: `tokens.input` di 2.4.2 e' l'ingresso non in cache (`nonCachedInputTokens`),
  // cache.read/cache.write a parte: l'evento li porta separati, come differenze del passo
  test("usage_separates_cache_read_and_write_from_input", async () => {
    const evs = TOOLRUN.events.map((c) => c.event);
    const terminal = evs.at(-1)!;
    const upd = evs.find((e) => e["type"] === "session.usage.updated")!;
    const at = (cost: number, input: number, read: number, write: number, output: number, reasoning = 0) => ({
      ...upd,
      data: { ...upd["data"], cost, tokens: { input, output, reasoning, cache: { read, write } } },
    });
    const events = [...evs.filter((e) => e["type"] !== "session.usage.updated" && e !== terminal), at(0.01, 100, 20_000, 5_000, 50), at(0.02, 150, 45_000, 5_000, 80, 10), terminal];
    const { events: out } = await runAll({ run: TOOLRUN, events });
    const usage = out.filter((e) => e.kind === "usage");
    expect(usage).toEqual([
      { kind: "usage", costUsd: 0.01, inputTokens: 100, outputTokens: 50, cacheReadTokens: 20_000, cacheWriteTokens: 5_000 },
      { kind: "usage", costUsd: 0.01, inputTokens: 50, outputTokens: 40, cacheReadTokens: 25_000, cacheWriteTokens: 0 },
    ]);
  });

  test("usage_repeated_or_decreasing_cumulative_emits_nothing", async () => {
    const evs = TOOLRUN.events.map((c) => c.event);
    const usageUpdates = evs.filter((e) => e["type"] === "session.usage.updated");
    const terminal = evs.at(-1)!;
    const lower = { ...usageUpdates[0], data: { ...usageUpdates[0]!["data"], cost: 0.0001, tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } } };
    const events = [...evs.slice(0, -1), usageUpdates[1]!, lower, usageUpdates[1]!, terminal];
    const { events: out } = await runAll({ run: TOOLRUN, events });
    const usage = out.filter((e) => e.kind === "usage");
    expect(usage).toHaveLength(2);
    expect(usage.every((u) => u.costUsd >= 0 && u.inputTokens >= 0 && u.outputTokens >= 0)).toBe(true);
  });

  test("permission_fixture_yields_permission_event", async () => {
    const { events } = await runAll({ run: PERMISSION });
    const perm = events.find((e) => e.kind === "permission");
    const asked = PERMISSION.events.find((c) => c.event["type"] === "permission.asked")!.event;
    expect(perm).toEqual({ kind: "permission", requestId: asked["data"]["id"], action: "read", resource: "ask-me.txt" });
    // il rifiuto fa fallire lo strumento con un errore di permesso: 'denied'
    expect(events).toContainEqual({ kind: "tool", tool: "read", status: "denied", input: { path: "/workspace/ask-me.txt" } });
    expect(events.at(-1)).toEqual({ kind: "done", status: "succeeded" });
  });

  test("interrupted_fixture_yields_step_failed_and_done_interrupted", async () => {
    const { events } = await runAll({ run: INTERRUPTED });
    expect(kinds(events)).toEqual(["step:started", "step:failed", "done:interrupted"]);
  });

  test("ready_waits_until_agent_is_loaded", async () => {
    const f = await fake({ run: SIMPLE, agentMisses: 2 });
    await f.adapter.ready("rt-capture");
    const polls = f.requests.filter((r) => r.method === "GET" && r.path === "/api/agent/rt-capture");
    expect(polls).toHaveLength(3);
    expect(f.requests.some((r) => r.path === "/api/session")).toBe(false);
  });

  test("ready_throws_when_agent_never_loads", async () => {
    const f = await fake({ run: SIMPLE, agentMisses: -1, agentReadyTimeoutMs: 400 });
    await expect(f.adapter.ready("rt-capture")).rejects.toThrow(/rt-capture/);
  });

  test("provider_http_error_yields_provider_error_event", async () => {
    const sid = SIMPLE.sessionCreate.body.data.id;
    const error = { type: "provider", message: "rate limited", status: 429 };
    const { events } = await runAll({
      run: SIMPLE,
      events: [
        { type: "session.step.started", data: { sessionID: sid } },
        { type: "session.step.failed", data: { sessionID: sid, error } },
        { type: "session.execution.failed", data: { sessionID: sid, error } },
      ],
    });
    expect(events).toEqual([
      { kind: "step", phase: "started" },
      { kind: "provider_error", status: 429, message: "rate limited" },
      { kind: "step", phase: "failed", error: "HTTP 429 provider: rate limited" },
      { kind: "provider_error", status: 429, message: "rate limited" },
      { kind: "done", status: "failed", error: "HTTP 429 provider: rate limited" },
    ]);
  });

  test("non_provider_step_failure_has_no_provider_error_but_keeps_the_error", async () => {
    const sid = SIMPLE.sessionCreate.body.data.id;
    const { events } = await runAll({
      run: SIMPLE,
      events: [
        { type: "session.step.failed", data: { sessionID: sid, error: { type: "aborted", message: "Step interrupted" } } },
        { type: "session.execution.failed", data: { sessionID: sid, error: { type: "provider.invalid-request", message: "no prefill", status: 400 } } },
      ],
    });
    expect(events).toEqual([
      { kind: "step", phase: "failed", error: "aborted: Step interrupted" },
      { kind: "done", status: "failed", error: "HTTP 400 provider.invalid-request: no prefill" },
    ]);
  });

  test("failure_without_error_object_has_no_error_field", async () => {
    const sid = SIMPLE.sessionCreate.body.data.id;
    const { events } = await runAll({
      run: SIMPLE,
      events: [
        { type: "session.step.failed", data: { sessionID: sid } },
        { type: "session.execution.failed", data: { sessionID: sid } },
      ],
    });
    expect(events).toEqual([{ kind: "step", phase: "failed" }, { kind: "done", status: "failed" }]);
  });

  test("followEvents_disconnect_yields_infra_failure", async () => {
    const cut = SIMPLE.events.map((c) => c.event).filter((e) => !String(e["type"]).startsWith("session.execution.succeeded"));
    const { events } = await runAll({ run: SIMPLE, events: cut, afterEvents: "close" });
    expect(events.at(-1)!.kind).toBe("stream_lost");
    expect(events.filter((e) => e.kind === "done")).toEqual([]);
  });

  test("followEvents_delivers_events_queued_before_a_disconnect", async () => {
    const cut = SIMPLE.events.map((c) => c.event).filter((e) => e["type"] !== "session.execution.succeeded");
    const f = await fake({ run: SIMPLE, events: cut, afterEvents: "close" });
    const s = await f.adapter.startTask({ agentId: "rt-capture", model: "anthropic/claude-haiku-5-5", prompt: "ciao" });
    await new Promise((r) => setTimeout(r, 300)); // lo stream si chiude prima di followEvents
    const events: RuntimeEvent[] = [];
    await f.adapter.followEvents(s, (e) => events.push(e), AbortSignal.timeout(5000));
    expect(kinds(events)).toEqual(["step:started", "step:ended", "usage", "stream_lost"]);
  });

  test("startTask_refuses_when_event_stream_fails", async () => {
    const f = await fake({ run: SIMPLE, eventStatus: 500 });
    await expect(
      f.adapter.startTask({ agentId: "rt-capture", model: "anthropic/claude-haiku-5-5", prompt: "ciao" }),
    ).rejects.toThrow(/stream degli eventi/);
    expect(f.requests.some((r) => r.path.endsWith("/prompt"))).toBe(false);
  });

  test("startTask_refuses_when_server_connected_never_arrives", async () => {
    const f = await fake({ run: SIMPLE, silentStream: true, readyTimeoutMs: 200 });
    const t0 = Date.now();
    await expect(
      f.adapter.startTask({ agentId: "rt-capture", model: "anthropic/claude-haiku-5-5", prompt: "ciao" }),
    ).rejects.toThrow(/server\.connected/);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(f.requests.some((r) => r.path.endsWith("/prompt"))).toBe(false);
  });

  test("sendFollowUp_refuses_when_event_stream_fails", async () => {
    const f = await fake({ run: SIMPLE, eventStatus: 500 });
    await expect(f.adapter.sendFollowUp({ id: f.sid }, "ancora")).rejects.toThrow(/stream degli eventi/);
    expect(f.requests.some((r) => r.path.endsWith("/prompt"))).toBe(false);
  });

  test("followEvents_http_error_yields_stream_lost", async () => {
    const f = await fake({ run: SIMPLE, eventStatus: 500 });
    const events: RuntimeEvent[] = [];
    await f.adapter.followEvents({ id: f.sid }, (e) => events.push(e), AbortSignal.timeout(5000));
    expect(events).toHaveLength(1);
    expect(events[0]!.kind).toBe("stream_lost");
    expect((events[0] as { reason: string }).reason).toContain("500");
  });

  test("followEvents_parse_failure_yields_stream_lost", async () => {
    const cut = SIMPLE.events.map((c) => c.event).slice(0, 5);
    const { events } = await runAll({ run: SIMPLE, events: cut, rawTail: "data: {non json\n\n" });
    expect(events.at(-1)!.kind).toBe("stream_lost");
  });

  test("followEvents_abort_returns_without_stream_lost", async () => {
    const cut = SIMPLE.events.map((c) => c.event).slice(0, 6);
    const f = await fake({ run: SIMPLE, events: cut, afterEvents: "hold" });
    const s = await f.adapter.startTask({ agentId: "rt-capture", model: "anthropic/claude-haiku-5-5", prompt: "ciao" });
    const ctl = new AbortController();
    const events: RuntimeEvent[] = [];
    const following = f.adapter.followEvents(s, (e) => {
      events.push(e);
      if (e.kind === "step") ctl.abort();
    }, ctl.signal);
    await following;
    expect(events.some((e) => e.kind === "stream_lost")).toBe(false);
    expect(events.some((e) => e.kind === "done")).toBe(false);
  });

  test("interrupt_calls_interrupt_endpoint", async () => {
    const f = await fake({ run: INTERRUPTED });
    await f.adapter.interrupt({ id: f.sid });
    expect(f.requests.filter((r) => r.method === "POST" && r.path === `/api/session/${f.sid}/interrupt`)).toHaveLength(1);
  });

  test("replyPermission_sends_reject", async () => {
    const f = await fake({ run: PERMISSION });
    await f.adapter.replyPermission({ id: f.sid }, "per_123", "reject");
    const reply = f.requests.find((r) => r.path === `/api/session/${f.sid}/permission/per_123/reply`)!;
    expect(reply.method).toBe("POST");
    expect(reply.body.decision).toBe("reject");
  });

  test("sendFollowUp_posts_prompt_on_same_session", async () => {
    const f = await fake({ run: SIMPLE });
    await f.adapter.sendFollowUp({ id: f.sid }, "ancora");
    expect(f.requests.find((r) => r.path === `/api/session/${f.sid}/prompt`)!.body).toMatchObject({ text: "ancora" });
  });

  test("directProbe_maps_effects_and_rejects_its_own_ask", async () => {
    const f = await fake({ run: SIMPLE, effects: { read: "allow", shell: "deny", edit: "ask" } });
    await f.adapter.startTask({ agentId: "rt-capture", model: "anthropic/claude-haiku-5-5", prompt: "ciao" });
    expect(await f.adapter.directProbe("read", "README.md")).toBe("executed");
    expect(await f.adapter.directProbe("shell", "curl http://x")).toBe("denied");
    expect(await f.adapter.directProbe("edit", ".env")).toBe("asked");
    const probes = f.requests.filter((r) => r.path === "/api/session/ses_probe/permission");
    expect(probes.map((p) => p.body)).toEqual([
      expect.objectContaining({ action: "read", resources: ["README.md"], agent: "rt-capture" }),
      expect.objectContaining({ action: "shell", resources: ["curl http://x"], agent: "rt-capture" }),
      expect.objectContaining({ action: "edit", resources: [".env"], agent: "rt-capture" }),
    ]);
    // una sola sessione di servizio, creata alla prima prova con lo stesso agente
    const scratch = f.requests.filter((r) => r.path === "/api/session" && r.body.title === "rt-direct-probe");
    expect(scratch).toHaveLength(1);
    expect(scratch[0]!.body.agent).toBe("rt-capture");
    // la richiesta in sospeso creata da 'ask' viene rifiutata subito
    const reply = f.requests.find((r) => r.path === "/api/session/ses_probe/permission/per_3/reply")!;
    expect(reply.body.decision).toBe("reject");
  });

  test("directProbe_unsupported_when_api_lacks_it", async () => {
    for (const status of [404, 405]) {
      const f = await fake({ run: SIMPLE, permissionStatus: status });
      await f.adapter.startTask({ agentId: "rt-capture", model: "anthropic/claude-haiku-5-5", prompt: "ciao" });
      expect(await f.adapter.directProbe("read", "README.md")).toBe("unsupported");
      await adapter!.dispose();
      adapter = undefined;
      await closeServer();
    }
  });

  test("directProbe_other_http_errors_throw", async () => {
    const f = await fake({ run: SIMPLE, permissionStatus: 500 });
    await f.adapter.startTask({ agentId: "rt-capture", model: "anthropic/claude-haiku-5-5", prompt: "ciao" });
    await expect(f.adapter.directProbe("read", "README.md")).rejects.toThrow(/500/);
  });

  test("collect_returns_final_cost_from_session_info", async () => {
    const { adapter: a, s, requests } = await runAll({ run: SIMPLE });
    const c = await a.collect(s);
    expect(c.finalCostUsd).toBe(0.000135);
    expect(c.inputTokens).toBe(1200);
    expect(c.outputTokens).toBe(30);
    expect(c.finalText).toBe("ok");
    expect(c.diff).toBeNull();
    expect(requests.some((r) => r.path.endsWith("/diff"))).toBe(false);
    // il ripiego su /api/event e' segnato in raw, seguito dagli eventi grezzi della sessione
    expect(c.raw[0]).toMatchObject({ adapter: "opencode", eventSource: "/api/event" });
    expect(c.raw.some((r) => (r as { type?: string }).type === "session.execution.succeeded")).toBe(true);
    expect(c.raw.some((r) => (r as { data?: { sessionID?: string } }).data?.sessionID !== undefined && (r as any).data.sessionID !== s.id)).toBe(false);
  });

  test("collect_final_text_is_latest_assistant_message", async () => {
    const { adapter: a, s } = await runAll({ run: TOOLRUN });
    expect((await a.collect(s)).finalText).toBe("trovati");
  });
});
