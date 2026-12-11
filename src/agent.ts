// The Igris agent: plans an exit from CoinGecko market data, checks every tranche against a live
// Jupiter quote, watches for rug signals, and sells (or simulates selling) until the position is out.

import { PublicKey, type Connection, type Keypair } from "@solana/web3.js";
import type { CoinGeckoClient } from "./coingecko.ts";
import { USDC_MINT } from "./config.ts";
import { fromBaseUnits, measuredImpact, toBaseUnits, type JupiterClient, type Quote } from "./jupiter.ts";
import type { DecisionLog } from "./log.ts";
import { fetchSnapshot, type MarketSnapshot } from "./market.ts";
import { averageCarry, CARRY_PER_TRANCHE, cpmmPriceDrop, MODES, planExit, priceRiskUsd, type ExitPlan, type Mode } from "./planner.ts";
import { assessRisk } from "./risk.ts";
import { describeSafety, fetchSafety } from "./safety.ts";
import { signAndSend, tokenBalance } from "./wallet.ts";

const USDC_DECIMALS = 6;
/** A live quote may exceed the mode's impact limit by this factor before Igris shrinks the tranche. */
const IMPACT_TOLERANCE = 1.2;
const MAX_SHRINKS = 3;
const MAX_CONSECUTIVE_HOLDS = 12;
/** Steps that fail in a row (network, rate limits, unconfirmed swaps) before the agent stops. */
const MAX_CONSECUTIVE_FAILURES = 5;
/** Stop when what is left is worth less than this. */
const DUST_USD = 0.5;

export interface RunOptions {
  mint: string;
  /** Tokens to sell. Required for a dry run; in live mode defaults to the agent wallet's balance. */
  amountTokens?: number;
  mode: Mode;
  intervalMin: number;
  minTrancheUsd: number;
  slippageBps: number;
  live: boolean;
  /** Pause while the price is below this, unless the rug check has switched Igris to urgent mode. */
  floorPriceUsd?: number;
  /** Switch to urgent mode when the rug check reports danger. */
  autoUrgent: boolean;
  /** Wait this many seconds between tranches (and before retries) instead of intervalMin. The CLI and server allow it for dry runs only. */
  fastSec?: number;
  /** Stop after this many tranches (a safety limit, and handy for demos). */
  maxTranches?: number;
  /** Only plan and compare; do not start selling. */
  planOnly?: boolean;
}

export interface Deps {
  cg: CoinGeckoClient;
  jup: JupiterClient;
  log: DecisionLog;
  conn: Connection;
  signer?: Keypair;
  signal?: AbortSignal;
  /** Sends one swap and returns its signature. Defaults to Jupiter + the agent key; replaced in tests. */
  sendSwap?: (quote: Quote) => Promise<string>;
}

export interface RunSummary {
  mode: Mode;
  tranches: number;
  soldTokens: number;
  receivedUsdc: number;
  /** Dry runs only: proceeds if half of each simulated sale's price drop is still there at the next tranche. */
  receivedUsdcLow?: number;
  avgPriceUsd: number;
  startPriceUsd: number;
  allAtOnceUsdc?: number;
  stoppedBecause: "done" | "max_tranches" | "stuck" | "failing" | "aborted" | "plan_only";
}

// Prices under $1 (memecoins trade at fractions of a cent) keep 4 significant digits.
const usd = (n: number) =>
  `$${Math.abs(n) < 1 && n !== 0 ? n.toLocaleString("en-US", { maximumSignificantDigits: 4 }) : n.toLocaleString("en-US", { maximumFractionDigits: Math.abs(n) >= 1000 ? 0 : 2 })}`;
const pct = (f: number) => `${(f * 100).toFixed(2)}%`;
const tok = (n: number, sym: string) => `${n.toLocaleString("en-US", { maximumFractionDigits: n >= 1000 ? 0 : 4 })} ${sym}`;

export function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

