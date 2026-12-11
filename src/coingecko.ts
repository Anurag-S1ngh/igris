// CoinGecko onchain (GeckoTerminal) client: the market data every Igris decision is based on.

import type { Config } from "./config.ts";

const NETWORK = "solana";

export type Window = "m5" | "m15" | "m30" | "h1" | "h6" | "h24";

export interface TxCounts {
  buys: number;
  sells: number;
  buyers: number;
  sellers: number;
}

/** One DEX pool holding the token, normalised so that "buys"/"sells" and price refer to OUR token. */
export interface Pool {
  address: string;
  name: string;
  dex: string;
  reserveUsd: number;
  tokenPriceUsd: number;
  volumeUsd: Partial<Record<Window, number>>;
  priceChangePct: Partial<Record<Window, number>>;
  tx: Partial<Record<Window, TxCounts>>;
}

export interface TokenMeta {
  address: string;
  name: string;
  symbol: string;
  decimals: number;
  coingeckoCoinId: string | null;
}

export interface TokenPools {
  token: TokenMeta;
  pools: Pool[];
}

export type Candle = [timestamp: number, open: number, high: number, low: number, close: number, volume: number];

export class CoinGeckoError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface CoinGeckoClient {
  tokenPools(mint: string): Promise<TokenPools>;
  /** Candles priced in USD for `tokenMint`, whichever side of the pool it is on. */
  poolOhlcv(
    poolAddress: string,
    tokenMint: string,
    timeframe: "minute" | "hour" | "day",
    aggregate: number,
    limit: number,
  ): Promise<Candle[]>;
  /** 24-hour trading volume in USD across every market CoinGecko tracks (exchanges included). */
  coinVolume24h(coinId: string): Promise<number | undefined>;
  /** Number of API calls made so far (shown in the decision log). */
  calls(): number;
}

const num = (v: unknown): number => {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : 0;
};

function numRecord(raw: unknown): Partial<Record<Window, number>> {
  const out: Partial<Record<Window, number>> = {};
  if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw)) out[k as Window] = num(v);
  }
  return out;
}

/**
 * Parses the response of GET /onchain/networks/solana/tokens/{mint}/pools.
 * Exported separately so it can be tested against a recorded response.
 */
export function parseTokenPools(mint: string, body: any): TokenPools {
  const tokenId = `${NETWORK}_${mint}`;
  const included: any[] = Array.isArray(body?.included) ? body.included : [];
  const tokenInc = included.find((x) => x?.type === "token" && x?.id === tokenId);
  const dexName = (id: string) => included.find((x) => x?.type === "dex" && x?.id === id)?.attributes?.name ?? id;

  const pools: Pool[] = [];
  for (const p of Array.isArray(body?.data) ? body.data : []) {
    const a = p?.attributes ?? {};
    const baseId = p?.relationships?.base_token?.data?.id;
    const quoteId = p?.relationships?.quote_token?.data?.id;
    const isBase = baseId === tokenId;
    if (!isBase && quoteId !== tokenId) continue;

    // CoinGecko counts buys/sells of the pool's BASE token. If our token is the quote side,
    // a "buy" of the base token is a sale of ours, so the two are swapped.
    const tx: Partial<Record<Window, TxCounts>> = {};
    for (const [w, t] of Object.entries(a.transactions ?? {})) {
      const c = t as any;
      const base = { buys: num(c?.buys), sells: num(c?.sells), buyers: num(c?.buyers), sellers: num(c?.sellers) };
      tx[w as Window] = isBase ? base : { buys: base.sells, sells: base.buys, buyers: base.sellers, sellers: base.buyers };
    }

    // price_change_percentage is for the base token; it is only meaningful for us when we are the base.
    pools.push({
      address: String(a.address ?? ""),
      name: String(a.name ?? ""),
      dex: dexName(p?.relationships?.dex?.data?.id ?? ""),
      reserveUsd: num(a.reserve_in_usd),
      tokenPriceUsd: num(isBase ? a.base_token_price_usd : a.quote_token_price_usd),
      volumeUsd: numRecord(a.volume_usd),
      priceChangePct: isBase ? numRecord(a.price_change_percentage) : {},
      tx,
    });
  }

  pools.sort((x, y) => y.reserveUsd - x.reserveUsd);
  const t = tokenInc?.attributes ?? {};
  return {
    token: {
      address: mint,
      name: String(t.name ?? "Unknown token"),
      symbol: String(t.symbol ?? "?"),
      decimals: Number.isInteger(t.decimals) ? t.decimals : -1,
      coingeckoCoinId: t.coingecko_coin_id ?? null,
    },
    pools,
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function createCoinGecko(cfg: Config["coingecko"], fetchImpl: typeof fetch = fetch): CoinGeckoClient {
  let calls = 0;

  async function get(path: string, params: Record<string, string> = {}): Promise<any> {
    const url = `${cfg.baseUrl}${path}${Object.keys(params).length ? "?" + new URLSearchParams(params) : ""}`;
    for (let attempt = 0; ; attempt++) {
      calls++;
      const res = await fetchImpl(url, { headers: { accept: "application/json", [cfg.keyHeader]: cfg.apiKey } });
      if (res.ok) return res.json();
      // Back off on rate limits and transient server errors.
      if ((res.status === 429 || res.status >= 500) && attempt < 3) {
        await sleep(2000 * 2 ** attempt);
        continue;
      }
      const text = await res.text().catch(() => "");
      throw new CoinGeckoError(res.status, `CoinGecko ${res.status} on ${path}: ${text.slice(0, 300)}`);
    }
  }

  return {
    calls: () => calls,
    async tokenPools(mint) {
      const body = await get(`/onchain/networks/${NETWORK}/tokens/${mint}/pools`, { include: "base_token,quote_token,dex" });
      return parseTokenPools(mint, body);
    },
    async coinVolume24h(coinId) {
      const body = await get(`/simple/price`, { ids: coinId, vs_currencies: "usd", include_24hr_vol: "true" });
      const v = body?.[coinId]?.usd_24h_vol;
      return typeof v === "number" && v > 0 ? v : undefined;
    },
    async poolOhlcv(poolAddress, tokenMint, timeframe, aggregate, limit) {
      const body = await get(`/onchain/networks/${NETWORK}/pools/${poolAddress}/ohlcv/${timeframe}`, {
        aggregate: String(aggregate),
        limit: String(limit),
        currency: "usd",
        token: tokenMint,
      });
      const list: unknown = body?.data?.attributes?.ohlcv_list;
      return Array.isArray(list) ? (list as Candle[]) : [];
    },
  };
}
