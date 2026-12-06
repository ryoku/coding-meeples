import { afterEach, describe, expect, test } from "vitest";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetExceeded, openLedger, readLedgerEntries, type Ledger } from "../src/ledger.js";

const dirs: string[] = [];
const open: Ledger[] = [];

function tmpPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "ledger-"));
  dirs.push(dir);
  return join(dir, ".ledger.json");
}

function openTracked(path: string, total: number): Ledger {
  const l = openLedger(path, total);
  open.push(l);
  return l;
}

afterEach(() => {
  for (const l of open.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("ledger", () => {
  test("reserve_refuses_when_remaining_below_cap", () => {
    const l = openTracked(tmpPath(), 30);
    l.reserve("a", 29.5).settle(29.5);
    expect(() => l.reserve("b", 1)).toThrow(BudgetExceeded);
  });

  test("reserve_accepts_exact_remaining", () => {
    const l = openTracked(tmpPath(), 30);
    l.reserve("a", 29.9).settle(29.9);
    l.reserve("b", 0.1);
    expect(l.remainingUsd()).toBe(0);
  });

  test("open_reservation_counts_as_spent_cap", () => {
    const path = tmpPath();
    const l = openLedger(path, 30);
    l.reserve("a", 10); // non chiusa: crash simulato
    l.close();
    const again = openTracked(path, 30);
    expect(again.spentUsd()).toBe(10);
    expect(again.remainingUsd()).toBe(20);
  });

  test("settle_records_actual_cost_even_above_cap", () => {
    const l = openTracked(tmpPath(), 30);
    l.reserve("a", 1).settle(1.3);
    expect(l.spentUsd()).toBe(1.3);
    expect(l.entries()[0]?.costUsd).toBe(1.3);
  });

  test("settle_twice_throws", () => {
    const l = openTracked(tmpPath(), 30);
    const r = l.reserve("a", 1);
    r.settle(0.5);
    expect(() => r.settle(0.5)).toThrow();
    expect(l.spentUsd()).toBe(0.5);
  });

  test("duplicate_run_id_throws", () => {
    const l = openTracked(tmpPath(), 30);
    l.reserve("a", 1);
    expect(() => l.reserve("a", 1)).toThrow();
  });

  test("second_process_lock_throws", () => {
    const path = tmpPath();
    openTracked(path, 30);
    expect(() => openLedger(path, 30)).toThrow(/lock/i);
  });

  test("persists_across_reopen", () => {
    const path = tmpPath();
    const l = openLedger(path, 30);
    l.reserve("a", 2).settle(1.5);
    l.close();
    const again = openTracked(path, 30);
    expect(again.spentUsd()).toBe(1.5);
    expect(again.entries()).toEqual([
      { runId: "a", capUsd: 2, costUsd: 1.5, at: expect.any(String) },
    ]);
  });

  test("close_releases_lock_and_leaves_no_temp_files", () => {
    const path = tmpPath();
    const l = openLedger(path, 30);
    l.reserve("a", 1).settle(1);
    l.close();
    expect(readdirSync(join(path, "..")).sort()).toEqual([".ledger.json"]);
    expect(existsSync(join(path, "..", ".ledger.lock"))).toBe(false);
  });

  test("reserve_rejects_nan_and_negative_cap", () => {
    const l = openTracked(tmpPath(), 30);
    for (const bad of [NaN, -1, Infinity]) {
      expect(() => l.reserve("a", bad)).toThrow(/non valido/);
    }
    expect(l.entries()).toEqual([]);
  });

  test("settle_rejects_nan_and_negative_cost_and_keeps_reservation_open", () => {
    const l = openTracked(tmpPath(), 30);
    const r = l.reserve("a", 5);
    for (const bad of [NaN, -1, Infinity]) {
      expect(() => r.settle(bad)).toThrow(/non valido/);
    }
    expect(l.spentUsd()).toBe(5);
    expect(l.entries()[0]?.costUsd).toBeNull();
    r.settle(2);
    expect(l.spentUsd()).toBe(2);
  });

  test("openLedger_rejects_invalid_total", () => {
    for (const bad of [NaN, 0, -5, Infinity]) {
      expect(() => openLedger(tmpPath(), bad)).toThrow(/non valido/);
    }
  });

  // I5: una voce malformata non deve rendere NaN la spesa e disattivare BudgetExceeded
  test("load_rejects_malformed_entries_with_clear_message", () => {
    const bad: unknown[] = [
      { runId: "a", capUsd: "1", costUsd: null, at: "t" },
      { runId: "a", costUsd: 1, at: "t" },
      { runId: "a", capUsd: Number.NaN, costUsd: null, at: "t" },
      { runId: "a", capUsd: -1, costUsd: null, at: "t" },
      { runId: "a", capUsd: 1, costUsd: "0.5", at: "t" },
      { runId: "a", capUsd: 1, at: "t" },
      { runId: "a", capUsd: 1, costUsd: -0.1, at: "t" },
      { runId: 7, capUsd: 1, costUsd: null, at: "t" },
      null,
    ];
    for (const entry of bad) {
      const path = tmpPath();
      // NaN non sopravvive a JSON: si scrive a mano come numero non finito
      writeFileSync(path, JSON.stringify([{ runId: "ok", capUsd: 1, costUsd: 1, at: "t" }, entry]).replace("null,\"costUsd\":null", "1e999,\"costUsd\":null"));
      expect(() => openLedger(path, 30), JSON.stringify(entry)).toThrow(/registro.*voce 1/i);
      expect(existsSync(path.replace(/\.json$/, ".lock")), "lock rilasciato").toBe(false);
      expect(() => readLedgerEntries(path)).toThrow(/voce 1/);
    }
  });

  test("readLedgerEntries_reads_valid_entries_without_lock", () => {
    const path = tmpPath();
    const l = openTracked(path, 30);
    l.reserve("a", 2).settle(1.5);
    l.reserve("b", 1);
    expect(readLedgerEntries(path).map((e) => e.runId)).toEqual(["a", "b"]);
    expect(readLedgerEntries(join(path, "..", "assente.json"))).toEqual([]);
  });
});

