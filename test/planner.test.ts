import assert from "node:assert/strict";
import { test } from "node:test";
import { cpmmImpact, maxSellForImpact, planExit } from "../src/planner.ts";

const market = { priceUsd: 2, liquidityUsd: 2_000_000, volumeUsd: { h1: 300_000, h24: 4_800_000 } };

test("maxSellForImpact is the inverse of cpmmImpact", () => {
  for (const depth of [10_000, 1_000_000]) {
    for (const m of [0.005, 0.01, 0.03]) {
      assert.ok(Math.abs(cpmmImpact(maxSellForImpact(m, depth), depth) - m) < 1e-12);
    }
  }
});

test("depth caps the tranche when volume is plentiful", () => {
  // Sell-side depth $1M; 1% impact => 0.01 * 1M / 0.99 = $10,101.
  const p = planExit(market, { positionTokens: 100_000, mode: "normal", intervalMin: 5, minTrancheUsd: 5 });
  assert.equal(p.positionUsd, 200_000);
  assert.ok(Math.abs(p.depthCapUsd - 10_101.0101) < 0.01);
  // Pace on min($300k last hour, $200k average hour) = $200k/h; 10% over 5 min = $1,666.67.
  assert.equal(p.paceVolumeH1Usd, 200_000);
  assert.ok(Math.abs(p.volumeCapUsd - 1_666.6667) < 0.01);
  assert.equal(p.binding, "volume");
  assert.equal(p.tranches, 120); // $200k / $1,666.67
  assert.ok(p.estImpactPerTranche < p.estImpactAllAtOnce);
});

test("depth binds when the pool is thin but busy", () => {
  const thin = { priceUsd: 1, liquidityUsd: 20_000, volumeUsd: { h1: 500_000, h24: 12_000_000 } };
  const p = planExit(thin, { positionTokens: 5_000, mode: "normal", intervalMin: 5, minTrancheUsd: 5 });
  assert.equal(p.binding, "depth");
  assert.ok(p.estImpactPerTranche <= 0.01 + 1e-12);
});

test("a small position goes in one sale", () => {
  const p = planExit(market, { positionTokens: 100, mode: "normal", intervalMin: 5, minTrancheUsd: 5 });
  assert.equal(p.binding, "position");
  assert.equal(p.tranches, 1);
  assert.equal(p.etaMin, 0);
});

test("urgent mode sells in bigger tranches than patient mode", () => {
  const input = { positionTokens: 100_000, intervalMin: 5, minTrancheUsd: 5 };
  const patient = planExit(market, { ...input, mode: "patient" });
  const urgent = planExit(market, { ...input, mode: "urgent" });
  assert.ok(urgent.trancheUsd > patient.trancheUsd);
  assert.ok(urgent.tranches < patient.tranches);
});

test("a market too thin for the limits is flagged, not silently oversized", () => {
  const dead = { priceUsd: 1, liquidityUsd: 400, volumeUsd: { h1: 10, h24: 240 } };
  const p = planExit(dead, { positionTokens: 1_000, mode: "normal", intervalMin: 5, minTrancheUsd: 5 });
  assert.equal(p.binding, "min_size");
  assert.equal(p.trancheUsd, 5);
  assert.equal(p.warnings.length >= 1, true);
});

test("a quiet last hour is not treated as no volume at all", () => {
  const quiet = { ...market, volumeUsd: { h1: 0, h24: 2_400_000 } };
  const p = planExit(quiet, { positionTokens: 100_000, mode: "normal", intervalMin: 5, minTrancheUsd: 5 });
  assert.equal(p.paceVolumeH1Usd, 50_000);
});

test("a listed coin is paced on its volume across all markets", () => {
  // Thin onchain volume, but $48M a day across exchanges: depth, not volume, should limit each sale.
  const listed = { priceUsd: 1, liquidityUsd: 1_000_000, volumeUsd: { h1: 10_000, h24: 400_000, allMarkets24h: 48_000_000 } };
  const p = planExit(listed, { positionTokens: 70_000, mode: "normal", intervalMin: 5, minTrancheUsd: 5 });
  assert.equal(p.paceVolumeH1Usd, 2_000_000);
  assert.equal(p.binding, "depth");
  assert.match(p.reasoning[1], /Across all markets/);
  // Without the all-markets figure the same position would be paced on onchain volume alone.
  const dexOnly = planExit({ ...listed, volumeUsd: { h1: 10_000, h24: 400_000 } }, { positionTokens: 70_000, mode: "normal", intervalMin: 5, minTrancheUsd: 5 });
  assert.equal(dexOnly.binding, "volume");
  assert.ok(dexOnly.tranches > p.tranches * 10);
});

test("rejects bad input", () => {
  assert.throws(() => planExit(market, { positionTokens: 0, mode: "normal", intervalMin: 5, minTrancheUsd: 5 }));
  assert.throws(() => planExit({ ...market, priceUsd: 0 }, { positionTokens: 1, mode: "normal", intervalMin: 5, minTrancheUsd: 5 }));
});
