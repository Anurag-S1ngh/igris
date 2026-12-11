// Exit planning: how big each sale can be, and how often, given real pool depth and trading volume.
// Pure functions, no I/O, so every number in a plan can be tested and explained.

import type { MarketSnapshot } from "./market.ts";

export type Mode = "patient" | "normal" | "urgent";

export interface ModeLimits {
  /** Highest price impact one tranche may cause, as a fraction (0.01 = 1%). */
  maxImpact: number;
  /** Largest share of the market's normal trading volume Igris may be, as a fraction. */
  participation: number;
}

export const MODES: Record<Mode, ModeLimits> = {
  patient: { maxImpact: 0.005, participation: 0.05 },
  normal: { maxImpact: 0.01, participation: 0.1 },
  // Used when the rug-risk check fires: getting out matters more than the price.
  urgent: { maxImpact: 0.03, participation: 0.25 },
};

export interface PlanInput {
  positionTokens: number;
  mode: Mode;
  /** Minutes between tranches. */
  intervalMin: number;
  /** Tranches smaller than this are not worth the transaction fees. */
  minTrancheUsd: number;
}

export interface ExitPlan {
  mode: Mode;
  limits: ModeLimits;
  priceUsd: number;
  positionTokens: number;
  positionUsd: number;
  /** Liquidity on the token's side of the pools: what a sale is absorbed by. */
  sellSideDepthUsd: number;
  /** Hourly volume the pace is based on. */
  paceVolumeH1Usd: number;
  depthCapUsd: number;
  volumeCapUsd: number;
  binding: "depth" | "volume" | "position" | "min_size";
  trancheUsd: number;
  trancheTokens: number;
  tranches: number;
  intervalMin: number;
  etaMin: number;
  /** Price impact one tranche is expected to have, from the pool-depth model. */
  estImpactPerTranche: number;
  /** Price impact of selling everything at once, from the same model. */
  estImpactAllAtOnce: number;
  warnings: string[];
  reasoning: string[];
}

/** Price impact of selling `sellUsd` into `depthUsd` of liquidity on a constant-product pool. */
export function cpmmImpact(sellUsd: number, depthUsd: number): number {
  if (sellUsd <= 0) return 0;
  if (depthUsd <= 0) return 1;
  return sellUsd / (depthUsd + sellUsd);
}

/** The largest sale whose constant-product price impact stays at or under `maxImpact`. */
export function maxSellForImpact(maxImpact: number, depthUsd: number): number {
  if (maxImpact <= 0 || maxImpact >= 1) throw new RangeError("maxImpact must be between 0 and 1");
  return (maxImpact * depthUsd) / (1 - maxImpact);
}

const usd = (n: number) =>
  n >= 1_000_000 ? `$${(n / 1_000_000).toFixed(2)}M` : n >= 1_000 ? `$${(n / 1_000).toFixed(1)}k` : `$${n.toFixed(2)}`;
const pct = (f: number) => `${(f * 100).toFixed(2)}%`;

