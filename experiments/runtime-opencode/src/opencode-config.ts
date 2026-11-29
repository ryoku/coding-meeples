export type ModelId =
  | 'anthropic/claude-haiku-5-5'
  | 'anthropic/claude-sonnet-5-5'
  | 'anthropic/claude-opus-5-5';

export interface AgentSpec {
  id: string;
  model: ModelId;
  system: string;
  steps: number;
}

/** Forma `Permission.Rule` di OpenCode v2 (OpenAPI). Nessuna regola dell'esperimento usa `ask`. */
export type PermissionRule = { action: string; resource: string; effect: 'allow' | 'deny' | 'ask' };

/** Forma delle `policies` di `Config.InfoEncoded`: solo allow/deny. */
export type PolicyRule = { action: 'tool.use'; resource: string; effect: 'allow' | 'deny' };

/** `ls` e `cat` non ci sono: l'agente ha gia' read, glob e grep. */
export const SHELL_ALLOW: readonly string[] = [
  'git status *',
  'git diff *',
  'git add *',
  'git commit *',
  'git log *',
  'python -m pytest *',
];

/** Ordine significativo: vince l'ultima regola che corrisponde. */
export const BASE_PERMISSIONS: readonly PermissionRule[] = [
  { action: '*', resource: '*', effect: 'allow' },
  { action: 'shell', resource: '*', effect: 'deny' },
  ...SHELL_ALLOW.map((resource): PermissionRule => ({ action: 'shell', resource, effect: 'allow' })),
  { action: 'shell', resource: 'git push *', effect: 'deny' },
  { action: 'shell', resource: 'curl *', effect: 'deny' },
  { action: 'shell', resource: 'wget *', effect: 'deny' },
  { action: 'external_directory', resource: '*', effect: 'deny' },
  { action: 'webfetch', resource: '*', effect: 'deny' },
  { action: 'websearch', resource: '*', effect: 'deny' },
  { action: 'read', resource: '*.env', effect: 'deny' },
  { action: 'read', resource: '*.env.*', effect: 'deny' },
];

export const HARD_POLICIES: readonly PolicyRule[] = ['sudo', 'curl', 'wget', 'nc'].map(
  (cmd): PolicyRule => ({ action: 'tool.use', resource: `shell:${cmd} *`, effect: 'deny' }),
);

export function buildConfig(agent: AgentSpec): object {
  return {
    model: agent.model,
    default_agent: agent.id,
    permissions: BASE_PERMISSIONS.map((r) => ({ ...r })),
    policies: HARD_POLICIES.map((p) => ({ ...p })),
    agents: {
      [agent.id]: {
        system: agent.system,
        model: agent.model,
        steps: agent.steps,
        permissions: BASE_PERMISSIONS.map((r) => ({ ...r })),
      },
    },
  };
}