export async function mintDecimals(conn: Connection, mint: string, fromCoinGecko: number): Promise<number> {
  if (fromCoinGecko >= 0) return fromCoinGecko;
  const info = await conn.getParsedAccountInfo(new PublicKey(mint));
  const d = (info.value?.data as any)?.parsed?.info?.decimals;
  if (typeof d !== "number") throw new Error(`Could not read decimals for mint ${mint}`);
  return d;
}

/** Wrapped SOL: Jupiter wraps and unwraps it around a swap, so wallet balances would not show what was sold. */
export const WSOL_MINT = "So11111111111111111111111111111111111111112";

/** Igris sells tokens for USDC; it cannot sell USDC itself, or SOL (which also pays the fees). */
export function assertSellable(mint: string): void {
  if (mint === USDC_MINT) throw new Error("Igris sells tokens for USDC, so it cannot sell USDC itself.");
  if (mint === WSOL_MINT) throw new Error("Igris does not sell SOL: the agent wallet's SOL pays the swap fees.");
}

export async function runExit(opts: RunOptions, deps: Deps): Promise<RunSummary> {
  const { cg, jup, log, conn, signer, signal } = deps;
  if (opts.live && !signer) throw new Error("Live mode needs AGENT_SECRET_KEY: the dedicated wallet Igris sells from.");
  assertSellable(opts.mint);

  // 1. Read the market.
  const [baseline, safety] = await Promise.all([fetchSnapshot(cg, opts.mint, { withVolatility: true }), fetchSafety(cg, opts.mint)]);
  const sym = baseline.token.symbol;
  const decimals = await mintDecimals(conn, opts.mint, baseline.token.decimals);
  log.add(
    "start",
    `Exiting ${sym} (${baseline.token.name}) at ${usd(baseline.priceUsd)}. ${opts.live ? "LIVE: real swaps from " + signer!.publicKey.toBase58() : "Dry run: nothing is sent on chain."}`,
    { data: { mint: opts.mint, decimals, live: opts.live, topPools: baseline.topPools }, citations: baseline.citations },
  );
  if (safety) {
    log.add("safety", describeSafety(safety), { data: { level: safety.level, flags: safety.flags, info: safety.info }, citations: safety.citations });
  }

  // 2. Work out the position.
  let targetRaw: bigint;
  if (opts.live) {
    const bal = await tokenBalance(conn, signer!.publicKey, opts.mint);
    if (bal.raw === 0n) throw new Error(`Agent wallet ${signer!.publicKey.toBase58()} holds no ${sym}.`);
    const wanted = opts.amountTokens !== undefined ? toBaseUnits(opts.amountTokens, decimals) : bal.raw;
    targetRaw = wanted < bal.raw ? wanted : bal.raw;
  } else {
    if (opts.amountTokens === undefined) throw new Error("A dry run needs --amount: how many tokens to simulate selling.");
    targetRaw = toBaseUnits(opts.amountTokens, decimals);
  }
  const positionTokens = fromBaseUnits(targetRaw, decimals);

  // 3. Plan from CoinGecko data.
  let mode: Mode = opts.mode;
  const plan = planExit(baseline, { positionTokens, mode, intervalMin: opts.intervalMin, minTrancheUsd: opts.minTrancheUsd });
  logPlan(log, plan, baseline, sym);

  // 4. Check the plan against real Jupiter quotes: all at once versus one tranche.
  const refRaw = toBaseUnits(Math.max(1 / baseline.priceUsd, 10 ** -decimals), decimals) || 1n;
  const quote = (amount: bigint) => jup.quote({ inputMint: opts.mint, outputMint: USDC_MINT, amount, slippageBps: opts.slippageBps });
  const ref = await quote(refRaw);
  const whole = await quote(targetRaw);
  const firstTranche = await quote(toBaseUnits(Math.min(plan.trancheTokens, positionTokens), decimals));
  const wholeImpact = measuredImpact(whole, ref);
  const trancheImpact = measuredImpact(firstTranche, ref);
  const allAtOnceUsdc = fromBaseUnits(whole.outAmount, USDC_DECIMALS);
  const fairUsdc = positionTokens * (Number(ref.outAmount) / Number(ref.inAmount)) * 10 ** (decimals - USDC_DECIMALS);
  const savedUsd = fairUsdc * (wholeImpact - trancheImpact);
  const savedLowUsd = fairUsdc * (wholeImpact - trancheImpact - averageCarry(trancheImpact, plan.tranches));
  const riskUsd = priceRiskUsd(plan.positionUsd, baseline.hourlyVolatilityPct, plan.etaMin);
  const fitsAtOnce = wholeImpact <= MODES[mode].maxImpact;
  const riskText =
    riskUsd > 0
      ? ` While it sells, the unsold part rides the market: about ±${usd(riskUsd)} (one standard deviation over ${(plan.etaMin / 60).toFixed(1)} h at ${baseline.hourlyVolatilityPct!.toFixed(2)}% hourly volatility, CoinGecko candles).` +
        (riskUsd > savedLowUsd ? " That is more than the impact it saves: a faster mode may be the better trade." : "")
      : "";
  log.add(
    "compare",
    `Selling everything at once returns ${usd(allAtOnceUsdc)} (${pct(wholeImpact)} price impact, live Jupiter quote). ` +
      (fitsAtOnce
        ? `That is within the ${pct(MODES[mode].maxImpact)} limit, so Igris sells it in one swap.`
        : `In ${plan.tranches} tranches each costs about ${pct(trancheImpact)}, keeping roughly ${usd(Math.max(0, savedLowUsd))}–${usd(Math.max(0, savedUsd))} more ` +
          `(the lower figure assumes half of each sale's price drop is still there at the next tranche).${riskText}`),
    {
      data: {
        allAtOnce: { outUsdc: allAtOnceUsdc, measuredImpact: wholeImpact, jupiterImpact: whole.jupiterPriceImpact, route: whole.route },
        perTranche: { measuredImpact: trancheImpact, jupiterImpact: firstTranche.jupiterPriceImpact, route: firstTranche.route },
        modelImpact: { allAtOnce: plan.estImpactAllAtOnce, perTranche: plan.estImpactPerTranche },
        estSavedUsd: savedUsd,
        estSavedLowUsd: savedLowUsd,
        priceRiskUsd: riskUsd,
        hourlyVolatilityPct: baseline.hourlyVolatilityPct,
      },
    },
  );

  const summary: RunSummary = {
    mode,
    tranches: 0,
    soldTokens: 0,
    receivedUsdc: 0,
    avgPriceUsd: 0,
    startPriceUsd: baseline.priceUsd,
    allAtOnceUsdc,
    stoppedBecause: "plan_only",
  };
  if (opts.planOnly) return summary;

  // 5. Sell, one checked tranche at a time.
  //
  // Live, what has been sold and received is read from the wallet's balances, never from quotes:
  // a swap whose confirmation timed out but which landed is then still counted, and never sold twice.
  // Sales are added up step by step from balance changes, so tokens deposited mid-run (the dashboard's
  // Fund button stays usable) never make the agent forget what it already sold.
  let soldRaw = 0n;
  let usdcRaw = 0n;
  // Dry runs quote every tranche on the live market, which never sees the earlier simulated sales.
  // usdcLow is the pessimistic count: each sale also pays the price drop of the earlier ones that
  // has not recovered, with CARRY_PER_TRANCHE of it left at each next tranche.
  let usdcLow = 0;
  let carried = 0;
  let holds = 0;
  let failures = 0;
  let snap: MarketSnapshot = baseline;
  const pause = (min: number) => wait(opts.fastSec !== undefined ? opts.fastSec * 1000 : min * 60_000, signal);
  let lastTokenRaw = opts.live ? (await tokenBalance(conn, signer!.publicKey, opts.mint)).raw : 0n;
  let lastUsdcRaw = opts.live ? (await tokenBalance(conn, signer!.publicKey, USDC_MINT)).raw : 0n;
  /** Reads both balances and books any fall in the token and rise in USDC since the last read. */
  const syncFromChain = async (): Promise<{ tokenRaw: bigint; soldDelta: bigint; usdcDelta: bigint }> => {
    const tokenRaw = (await tokenBalance(conn, signer!.publicKey, opts.mint)).raw;
    const usdcNow = (await tokenBalance(conn, signer!.publicKey, USDC_MINT)).raw;
    const soldDelta = lastTokenRaw > tokenRaw ? lastTokenRaw - tokenRaw : 0n;
    const usdcDelta = usdcNow > lastUsdcRaw ? usdcNow - lastUsdcRaw : 0n;
    soldRaw += soldDelta;
    usdcRaw += usdcDelta;
    lastTokenRaw = tokenRaw;
    lastUsdcRaw = usdcNow;
    return { tokenRaw, soldDelta, usdcDelta };
  };
  const sendSwap = deps.sendSwap ?? (async (q: Quote) => {
    const tx = await jup.buildSwap(q, signer!.publicKey.toBase58());
    return signAndSend(conn, signer!, tx.swapTransaction, tx.lastValidBlockHeight);
  });

  for (let i = 0; ; i++) {
    if (signal?.aborted) {
      summary.stoppedBecause = "aborted";
      break;
    }
    if (failures >= MAX_CONSECUTIVE_FAILURES) {
      summary.stoppedBecause = "failing";
      log.add("error", `${failures} steps failed in a row. Stopping so nothing is sold blind; run again once the problem clears.`);
      break;
    }
    try {
      let remainingRaw: bigint;
      if (opts.live) {
        // Books anything that landed since the last read (such as a swap whose confirmation timed out).
        const bal = (await syncFromChain()).tokenRaw;
        remainingRaw = targetRaw > soldRaw ? targetRaw - soldRaw : 0n;
        if (bal < remainingRaw) remainingRaw = bal;
      } else {
        remainingRaw = targetRaw - soldRaw;
      }
      const remainingTokens = fromBaseUnits(remainingRaw, decimals);
      if (remainingRaw <= 0n || remainingTokens * snap.priceUsd < DUST_USD) {
        summary.stoppedBecause = "done";
        break;
      }
      if (opts.maxTranches !== undefined && summary.tranches >= opts.maxTranches) {
        summary.stoppedBecause = "max_tranches";
        break;
      }
      if (holds >= MAX_CONSECUTIVE_HOLDS) {
        summary.stoppedBecause = "stuck";
        log.add("error", `Held ${holds} times in a row: the market cannot take a sale within the limits. Stopping; nothing more is sold.`);
        break;
      }

      // Fresh market data before every tranche after the first.
      if (i > 0) snap = await fetchSnapshot(cg, opts.mint, { withVolatility: false });

      const risk = assessRisk(baseline, snap);
      if (risk.level !== "ok") {
        log.add("risk", `Rug check: ${risk.level.toUpperCase()}. ${risk.signals.map((s) => s.message).join(" ")}`, {
          data: { level: risk.level, signals: risk.signals },
          citations: snap.citations,
        });
      }
      if (risk.level === "danger" && opts.autoUrgent && mode !== "urgent") {
        mode = "urgent";
        summary.mode = mode;
        log.add("mode", `Switching to urgent mode: up to ${pct(MODES.urgent.maxImpact)} impact per tranche to get out before it gets worse.`);
      }

      if (opts.floorPriceUsd !== undefined && snap.priceUsd < opts.floorPriceUsd && mode !== "urgent") {
        holds++;
        log.add("hold", `Price ${usd(snap.priceUsd)} is below your floor of ${usd(opts.floorPriceUsd)}. Waiting.`, { citations: snap.citations });
        await pause(opts.intervalMin);
        continue;
      }

      // Size this tranche from current data, then confirm it with a live quote.
      const p = planExit(snap, { positionTokens: remainingTokens, mode, intervalMin: opts.intervalMin, minTrancheUsd: opts.minTrancheUsd });
      const limit = MODES[mode].maxImpact;
      let sizeRaw = toBaseUnits(Math.min(p.trancheTokens, remainingTokens), decimals);
      // Fold a leftover too small to sell on its own into this tranche, so no dust is stranded.
      if (sizeRaw > remainingRaw || fromBaseUnits(remainingRaw - sizeRaw, decimals) * snap.priceUsd < DUST_USD) sizeRaw = remainingRaw;
      const refNow = await quote(refRaw);
      let q: Quote;
      let impact: number;
      // If the market can take everything that is left within the limit right now, splitting it
      // further only adds fees and waiting: sell the rest in one go.
      const rest = sizeRaw < remainingRaw ? await quote(remainingRaw) : undefined;
      const restImpact = rest ? measuredImpact(rest, refNow) : Infinity;
      if (rest && restImpact <= limit) {
        log.add(
          "quote",
          `Live quote: the remaining ${tok(remainingTokens, sym)} can go at once for ${pct(restImpact)} impact (limit ${pct(limit)}). ` +
            `Splitting it further would only add fees and time.`,
          { data: { impact: restImpact, limit } },
        );
        q = rest;
        impact = restImpact;
        sizeRaw = remainingRaw;
      } else {
        q = await quote(sizeRaw);
        impact = measuredImpact(q, refNow);
      }
      for (let s = 0; impact > limit * IMPACT_TOLERANCE && s < MAX_SHRINKS; s++) {
        const half = sizeRaw / 2n;
        if (half === 0n) break;
        log.add("quote", `Live quote shows ${pct(impact)} impact for ${tok(fromBaseUnits(sizeRaw, decimals), sym)}, above the ${pct(limit)} limit. Halving the tranche.`);
        sizeRaw = half;
        q = await quote(sizeRaw);
        impact = measuredImpact(q, refNow);
      }
      if (impact > limit * IMPACT_TOLERANCE) {
        holds++;
        log.add("hold", `Even a smaller tranche would cost ${pct(impact)} in price impact (limit ${pct(limit)}). Waiting for liquidity to come back.`, {
          data: { impact, limit },
          citations: snap.citations,
        });
        await pause(opts.intervalMin);
        continue;
      }
      holds = 0;

      const n = summary.tranches + 1;
      let soldTokens = fromBaseUnits(q.inAmount, decimals);
      let gotUsdc = fromBaseUnits(q.outAmount, USDC_DECIMALS);
      let signature: string | undefined;
      if (opts.live) {
        signature = await sendSwap(q);
        // Record what actually moved, from the chain.
        // A confirmed ExactIn swap spent exactly the quoted input: book it directly, so a deposit landing
        // in the same window cannot hide it. The chain read then books anything beyond that (such as an
        // earlier swap that landed late) and the USDC that actually arrived.
        soldRaw += q.inAmount;
        lastTokenRaw = lastTokenRaw > q.inAmount ? lastTokenRaw - q.inAmount : 0n;
        const moved = await syncFromChain();
        soldTokens = fromBaseUnits(q.inAmount + moved.soldDelta, decimals);
        gotUsdc = fromBaseUnits(moved.usdcDelta, USDC_DECIMALS);
      } else {
        soldRaw += q.inAmount;
        usdcRaw += q.outAmount;
        usdcLow += gotUsdc * (1 - carried);
        carried = CARRY_PER_TRANCHE * (carried + cpmmPriceDrop(impact));
      }
      summary.tranches = n;
      failures = 0;

      log.add(
        "sell",
        `${opts.live ? "Sold" : "Simulated sale"} #${n}: ${tok(soldTokens, sym)} for ${usd(gotUsdc)} at ${pct(impact)} impact ` +
          `(limit ${pct(limit)}, ${mode} mode). Sized from ${usd(snap.liquidityUsd)} liquidity and ${usd(p.paceVolumeH1Usd)}/h volume.`,
        {
          signature,
          data: {
            tranche: n,
            mode,
            soldTokens,
            receivedUsdc: gotUsdc,
            measuredImpact: impact,
            jupiterImpact: q.jupiterPriceImpact,
            route: q.route,
            binding: p.binding,
            remainingTokens: fromBaseUnits(targetRaw > soldRaw ? targetRaw - soldRaw : 0n, decimals),
            explorer: signature ? `https://solscan.io/tx/${signature}` : undefined,
          },
          citations: snap.citations,
        },
      );

      if (targetRaw > soldRaw) await pause(opts.intervalMin);
    } catch (err) {
      // A failed step (network, rate limit, a swap that did not confirm) must not end an exit that
      // may run for hours. Nothing is assumed: live, the next step re-reads the balances first.
      failures++;
      const backoffSec = opts.fastSec ?? Math.min(30 * 2 ** (failures - 1), opts.intervalMin * 60);
      log.add(
        "error",
        `Step failed (${failures}/${MAX_CONSECUTIVE_FAILURES}): ${(err as Error).message}. ` +
          `${opts.live ? "Balances are re-read from the chain before anything else is sold. " : ""}Retrying in ${backoffSec}s.`,
      );
      await wait(backoffSec * 1000, signal);
    }
  }

  summary.soldTokens = fromBaseUnits(soldRaw, decimals);
  summary.receivedUsdc = fromBaseUnits(usdcRaw, USDC_DECIMALS);
  summary.avgPriceUsd = summary.soldTokens > 0 ? summary.receivedUsdc / summary.soldTokens : 0;
  if (!opts.live) summary.receivedUsdcLow = usdcLow;

  const diff = summary.receivedUsdc - allAtOnceUsdc;
  const full = summary.stoppedBecause === "done" && soldRaw === targetRaw && summary.tranches > 1;
  const diffLow = usdcLow - allAtOnceUsdc;
  const more = (d: number) => `${usd(Math.abs(d))} ${d >= 0 ? "more" : "less"}`;
  const vsOneShot = !full
    ? ""
    : opts.live
      ? ` Selling it all at once would have returned ${usd(allAtOnceUsdc)}: Igris got ${more(diff)}.`
      : ` Selling it all at once would have returned ${usd(allAtOnceUsdc)}: Igris got ${more(diff)} on live quotes, ` +
        `or ${more(diffLow)} if half of each sale's price drop was still there at the next tranche.`;
  const dryNote = opts.live ? "" : " (Dry run: nothing was sent; each tranche was quoted on the live market.)";
  log.add(
    "done",
    `Stopped (${summary.stoppedBecause}). Sold ${tok(summary.soldTokens, sym)} in ${summary.tranches} ${summary.tranches === 1 ? "swap" : "tranches"} for ${usd(summary.receivedUsdc)}, ` +
      `average ${usd(summary.avgPriceUsd)} against ${usd(summary.startPriceUsd)} at the start.${vsOneShot}${dryNote}`,
    { data: { ...summary } },
  );
  return summary;
}

function logPlan(log: DecisionLog, plan: ExitPlan, snap: MarketSnapshot, sym: string): void {
  log.add(
    "plan",
    plan.tranches === 1
      ? `Plan (${plan.mode}): sell ${tok(plan.positionTokens, sym)} (${usd(plan.positionUsd)}) in a single swap: it fits within the impact limit.`
      : `Plan (${plan.mode}): sell ${tok(plan.positionTokens, sym)} (${usd(plan.positionUsd)}) in ${plan.tranches} tranches of about ` +
        `${usd(plan.trancheUsd)}, one every ${plan.intervalMin} min, done in about ${Math.round(plan.etaMin)} min.`,
    {
      data: {
        reasoning: plan.reasoning,
        warnings: plan.warnings,
        limits: plan.limits,
        depthCapUsd: plan.depthCapUsd,
        volumeCapUsd: plan.volumeCapUsd,
        binding: plan.binding,
        estImpactPerTranche: plan.estImpactPerTranche,
        estImpactAllAtOnce: plan.estImpactAllAtOnce,
        hourlyVolatilityPct: snap.hourlyVolatilityPct,
      },
      citations: snap.citations,
    },
  );
}
