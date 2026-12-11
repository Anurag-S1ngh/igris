// Igris as an MCP server: lets any AI agent (Claude Desktop, Claude Code, Cursor, ...) plan an exit,
// check a token's market, and run the exit agent as a dry run.
//
// Live swaps are deliberately not exposed here: an AI assistant can plan and simulate, but real
// selling stays behind the CLI or the dashboard, where a person starts it.

import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { Connection, PublicKey } from "@solana/web3.js";
import { fileURLToPath } from "node:url";
import * as z from "zod/v4";
import { runExit, type RunSummary } from "./agent.ts";
import { analyze } from "./analysis.ts";
import { describeSafety, fetchSafety } from "./safety.ts";
import { createCoinGecko } from "./coingecko.ts";
import { loadConfig } from "./config.ts";
import { createJupiter } from "./jupiter.ts";
import { DecisionLog } from "./log.ts";
import { guardPosition } from "./guard.ts";
import { fetchSnapshot } from "./market.ts";
import type { Mode } from "./planner.ts";
import { assessRisk } from "./risk.ts";

// MCP clients start this process from their own working directory, so paths are resolved from here.
const ROOT = fileURLToPath(new URL("..", import.meta.url));
try {
  process.loadEnvFile(`${ROOT}.env`);
} catch {
  /* no .env: the environment must already hold COINGECKO_API_KEY */
}

const cfg = loadConfig();
const cg = createCoinGecko(cfg.coingecko);
const jup = createJupiter(cfg.jupiter);
const conn = new Connection(cfg.rpcUrl, "confirmed");

const mintSchema = z
  .string()
  .describe("Solana token mint address of the token to sell")
  .refine((v) => {
    try {
      new PublicKey(v);
      return true;
    } catch {
      return false;
    }
  }, "not a valid Solana address");
const modeSchema = z
  .enum(["patient", "normal", "urgent"])
  .default("normal")
  .describe("patient: max 0.5% price impact per tranche; normal: 1%; urgent: 3%");

const usd = (n: number) =>
  `$${n < 1 ? n.toPrecision(4) : n.toLocaleString("en-US", { maximumFractionDigits: n >= 1000 ? 0 : 2 })}`;
const runId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const pct = (f: number) => `${(f * 100).toFixed(2)}%`;
const text = (t: string, structuredContent?: Record<string, unknown>) => ({ content: [{ type: "text" as const, text: t }], structuredContent });

const server = new McpServer({ name: "igris", version: "0.1.0" });

server.registerTool(
  "plan_exit",
  {
    title: "Plan a token exit",
    description:
      "Shows what selling a Solana token position all at once would cost in price impact (from a live Jupiter quote), " +
      "and Igris's plan to sell it in tranches sized to real pool depth and trading volume (CoinGecko onchain data). " +
      "Returns the plan, the money it saves, the reasoning and the CoinGecko numbers behind it. Sends nothing.",
    inputSchema: z.object({
      mint: mintSchema,
      amount: z.number().positive().describe("Number of tokens to sell"),
      mode: modeSchema,
      interval_minutes: z.number().min(1).max(240).default(5).describe("Minutes between tranches"),
    }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ mint, amount, mode, interval_minutes }) => {
    const a = await analyze(
      { cg, jup, conn },
      { mint, amountTokens: amount, mode: mode as Mode, intervalMin: interval_minutes, minTrancheUsd: 5, slippageBps: 100 },
    );
    const { plan: p, snapshot: s } = a;
    const lines = [
      `${amount.toLocaleString("en-US")} ${s.token.symbol} (${s.token.name}) at ${usd(s.priceUsd)}: a ${usd(p.positionUsd)} position.`,
      `Selling it all at once: ${usd(a.allAtOnce.receivedUsdc)} back, ${pct(a.allAtOnce.impact)} price impact (live Jupiter quote).`,
      a.fitsAtOnce
        ? `That is within the ${pct(p.limits.maxImpact)} ${mode} limit, so Igris would sell it in one swap.`
        : `Igris plan (${mode}): ${p.tranches} tranches of about ${usd(p.trancheUsd)}, one every ${p.intervalMin} min, ` +
          `about ${(p.etaMin / 60).toFixed(1)} h in all, roughly ${pct(p.estImpactPerTranche)} impact each. ` +
          `Keeps about ${usd(a.estSavedLowUsd)}–${usd(a.estSavedUsd)} more than selling at once` +
          (a.priceRiskUsd > 0 ? `, with about ±${usd(a.priceRiskUsd)} of price risk on the unsold part while it runs.` : "."),
      "",
      "Options (impact cost from live quotes, price risk = 1 standard deviation from CoinGecko hourly volatility):",
      ...a.options.map(
        (o) =>
          `- ${o.id}${o.id === a.recommended ? " (recommended)" : ""}: ${o.tranches} sale${o.tranches === 1 ? "" : "s"}, ${(o.etaMin / 60).toFixed(1)} h, ` +
          `impact cost ${usd(o.impactCostUsd)}, price risk ${o.priceRiskUsd > 0 ? `±${usd(o.priceRiskUsd)}` : "none"}, total ${usd(o.totalUsd)}`,
      ),
      a.recommendedWhy,
      "",
      a.safety ? describeSafety(a.safety) : "Token safety: CoinGecko token info unavailable.",
      "",
      "Why:",
      ...p.reasoning.map((r) => `- ${r}`),
      ...p.warnings.map((w) => `- Warning: ${w}`),
      "",
      "Data: CoinGecko onchain API (pools, volume, candles) and Jupiter quotes.",
    ];
    return text(lines.join("\n"), {
      token: s.token,
      priceUsd: s.priceUsd,
      positionUsd: p.positionUsd,
      allAtOnce: a.allAtOnce,
      fitsAtOnce: a.fitsAtOnce,
      plan: { mode: p.mode, tranches: p.tranches, trancheUsd: p.trancheUsd, intervalMin: p.intervalMin, etaMin: p.etaMin, binding: p.binding },
      estSavedUsd: a.estSavedUsd,
      estSavedLowUsd: a.estSavedLowUsd,
      priceRiskUsd: a.priceRiskUsd,
      options: a.options,
      recommended: a.recommended,
      safety: a.safety,
      citations: [...s.citations, ...(a.safety?.citations ?? [])],
    });
  },
);

