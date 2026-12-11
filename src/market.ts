// Turns raw CoinGecko pool data into one market snapshot for the token being sold.

import type { Candle, CoinGeckoClient, Pool, TokenMeta } from "./coingecko.ts";

/** Pools below this reserve are ignored: they add noise and Jupiter rarely routes size through them. */
export const MIN_POOL_RESERVE_USD = 1_000;

/** A number Igris used, and where in CoinGecko it came from. Shown next to every decision. */
export interface Citation {
  label: string;
  value: number;
  source: string;
}

export interface MarketSnapshot {
  at: string;
  token: TokenMeta;
  priceUsd: number;
  /** Sum of reserve_in_usd across counted pools: both sides of each pool. */
  liquidityUsd: number;
  /** h1 and h24: the onchain pools. allMarkets24h: every market CoinGecko tracks, exchanges included (listed coins only). */
  volumeUsd: { h1: number; h24: number; allMarkets24h?: number };
  /** Buys and sells of our token over the last hour, summed across pools. */
  txH1: { buys: number; sells: number; buyers: number; sellers: number };
  /** From the deepest pool, where our token is the base token. */
  priceChangePct: { m15?: number; h1?: number; h24?: number };
  /** Standard deviation of hourly returns, in percent. Undefined when there are too few candles. */
  hourlyVolatilityPct?: number;
  topPools: Pick<Pool, "address" | "name" | "dex" | "reserveUsd">[];
  citations: Citation[];
}

export function volatilityPct(candles: Candle[]): number | undefined {
  // CoinGecko returns candles newest first; order does not matter for a standard deviation.
  const closes = candles.map((c) => c[4]).filter((c) => c > 0);
  if (closes.length < 6) return undefined;
  const rets: number[] = [];
  for (let i = 1; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const variance = rets.reduce((s, r) => s + (r - mean) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(variance) * 100;
}

export function buildSnapshot(
  token: TokenMeta,
  allPools: Pool[],
  candles: Candle[] | undefined,
  allMarketsVolume24h?: number,
  at = new Date(),
): MarketSnapshot {
  const pools = allPools.filter((p) => p.reserveUsd >= MIN_POOL_RESERVE_USD);
  if (pools.length === 0) {
    throw new Error(`No pool for ${token.symbol} has at least $${MIN_POOL_RESERVE_USD} of liquidity on CoinGecko.`);
  }
  const top = pools[0];
  const sum = (f: (p: Pool) => number) => pools.reduce((s, p) => s + f(p), 0);

  const snap: MarketSnapshot = {
    at: at.toISOString(),
    token,
    priceUsd: top.tokenPriceUsd,
    liquidityUsd: sum((p) => p.reserveUsd),
    volumeUsd: { h1: sum((p) => p.volumeUsd.h1 ?? 0), h24: sum((p) => p.volumeUsd.h24 ?? 0), allMarkets24h: allMarketsVolume24h },
    txH1: {
      buys: sum((p) => p.tx.h1?.buys ?? 0),
      sells: sum((p) => p.tx.h1?.sells ?? 0),
      buyers: sum((p) => p.tx.h1?.buyers ?? 0),
      sellers: sum((p) => p.tx.h1?.sellers ?? 0),
    },
    priceChangePct: { m15: top.priceChangePct.m15, h1: top.priceChangePct.h1, h24: top.priceChangePct.h24 },
    hourlyVolatilityPct: candles ? volatilityPct(candles) : undefined,
    topPools: pools.slice(0, 5).map(({ address, name, dex, reserveUsd }) => ({ address, name, dex, reserveUsd })),
    citations: [],
  };

  const src = `CoinGecko /onchain/networks/solana/tokens/${token.address}/pools`;
  snap.citations.push(
    { label: "price_usd", value: snap.priceUsd, source: `${src} (deepest pool ${top.address})` },
    { label: "liquidity_usd", value: snap.liquidityUsd, source: `${src} (sum of reserve_in_usd, ${pools.length} pools)` },
    { label: "volume_usd_h1", value: snap.volumeUsd.h1, source: `${src} (sum of volume_usd.h1)` },
    { label: "volume_usd_h24", value: snap.volumeUsd.h24, source: `${src} (sum of volume_usd.h24)` },
    { label: "sells_h1", value: snap.txH1.sells, source: `${src} (sum of transactions.h1)` },
    { label: "buys_h1", value: snap.txH1.buys, source: `${src} (sum of transactions.h1)` },
  );
  if (allMarketsVolume24h !== undefined) {
    snap.citations.push({
      label: "volume_usd_24h_all_markets",
      value: allMarketsVolume24h,
      source: `CoinGecko /simple/price?ids=${token.coingeckoCoinId} (usd_24h_vol)`,
    });
  }
  if (snap.hourlyVolatilityPct !== undefined) {
    snap.citations.push({
      label: "hourly_volatility_pct",
      value: snap.hourlyVolatilityPct,
      source: `CoinGecko /onchain/networks/solana/pools/${top.address}/ohlcv/hour`,
    });
  }
  return snap;
}

export async function fetchSnapshot(cg: CoinGeckoClient, mint: string, opts: { withVolatility: boolean }): Promise<MarketSnapshot> {
  const { token, pools } = await cg.tokenPools(mint);
  let candles: Candle[] | undefined;
  const top = pools.find((p) => p.reserveUsd >= MIN_POOL_RESERVE_USD);
  const [c, allMarkets] = await Promise.all([
    opts.withVolatility && top ? cg.poolOhlcv(top.address, mint, "hour", 1, 48).catch(() => undefined) : undefined,
    // Only listed coins have a CoinGecko coin id; for the rest, onchain pool volume is all there is.
    token.coingeckoCoinId ? cg.coinVolume24h(token.coingeckoCoinId).catch(() => undefined) : undefined,
  ]);
  candles = c;
  return buildSnapshot(token, pools, candles, allMarkets);
}
