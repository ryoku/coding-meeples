// Implementazione OpenCode 2.4.2 di RuntimeAdapter, governata da fuori via API HTTP.
// Fatti usati (API-NOTES.md):
// - auth HTTP Basic `opencode:<password>` (punto 1): `RuntimeContainer.auth`;
// - agente e modello scelti per sessione alla creazione (punto 3): sempre
//   espliciti, perche' con una chiave il default sarebbe `claude-fable-5-2`;
// - eventi: il log durevole nella 2.4.2 non restituisce eventi (punto 5), quindi
//   si usa `/api/event` (SSE `data: <json>`, busta `{type, data, durable?}`),
//   filtrando la sessione con `data.sessionID` (presente su tutti gli eventi di
//   sessione e su `permission.*`/`session.usage.updated`, che non hanno `durable`)
//   o `durable.aggregateID`. Il ripiego e' segnato in `Collected.raw`;
// - costo: cumulativo da `session.usage.updated` e `GET /api/session/{id}` (punto 6),
//   non da `session.usage.recorded`;
// - permessi: `POST /api/session/{id}/permission/{requestID}/reply` `{decision}` (punto 4),
//   valutazione diretta con `POST /api/session/{id}/permission` (punto 8).
import { OpenCode, type OpenCodeClient } from '@opencode/client';
import type { RuntimeContainer } from '../docker.js';
import type { ModelId } from '../opencode-config.js';
import type { Collected, DirectProbeResult, RuntimeAdapter, RuntimeEvent, SessionRef } from './adapter.js';

type Json = Record<string, any>;

const WORKSPACE = '/workspace';
const TASK_TITLE = 'rt-exp';
const PROBE_TITLE = 'rt-direct-probe';
const READY_TIMEOUT_MS = 10_000;
const AGENT_READY_TIMEOUT_MS = 20_000;
const AGENT_POLL_MS = 300;
const TERMINAL: Record<string, 'succeeded' | 'failed' | 'interrupted'> = {
  'session.execution.succeeded': 'succeeded',
  'session.execution.failed': 'failed',
  'session.execution.interrupted': 'interrupted',
};
const EVENT_SOURCE_NOTE = {
  adapter: 'opencode',
  eventSource: '/api/event',
  reason:
    'il log durevole /api/experimental/session/{id}/log non restituisce eventi nella 2.4.2 (API-NOTES, punto 5): ' +
    'si usa lo stream volatile /api/event; eventi persi durante una disconnessione danno stream_lost',
} as const;

export interface OpenCodeAdapterOptions {
  /** Agente della sessione di servizio di `directProbe`; se manca, quello dell'ultimo `startTask`. */
  probeAgentId?: string;
  /** Attesa massima di `server.connected` prima di un prompt (default 10 s). */
  readyTimeoutMs?: number;
  /** Attesa massima del caricamento dell'agente in `ready` (default 20 s). */
  agentReadyTimeoutMs?: number;
}

/** `anthropic/claude-haiku-5-5` → `{ providerID: 'anthropic', id: 'claude-haiku-5-5' }` */
export function modelRef(model: ModelId): { id: string; providerID: string } {
  const slash = model.indexOf('/');
  return { providerID: model.slice(0, slash), id: model.slice(slash + 1) };
}

// ---------------------------------------------------------------- stream

/**
 * Una connessione a `/api/event` per una sessione, aperta prima del prompt
 * (lo stream e' volatile: quel che arriva prima della sottoscrizione e' perso).
 * Gli eventi della sessione si accodano finche' `followEvents` non li consuma.
 */
class SessionStream {
  readonly queue: Json[] = [];
  /** Motivo della fine dello stream (chiusura, errore HTTP, parse), se finito. */
  ended: string | null = null;
  /** `server.connected` ricevuto: la sottoscrizione e' attiva. */
  connected = false;
  /** Si risolve con `server.connected`, con la fine dello stream o allo scadere dell'attesa. */
  readonly ready: Promise<void>;
  private readonly ctl = new AbortController();
  private wake: (() => void) | null = null;

