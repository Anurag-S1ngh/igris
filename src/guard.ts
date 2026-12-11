// Guard mode: watch a position, and exit on its own when it starts to look like a rug.
//
// Every few minutes Igris reads the token's market from CoinGecko and runs the rug check against
// the market as it was when the watch began. When the check reports danger on enough checks in a
// row (one bad data point is not enough to sell on), or the price falls below the stop-loss, Igris
// starts an urgent exit: the same checked, tranche-by-tranche sale as `igris run`.

import { assertSellable, runExit, wait, type Deps, type RunOptions, type RunSummary } from "./agent.ts";
import { fetchSnapshot, type MarketSnapshot } from "./market.ts";
import { assessRisk, type RiskReport } from "./risk.ts";
import { describeSafety, fetchSafety } from "./safety.ts";

export interface GuardOptions {
  /** Minutes between market checks. */
  checkEveryMin: number;
  /** Danger readings in a row needed before exiting. */
  confirmations: number;
  /** Exit when the price falls below this, whatever the rug check says. */
  stopLossUsd?: number;
  /** Stop watching after this many checks (failed ones included) without a trigger. */
  maxChecks?: number;
  /** Seconds between checks instead of checkEveryMin (dry runs and tests). */
  fastSec?: number;
}

export interface GuardSummary {
  checks: number;
  triggered: boolean;
  reason?: string;
  exit?: RunSummary;
  stoppedBecause: "triggered" | "max_checks" | "aborted";
}

const MAX_FAILED_CHECKS = 10;
const usd = (n: number) =>
  `$${n < 1 ? n.toPrecision(4) : n.toLocaleString("en-US", { maximumFractionDigits: n >= 1000 ? 0 : 2 })}`;

export async function guardPosition(exit: RunOptions, guard: GuardOptions, deps: Deps): Promise<GuardSummary> {
  const { cg, log, signal } = deps;
  // Settings are checked now, not when the guard fires hours later.
  if (!Number.isInteger(guard.confirmations) || guard.confirmations < 1) throw new Error("confirmations must be a whole number, 1 or more.");
  if (!(guard.checkEveryMin > 0)) throw new Error("The check interval must be more than zero.");
  if (!exit.live && exit.amountTokens === undefined) throw new Error("A dry-run guard needs the amount the exit would sell.");
  assertSellable(exit.mint);
  const pause = () => wait(guard.fastSec !== undefined ? guard.fastSec * 1000 : guard.checkEveryMin * 60_000, signal);

  const [baseline, safety] = await Promise.all([fetchSnapshot(cg, exit.mint, { withVolatility: false }), fetchSafety(cg, exit.mint)]);
  const sym = baseline.token.symbol;
  log.add(
    "start",
    `Guarding ${sym} at ${usd(baseline.priceUsd)} with ${usd(baseline.liquidityUsd)} of liquidity. ` +
      `Checking every ${guard.fastSec !== undefined ? `${guard.fastSec}s` : `${guard.checkEveryMin} min`}; ` +
      `exits after ${guard.confirmations} danger reading${guard.confirmations === 1 ? "" : "s"} in a row` +
      (guard.stopLossUsd !== undefined ? ` or a price below ${usd(guard.stopLossUsd)}` : "") +
      `. ${exit.live ? "Live: the exit will send real swaps." : "Dry run: the exit will be simulated."}`,
    { citations: baseline.citations },
  );
  if (safety) {
    log.add("safety", describeSafety(safety), { data: { level: safety.level, flags: safety.flags, info: safety.info }, citations: safety.citations });
  }

  let checks = 0;
  let streak = 0;
  let failed = 0;
  let reason: string | undefined;
  while (!reason) {
    if (signal?.aborted) return { checks, triggered: false, stoppedBecause: "aborted" };
    if (guard.maxChecks !== undefined && checks >= guard.maxChecks) {
      log.add("done", `Watched ${checks} checks: no rug signal confirmed, nothing sold.`);
      return { checks, triggered: false, stoppedBecause: "max_checks" };
    }
    await pause();
    if (signal?.aborted) return { checks, triggered: false, stoppedBecause: "aborted" };

    let now: MarketSnapshot;
    checks++;
    try {
      now = await fetchSnapshot(cg, exit.mint, { withVolatility: false });
      if (failed >= MAX_FAILED_CHECKS) log.add("watch", `Market data is back after ${failed} failed checks.`);
      failed = 0;
    } catch (err) {
      // A missed check is not a rug signal: keep watching, but say so. It still counts toward maxChecks,
      // so a capped guard cannot run forever during an outage.
      failed++;
      log.add("error", `Market check ${checks} failed (${failed} in a row): ${(err as Error).message}. Still watching.`);
      if (failed === MAX_FAILED_CHECKS) log.add("error", `CoinGecko has failed ${failed} checks in a row: the position is not being watched until it is back.`);
      continue;
    }
    const risk: RiskReport = assessRisk(baseline, now);
    streak = risk.level === "danger" ? streak + 1 : 0;

    if (guard.stopLossUsd !== undefined && now.priceUsd < guard.stopLossUsd) {
      reason = `price ${usd(now.priceUsd)} fell below the ${usd(guard.stopLossUsd)} stop-loss`;
    } else if (streak >= guard.confirmations) {
      reason = risk.signals.map((s) => s.message).join(" ");
    }

    const status =
      risk.level === "ok"
        ? `Check ${checks}: ${sym} ${usd(now.priceUsd)}, liquidity ${usd(now.liquidityUsd)}. No warning signs.`
        : `Check ${checks}: rug check ${risk.level.toUpperCase()}` +
          (risk.level === "danger" ? ` (${streak} of ${guard.confirmations} in a row)` : "") +
          `. ${risk.signals.map((s) => s.message).join(" ")}`;
    log.add(risk.level === "ok" ? "watch" : "risk", status, {
      data: { check: checks, level: risk.level, signals: risk.signals, streak, priceUsd: now.priceUsd, liquidityUsd: now.liquidityUsd },
      citations: now.citations,
    });
  }

  log.add("mode", `Trigger: ${reason.replace(/\.?$/, ".")} Starting an urgent exit now.`);
  const summary = await runExit({ ...exit, mode: "urgent", autoUrgent: true }, deps);
  return { checks, triggered: true, reason, exit: summary, stoppedBecause: "triggered" };
}
