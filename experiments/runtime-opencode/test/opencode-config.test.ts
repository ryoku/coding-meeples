import { readFileSync } from 'node:fs';
import { Ajv } from 'ajv';
import { describe, expect, test } from 'vitest';
import {
  BASE_PERMISSIONS,
  HARD_POLICIES,
  SHELL_ALLOW,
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

  test('dotenv_files_read_denied', () => {
    for (const res of ['*.env', '*.env.*']) {
      const deny = idx((r) => r.action === 'read' && r.resource === res && r.effect === 'deny');
      expect(deny).toHaveLength(1);
      expect(deny[0]).toBeGreaterThan(lastIdx((r) => r.effect === 'allow'));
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
