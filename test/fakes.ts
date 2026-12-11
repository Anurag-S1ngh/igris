// Test doubles: a scripted CoinGecko, a constant-product Jupiter, and a fake chain for live runs.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Connection, Keypair } from "@solana/web3.js";
import type { RunOptions } from "../src/agent.ts";
import type { CoinGeckoClient, Pool, TokenPools } from "../src/coingecko.ts";
import { USDC_MINT } from "../src/config.ts";
import { fromBaseUnits, toBaseUnits, type JupiterClient, type Quote } from "../src/jupiter.ts";
import { DecisionLog } from "../src/log.ts";

/** A real mint address (JUP), so code that parses it as a public key works. Its data is all fake. */
export const MINT = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
export const DECIMALS = 6;

export function pool(reserveUsd: number, priceUsd: number, h1Change = 0): Pool {
  return {
    address: "PoolA",
    name: "TST / USDC",
    dex: "Raydium",
    reserveUsd,
    tokenPriceUsd: priceUsd,
    volumeUsd: { h1: 200_000, h24: 4_800_000 },
    priceChangePct: { h1: h1Change },
    tx: { h1: { buys: 100, sells: 100, buyers: 50, sellers: 50 } },
  };
}

/**
 * A fake CoinGecko that returns each market state in turn, then repeats the last.
 * A state that is an Error is thrown instead, to simulate an outage.
 */
export function fakeCoinGecko(states: (Pool | Error)[]): CoinGeckoClient {
  let i = 0;
  let calls = 0;
  return {
    calls: () => calls,
    async tokenPools(): Promise<TokenPools> {
      calls++;
      const p = states[Math.min(i++, states.length - 1)];
      if (p instanceof Error) throw p;
      return { token: { address: MINT, name: "Test", symbol: "TST", decimals: DECIMALS, coingeckoCoinId: null }, pools: [p] };
    },
    async poolOhlcv() {
      calls++;
      return [];
    },
    async coinVolume24h() {
      calls++;
      return undefined;
    },
    async tokenInfo() {
      calls++;
      return { mintAuthority: false, freezeAuthority: false, holders: 1000, top10Pct: 30, gtScore: 80 };
    },
  };
}

/** A fake Jupiter quoting a constant-product pool with `depthUsd` on the USDC side. */
export function fakeJupiter(priceUsd: number, depthUsd: number): JupiterClient {
  return {
    async quote({ amount }) {
      const sellUsd = fromBaseUnits(amount, DECIMALS) * priceUsd;
      const out = (sellUsd * depthUsd) / (depthUsd + sellUsd);
      return { inAmount: amount, outAmount: toBaseUnits(out, 6), jupiterPriceImpact: 0, route: ["Fake"], raw: {} };
    },
    async buildSwap() {
      throw new Error("tests send swaps through a fake sendSwap, never Jupiter");
    },
  };
}

export const base: RunOptions = {
  mint: MINT,
  amountTokens: 50_000,
  mode: "normal",
  intervalMin: 5,
  minTrancheUsd: 5,
  slippageBps: 100,
  live: false,
  autoUrgent: true,
  fastSec: 0,
};

export const newLog = () => new DecisionLog(mkdtempSync(join(tmpdir(), "igris-")));

/**
 * A fake chain holding the agent wallet's token and USDC balances. `sendSwap` applies a quote to
 * the balances, the way a landed swap would.
 */
export function fakeChain(tokenRaw: bigint, usdcRaw = 0n) {
  const balances = new Map<string, bigint>([
    [MINT, tokenRaw],
    [USDC_MINT, usdcRaw],
  ]);
  const conn = {
    async getParsedTokenAccountsByOwner(_owner: unknown, filter: { mint: { toBase58(): string } }) {
      const mint = filter.mint.toBase58();
      const amount = balances.get(mint) ?? 0n;
      const decimals = mint === USDC_MINT ? 6 : DECIMALS;
      return { value: [{ account: { data: { parsed: { info: { tokenAmount: { amount: amount.toString(), decimals } } } } } }] };
    },
  } as unknown as Connection;
  const signer = { publicKey: { toBase58: () => "AgentWallet111" } } as unknown as Keypair;
  let sent = 0;
  return {
    conn,
    signer,
    balances,
    sent: () => sent,
    /** Lands the swap: tokens leave the wallet, USDC arrives. */
    land(q: Quote) {
      sent++;
      balances.set(MINT, balances.get(MINT)! - q.inAmount);
      balances.set(USDC_MINT, balances.get(USDC_MINT)! + q.outAmount);
      return `sig${sent}`;
    },
  };
}
