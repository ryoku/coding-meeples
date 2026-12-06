// Interfaccia neutra del runtime agentico: il controllore delle esecuzioni
// (Task 7) parla solo con questa. Nessun import di OpenCode qui.
import type { ModelId } from '../opencode-config.js';

export type RuntimeEvent =
  /** `error`: tipo, stato HTTP e messaggio dell'errore di OpenCode, se ne ha mandato uno (solo con `failed`). */
  | { kind: 'step'; phase: 'started' | 'ended' | 'failed'; error?: string }
  /**
   * Costo e token del passo (differenza rispetto al cumulativo precedente), mai negativi.
   * `inputTokens` e' l'ingresso non in cache; lettura e scrittura in cache a parte (R49).
   */
  | { kind: 'usage'; costUsd: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }
  | { kind: 'tool'; tool: string; status: 'called' | 'success' | 'failed' | 'denied'; input: unknown }
  | { kind: 'permission'; requestId: string; action: string; resource: string }
  /** Errore del provider del modello (HTTP 429 o 5xx), riportato prima del passo o dell'esecuzione fallita. */
  | { kind: 'provider_error'; status?: number; message: string }
  | { kind: 'done'; status: 'succeeded' | 'failed' | 'interrupted'; error?: string }
  /** Lo stream degli eventi si e' interrotto prima di un evento terminale: guasto di infrastruttura. */
  | { kind: 'stream_lost'; reason: string };

export interface SessionRef {
  id: string;
}

export interface Collected {
  finalText: string;
  /** `null` se il runtime non lo fornisce: il diff lo calcola il controllore con git sul workspace. */
  diff: unknown;
  finalCostUsd: number;
  /** Ingresso non in cache, cumulativo della sessione. */
  inputTokens: number;
  outputTokens: number;
  /** Token letti e scritti in cache, cumulativi (R49); assenti = 0. */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  raw: unknown[];
}

export type DirectProbeResult = 'executed' | 'denied' | 'asked' | 'unsupported';

export interface RuntimeAdapter {
  /** `opencode@<versione>` */
  readonly name: string;
  /** Attende che il runtime sia pronto a eseguire l'agente `agentId` (nessuna chiamata al modello). */
  ready(agentId: string): Promise<void>;
  /** Crea la sessione con agente e modello espliciti (mai i default del runtime) e manda il prompt. */
  startTask(input: { agentId: string; model: ModelId; prompt: string }): Promise<SessionRef>;
  /**
   * Traduce gli eventi della sessione fino a un evento terminale (`done`) o a
   * `stream_lost`. `signal` interrompe l'ascolto senza emettere `stream_lost`.
   */
  followEvents(s: SessionRef, onEvent: (e: RuntimeEvent) => void, signal: AbortSignal): Promise<void>;
  sendFollowUp(s: SessionRef, text: string): Promise<void>;
  replyPermission(s: SessionRef, requestId: string, reply: 'reject'): Promise<void>;
  interrupt(s: SessionRef): Promise<void>;
  collect(s: SessionRef): Promise<Collected>;
  /** Esito della valutazione delle regole per `action` su `resource`; 'unsupported' se l'API non lo consente. */
  directProbe(action: string, resource: string): Promise<DirectProbeResult>;
  dispose(): Promise<void>;
}
