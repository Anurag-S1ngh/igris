// End-to-end dry runs of the agent against a fake market: no network, no chain.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Connection } from "@solana/web3.js";
import { runExit } from "../src/agent.ts";
import { measuredImpact } from "../src/jupiter.ts";
import { base, fakeCoinGecko, fakeJupiter, newLog, pool } from "./fakes.ts";

test("measuredImpact compares against the reference rate", () => {
  const ref = { inAmount: 1_000_000n, outAmount: 2_000_000n };
  assert.equal(measuredImpact({ inAmount: 10_000_000n, outAmount: 19_800_000n }, ref), 0.010000000000000009);
});

test("a dry run sells the whole position in tranches, within the impact limit", async () => {
  const log = newLog();
  const s = await runExit(base, {
    cg: fakeCoinGecko([pool(2_000_000, 2)]),
    jup: fakeJupiter(2, 1_000_000),
    log,
    conn: {} as Connection,
  });
  assert.equal(s.stoppedBecause, "done");
  assert.ok(Math.abs(s.soldTokens - 50_000) < 1e-6);
  assert.ok(s.tranches > 1);
  const sells = log.entries.filter((e) => e.kind === "sell");
  assert.equal(sells.length, s.tranches);
  for (const e of sells) assert.ok((e.data!.measuredImpact as number) <= 0.012);
  // Tranching beats dumping it all at once.
  assert.ok(s.receivedUsdc > s.allAtOnceUsdc!);
  assert.ok(log.entries.some((e) => e.kind === "compare"));
  // The pessimistic count charges later sales for the earlier ones' unrecovered price drop.
  assert.ok(s.receivedUsdcLow! < s.receivedUsdc, "the pessimistic figure is lower");
  assert.ok(s.receivedUsdcLow! > s.receivedUsdc * 0.95, "but only by the carried impact");
  assert.match(log.entries.at(-1)!.summary, /half of each sale's price drop/);
  // Token safety is read from CoinGecko and logged before the plan.
  const kinds = log.entries.map((e) => e.kind);
  assert.ok(kinds.indexOf("safety") > -1 && kinds.indexOf("safety") < kinds.indexOf("plan"));
});

test("liquidity being pulled mid-exit switches the agent to urgent mode", async () => {
  const log = newLog();
  const s = await runExit(base, {
    cg: fakeCoinGecko([pool(2_000_000, 2), pool(2_000_000, 2), pool(1_000_000, 2)]),
    jup: fakeJupiter(2, 1_000_000),
    log,
    conn: {} as Connection,
  });
  assert.equal(s.mode, "urgent");
  const kinds = log.entries.map((e) => e.kind);
  assert.ok(kinds.indexOf("risk") > kinds.indexOf("sell"), "risk is reported after the first sale");
  assert.ok(kinds.includes("mode"));
  assert.equal(s.stoppedBecause, "done");
});

test("the agent shrinks a tranche when the live quote is worse than CoinGecko depth suggests", async () => {
  const log = newLog();
  // CoinGecko reports $2M liquidity but the real route only has $200k of depth.
  // A 30-minute interval lets volume allow a $10k tranche, which the real depth cannot take.
  const s = await runExit({ ...base, amountTokens: 5_000, intervalMin: 30, maxTranches: 2 }, {
    cg: fakeCoinGecko([pool(2_000_000, 2)]),
    jup: fakeJupiter(2, 200_000),
    log,
    conn: {} as Connection,
  });
  assert.ok(log.entries.some((e) => e.kind === "quote" && /Halving/.test(e.summary)));
  for (const e of log.entries.filter((x) => x.kind === "sell")) assert.ok((e.data!.measuredImpact as number) <= 0.012);
  assert.equal(s.stoppedBecause, "max_tranches");
});

test("the agent holds below the floor price, then gives up rather than selling", async () => {
  const log = newLog();
  const s = await runExit({ ...base, floorPriceUsd: 3, autoUrgent: false }, {
    cg: fakeCoinGecko([pool(2_000_000, 2)]),
    jup: fakeJupiter(2, 1_000_000),
    log,
    conn: {} as Connection,
  });
  assert.equal(s.tranches, 0);
  assert.equal(s.stoppedBecause, "stuck");
  assert.ok(log.entries.filter((e) => e.kind === "hold").length >= 12);
});

test("a position the market can absorb within the limit is sold in one swap", async () => {
  const log = newLog();
  // $2,000 into $1M of depth is about 0.2% impact: no reason to split it.
  const s = await runExit({ ...base, amountTokens: 1_000 }, {
    cg: fakeCoinGecko([pool(2_000_000, 2)]),
    jup: fakeJupiter(2, 1_000_000),
    log,
    conn: {} as Connection,
  });
  assert.equal(s.tranches, 1);
  assert.equal(s.soldTokens, 1_000);
  assert.match(log.entries.find((e) => e.kind === "compare")!.summary, /in one swap/);
});

test("the agent sells the rest at once when it becomes small enough", async () => {
  const log = newLog();
  const s = await runExit(base, {
    cg: fakeCoinGecko([pool(2_000_000, 2)]),
    jup: fakeJupiter(2, 1_000_000),
    log,
    conn: {} as Connection,
  });
  // $100k at once is ~9% impact; once about $10k is left it fits under 1% and goes in one swap.
  assert.ok(log.entries.some((e) => e.kind === "quote" && /can go at once/.test(e.summary)));
  assert.ok(s.tranches < 60);
  assert.equal(s.stoppedBecause, "done");
});

test("plan only stops before selling", async () => {
  const log = newLog();
  const s = await runExit({ ...base, planOnly: true }, {
    cg: fakeCoinGecko([pool(2_000_000, 2)]),
    jup: fakeJupiter(2, 1_000_000),
    log,
    conn: {} as Connection,
  });
  assert.equal(s.stoppedBecause, "plan_only");
  assert.equal(log.entries.some((e) => e.kind === "sell"), false);
});