server.registerTool(
  "check_market",
  {
    title: "Check a token's market and rug signals",
    description:
      "Reads a Solana token's live market from CoinGecko onchain data: price, liquidity across pools, onchain and all-market volume, " +
      "buys and sells in the last hour, warning signs (a price crash over the last hour, heavy sell pressure), and token safety " +
      "(mint and freeze authority, holder concentration, honeypot flag, GeckoTerminal score).",
    inputSchema: z.object({ mint: mintSchema }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ mint }) => {
    const [s, safety] = await Promise.all([fetchSnapshot(cg, mint, { withVolatility: true }), fetchSafety(cg, mint)]);
    // With one snapshot, the check can only see what CoinGecko's own windows show: the last hour.
    const risk = assessRisk(s, s);
    const lines = [
      `${s.token.symbol} (${s.token.name}) at ${usd(s.priceUsd)}`,
      `Liquidity: ${usd(s.liquidityUsd)} across ${s.topPools.length >= 5 ? "5+" : s.topPools.length} pools (deepest: ${s.topPools[0]?.dex} ${usd(s.topPools[0]?.reserveUsd ?? 0)})`,
      `Onchain volume: ${usd(s.volumeUsd.h1)} last hour, ${usd(s.volumeUsd.h24)} 24h` +
        (s.volumeUsd.allMarkets24h ? `; all markets: ${usd(s.volumeUsd.allMarkets24h)} 24h` : ""),
      `Last hour: ${s.txH1.buys} buys / ${s.txH1.sells} sells (${s.txH1.buyers} buyers, ${s.txH1.sellers} sellers)`,
      `Price change: ${s.priceChangePct.h1 ?? "?"}% 1h, ${s.priceChangePct.h24 ?? "?"}% 24h` +
        (s.hourlyVolatilityPct !== undefined ? `; hourly volatility ${s.hourlyVolatilityPct.toFixed(2)}%` : ""),
      risk.signals.length ? `Warning signs (${risk.level}): ${risk.signals.map((x) => x.message).join(" ")}` : "No warning signs in the last hour.",
      safety ? describeSafety(safety) : "Token safety: CoinGecko token info unavailable.",
    ];
    return text(lines.join("\n"), { snapshot: s, risk, safety });
  },
);

// ---- dry runs ----

interface Run {
  log: DecisionLog;
  abort: AbortController;
  status: "running" | "finished" | "failed";
  summary?: RunSummary;
}
const runs = new Map<string, Run>();

