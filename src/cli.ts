#!/usr/bin/env node
// igris plan  — read the market and show the exit plan, checked against live Jupiter quotes.
// igris run   — run the exit agent (a dry run unless --live is given).
// igris watch — guard a position and exit on its own if it starts to look like a rug.

import { Connection, PublicKey } from "@solana/web3.js";
import { parseArgs } from "node:util";
import { runExit, type RunOptions } from "./agent.ts";
import { createCoinGecko } from "./coingecko.ts";
import { loadConfig } from "./config.ts";
import { createJupiter } from "./jupiter.ts";
import { guardPosition } from "./guard.ts";
import { DecisionLog, type LogEntry } from "./log.ts";
import { MODES, type Mode } from "./planner.ts";
import { loadKeypair } from "./wallet.ts";

const HELP = `Igris: an autonomous exit agent for Solana tokens.

Usage:
  npm run igris -- plan --mint <MINT> --amount <TOKENS> [options]
  npm run igris -- run  --mint <MINT> [--amount <TOKENS>] [--live] [options]
  npm run igris -- watch --mint <MINT> [--amount <TOKENS>] [--stop-loss <USD>] [--live] [options]

  watch reads the market every few minutes and, when the rug check reports danger on
  --confirm checks in a row (or the price falls below --stop-loss), starts an urgent exit.

Options:
  --mint <address>     Token to sell (Solana mint address). Sold for USDC.
  --amount <tokens>    How many tokens to sell. Required for plan and dry runs;
                       in live mode defaults to the agent wallet's whole balance.
  --mode <mode>        patient | normal | urgent   (default: normal)
                         patient  max 0.5% impact a tranche, at most 5% of volume
                         normal   max 1% impact a tranche,   at most 10% of volume
                         urgent   max 3% impact a tranche,   at most 25% of volume
  --interval <min>     Minutes between tranches (default: 5)
  --min-tranche <usd>  Smallest tranche worth sending (default: 5)
  --slippage <bps>     Slippage tolerance for each swap (default: 100)
  --floor <usd>        Pause while the price is below this (ignored in urgent mode)
  --no-rug-check       Do not switch to urgent mode when the rug check fires
  --max-tranches <n>   Stop after n tranches
  --fast <sec>         Dry runs only: wait <sec> seconds between tranches (and checks)
  --check-every <min>  watch: minutes between market checks (default: 2)
  --confirm <n>        watch: danger readings in a row before exiting (default: 2)
  --stop-loss <usd>    watch: exit when the price falls below this
  --max-checks <n>     watch: stop watching after n checks
  --live               Send real swaps from the wallet in AGENT_SECRET_KEY
  --json               Print log entries as JSON lines
  -h, --help           Show this help
`;

const COLORS: Record<LogEntry["kind"], string> = {
  start: "36", safety: "33", watch: "90", plan: "35", compare: "35", risk: "33", mode: "33", quote: "90",
  sell: "32", hold: "33", done: "36", error: "31",
};

function printEntry(e: LogEntry, json: boolean): void {
  if (json) return void console.log(JSON.stringify(e));
  const color = process.stdout.isTTY ? COLORS[e.kind] : "";
  const tag = color ? `\x1b[${color}m${e.kind.toUpperCase().padEnd(7)}\x1b[0m` : e.kind.toUpperCase().padEnd(7);
  console.log(`${e.t.slice(11, 19)} ${tag} ${e.summary}`);
  const d = e.data as any;
  if (e.kind === "plan") {
    for (const r of d?.reasoning ?? []) console.log(`                 - ${r}`);
    for (const w of d?.warnings ?? []) console.log(`                 ! ${w}`);
  }
  if (e.signature) console.log(`                 tx: https://solscan.io/tx/${e.signature}`);
}

function num(name: string, v: string | undefined, fallback?: number): number | undefined {
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`--${name} must be a positive number, got "${v}"`);
  return n;
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      mint: { type: "string" },
      amount: { type: "string" },
      mode: { type: "string", default: "normal" },
      interval: { type: "string" },
      "min-tranche": { type: "string" },
      slippage: { type: "string" },
      floor: { type: "string" },
      "no-rug-check": { type: "boolean", default: false },
      "max-tranches": { type: "string" },
      fast: { type: "string" },
      "check-every": { type: "string" },
      confirm: { type: "string" },
      "stop-loss": { type: "string" },
      "max-checks": { type: "string" },
      live: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  const command = positionals[0];
  if (values.help || !command) {
    console.log(HELP);
    return command || values.help ? 0 : 1;
  }
  if (command !== "plan" && command !== "run" && command !== "watch") throw new Error(`Unknown command "${command}". Use plan, run or watch.`);
  if (!values.mint) throw new Error("--mint is required.");
  try {
    new PublicKey(values.mint);
  } catch {
    throw new Error(`--mint "${values.mint}" is not a valid Solana address.`);
  }
  if (!(values.mode! in MODES)) throw new Error(`--mode must be one of ${Object.keys(MODES).join(", ")}.`);
  if (values.live && command === "plan") throw new Error("--live only applies to run and watch.");
  if (values.live && values.fast) throw new Error("--fast is for dry runs only.");

  const cfg = loadConfig();
  const opts: RunOptions = {
    mint: values.mint,
    amountTokens: num("amount", values.amount),
    mode: values.mode as Mode,
    intervalMin: num("interval", values.interval, 5)!,
    minTrancheUsd: num("min-tranche", values["min-tranche"], 5)!,
    slippageBps: Math.round(num("slippage", values.slippage, 100)!),
    floorPriceUsd: num("floor", values.floor),
    autoUrgent: !values["no-rug-check"],
    maxTranches: values["max-tranches"] ? Math.round(num("max-tranches", values["max-tranches"])!) : undefined,
    fastSec: values.fast !== undefined ? Number(values.fast) : undefined,
    live: values.live!,
    planOnly: command === "plan",
  };
  if (opts.fastSec !== undefined && !(opts.fastSec >= 0)) throw new Error("--fast must be zero or more seconds.");

  const conn = new Connection(cfg.rpcUrl, "confirmed");
  if (opts.live && !cfg.agentSecretKey) throw new Error("--live needs AGENT_SECRET_KEY in .env.");
  const signer = opts.live ? await loadKeypair(cfg.agentSecretKey!) : undefined;

  const log = new DecisionLog();
  log.on((e) => printEntry(e, values.json!));

  const abort = new AbortController();
  process.once("SIGINT", () => {
    console.log("\nStopping after the current step. Nothing further will be sold.");
    abort.abort();
  });

  const cg = createCoinGecko(cfg.coingecko);
  try {
    const deps = { cg, jup: createJupiter(cfg.jupiter), log, conn, signer, signal: abort.signal };
    if (command === "watch") {
      await guardPosition(
        opts,
        {
          checkEveryMin: num("check-every", values["check-every"], 2)!,
          confirmations: num("confirm", values.confirm, 2)!,
          stopLossUsd: num("stop-loss", values["stop-loss"]),
          maxChecks: values["max-checks"] ? Math.round(num("max-checks", values["max-checks"])!) : undefined,
          fastSec: opts.fastSec,
        },
        deps,
      );
    } else {
      await runExit(opts, deps);
    }
  } catch (err) {
    log.add("error", (err as Error).message);
    return 1;
  } finally {
    if (!values.json) console.log(`\nDecision log: ${log.file} (${cg.calls()} CoinGecko calls)`);
  }
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(`igris: ${(err as Error).message}`);
    process.exit(1);
  },
);
