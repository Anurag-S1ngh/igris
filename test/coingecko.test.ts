import assert from "node:assert/strict";
import { test } from "node:test";
import { createCoinGecko, parseTokenPools } from "../src/coingecko.ts";
import { buildSnapshot, volatilityPct } from "../src/market.ts";

const MINT = "TokenMint1111111111111111111111111111111111";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SOL = "So11111111111111111111111111111111111111112";

// Shape follows the documented response of GET /onchain/networks/{network}/tokens/{address}/pools.
const body = {
  data: [
    {
      id: "solana_PoolA",
      type: "pool",
      attributes: {
        address: "PoolA",
        name: "TST / USDC",
        base_token_price_usd: "0.5",
        quote_token_price_usd: "1.0",
        reserve_in_usd: "300000",
        volume_usd: { m5: "100", h1: "20000", h24: "480000" },
        price_change_percentage: { m15: "-1.0", h1: "-2.5", h24: "10" },
        transactions: { h1: { buys: 40, sells: 60, buyers: 30, sellers: 45 } },
      },
      relationships: {
        base_token: { data: { id: `solana_${MINT}`, type: "token" } },
        quote_token: { data: { id: `solana_${USDC}`, type: "token" } },
        dex: { data: { id: "raydium", type: "dex" } },
      },
    },
    {
      id: "solana_PoolB",
      type: "pool",
      attributes: {
        address: "PoolB",
        name: "SOL / TST",
        base_token_price_usd: "150",
        quote_token_price_usd: "0.51",
        reserve_in_usd: "500000",
        volume_usd: { h1: "10000", h24: "240000" },
        price_change_percentage: { h1: "3" },
        transactions: { h1: { buys: 5, sells: 15, buyers: 4, sellers: 12 } },
      },
      relationships: {
        base_token: { data: { id: `solana_${SOL}`, type: "token" } },
        quote_token: { data: { id: `solana_${MINT}`, type: "token" } },
        dex: { data: { id: "orca", type: "dex" } },
      },
    },
    {
      id: "solana_Dust",
      type: "pool",
      attributes: { address: "Dust", name: "TST / X", base_token_price_usd: "0.4", reserve_in_usd: "200", volume_usd: {} },
      relationships: {
        base_token: { data: { id: `solana_${MINT}`, type: "token" } },
        quote_token: { data: { id: "solana_Other", type: "token" } },
        dex: { data: { id: "meteora", type: "dex" } },
      },
    },
  ],
  included: [
    { id: `solana_${MINT}`, type: "token", attributes: { name: "Test Token", symbol: "TST", decimals: 9, coingecko_coin_id: null } },
    { id: "raydium", type: "dex", attributes: { name: "Raydium" } },
    { id: "orca", type: "dex", attributes: { name: "Orca" } },
  ],
};

test("parses pools, sorted deepest first, with token metadata", () => {
  const { token, pools } = parseTokenPools(MINT, body);
  assert.deepEqual(token, { address: MINT, name: "Test Token", symbol: "TST", decimals: 9, coingeckoCoinId: null });
  assert.deepEqual(pools.map((p) => p.address), ["PoolB", "PoolA", "Dust"]);
  assert.equal(pools[1].dex, "Raydium");
});

test("uses our token's price and flips buys/sells when it is the quote token", () => {
  const { pools } = parseTokenPools(MINT, body);
  const b = pools.find((p) => p.address === "PoolB")!;
  assert.equal(b.tokenPriceUsd, 0.51);
  // CoinGecko reports 5 buys / 15 sells of SOL; for TST that is 15 buys / 5 sells.
  assert.deepEqual(b.tx.h1, { buys: 15, sells: 5, buyers: 12, sellers: 4 });
  // The 1h price change is for SOL, so it must not be attributed to TST.
  assert.deepEqual(b.priceChangePct, {});
});

test("snapshot sums counted pools and ignores dust pools", () => {
  const { token, pools } = parseTokenPools(MINT, body);
  const s = buildSnapshot(token, pools, undefined);
  assert.equal(s.liquidityUsd, 800_000);
  assert.deepEqual(s.volumeUsd, { h1: 30_000, h24: 720_000, allMarkets24h: undefined });
  assert.deepEqual(s.txH1, { buys: 55, sells: 65, buyers: 42, sellers: 49 });
  assert.equal(s.priceUsd, 0.51);
  assert.ok(s.citations.length >= 6);
});

test("volatility needs enough candles", () => {
  assert.equal(volatilityPct([[1, 1, 1, 1, 1, 1]]), undefined);
  const flat = Array.from({ length: 10 }, (_, i) => [i, 1, 1, 1, 1, 1] as [number, number, number, number, number, number]);
  assert.equal(volatilityPct(flat), 0);
});

test("client sends the key header and retries a 429", async () => {
  const seen: { url: string; headers: any }[] = [];
  let n = 0;
  const fakeFetch = (async (url: string, init: any) => {
    seen.push({ url, headers: init.headers });
    n++;
    if (n === 1) return new Response("slow down", { status: 429 });
    return new Response(JSON.stringify(body), { status: 200 });
  }) as unknown as typeof fetch;
  const cg = createCoinGecko(
    { apiKey: "k", plan: "pro", baseUrl: "https://pro-api.coingecko.com/api/v3", keyHeader: "x-cg-pro-api-key" },
    fakeFetch,
  );
  const origTimeout = globalThis.setTimeout;
  // Skip the real back-off wait.
  (globalThis as any).setTimeout = (fn: () => void) => origTimeout(fn, 0);
  try {
    const r = await cg.tokenPools(MINT);
    assert.equal(r.pools.length, 3);
  } finally {
    globalThis.setTimeout = origTimeout;
  }
  assert.equal(cg.calls(), 2);
  assert.equal(seen[0].headers["x-cg-pro-api-key"], "k");
  assert.match(seen[0].url, /\/onchain\/networks\/solana\/tokens\/.+\/pools\?include=/);
});