export function planExit(market: Pick<MarketSnapshot, "priceUsd" | "liquidityUsd" | "volumeUsd">, input: PlanInput): ExitPlan {
  const { positionTokens, mode, intervalMin, minTrancheUsd } = input;
  if (!(positionTokens > 0)) throw new RangeError("positionTokens must be positive");
  if (!(intervalMin > 0)) throw new RangeError("intervalMin must be positive");
  if (!(market.priceUsd > 0)) throw new Error("CoinGecko returned no price for this token");

  const limits = MODES[mode];
  const warnings: string[] = [];
  const reasoning: string[] = [];
  const positionUsd = positionTokens * market.priceUsd;

  // A pool holds two tokens; a sale is absorbed by the half that is not our token.
  // Treating that as constant-product depth is conservative for concentrated-liquidity pools near
  // the current price, and every tranche is re-checked against a live Jupiter quote before it is sent.
  const sellSideDepthUsd = market.liquidityUsd / 2;
  const depthCapUsd = maxSellForImpact(limits.maxImpact, sellSideDepthUsd);
  reasoning.push(
    `Pools hold ${usd(market.liquidityUsd)}, so about ${usd(sellSideDepthUsd)} on the side that absorbs a sale. ` +
      `Keeping impact at or under ${pct(limits.maxImpact)} caps one sale at ${usd(depthCapUsd)}.`,
  );

  const all24h = market.volumeUsd.allMarkets24h;
  let paceVolumeH1Usd: number;
  let paceText: string;
  if (all24h !== undefined && all24h > market.volumeUsd.h24) {
    // A listed coin trades mostly outside the onchain pools (exchanges, market makers). Arbitrage
    // carries a DEX sale into those markets, so its pace is set by the coin's whole market.
    paceVolumeH1Usd = all24h / 24;
    paceText =
      `Across all markets it trades ${usd(all24h)} a day, ${usd(market.volumeUsd.h24)} of it in onchain pools; ` +
      `arbitrage spreads a sale across all of it, so the pace is set by an average hour, ${usd(paceVolumeH1Usd)}.`;
  } else {
    // Pace against the lower of the last hour and an average hour, so a single burst of volume
    // (often the very move that makes holders want out) does not make Igris oversize.
    const avgHourUsd = market.volumeUsd.h24 / 24;
    paceVolumeH1Usd = market.volumeUsd.h1 > 0 ? Math.min(market.volumeUsd.h1, avgHourUsd) : avgHourUsd / 2;
    paceText = `It trades ${usd(market.volumeUsd.h1)} in the last hour against ${usd(avgHourUsd)} in an average hour; pacing on ${usd(paceVolumeH1Usd)}/h.`;
  }
  const volumeCapUsd = limits.participation * paceVolumeH1Usd * (intervalMin / 60);
  reasoning.push(`${paceText} Being at most ${pct(limits.participation)} of that volume caps a sale every ${intervalMin} min at ${usd(volumeCapUsd)}.`);

  let trancheUsd = Math.min(depthCapUsd, volumeCapUsd, positionUsd);
  let binding: ExitPlan["binding"] =
    trancheUsd === positionUsd ? "position" : trancheUsd === depthCapUsd ? "depth" : "volume";

  if (trancheUsd < minTrancheUsd) {
    const floor = Math.min(minTrancheUsd, positionUsd);
    if (floor > trancheUsd) {
      warnings.push(
        `This market is too thin for the ${mode} limits: the safe size is ${usd(trancheUsd)}, below the ${usd(minTrancheUsd)} minimum. ` +
          `Tranches are raised to ${usd(floor)}, so impact will exceed the target.`,
      );
      trancheUsd = floor;
      binding = "min_size";
    }
  }

  const tranches = Math.ceil(positionUsd / trancheUsd - 1e-9);
  const etaMin = (tranches - 1) * intervalMin;
  const estImpactPerTranche = cpmmImpact(trancheUsd, sellSideDepthUsd);
  const estImpactAllAtOnce = cpmmImpact(positionUsd, sellSideDepthUsd);

  if (binding === "position") {
    reasoning.push(`The whole position (${usd(positionUsd)}) fits inside one safe sale, so it can go at once.`);
  } else {
    reasoning.push(
      `Selling ${usd(trancheUsd)} at a time (${binding === "min_size" ? "minimum size" : `limited by ${binding}`}) takes ${tranches} sales over about ${Math.round(etaMin)} min.`,
    );
  }
  if (etaMin > 24 * 60) {
    warnings.push(`At these limits the exit takes ${(etaMin / 60).toFixed(1)} hours. Consider a faster mode or accept more impact.`);
  }

  return {
    mode,
    limits,
    priceUsd: market.priceUsd,
    positionTokens,
    positionUsd,
    sellSideDepthUsd,
    paceVolumeH1Usd,
    depthCapUsd,
    volumeCapUsd,
    binding,
    trancheUsd,
    trancheTokens: trancheUsd / market.priceUsd,
    tranches,
    intervalMin,
    etaMin,
    estImpactPerTranche,
    estImpactAllAtOnce,
    warnings,
    reasoning,
  };
}

// ---------- costs that splitting a sale brings with it ----------

/**
 * Share of each sale's price drop assumed still present at the next tranche. Splitting only beats a
 * single swap if the pool refills between sales (arbitrage, new buyers); this is the pessimistic case.
 */
export const CARRY_PER_TRANCHE = 0.5;

/**
 * How far the pool price falls after a sale with execution impact `f` on a constant-product pool.
 * The average price paid is (1 - f) of the starting price; the price left behind is (1 - f)^2.
 */
export function cpmmPriceDrop(f: number): number {
  const c = Math.min(Math.max(f, 0), 1);
  return 1 - (1 - c) ** 2;
}

/**
 * Average extra price drop each tranche meets from earlier sales that the market has not yet absorbed,
 * with CARRY_PER_TRANCHE of the drop left at each next tranche. 0 for a single swap.
 */
export function averageCarry(trancheImpact: number, tranches: number, carry = CARRY_PER_TRANCHE): number {
  if (tranches <= 1) return 0;
  const drop = cpmmPriceDrop(trancheImpact);
  let c = 0;
  let sum = 0;
  for (let k = 0; k < tranches; k++) {
    sum += c;
    c = carry * (c + drop);
  }
  return sum / tranches;
}

/**
 * One standard deviation of what the unsold part of the position can gain or lose while the exit runs.
 * Selling evenly over T hours, the average sale price drifts with variance sigma^2 * T / 3, so the
 * proceeds move by about positionUsd * sigma * sqrt(T / 3), where sigma is the hourly volatility.
 */
export function priceRiskUsd(positionUsd: number, hourlyVolatilityPct: number | undefined, etaMin: number): number {
  if (hourlyVolatilityPct === undefined || !(etaMin > 0)) return 0;
  return positionUsd * (hourlyVolatilityPct / 100) * Math.sqrt(etaMin / 60 / 3);
}
