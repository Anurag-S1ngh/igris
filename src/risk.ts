// Rug-risk check: compares the market now with the market when the exit started.
// When it reports danger, the agent switches to urgent mode and exits faster.

import type { MarketSnapshot } from "./market.ts";

export type RiskLevel = "ok" | "watch" | "danger";

export interface RiskSignal {
  id: "liquidity_pulled" | "price_crash" | "sell_pressure";
  level: Exclude<RiskLevel, "ok">;
  message: string;
  value: number;
}

export interface RiskReport {
  level: RiskLevel;
  signals: RiskSignal[];
}

export const RISK_THRESHOLDS = {
  liquidityDrop: { watch: 0.15, danger: 0.3 },
  priceDrop: { watch: 0.1, danger: 0.25 },
  /** Sellers per buyer over the last hour. */
  sellerRatio: { watch: 3 },
  /** Ignore seller ratios on fewer trades than this: a handful of trades says nothing. */
  minTradesForRatio: 20,
} as const;

const pct = (f: number) => `${(f * 100).toFixed(1)}%`;

export function assessRisk(baseline: MarketSnapshot, now: MarketSnapshot): RiskReport {
  const t = RISK_THRESHOLDS;
  const signals: RiskSignal[] = [];

  const liqDrop = baseline.liquidityUsd > 0 ? 1 - now.liquidityUsd / baseline.liquidityUsd : 0;
  if (liqDrop >= t.liquidityDrop.watch) {
    signals.push({
      id: "liquidity_pulled",
      level: liqDrop >= t.liquidityDrop.danger ? "danger" : "watch",
      value: liqDrop,
      message: `Pool liquidity fell ${pct(liqDrop)} since the exit started.`,
    });
  }

  // The larger of: the fall since the exit started, and CoinGecko's own 1-hour change.
  const sinceStart = baseline.priceUsd > 0 ? 1 - now.priceUsd / baseline.priceUsd : 0;
  const lastHour = now.priceChangePct.h1 !== undefined ? -now.priceChangePct.h1 / 100 : 0;
  const priceDrop = Math.max(sinceStart, lastHour);
  if (priceDrop >= t.priceDrop.watch) {
    signals.push({
      id: "price_crash",
      level: priceDrop >= t.priceDrop.danger ? "danger" : "watch",
      value: priceDrop,
      message: `Price is down ${pct(priceDrop)} (${pct(sinceStart)} since start, ${pct(lastHour)} over the last hour).`,
    });
  }

  const { buys, sells, buyers, sellers } = now.txH1;
  if (buys + sells >= t.minTradesForRatio) {
    const ratio = sellers / Math.max(buyers, 1);
    if (ratio >= t.sellerRatio.watch) {
      signals.push({
        id: "sell_pressure",
        level: "watch",
        value: ratio,
        message: `${sellers} wallets sold and ${buyers} bought in the last hour (${ratio.toFixed(1)} sellers per buyer).`,
      });
    }
  }

  // One danger signal, or two warnings together, is enough to act on.
  const dangers = signals.filter((s) => s.level === "danger").length;
  const level: RiskLevel = dangers > 0 || signals.length >= 2 ? "danger" : signals.length === 1 ? "watch" : "ok";
  return { level, signals };
}