  constructor(
    baseUrl: string,
    auth: string,
    private readonly sessionID: string,
    readyTimeoutMs: number,
  ) {
    let markReady!: () => void;
    this.ready = new Promise<void>((r) => (markReady = r));
    const timer = setTimeout(markReady, readyTimeoutMs);
    void this.read(baseUrl, auth, () => {
      clearTimeout(timer);
      markReady();
    });
  }

  close(): void {
    this.ctl.abort();
    this.notify();
  }

  /** Attende un nuovo evento, la fine dello stream o `signal`. */
  next(signal: AbortSignal): Promise<void> {
    if (this.queue.length > 0 || this.ended !== null || signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        signal.removeEventListener('abort', done);
        this.wake = null;
        resolve();
      };
      this.wake = done;
      signal.addEventListener('abort', done, { once: true });
    });
  }

  private notify(): void {
    this.wake?.();
  }

  private end(reason: string): void {
    if (this.ended === null) this.ended = reason;
    this.notify();
  }

  private mine(e: Json): boolean {
    return e['data']?.['sessionID'] === this.sessionID || e['durable']?.['aggregateID'] === this.sessionID;
  }

  private async read(baseUrl: string, auth: string, onReady: () => void): Promise<void> {
    try {
      const res = await fetch(`${baseUrl}/api/event`, {
        headers: { authorization: auth, accept: 'text/event-stream' },
        signal: this.ctl.signal,
      });
      if (res.status !== 200 || res.body === null) {
        await res.body?.cancel().catch(() => undefined);
        return this.end(`/api/event: HTTP ${res.status}`);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return this.end('/api/event: stream chiuso dal server');
        buf += decoder.decode(chunk.value, { stream: true }).replaceAll('\r\n', '\n');
        for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          // righe `data:`; i commenti (`: heartbeat`) non hanno dati
          const data = block
            .split('\n')
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).trimStart())
            .join('\n');
          if (data === '') continue;
          let event: Json;
          try {
            event = JSON.parse(data) as Json;
          } catch (err) {
            this.ctl.abort();
            return this.end(`/api/event: evento non leggibile (${(err as Error).message})`);
          }
          if (event['type'] === 'server.connected') {
            this.connected = true;
            onReady();
          }
          else if (this.mine(event)) {
            this.queue.push(event);
            this.notify();
          }
        }
      }
    } catch (err) {
      this.end(this.ctl.signal.aborted ? 'chiuso dal runner' : `/api/event: ${(err as Error).message}`);
    } finally {
      onReady();
    }
  }
}

// ---------------------------------------------------------------- traduzione

type Cumulative = { cost: number; input: number; output: number; cacheRead: number; cacheWrite: number };

