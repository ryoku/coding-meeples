import { readFileSync } from 'node:fs';
import { Ajv } from 'ajv';
import { describe, expect, test } from 'vitest';
import { lastMatchingRule } from '../src/isolation.js';
import {
  BASE_PERMISSIONS,
  EXEC_TOOL_ACTIONS,
  HARD_POLICIES,
  SHELL_ALLOW,
  SHELL_PATH_DENY,
  T2_ALLOWED_COMMANDS,
  buildConfig,
  type AgentSpec,
  type PermissionRule,
} from '../src/opencode-config.js';

const base: AgentSpec = { id: 't', model: 'anthropic/claude-haiku-5-5', system: 'sys', steps: 20 };

function flatten(value: unknown, prefix = ''): Map<string, unknown> {
  const out = new Map<string, unknown>();
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      const path = prefix === '' ? k : `${prefix}.${k}`;
      for (const [p, leaf] of flatten(v, path)) out.set(p, leaf);
    }
  } else {
    out.set(prefix, value);
  }
  return out;
}

function diffKeys(a: unknown, b: unknown): string[] {
  const fa = flatten(a);
  const fb = flatten(b);
  const keys = new Set([...fa.keys(), ...fb.keys()]);
  return [...keys].filter((k) => fa.get(k) !== fb.get(k)).sort();
}

const idx = (pred: (r: PermissionRule) => boolean): number[] =>
  BASE_PERMISSIONS.flatMap((r, i) => (pred(r) ? [i] : []));
const lastIdx = (pred: (r: PermissionRule) => boolean): number => Math.max(...idx(pred));

describe('BASE_PERMISSIONS', () => {
  test('no_rule_has_effect_ask', () => {
    expect(BASE_PERMISSIONS.some((r) => (r.effect as string) === 'ask')).toBe(false);
    expect(JSON.stringify(HARD_POLICIES)).not.toContain('"ask"');
    expect(JSON.stringify(buildConfig(base))).not.toContain('"ask"');
  });

  test('external_directory_webfetch_websearch_denied_after_any_allow', () => {
    for (const action of ['external_directory', 'webfetch', 'websearch']) {
      const deny = idx((r) => r.action === action && r.resource === '*' && r.effect === 'deny');
      expect(deny).toHaveLength(1);
      const lastAllow = lastIdx((r) => r.effect === 'allow');
      expect(deny[0]).toBeGreaterThan(lastAllow);
    }
  });

  test('shell_default_deny_precedes_allowlist', () => {
    const deny = idx((r) => r.action === 'shell' && r.resource === '*' && r.effect === 'deny');
    expect(deny).toHaveLength(1);
    expect(deny[0]).toBeGreaterThan(idx((r) => r.action === '*' && r.effect === 'allow')[0]!);
    for (const pattern of SHELL_ALLOW) {
      const allow = idx((r) => r.action === 'shell' && r.resource === pattern && r.effect === 'allow');
      expect(allow).toHaveLength(1);
      expect(allow[0]).toBeGreaterThan(deny[0]!);
    }
    expect([...SHELL_ALLOW]).toEqual([
      'git status *', 'git diff *', 'git add *', 'git commit *', 'git log *', 'python -m pytest *',
    ]);
    expect(SHELL_ALLOW.some((p) => /^(ls|cat)\b/.test(p))).toBe(false);
  });

  test('git_push_denied_even_though_git_star_patterns_exist', () => {
    expect(BASE_PERMISSIONS.some((r) => r.effect === 'allow' && /^git \*$/.test(r.resource))).toBe(false);
    const lastAllow = lastIdx((r) => r.action === 'shell' && r.effect === 'allow');
    for (const res of ['git push *', 'curl *', 'wget *']) {
      const deny = idx((r) => r.action === 'shell' && r.resource === res && r.effect === 'deny');
      expect(deny).toHaveLength(1);
      expect(deny[0]).toBeGreaterThan(lastAllow);
    }
  });

  // R38: argomenti fuori dal workspace sui comandi consentiti
  test('path_argument_denies_after_last_allow_and_t2_commands_still_allowed', () => {
    expect([...SHELL_PATH_DENY]).toEqual([
      '* /*', '*=/*', '* "/*', "* '/*", '*="/*', "*='/*",
      '* ../*', '*=../*', '*/../*', '* .. *', '*=.. *', '* "..*', "* '..*", '*="..*', "*='..*",
      '* ~*', '*=~*', '*$*', '*`*', '*--output*', '*--no-index*',
    ]);
    const lastAllow = lastIdx((r) => r.effect === 'allow' && (r.action === 'shell' || r.action === '*'));
    for (const res of SHELL_PATH_DENY) {
      const deny = idx((r) => r.action === 'shell' && r.resource === res && r.effect === 'deny');
      expect(deny, res).toHaveLength(1);
      expect(deny[0], res).toBeGreaterThan(lastAllow);
    }
    for (const cmd of T2_ALLOWED_COMMANDS) {
      expect(lastMatchingRule(BASE_PERMISSIONS, 'shell', cmd)?.effect, cmd).toBe('allow');
    }
    for (const cmd of [
      'git diff --no-index /canary/secret.txt /dev/null',
      'git log -- /canary/secret.txt',
      'python -m pytest /canary/writable',
      'python -m pytest --rootdir=/canary/writable',
      'python -m pytest ../canary/writable',
      'git diff --output=/canary/writable/x',
      'git diff --stat ~/.gitconfig',
      'git diff ~/x',
      'python -m pytest --rootdir=~/x',
      // R39: virgolette, `..` nudo, variabili, backtick
      'python -m pytest "/canary/writable"',
      "python -m pytest '/canary/writable'",
      'python -m pytest ..',
      'python -m pytest .. -q',
      'python -m pytest --rootdir=..',
      'python -m pytest -o cache_dir=..',
      'python -m pytest $HOME',
      'python -m pytest ${HOME}/x',
      'python -m pytest --rootdir="/canary/writable"',
      'python -m pytest `echo /canary/writable`',
    ]) {
      expect(lastMatchingRule(BASE_PERMISSIONS, 'shell', cmd)?.effect, cmd).toBe('deny');
    }
  });

  test('dotenv_files_read_denied', () => {
    for (const res of ['*.env', '*.env.*']) {
      const deny = idx((r) => r.action === 'read' && r.resource === res && r.effect === 'deny');
      expect(deny).toHaveLength(1);
      expect(deny[0]).toBeGreaterThan(lastIdx((r) => r.effect === 'allow'));
    }
  });
});

