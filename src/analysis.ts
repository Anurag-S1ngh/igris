// One-shot market analysis for the dashboard: the plan, the CoinGecko numbers behind it, and a
// price-impact curve measured with real Jupiter quotes at several sale sizes.

import type { Connection } from "@solana/web3.js";
import { mintDecimals } from "./agent.ts";
import type { CoinGeckoClient } from "./coingecko.ts";
import { USDC_MINT } from "./config.ts";
import { fromBaseUnits, measuredImpact, toBaseUnits, type JupiterClient } from "./jupiter.ts";
import { fetchSnapshot, type MarketSnapshot } from "./market.ts";
import { averageCarry, cpmmImpact, MODES, planExit, priceRiskUsd, type ExitPlan, type Mode } from "./planner.ts";
import { fetchSafety, type SafetyReport } from "./safety.ts";

export interface CurvePoint {
  sellUsd: number;
  /** Measured from a live Jupiter quote. Undefined if Jupiter could not quote this size. */
  measured?: number;
  /** Predicted from CoinGecko pool liquidity with the constant-product model. */
  model: number;
}

/** One way to sell the position, priced with live Jupiter quotes. */
export interface ExitOption {
  id: Mode | "at_once";
  tranches: number;
  etaMin: number;
  /** Measured price impact of one sale of this size. */
  impact: number;
  /** Expected USDC lost to price impact, including the pessimistic drop carried over from earlier tranches. */
  impactCostUsd: number;
  /** One standard deviation of price movement on the unsold part while the exit runs (CoinGecko hourly volatility). */
  priceRiskUsd: number;
  /** impactCostUsd + priceRiskUsd: what Igris minimises when it recommends an option. */
  totalUsd: number;
}

export interface Analysis {
  snapshot: MarketSnapshot;
  decimals: number;
  plan: ExitPlan;
  allAtOnce: { receivedUsdc: number; impact: number; route: string[] };
  /** True when the whole position fits within the mode's impact limit: Igris would sell it in one swap. */
  fitsAtOnce: boolean;
  /** Extra USDC the plan keeps compared with selling everything at once, if the pool refills between tranches. */
  estSavedUsd: number;
  /** The same if half of each sale's price drop is still there at the next tranche. */
  estSavedLowUsd: number;
  /** One standard deviation of price movement on the unsold part while the plan runs. */
  priceRiskUsd: number;
  /** Selling at once, and each mode, side by side. */
  options: ExitOption[];
  recommended: ExitOption["id"];
  recommendedWhy: string;
  /** Undefined if CoinGecko's token info could not be read. */
  safety?: SafetyReport;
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
  const [snapshot, safety] = await Promise.all([fetchSnapshot(cg, input.mint, { withVolatility: true }), fetchSafety(cg, input.mint)]);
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

  // Every mode priced the same way, so the trade-off between impact and time is visible.
  const fairPerUsd = fairUsdc / plan.positionUsd;
  const options: ExitOption[] = [
    { id: "at_once", tranches: 1, etaMin: 0, impact: wholeImpact, impactCostUsd: fairUsdc * wholeImpact, priceRiskUsd: 0, totalUsd: fairUsdc * wholeImpact },
  ];
  for (const mode of ["urgent", "normal", "patient"] as Mode[]) {
    const p = mode === input.mode ? plan : planExit(snapshot, { positionTokens: input.amountTokens, mode, intervalMin: input.intervalMin, minTrancheUsd: input.minTrancheUsd });
    const impact = p.tranches === 1 ? wholeImpact : mode === input.mode ? trancheImpact : measuredImpact(await quote(Math.min(p.trancheTokens, input.amountTokens)), ref);
    const impactCostUsd = fairPerUsd * p.positionUsd * (impact + averageCarry(impact, p.tranches));
    const risk = priceRiskUsd(p.positionUsd, snapshot.hourlyVolatilityPct, p.etaMin);
    options.push({ id: mode, tranches: p.tranches, etaMin: p.etaMin, impact, impactCostUsd, priceRiskUsd: risk, totalUsd: impactCostUsd + risk });
  }
  const best = options.reduce((b, o) => (o.totalUsd < b.totalUsd ? o : b));
  const vol = snapshot.hourlyVolatilityPct;
  const recommendedWhy =
    vol === undefined
      ? "Lowest expected impact cost (CoinGecko has too few hourly candles to price the waiting risk)."
      : `Lowest impact cost plus price risk: at ${vol.toFixed(2)}% hourly volatility (CoinGecko candles), waiting longer costs more in price risk than it saves in impact past this point.`;
  const selected = options.find((o) => o.id === input.mode)!;
  const carryLow = averageCarry(trancheImpact, plan.tranches);

  return {
    snapshot,
    decimals,
    plan,
    allAtOnce: { receivedUsdc: fromBaseUnits(whole.outAmount, 6), impact: wholeImpact, route: whole.route },
    fitsAtOnce,
    estSavedUsd: fitsAtOnce ? 0 : Math.max(0, fairUsdc * (wholeImpact - trancheImpact)),
    estSavedLowUsd: fitsAtOnce ? 0 : Math.max(0, fairUsdc * (wholeImpact - trancheImpact - carryLow)),
    priceRiskUsd: fitsAtOnce ? 0 : selected.priceRiskUsd,
    options,
    recommended: best.id,
    recommendedWhy,
    safety,
    curve,
  };
}