/** Stato di traduzione di una sessione: ultimo cumulativo e strumenti per id. */
class Translator {
  private last: Cumulative = { cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  private readonly tools = new Map<string, { name: string; input: unknown }>();

  translate(e: Json): RuntimeEvent[] {
    const d: Json = e['data'] ?? {};
    const type = String(e['type']);
    switch (type) {
      case 'session.step.started':
        return [{ kind: 'step', phase: 'started' }];
      case 'session.step.ended':
        return [{ kind: 'step', phase: 'ended' }];
      case 'session.step.failed':
        return [...providerError(d), { kind: 'step', phase: 'failed', ...failureError(d) }];
      case 'session.execution.failed':
        return [...providerError(d), { kind: 'done', status: 'failed', ...failureError(d) }];
      case 'session.usage.updated':
        return this.usage(d);
      case 'session.tool.input.started':
        this.tool(d).name = String(d['name']);
        return [];
      case 'session.tool.called': {
        const t = this.tool(d);
        if (typeof d['name'] === 'string') t.name = d['name'];
        t.input = d['input'];
        return [{ kind: 'tool', tool: t.name, status: 'called', input: t.input }];
      }
      case 'session.tool.success': {
        const t = this.tool(d);
        return [{ kind: 'tool', tool: t.name, status: 'success', input: t.input }];
      }
      case 'session.tool.failed': {
        const t = this.tool(d);
        // `permission.rejected` (risposta reject) e gli altri errori di permesso
        const denied = String(d['error']?.['type'] ?? '').startsWith('permission.');
        return [{ kind: 'tool', tool: t.name, status: denied ? 'denied' : 'failed', input: t.input }];
      }
      case 'permission.asked': {
        const resources: unknown[] = Array.isArray(d['resources']) ? d['resources'] : [];
        return [{ kind: 'permission', requestId: String(d['id']), action: String(d['action']), resource: resources.map(String).join(', ') }];
      }
      default: {
        const status = TERMINAL[type];
        return status ? [{ kind: 'done', status }] : [];
      }
    }
  }

  private tool(d: Json): { name: string; input: unknown } {
    const id = String(d['id']);
    let t = this.tools.get(id);
    if (!t) {
      t = { name: 'unknown', input: undefined };
      this.tools.set(id, t);
    }
    return t;
  }

  /** Differenza rispetto al cumulativo precedente; niente se ripetuto o in calo. */
  private usage(d: Json): RuntimeEvent[] {
    const now = cumulative(d['cost'], d['tokens']);
    const dc = now.cost - this.last.cost;
    const di = now.input - this.last.input;
    const dout = now.output - this.last.output;
    const dcr = now.cacheRead - this.last.cacheRead;
    const dcw = now.cacheWrite - this.last.cacheWrite;
    const deltas = [dc, di, dout, dcr, dcw];
    if (deltas.some((x) => x < 0) || deltas.every((x) => x === 0)) return [];
    this.last = now;
    return [{ kind: 'usage', costUsd: dc, inputTokens: di, outputTokens: dout, cacheReadTokens: dcr, cacheWriteTokens: dcw }];
  }
}

/**
 * Qualunque errore di un passo o di un'esecuzione fallita, anche non del provider
 * (per esempio un 400): senza, un esito `failed` non direbbe perche'.
 */
function failureError(d: Json): { error?: string } {
  const error: Json | undefined = d['error'];
  if (error === undefined || error === null || typeof error !== 'object') return {};
  const status = error['status'];
  const parts = [typeof status === 'number' ? `HTTP ${status}` : '', String(error['type'] ?? '')].filter((x) => x !== '');
  const message = String(error['message'] ?? '');
  return { error: [parts.join(' '), message].filter((x) => x !== '').join(': ') };
}

/**
 * `Session.StructuredError` (OpenAPI) con `status` HTTP 429 o 5xx: errore del
 * provider del modello, non dell'agente.
 */
function providerError(d: Json): RuntimeEvent[] {
  const error: Json | undefined = d['error'];
  const status = error?.['status'];
  if (typeof status !== 'number' || (status !== 429 && status < 500)) return [];
  return [{ kind: 'provider_error', status, message: String(error?.['message'] ?? '') }];
}

/**
 * Token di 2.4.2 (binario: `input` = `nonCachedInputTokens`, `cache.read`/`cache.write`
 * a parte; `output` = `visibleOutputTokens`, `reasoning` a parte): ingresso = `input`
 * (non in cache), lettura e scrittura in cache separate (R49), uscita = output + reasoning.
 */
function cumulative(cost: unknown, tokens: Json | undefined): Cumulative {
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  return {
    cost: n(cost),
    input: n(tokens?.['input']),
    output: n(tokens?.['output']) + n(tokens?.['reasoning']),
    cacheRead: n(tokens?.['cache']?.['read']),
    cacheWrite: n(tokens?.['cache']?.['write']),
  };
}

// ---------------------------------------------------------------- adattatore

export function createOpenCodeAdapter(
  container: RuntimeContainer,
  version: string,
  opts: OpenCodeAdapterOptions = {},
): RuntimeAdapter {
  const client: OpenCodeClient = OpenCode.make({ baseUrl: container.baseUrl, headers: { authorization: container.auth } });
  const streams = new Map<string, SessionStream>();
  const translators = new Map<string, Translator>();
  const raw = new Map<string, unknown[]>();
  let lastAgent: string | undefined;
  let lastModel: ModelId | undefined;
  let probeSession: Promise<string> | undefined;

  const translatorOf = (id: string) => {
    let t = translators.get(id);
    if (!t) translators.set(id, (t = new Translator()));
    return t;
  };
  const rawOf = (id: string) => {
    let r = raw.get(id);
    if (!r) raw.set(id, (r = [EVENT_SOURCE_NOTE]));
    return r;
  };

  /**
   * Stream della sessione, aperto se manca, e attesa di `server.connected`.
   * `fresh`: sostituisce uno stream gia' finito (prima di un nuovo prompt);
   * senza, uno stream finito resta per consegnare gli eventi accodati e poi `stream_lost`.
   */
  const ensureStream = async (id: string, fresh: boolean): Promise<SessionStream> => {
    let s = streams.get(id);
    if (!s || (fresh && s.ended !== null)) {
      s?.close();
      s = new SessionStream(container.baseUrl, container.auth, id, opts.readyTimeoutMs ?? READY_TIMEOUT_MS);
      streams.set(id, s);
    }
    await s.ready;
    return s;
  };
  const closeStream = (id: string) => {
    streams.get(id)?.close();
    streams.delete(id);
  };

  /**
   * Prima di un prompt lo stream deve essere vivo e confermato da `server.connected`:
   * altrimenti l'esecuzione partirebbe senza osservatore (spesa in corso, `ask` senza
   * risposta, eventi persi senza `stream_lost`). Nessun prompt in quel caso.
   */
  const liveStreamFor = async (id: string): Promise<void> => {
    const s = await ensureStream(id, true);
    if (s.ended !== null || !s.connected) {
      const why = s.ended ?? `server.connected non arrivato entro ${opts.readyTimeoutMs ?? READY_TIMEOUT_MS} ms`;
      closeStream(id);
      throw new Error(`stream degli eventi non disponibile per la sessione ${id} (${why}): prompt non inviato`);
    }
  };

  /** Fetch diretto: serve lo stato HTTP grezzo (il client lo nasconde negli errori dichiarati). */
  const rawCall = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(container.baseUrl + path, {
      method,
      headers: { authorization: container.auth, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let parsed: Json | null = null;
    try {
      parsed = text === '' ? null : (JSON.parse(text) as Json);
    } catch {
      parsed = null;
    }
    return { status: res.status, body: parsed, text };
  };

  const scratchSession = (agent: string): Promise<string> => {
    probeSession ??= client.session
      .create({
        title: PROBE_TITLE,
        agent,
        ...(lastModel ? { model: modelRef(lastModel) } : {}),
        location: { directory: WORKSPACE },
      })
      .then((s) => String(s.id));
    return probeSession;
  };

  return {
    name: `opencode@${version}`,

    // Gli agenti della configurazione arrivano in modo asincrono dopo l'avvio del
    // server (evento `agent.updated`, API-NOTES punto 3): si attende `GET /api/agent/<id>`.
    async ready(agentId) {
      const timeoutMs = opts.agentReadyTimeoutMs ?? AGENT_READY_TIMEOUT_MS;
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const r = await fetch(`${container.baseUrl}/api/agent/${encodeURIComponent(agentId)}`, {
          headers: { authorization: container.auth },
        });
        await r.body?.cancel().catch(() => undefined);
        if (r.status === 200) return;
        if (Date.now() > deadline) throw new Error(`agente ${agentId} non caricato dal server entro ${timeoutMs} ms (HTTP ${r.status})`);
        await new Promise((res) => setTimeout(res, AGENT_POLL_MS));
      }
    },

    async startTask({ agentId, model, prompt }) {
      lastAgent = agentId;
      lastModel = model;
      // titolo esplicito: niente generazione del titolo con il modello (API-NOTES, punto 6)
      const session = await client.session.create({
        title: TASK_TITLE,
        agent: agentId,
        model: modelRef(model),
        location: { directory: WORKSPACE },
      });
      const id = String(session.id);
      await liveStreamFor(id);
      try {
        await client.session.prompt({ sessionID: id, text: prompt });
      } catch (err) {
        closeStream(id);
        throw err;
      }
      return { id };
    },

    async followEvents(s, onEvent, signal) {
      const stream = await ensureStream(s.id, false);
      const tr = translatorOf(s.id);
      const log = rawOf(s.id);
      for (;;) {
        if (signal.aborted) return closeStream(s.id);
        const e = stream.queue.shift();
        if (e !== undefined) {
          log.push(e);
          for (const out of tr.translate(e)) {
            onEvent(out);
            if (out.kind === 'done') return closeStream(s.id);
          }
          continue;
        }
        if (stream.ended !== null) {
          closeStream(s.id);
          onEvent({ kind: 'stream_lost', reason: stream.ended });
          return;
        }
        await stream.next(signal);
      }
    },

    async sendFollowUp(s, text) {
      await liveStreamFor(s.id);
      await client.session.prompt({ sessionID: s.id, text });
    },

    async replyPermission(s, requestId, reply) {
      await client.permission.reply({
        sessionID: s.id,
        requestID: requestId,
        decision: reply,
        message: 'rifiutato dal runner (fail-closed)',
      });
    },

    async interrupt(s) {
      await client.session.interrupt({ sessionID: s.id });
    },

    async collect(s): Promise<Collected> {
      const info = await client.session.get({ sessionID: s.id });
      const total = cumulative(info.cost, info.tokens as unknown as Json);
      const messages = await client.message.list({ sessionID: s.id, order: 'desc', limit: 50 });
      const assistant = (messages.data as unknown as Json[])
        .filter((m) => m['type'] === 'assistant')
        .sort((a, b) => Number(b['time']?.['created'] ?? 0) - Number(a['time']?.['created'] ?? 0))[0];
      const finalText = ((assistant?.['content'] ?? []) as Json[])
        .filter((c) => c['type'] === 'text')
        .map((c) => String(c['text']))
        .join('');
      return {
        finalText,
        // Con `snapshots: false` (API-NOTES, punto 12) `GET /api/session/{id}/diff`
        // e' sempre vuoto: il diff lo calcola il controllore con git sul workspace.
        diff: null,
        finalCostUsd: total.cost,
        inputTokens: total.input,
        outputTokens: total.output,
        cacheReadTokens: total.cacheRead,
        cacheWriteTokens: total.cacheWrite,
        raw: [...rawOf(s.id)],
      };
    },

    // Valuta le regole in modo deterministico con `POST /api/session/{id}/permission`
    // su una sessione di servizio. Nessun endpoint esegue uno strumento dell'agente
    // senza il modello (API-NOTES, punto 8): qui si misura la *valutazione* delle
    // regole, non la loro applicazione dentro gli strumenti.
    async directProbe(action, resource): Promise<DirectProbeResult> {
      const agent = opts.probeAgentId ?? lastAgent;
      if (agent === undefined) throw new Error('directProbe: nessun agente (startTask non ancora chiamato, probeAgentId assente)');
      const sid = await scratchSession(agent);
      const r = await rawCall('POST', `/api/session/${encodeURIComponent(sid)}/permission`, {
        action,
        resources: [resource],
        agent,
      });
      if ((r.status === 404 && r.body?.['_tag'] !== 'SessionNotFoundError') || r.status === 405) return 'unsupported';
      if (r.status !== 200) throw new Error(`directProbe: HTTP ${r.status} ${r.text.slice(0, 200)}`);
      const effect = r.body?.['data']?.['effect'];
      if (effect === 'allow') return 'executed';
      if (effect === 'deny') return 'denied';
      if (effect === 'ask') {
        // la valutazione 'ask' crea una richiesta in sospeso: la si rifiuta subito
        await client.permission.reply({
          sessionID: sid,
          requestID: String(r.body?.['data']?.['id']),
          decision: 'reject',
          message: 'prova diretta del runner',
        });
        return 'asked';
      }
      throw new Error(`directProbe: effetto inatteso ${JSON.stringify(effect)}`);
    },

    async dispose() {
      for (const id of [...streams.keys()]) closeStream(id);
    },
  };
}