server.registerTool(
  "start_dry_run",
  {
    title: "Start a simulated exit",
    description:
      "Runs the Igris exit agent as a dry run: it reads the live market before every tranche, checks each one against a live " +
      "Jupiter quote, watches for rug signals, and logs every decision, but sends no transactions. Returns a run_id for get_run.",
    inputSchema: z.object({
      mint: mintSchema,
      amount: z.number().positive().describe("Number of tokens to simulate selling"),
      mode: modeSchema,
      seconds_between_tranches: z.number().min(0).max(60).default(2).describe("Wait between simulated tranches, to keep the run short"),
      max_tranches: z.number().int().min(1).max(500).optional().describe("Stop after this many tranches"),
    }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ mint, amount, mode, seconds_between_tranches, max_tranches }) => {
    const id = runId("run");
    const run: Run = { log: new DecisionLog(`${ROOT}logs`, id), abort: new AbortController(), status: "running" };
    runs.set(id, run);
    runExit(
      {
        mint,
        amountTokens: amount,
        mode: mode as Mode,
        intervalMin: 5,
        minTrancheUsd: 5,
        slippageBps: 100,
        live: false,
        autoUrgent: true,
        fastSec: seconds_between_tranches,
        maxTranches: max_tranches,
      },
      { cg, jup, conn, log: run.log, signal: run.abort.signal },
    )
      .then((s) => {
        run.summary = s;
        run.status = "finished";
      })
      .catch((err: Error) => {
        run.status = "failed";
        run.log.add("error", err.message);
      });
    return text(`Started dry run ${id}. Call get_run with this run_id to follow it.`, { run_id: id });
  },
);

server.registerTool(
  "start_guard",
  {
    title: "Guard a position (simulated)",
    description:
      "Watches a token's market on CoinGecko and runs the rug check every few seconds. On two danger readings in a row " +
      "(liquidity pulled, a price crash, heavy sell pressure) or a price below the stop-loss, it starts an urgent exit, simulated: " +
      "nothing is sent. Returns a run_id for get_run.",
    inputSchema: z.object({
      mint: mintSchema,
      amount: z.number().positive().describe("Number of tokens the exit would sell"),
      stop_loss_usd: z.number().positive().optional().describe("Exit when the price falls below this"),
      seconds_between_checks: z.number().min(2).max(300).default(10),
      max_checks: z.number().int().min(1).max(500).default(60).describe("Stop watching after this many checks"),
    }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ mint, amount, stop_loss_usd, seconds_between_checks, max_checks }) => {
    const id = runId("guard");
    const run: Run = { log: new DecisionLog(`${ROOT}logs`, id), abort: new AbortController(), status: "running" };
    runs.set(id, run);
    guardPosition(
      { mint, amountTokens: amount, mode: "urgent", intervalMin: 5, minTrancheUsd: 5, slippageBps: 100, live: false, autoUrgent: true, fastSec: 2 },
      { checkEveryMin: 2, confirmations: 2, stopLossUsd: stop_loss_usd, maxChecks: max_checks, fastSec: seconds_between_checks },
      { cg, jup, conn, log: run.log, signal: run.abort.signal },
    )
      .then((g) => {
        run.summary = g.exit;
        run.status = "finished";
      })
      .catch((err: Error) => {
        run.status = "failed";
        run.log.add("error", err.message);
      });
    return text(`Guarding. Call get_run with run_id ${id} to see each check and whether the guard fired.`, { run_id: id });
  },
);

server.registerTool(
  "get_run",
  {
    title: "Follow a dry run",
    description: "Returns a dry run's status and its decision log: every plan, quote, sale, hold and rug check, with the data behind it.",
    inputSchema: z.object({
      run_id: z.string(),
      last: z.number().int().min(1).max(200).default(20).describe("How many of the most recent log entries to return"),
    }),
    annotations: { readOnlyHint: true },
  },
  async ({ run_id, last }) => {
    const run = runs.get(run_id);
    if (!run) throw new Error(`No run ${run_id} in this session.`);
    const entries = run.log.entries.slice(-last);
    const lines = [`Run ${run_id}: ${run.status}.`, ...entries.map((e) => `[${e.t.slice(11, 19)}] ${e.kind.toUpperCase()}: ${e.summary}`)];
    return text(lines.join("\n"), { status: run.status, summary: run.summary, entries: entries.map(({ t, kind, summary, data }) => ({ t, kind, summary, data })) });
  },
);

server.registerTool(
  "stop_run",
  {
    title: "Stop a dry run",
    description: "Stops a running dry run or guard after its current step.",
    inputSchema: z.object({ run_id: z.string() }),
  },
  async ({ run_id }) => {
    const run = runs.get(run_id);
    if (!run) throw new Error(`No run ${run_id} in this session.`);
    run.abort.abort();
    return text(`Stopping ${run_id}.`);
  },
);

await server.connect(new StdioServerTransport());
