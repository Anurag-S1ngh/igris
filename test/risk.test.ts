import assert from "node:assert/strict";
import { test } from "node:test";
import type { MarketSnapshot } from "../src/market.ts";
import { assessRisk } from "../src/risk.ts";

function snap(over: Partial<MarketSnapshot> = {}): MarketSnapshot {
  return {
    at: "2026-12-11T00:00:00.000Z",
    token: { address: "X", name: "Test", symbol: "TST", decimals: 6, coingeckoCoinId: null },
    priceUsd: 1,
    liquidityUsd: 1_000_000,
    volumeUsd: { h1: 50_000, h24: 1_200_000 },
    txH1: { buys: 100, sells: 100, buyers: 60, sellers: 60 },
    priceChangePct: { h1: 0 },
    topPools: [],
    citations: [],
    ...over,
  };
}

test("a steady market is ok", () => {
  assert.equal(assessRisk(snap(), snap()).level, "ok");
});

test("liquidity pulled by a third is danger", () => {
  const r = assessRisk(snap(), snap({ liquidityUsd: 650_000 }));
  assert.equal(r.level, "danger");
  assert.equal(r.signals[0].id, "liquidity_pulled");
});

test("a 20% liquidity drop alone is only a warning", () => {
  assert.equal(assessRisk(snap(), snap({ liquidityUsd: 800_000 })).level, "watch");
});

test("a price crash over the last hour is danger even if the exit just started", () => {
  const r = assessRisk(snap(), snap({ priceChangePct: { h1: -30 } }));
  assert.equal(r.level, "danger");
  assert.equal(r.signals[0].id, "price_crash");
});

test("two warnings together are danger", () => {
  const r = assessRisk(snap(), snap({ priceUsd: 0.88, txH1: { buys: 20, sells: 200, buyers: 10, sellers: 150 } }));
  assert.deepEqual(r.signals.map((s) => s.id).sort(), ["price_crash", "sell_pressure"]);
  assert.equal(r.level, "danger");
});

test("seller ratio is ignored on a handful of trades", () => {
  const r = assessRisk(snap(), snap({ txH1: { buys: 1, sells: 9, buyers: 1, sellers: 9 } }));
  assert.equal(r.level, "ok");
});
