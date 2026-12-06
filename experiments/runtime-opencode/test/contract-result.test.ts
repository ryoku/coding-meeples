import { describe, expect, test } from 'vitest';
import { contractResultPath, summarizeContract } from '../src/contract-result.js';

describe('summarizeContract', () => {
  test('all_passed_is_passed', () => {
    expect(summarizeContract('2.4.2', [{ name: 'a', state: 'passed' }])).toEqual({ version: '2.4.2', passed: true, failures: [] });
  });

  test('skipped_is_never_passed_and_keeps_the_reason', () => {
    const r = summarizeContract('2.4.2', [
      { name: 'a', state: 'passed' },
      { name: 'haiku', state: 'skipped', note: 'ANTHROPIC_API_KEY assente' },
    ]);
    expect(r.passed).toBe(false);
    expect(r.failures).toEqual(['saltato: haiku (ANTHROPIC_API_KEY assente)']);
  });

  test('failed_pending_errors_and_empty_runs_fail', () => {
    expect(summarizeContract('2.5.0', []).failures).toEqual(['nessun test eseguito']);
    const r = summarizeContract('2.5.0', [
      { name: 'a', state: 'failed', errors: ['atteso 200, ricevuto 404', 'altro'] },
      { name: 'b', state: 'pending' },
    ], ['beforeAll: docker']);
    expect(r).toEqual({
      version: '2.5.0',
      passed: false,
      failures: ['errore: beforeAll: docker', 'fallito: a: atteso 200, ricevuto 404', 'non concluso: b'],
    });
  });

  test('path_is_results_id_contract_version', () => {
    expect(contractResultPath('/r', 'c1', '2.4.2')).toBe('/r/c1/contract-2.4.2.json');
  });
});