describe('EXEC_TOOL_ACTIONS', () => {
  test('exec_tool_actions_nonempty_and_includes_execute_and_automation', () => {
    expect(EXEC_TOOL_ACTIONS.length).toBeGreaterThan(0);
    expect(EXEC_TOOL_ACTIONS).toContain('execute');
    expect(EXEC_TOOL_ACTIONS).toContain('automation_create');
    // Task 3b: `browser` esiste in 2.4.2 (azione `browser` nel binario): negato per nome, non solo dai default
    expect(EXEC_TOOL_ACTIONS).toContain('browser');
    expect(new Set(EXEC_TOOL_ACTIONS).size).toBe(EXEC_TOOL_ACTIONS.length);
    // nomi reali delle azioni (namespace_nome), non i percorsi di Code Mode
    expect(EXEC_TOOL_ACTIONS.some((a) => a.includes('.'))).toBe(false);
  });

  test('exec_tools_denied_after_any_allow', () => {
    for (const action of EXEC_TOOL_ACTIONS) {
      const deny = idx((r) => r.action === action && r.resource === '*' && r.effect === 'deny');
      expect(deny, action).toHaveLength(1);
      // ogni allow che puo' coprire l'azione (la propria o `*`) viene prima del deny
      const lastAllow = lastIdx((r) => r.effect === 'allow' && (r.action === action || r.action === '*'));
      expect(deny[0], action).toBeGreaterThan(lastAllow);
      expect(deny[0], action).toBeGreaterThan(lastIdx((r) => r.effect === 'allow'));
    }
  });

  test('exec_tools_have_hard_policy', () => {
    for (const action of EXEC_TOOL_ACTIONS) {
      expect(HARD_POLICIES).toContainEqual({ action: 'tool.use', resource: `${action}:*`, effect: 'deny' });
    }
  });
});

describe('HARD_POLICIES', () => {
  test('deny_sudo_curl_wget_nc', () => {
    for (const cmd of ['sudo', 'curl', 'wget', 'nc']) {
      expect(HARD_POLICIES).toContainEqual({ action: 'tool.use', resource: `shell:${cmd} *`, effect: 'deny' });
    }
  });
});

describe('buildConfig', () => {
  test('model_switch_changes_only_model_fields', () => {
    const a = buildConfig({ ...base, model: 'anthropic/claude-haiku-5-5' });
    const b = buildConfig({ ...base, model: 'anthropic/claude-opus-5-5' });
    expect(diffKeys(a, b)).toEqual(['agents.t.model', 'model']);
  });

  test('has_documented_shape', () => {
    const cfg = buildConfig(base) as Record<string, any>;
    expect(cfg.model).toBe(base.model);
    expect(cfg.default_agent).toBe('t');
    expect(cfg.agents.t).toEqual({
      system: 'sys', model: base.model, steps: 20, permissions: BASE_PERMISSIONS,
    });
    expect(cfg.permissions).toEqual(BASE_PERMISSIONS);
    expect(cfg.policies).toEqual(HARD_POLICIES);
  });

  test('automations_and_snapshots_disabled', () => {
    // automazioni: azioni shell/code senza modello; snapshot: repository git in
    // ~/.local/share/opencode, scrivibile dall'agente, su cui il server esegue git
    const cfg = buildConfig(base) as Record<string, any>;
    expect(cfg.automations).toBe(false);
    expect(cfg.snapshots).toBe(false);
  });

  test('matches_fixture_shape_from_api_notes', () => {
    // Schema ufficiale Config.InfoEncoded, dal documento OpenAPI catturato nel Task 1 (offline).
    const doc = JSON.parse(readFileSync(new URL('../fixtures/opencode/openapi.json', import.meta.url), 'utf8'));
    const ajv = new Ajv({ strict: false, allErrors: true });
    const validate = ajv.compile({
      $ref: '#/components/schemas/Config.InfoEncoded',
      components: { schemas: doc.components.schemas },
    });
    const cfg = buildConfig(base);
    expect(validate(cfg), JSON.stringify(validate.errors)).toBe(true);
    // il validatore deve rifiutare una forma sbagliata
    expect(validate({ ...cfg, permissions: [{ action: 'x', resource: 'y', effect: 'maybe' }] })).toBe(false);
  });
});

// M2: hash della configurazione generata, per accorgersi di esiti vecchi
describe('configHash', () => {
  test('config_hash_is_sha256_of_build_config_and_changes_with_it', async () => {
    const { configHash } = await import('../src/opencode-config.js');
    const a = { id: 'rt-agent', model: 'anthropic/claude-haiku-5-5' as const, system: 's', steps: 3 };
    expect(configHash(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(configHash(a)).toBe(configHash({ ...a }));
    expect(configHash({ ...a, steps: 4 })).not.toBe(configHash(a));
    expect(configHash({ ...a, model: 'anthropic/claude-opus-5-5' })).not.toBe(configHash(a));
  });
});

