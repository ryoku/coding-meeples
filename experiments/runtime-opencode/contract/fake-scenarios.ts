// Scenari del finto provider Anthropic (contract/fake-provider.cjs), condivisi da
// scripts/capture-fake.ts (cattura delle fixture `fake-*`) e dai test di contratto.
// Nessun modello e nessuna chiave: le risposte sono scritte qui; i numeri di
// `usage` servono solo a far calcolare a OpenCode un costo non nullo.
import { BASE_PERMISSIONS, buildConfig } from "../src/opencode-config.js";

/** File del workspace la cui lettura chiede il permesso (unica regola `ask`, solo per questi scenari). */
export const ASK_FILE = "ask-me.txt";
export const FAKE_SYSTEM_MARKER = "MARKER_CAPTURE_SYSTEM";

const usage = (input_tokens: number, output_tokens: number) => ({ input_tokens, output_tokens });

/** Risposte del finto provider per marcatore contenuto nel prompt (vedi fake-provider.cjs). */
export const SCRIPT = {
  FAKE_SIMPLE: [{ text: "ok", usage: usage(1200, 30) }],
  FAKE_TOOLRUN: [
    { tool: { name: "glob", input: { pattern: "*.md" } }, usage: usage(1500, 40) },
    { text: "trovati", usage: usage(1700, 20) },
  ],
  FAKE_PERMISSION: [
    { tool: { name: "read", input: { path: `/workspace/${ASK_FILE}` } }, usage: usage(1300, 25) },
    { text: "lettura rifiutata", usage: usage(1400, 15) },
  ],
  FAKE_INTERRUPT: [{ text: "parola ", chunks: 120, delayMs: 250, usage: usage(1100, 300) }],
};

/** Configurazione del runner + provider finto + una regola `ask` per il permesso chiesto da uno strumento. */
export function fakeScenarioConfig(baseURL: string, agentId: string): Record<string, unknown> {
  const config = buildConfig({ id: agentId, model: "anthropic/claude-haiku-5-5", system: FAKE_SYSTEM_MARKER, steps: 4 }) as {
    agents: Record<string, { permissions: unknown[] }>;
  };
  config.agents[agentId]!.permissions = [
    ...BASE_PERMISSIONS.map((r) => ({ ...r })),
    { action: "read", resource: `*${ASK_FILE}`, effect: "ask" },
  ];
  return { ...config, provider: { anthropic: { options: { baseURL } } } };
}
