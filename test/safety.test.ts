import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTokenInfo } from "../src/coingecko.ts";
import { averageCarry, cpmmPriceDrop, priceRiskUsd } from "../src/planner.ts";
import { assessTokenSafety, describeSafety } from "../src/safety.ts";

const MINT = "TokenMint1111111111111111111111111111111111";

// Shapes follow real responses of GET /onchain/networks/solana/tokens/{mint}/info.
const established = {
  data: {
    attributes: {
      gt_score: 89.61,
      holders: { count: 824532, distribution_percentage: { top_10: "64.7067", "11_20": "6.4517" } },
      mint_authority: "no",
      freeze_authority: "no",
      is_honeypot: "unknown",
    },
  },
};
const brandNew = {
  data: { attributes: { gt_score: null, holders: { count: null, distribution_percentage: null }, mint_authority: null, freeze_authority: null, is_honeypot: "unknown" } },
};

test("token info: parses scores, holders and revoked authorities", () => {
  const info = parseTokenInfo(established);
  assert.equal(info.gtScore, 89.61);
  assert.equal(info.holders, 824532);
  assert.equal(info.top10Pct, 64.7067);
  assert.equal(info.mintAuthority, false);
  assert.equal(info.freezeAuthority, false);
  assert.equal(info.honeypot, undefined, "'unknown' is not a verdict either way");
});

test("token info: fields CoinGecko has no value for stay undefined, and say so", () => {
  const info = parseTokenInfo(brandNew);
  assert.deepEqual(info, { gtScore: undefined, holders: undefined, top10Pct: undefined, mintAuthority: undefined, freezeAuthority: undefined, honeypot: undefined });
  const r = assessTokenSafety(MINT, info);
  assert.equal(r.level, "ok");
  assert.match(describeSafety(r), /no holder or authority data/);
});

test("token info: an authority given as an address counts as active", () => {
  const info = parseTokenInfo({ data: { attributes: { mint_authority: "Auth11111111111111111111111111111111111111", freeze_authority: "yes" } } });
  assert.equal(info.mintAuthority, true);
  assert.equal(info.freezeAuthority, true);
});

test("safety: concentrated holders alone is a warning, with the numbers cited", () => {
  const r = assessTokenSafety(MINT, parseTokenInfo(established));
  assert.equal(r.level, "watch");
  assert.deepEqual(r.flags.map((f) => f.id), ["holder_concentration"]);
  assert.ok(r.citations.some((c) => c.label === "top_10_holders_pct" && c.value === 64.7067));
  assert.match(describeSafety(r), /mint and freeze authority revoked/);
});

test("safety: live mint and freeze authority together are danger", () => {
  const r = assessTokenSafety(MINT, { mintAuthority: true, freezeAuthority: true, top10Pct: 20 });
  assert.equal(r.level, "danger");
});

test("safety: a honeypot or 80% in ten wallets is danger on its own", () => {
  assert.equal(assessTokenSafety(MINT, { honeypot: true }).level, "danger");
  assert.equal(assessTokenSafety(MINT, { top10Pct: 85 }).level, "danger");
});

test("planner: the price a sale leaves behind falls about twice as far as the price it got", () => {
  assert.ok(Math.abs(cpmmPriceDrop(0.01) - 0.0199) < 1e-12);
  assert.equal(cpmmPriceDrop(0), 0);
});

test("planner: carried impact is zero for one swap and settles near one sale's drop", () => {
  assert.equal(averageCarry(0.01, 1), 0);
  const many = averageCarry(0.01, 1000);
  // With half carried over, the overhang converges to one sale's drop (about 2%).
  assert.ok(many > 0.019 && many < 0.0199, `got ${many}`);
  assert.ok(averageCarry(0.01, 3) < many, "a short exit has had less time to pile up");
});

test("planner: price risk grows with the square root of time and is zero without volatility data", () => {
  const oneHour = priceRiskUsd(100_000, 1, 180); // 3 h: sqrt(3/3) = 1
  assert.ok(Math.abs(oneHour - 1000) < 1e-9);
  assert.ok(Math.abs(priceRiskUsd(100_000, 1, 720) - 2000) < 1e-9, "4x the time, 2x the risk");
  assert.equal(priceRiskUsd(100_000, undefined, 180), 0);
  assert.equal(priceRiskUsd(100_000, 1, 0), 0);
});
