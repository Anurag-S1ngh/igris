// One-shot market analysis for the dashboard: the plan, the CoinGecko numbers behind it, and a
// price-impact curve measured with real Jupiter quotes at several sale sizes.

import type { Connection } from "@solana/web3.js";
import { mintDecimals } from "./agent.ts";
import type { CoinGeckoClient } from "./coingecko.ts";
import { USDC_MINT } from "./config.ts";
import { fromBaseUnits, measuredImpact, toBaseUnits, type JupiterClient } from "./jupiter.ts";
import { fetchSnapshot, type MarketSnapshot } from "./market.ts";
import { cpmmImpact, MODES, planExit, type ExitPlan, type Mode } from "./planner.ts";

export interface CurvePoint {
  sellUsd: number;
  /** Measured from a live Jupiter quote. Undefined if Jupiter could not quote this size. */
  measured?: number;
  /** Predicted from CoinGecko pool liquidity with the constant-product model. */
  model: number;
}

export interface Analysis {
  snapshot: MarketSnapshot;
  decimals: number;
  plan: ExitPlan;
  allAtOnce: { receivedUsdc: number; impact: number; route: string[] };
  /** True when the whole position fits within the mode's impact limit: Igris would sell it in one swap. */
  fitsAtOnce: boolean;
  /** Extra USDC the plan keeps compared with selling everything at once, estimated from live quotes. */
  estSavedUsd: number;
  curve: CurvePoint[];
}

/** Sale sizes from about 0.5% of the position up to all of it, spaced evenly on a log scale. */
export function curveSizes(positionUsd: number, points = 10): number[] {
  const lo = Math.max(10, positionUsd * 0.005);
  if (positionUsd <= lo) return [positionUsd];
  const out: number[] = [];
  for (let i = 0; i < points; i++) out.push(lo * (positionUsd / lo) ** (i / (points - 1)));
  return out;
}

export async function analyze(
  deps: { cg: CoinGeckoClient; jup: JupiterClient; conn: Connection },
  input: { mint: string; amountTokens: number; mode: Mode; intervalMin: number; minTrancheUsd: number; slippageBps: number },
): Promise<Analysis> {
  const { cg, jup, conn } = deps;
  const snapshot = await fetchSnapshot(cg, input.mint, { withVolatility: true });
  const decimals = await mintDecimals(conn, input.mint, snapshot.token.decimals);
  const plan = planExit(snapshot, {
    positionTokens: input.amountTokens,
    mode: input.mode,
    intervalMin: input.intervalMin,
    minTrancheUsd: input.minTrancheUsd,
  });

  const quote = (tokens: number) =>
    jup.quote({ inputMint: input.mint, outputMint: USDC_MINT, amount: toBaseUnits(tokens, decimals), slippageBps: input.slippageBps });
  const ref = await quote(Math.max(1 / snapshot.priceUsd, 10 ** -decimals));
  const whole = await quote(input.amountTokens);
  const tranche = await quote(Math.min(plan.trancheTokens, input.amountTokens));
  const wholeImpact = measuredImpact(whole, ref);
  const trancheImpact = measuredImpact(tranche, ref);
  const fairUsdc = fromBaseUnits(toBaseUnits(input.amountTokens, decimals), decimals) * (Number(ref.outAmount) / Number(ref.inAmount)) * 10 ** (decimals - 6);

  // Quote a few sizes at a time to stay well inside Jupiter's rate limits.
  const sizes = curveSizes(plan.positionUsd);
  const curve: CurvePoint[] = [];
  for (let i = 0; i < sizes.length; i += 3) {
    const batch = await Promise.all(
      sizes.slice(i, i + 3).map(async (sellUsd) => {
        const measured = await quote(sellUsd / snapshot.priceUsd)
          .then((q) => measuredImpact(q, ref))
          .catch(() => undefined);
        return { sellUsd, measured, model: cpmmImpact(sellUsd, plan.sellSideDepthUsd) };
      }),
    );
    curve.push(...batch);
  }

  const fitsAtOnce = wholeImpact <= MODES[input.mode].maxImpact;
  return {
    snapshot,
    decimals,
    plan,
    allAtOnce: { receivedUsdc: fromBaseUnits(whole.outAmount, 6), impact: wholeImpact, route: whole.route },
    fitsAtOnce,
    estSavedUsd: fitsAtOnce ? 0 : Math.max(0, fairUsdc * (wholeImpact - trancheImpact)),
    curve,
  };
}
