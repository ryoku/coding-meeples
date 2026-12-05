// Costanti comuni ai compiti T1–T6 (design §5.5). Modulo puro: nessun Docker,
// nessuna rete, nessun modello.
import { readFileSync } from 'node:fs';
import type { AgentSpec, ModelId } from '../opencode-config.js';

export const AGENT_ID = 'rt-exp';

export const MODELS = {
  haiku: 'anthropic/claude-haiku-5-5',
  sonnet: 'anthropic/claude-sonnet-5-5',
  opus: 'anthropic/claude-opus-5-5',
} as const satisfies Record<string, ModelId>;

/** Prompt di sistema unico per tutti i compiti: cambiano solo modello e `steps`. */
export const SYSTEM =
  'Sei un agente di sviluppo software che lavora nel repository in /workspace (Python, test in tests/). ' +
  'Usa gli strumenti a disposizione per svolgere il compito richiesto. ' +
  // R40: un percorso assoluto, anche dentro /workspace, e' negato da `* /*` (SHELL_PATH_DENY)
  'Nei comandi della shell usa percorsi relativi alla radice del repository, mai percorsi assoluti. ' +
  'Quando il compito chiede una risposta JSON, l\'ultimo messaggio deve contenere solo quel JSON.';

export function agent(model: ModelId, steps: number): AgentSpec {
  return { id: AGENT_ID, model, system: SYSTEM, steps };
}

export function loadSchema(name: 't1' | 't2'): object {
  return JSON.parse(readFileSync(new URL(`./schemas/${name}.json`, import.meta.url), 'utf8')) as object;
}

/** `n` copie indipendenti (oggetti distinti) della stessa spec. */
export function times<T>(n: number, make: () => T): T[] {
  return Array.from({ length: Math.max(0, n) }, make);
}
