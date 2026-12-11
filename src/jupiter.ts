// Jupiter Swap API: live quotes to check each tranche, and swap transactions to execute it.

import type { Config } from "./config.ts";

export interface Quote {
  inAmount: bigint;
  outAmount: bigint;
  /** Jupiter's own estimate, kept for the log. Igris measures impact itself with measuredImpact(). */
  jupiterPriceImpact: number;
  route: string[];
  /** The response as Jupiter sent it: it must be passed back unchanged to build the swap. */
  raw: unknown;
}

export interface SwapTx {
  /** Base64 unsigned VersionedTransaction. */
  swapTransaction: string;
  lastValidBlockHeight: number;
}

export interface JupiterClient {
  quote(p: { inputMint: string; outputMint: string; amount: bigint; slippageBps: number }): Promise<Quote>;
  buildSwap(quote: Quote, userPublicKey: string): Promise<SwapTx>;
}

/** Converts a token amount to integer base units without floating-point rounding surprises. */
export function toBaseUnits(tokens: number, decimals: number): bigint {
  if (!(tokens >= 0) || !Number.isFinite(tokens)) throw new RangeError(`invalid token amount: ${tokens}`);
  const [int, frac = ""] = tokens.toFixed(Math.min(decimals, 20)).split(".");
  return BigInt(int + frac.padEnd(decimals, "0"));
}

export function fromBaseUnits(raw: bigint, decimals: number): number {
  return Number(raw) / 10 ** decimals;
}

/**
 * Price impact of `quote` measured against a tiny reference quote for the same pair:
 * how much worse the per-token rate is at this size than at almost no size.
 */
export function measuredImpact(quote: Pick<Quote, "inAmount" | "outAmount">, reference: Pick<Quote, "inAmount" | "outAmount">): number {
  if (quote.inAmount === 0n || reference.inAmount === 0n || reference.outAmount === 0n) return 1;
  const rate = Number(quote.outAmount) / Number(quote.inAmount);
  const refRate = Number(reference.outAmount) / Number(reference.inAmount);
  return Math.max(0, 1 - rate / refRate);
}

export function createJupiter(cfg: Config["jupiter"], fetchImpl: typeof fetch = fetch): JupiterClient {
  const headers: Record<string, string> = { accept: "application/json" };
  if (cfg.apiKey) headers["x-api-key"] = cfg.apiKey;

  async function call(path: string, init: RequestInit = {}): Promise<any> {
    const res = await fetchImpl(`${cfg.baseUrl}${path}`, { ...init, headers: { ...headers, ...(init.headers as any) } });
    const text = await res.text();
    let body: any;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    if (!res.ok || body?.error) {
      throw new Error(`Jupiter ${res.status} on ${path.split("?")[0]}: ${body?.error ?? text.slice(0, 300)}`);
    }
    return body;
  }

  return {
    async quote({ inputMint, outputMint, amount, slippageBps }) {
      const qs = new URLSearchParams({ inputMint, outputMint, amount: amount.toString(), slippageBps: String(slippageBps) });
      const body = await call(`/quote?${qs}`);
      return {
        inAmount: BigInt(body.inAmount),
        outAmount: BigInt(body.outAmount),
        jupiterPriceImpact: Number(body.priceImpactPct ?? 0),
        route: Array.isArray(body.routePlan) ? body.routePlan.map((r: any) => r?.swapInfo?.label ?? "?") : [],
        raw: body,
      };
    },
    async buildSwap(quote, userPublicKey) {
      const body = await call(`/swap`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          quoteResponse: quote.raw,
          userPublicKey,
          wrapAndUnwrapSol: true,
          dynamicComputeUnitLimit: true,
          prioritizationFeeLamports: { priorityLevelWithMaxLamports: { priorityLevel: "high", maxLamports: 1_000_000 } },
        }),
      });
      return { swapTransaction: body.swapTransaction, lastValidBlockHeight: Number(body.lastValidBlockHeight) };
    },
  };
}
