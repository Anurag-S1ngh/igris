// Does the agent keep working, and stay correct, when things go wrong mid-exit?

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Connection } from "@solana/web3.js";
import { runExit } from "../src/agent.ts";
import { USDC_MINT } from "../src/config.ts";
import { toBaseUnits } from "../src/jupiter.ts";
import { base, DECIMALS, fakeChain, fakeCoinGecko, fakeJupiter, MINT, newLog, pool } from "./fakes.ts";

test("a CoinGecko outage mid-exit is retried, and the exit still finishes", async () => {
  const log = newLog();
  const outage = new Error("CoinGecko 503 on /onchain/...");
  const s = await runExit(base, {
    cg: fakeCoinGecko([pool(2_000_000, 2), pool(2_000_000, 2), outage, outage, pool(2_000_000, 2)]),
    jup: fakeJupiter(2, 1_000_000),
    log,
    conn: {} as Connection,
  });
  assert.equal(s.stoppedBecause, "done");
  assert.equal(log.entries.filter((e) => e.kind === "error").length, 2);
  assert.ok(Math.abs(s.soldTokens - 50_000) < 1e-6);
});

test("an outage that does not clear stops the agent instead of looping forever", async () => {
  const log = newLog();
  const s = await runExit(base, {
    cg: fakeCoinGecko([pool(2_000_000, 2), pool(2_000_000, 2), new Error("down")]),
    jup: fakeJupiter(2, 1_000_000),
    log,
    conn: {} as Connection,
  });
  assert.equal(s.stoppedBecause, "failing");
  // Two good snapshots (the baseline and one refresh) allow two tranches before the outage.
  assert.equal(s.tranches, 2);
});

test("live: sold and received amounts come from the wallet, not from quotes", async () => {
  const chain = fakeChain(toBaseUnits(50_000, DECIMALS));
  const log = newLog();
  const s = await runExit(
    { ...base, live: true, amountTokens: undefined },
    {
      cg: fakeCoinGecko([pool(2_000_000, 2)]),
      jup: fakeJupiter(2, 1_000_000),
      log,
      conn: chain.conn,
      signer: chain.signer,
      // The swap fills 1% worse than quoted: the summary must report what really arrived.
      sendSwap: async (q) => chain.land({ ...q, outAmount: (q.outAmount * 99n) / 100n }),
    },
  );
  assert.equal(s.stoppedBecause, "done");
  assert.equal(chain.balances.get(MINT), 0n);
  const received = Number(chain.balances.get(USDC_MINT)) / 1e6;
  assert.ok(Math.abs(s.receivedUsdc - received) < 1e-6, `${s.receivedUsdc} vs ${received}`);
  const sells = log.entries.filter((e) => e.kind === "sell");
  assert.ok(sells.every((e) => typeof e.signature === "string"));
});

test("live: a swap that lands but reports a timeout is counted, never sold twice", async () => {
  const wallet = toBaseUnits(80_000, DECIMALS);
  const target = toBaseUnits(50_000, DECIMALS);
  const chain = fakeChain(wallet);
  const log = newLog();
  let calls = 0;
  const s = await runExit(
    { ...base, live: true, amountTokens: 50_000 },
    {
      cg: fakeCoinGecko([pool(2_000_000, 2)]),
      jup: fakeJupiter(2, 1_000_000),
      log,
      conn: chain.conn,
      signer: chain.signer,
      sendSwap: async (q) => {
        calls++;
        const sig = chain.land(q);
        // The second swap lands on chain, but the confirmation wait gives up.
        if (calls === 2) throw new Error(`Swap ${sig} was not confirmed: block height exceeded`);
        return sig;
      },
    },
  );
  assert.equal(s.stoppedBecause, "done");
  // Exactly the 50,000 asked for left the wallet: the landed-but-unconfirmed swap was not repeated.
  assert.equal(wallet - chain.balances.get(MINT)!, target);
  assert.ok(Math.abs(s.soldTokens - 50_000) < 1e-6);
  assert.ok(log.entries.some((e) => e.kind === "error" && /re-read from the chain/.test(e.summary)));
});

test("live: an exit never sells more than the wallet holds", async () => {
  const chain = fakeChain(toBaseUnits(1_000, DECIMALS));
  const s = await runExit(
    { ...base, live: true, amountTokens: 5_000 },
    {
      cg: fakeCoinGecko([pool(2_000_000, 2)]),
      jup: fakeJupiter(2, 1_000_000),
      log: newLog(),
      conn: chain.conn,
      signer: chain.signer,
      sendSwap: async (q) => chain.land(q),
    },
  );
  assert.equal(chain.balances.get(MINT), 0n);
  assert.ok(Math.abs(s.soldTokens - 1_000) < 1e-6);
});

test("live: tokens deposited mid-run do not make the agent sell more than asked", async () => {
  const target = toBaseUnits(50_000, DECIMALS);
  const chain = fakeChain(target);
  let calls = 0;
  const s = await runExit(
    { ...base, live: true, amountTokens: 50_000 },
    {
      cg: fakeCoinGecko([pool(2_000_000, 2)]),
      jup: fakeJupiter(2, 1_000_000),
      log: newLog(),
      conn: chain.conn,
      signer: chain.signer,
      sendSwap: async (q) => {
        const sig = chain.land(q);
        // After the second sale, the user tops the wallet up with another 50,000 (the Fund button).
        if (++calls === 2) chain.balances.set(MINT, chain.balances.get(MINT)! + target);
        return sig;
      },
    },
  );
  assert.equal(s.stoppedBecause, "done");
  // Exactly 50,000 sold: the deposit is still in the wallet.
  assert.equal(chain.balances.get(MINT), target);
  assert.ok(Math.abs(s.soldTokens - 50_000) < 1e-6);
});

test("USDC and wrapped SOL are refused before anything is read or sold", async () => {
  for (const mint of [USDC_MINT, "So11111111111111111111111111111111111111112"]) {
    await assert.rejects(
      runExit({ ...base, mint }, { cg: fakeCoinGecko([pool(2_000_000, 2)]), jup: fakeJupiter(2, 1_000_000), log: newLog(), conn: {} as Connection }),
      /cannot sell USDC|does not sell SOL/,
    );
  }
});
