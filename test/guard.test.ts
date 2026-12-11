// Guard mode: watches quietly, ignores one bad reading, exits on a confirmed rug or a stop-loss.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Connection } from "@solana/web3.js";
import { guardPosition } from "../src/guard.ts";
import { base, fakeCoinGecko, fakeJupiter, newLog, pool } from "./fakes.ts";

const guard = { checkEveryMin: 2, confirmations: 2, fastSec: 0 };
const deps = (states: Parameters<typeof fakeCoinGecko>[0]) => ({
  cg: fakeCoinGecko(states),
  jup: fakeJupiter(2, 1_000_000),
  log: newLog(),
  conn: {} as Connection,
});

test("a steady market is watched and nothing is sold", async () => {
  const d = deps([pool(2_000_000, 2)]);
  const s = await guardPosition(base, { ...guard, maxChecks: 5 }, d);
  assert.equal(s.triggered, false);
  assert.equal(s.stoppedBecause, "max_checks");
  assert.equal(d.log.entries.filter((e) => e.kind === "sell").length, 0);
});

test("one bad reading is not enough to sell", async () => {
  // Liquidity dips once (a data glitch), then is back.
  const d = deps([pool(2_000_000, 2), pool(2_000_000, 2), pool(1_000_000, 2), pool(2_000_000, 2)]);
  const s = await guardPosition(base, { ...guard, maxChecks: 4 }, d);
  assert.equal(s.triggered, false);
  assert.ok(d.log.entries.some((e) => e.kind === "risk" && /1 of 2/.test(e.summary)));
});

test("liquidity pulled on two checks in a row triggers an urgent exit", async () => {
  const d = deps([pool(2_000_000, 2), pool(2_000_000, 2), pool(1_000_000, 2)]);
  const s = await guardPosition(base, { ...guard, maxChecks: 10 }, d);
  assert.equal(s.triggered, true);
  assert.match(s.reason!, /liquidity fell 50/i);
  assert.equal(s.exit?.mode, "urgent");
  assert.equal(s.exit?.stoppedBecause, "done");
  assert.ok(d.log.entries.some((e) => e.kind === "mode" && /Trigger/.test(e.summary)));
});

test("a stop-loss triggers on the first check below it", async () => {
  const d = deps([pool(2_000_000, 2), pool(2_000_000, 1.7)]);
  const s = await guardPosition(base, { ...guard, stopLossUsd: 1.8, maxChecks: 10 }, d);
  assert.equal(s.triggered, true);
  assert.match(s.reason!, /stop-loss/);
  assert.equal(s.checks, 1);
});

test("a CoinGecko outage during the watch is not mistaken for a rug", async () => {
  const d = deps([pool(2_000_000, 2), new Error("503"), new Error("503"), pool(2_000_000, 2)]);
  const s = await guardPosition(base, { ...guard, maxChecks: 3 }, d);
  assert.equal(s.triggered, false);
  assert.equal(d.log.entries.filter((e) => e.kind === "error").length, 2);
});

test("a capped guard still ends during an outage that never clears", async () => {
  const d = deps([pool(2_000_000, 2), new Error("503")]);
  const s = await guardPosition(base, { ...guard, maxChecks: 4 }, d);
  assert.equal(s.stoppedBecause, "max_checks");
  assert.equal(s.checks, 4);
});

test("bad guard settings are refused up front, not when it fires", async () => {
  await assert.rejects(guardPosition(base, { ...guard, confirmations: 0 }, deps([pool(2_000_000, 2)])), /confirmations/);
  await assert.rejects(guardPosition({ ...base, amountTokens: undefined }, guard, deps([pool(2_000_000, 2)])), /amount/);
});
