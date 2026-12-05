import { describe, expect, test } from "vitest";
import { estimateCostUsd, ledgerCostUsd } from "../src/pricing.js";

const M = 1_000_000;

describe("estimateCostUsd", () => {
  test("estimateCostUsd_matches_table", () => {
    // haiku, prompt breve: 0,10 / 0,50 USD per milione
    expect(estimateCostUsd("anthropic/claude-haiku-5-5", { inputTokens: 100_000, outputTokens: M })).toBeCloseTo(
      0.01 + 0.5,
      12,
    );
    // sonnet: 2 / 10, lettura cache 0,10, scrittura cache 1,25 × 2 = 2,5
    expect(
      estimateCostUsd("anthropic/claude-sonnet-5-5", {
        inputTokens: M,
        outputTokens: M,
        cacheReadTokens: M,
        cacheWriteTokens: M,
      }),
    ).toBeCloseTo(2 + 10 + 0.1 + 2.5, 12);
    // opus: 4 / 20, lettura cache 0,20, scrittura cache 5
    expect(
      estimateCostUsd("anthropic/claude-opus-5-5", {
        inputTokens: M,
        outputTokens: M,
        cacheReadTokens: M,
        cacheWriteTokens: M,
      }),
    ).toBeCloseTo(4 + 20 + 0.2 + 5, 12);
    // haiku: lettura cache 0,1 × ingresso (ipotesi), scrittura 1,25 × ingresso
    expect(
      estimateCostUsd("anthropic/claude-haiku-5-5", { inputTokens: 0, outputTokens: 0, cacheReadTokens: 50_000, cacheWriteTokens: 50_000 }),
    ).toBeCloseTo((50_000 * 0.01 + 50_000 * 0.125) / M, 12);
    // valori catturati col finto provider: 1200 in, 30 out su haiku
    expect(estimateCostUsd("anthropic/claude-haiku-5-5", { inputTokens: 1200, outputTokens: 30 })).toBeCloseTo(0.000135, 12);
    expect(estimateCostUsd("anthropic/claude-haiku-5-5", { inputTokens: 0, outputTokens: 0 })).toBe(0);
  });

  test("estimateCostUsd_haiku_long_prompt_tier", () => {
    // esattamente 100K: ancora fascia breve
    expect(estimateCostUsd("anthropic/claude-haiku-5-5", { inputTokens: 100_000, outputTokens: 0 })).toBeCloseTo(0.01, 12);
    // oltre 100K (cache compresa nella dimensione del prompt): fascia lunga, 0,50 / 2,50
    expect(estimateCostUsd("anthropic/claude-haiku-5-5", { inputTokens: 150_000, outputTokens: 10_000 })).toBeCloseTo(
      0.075 + 0.025,
      12,
    );
    expect(
      estimateCostUsd("anthropic/claude-haiku-5-5", { inputTokens: 50_000, outputTokens: 0, cacheReadTokens: 60_000 }),
    ).toBeCloseTo(50_000 * 0.5 / M + 60_000 * 0.05 / M, 12);
  });

  test("estimateCostUsd_rejects_invalid_token_counts", () => {
    expect(() => estimateCostUsd("anthropic/claude-haiku-5-5", { inputTokens: -1, outputTokens: 0 })).toThrow();
    expect(() => estimateCostUsd("anthropic/claude-haiku-5-5", { inputTokens: Number.NaN, outputTokens: 0 })).toThrow();
  });
});

// M3: il test di contratto Haiku chiude la prenotazione con il massimo tra OpenCode e listino
describe("ledgerCostUsd", () => {
  test("ledgerCostUsd_is_max_of_runtime_cost_and_own_estimate", () => {
    const usage = { inputTokens: 100_000, outputTokens: 10_000 }; // haiku: 0,01 + 0,005
    expect(ledgerCostUsd("anthropic/claude-haiku-5-5", 0, usage)).toBeCloseTo(0.015, 12);
    expect(ledgerCostUsd("anthropic/claude-haiku-5-5", 0.02, usage)).toBeCloseTo(0.02, 12);
  });
});

