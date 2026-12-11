// Igris dashboard server: a JSON API, a live event stream of the agent's decisions, and the web page.
// No framework: Node's http module is all this needs.

import { Connection, PublicKey, type Keypair } from "@solana/web3.js";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { guardPosition } from "./guard.ts";
import { assertSellable, runExit, type RunSummary } from "./agent.ts";
import { analyze, type Analysis } from "./analysis.ts";
import { createCoinGecko, CoinGeckoError } from "./coingecko.ts";
import { loadConfig } from "./config.ts";
import { buildFundTransaction } from "./fund.ts";
import { createJupiter } from "./jupiter.ts";
import { DecisionLog, type LogEntry } from "./log.ts";
import { MODES, type Mode } from "./planner.ts";
import { loadKeypair, tokenBalance } from "./wallet.ts";

const cfg = loadConfig();
const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? "127.0.0.1";
// Live swaps from the dashboard need both the agent key and an explicit opt-in, so a public deployment
// of the dashboard can never be used to sell from the agent wallet.
const ALLOW_LIVE = process.env.IGRIS_ALLOW_LIVE === "1";

const cg = createCoinGecko(cfg.coingecko);
const jup = createJupiter(cfg.jupiter);
const conn = new Connection(cfg.rpcUrl, "confirmed");
const signer: Keypair | undefined = cfg.agentSecretKey ? await loadKeypair(cfg.agentSecretKey) : undefined;

// ---------- request helpers ----------

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(text);
}

async function readJson(req: IncomingMessage): Promise<any> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 10_000) throw new HttpError(413, "Request body too large.");
    chunks.push(c as Buffer);
  }
  try {
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
  } catch {
    throw new HttpError(400, "Request body is not valid JSON.");
  }
}

function mintOf(v: unknown, field = "mint"): string {
  if (typeof v !== "string") throw new HttpError(400, `${field} is required.`);
  let mint: string;
  try {
    mint = new PublicKey(v.trim()).toBase58();
  } catch {
    throw new HttpError(400, `${field} is not a valid Solana address.`);
  }
  try {
    assertSellable(mint);
  } catch (err) {
    throw new HttpError(400, (err as Error).message);
  }
  return mint;
}

function numberIn(v: unknown, field: string, min: number, max: number, fallback?: number): number {
  if ((v === undefined || v === null || v === "") && fallback !== undefined) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new HttpError(400, `${field} must be between ${min} and ${max}.`);
  return n;
}

function modeOf(v: unknown): Mode {
  const m = v ?? "normal";
  if (typeof m !== "string" || !(m in MODES)) throw new HttpError(400, `mode must be one of ${Object.keys(MODES).join(", ")}.`);
  return m as Mode;
}

// ---------- analysis (cached briefly: every call spends CoinGecko and Jupiter requests) ----------

const analysisCache = new Map<string, { at: number; result: Promise<Analysis> }>();
const CACHE_MS = 30_000;

function cachedAnalysis(input: Parameters<typeof analyze>[1]): Promise<Analysis> {
  const key = JSON.stringify(input);
  const hit = analysisCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.result;
  const result = analyze({ cg, jup, conn }, input);
  analysisCache.set(key, { at: Date.now(), result });
  result.catch(() => analysisCache.delete(key));
  for (const [k, v] of analysisCache) if (Date.now() - v.at > CACHE_MS) analysisCache.delete(k);
  return result;
}

// ---------- agent runs ----------

interface Run {
  id: string;
  live: boolean;
  status: "running" | "finished" | "failed";
  log: DecisionLog;
  abort: AbortController;
  summary?: RunSummary;
  error?: string;
  clients: Set<ServerResponse>;
}

const runs = new Map<string, Run>();
/** Several visitors can watch dry runs at once; real selling is one exit at a time. */
const MAX_DRY_RUNS = 3;
/** A dashboard dry run is capped so a public server is not tied up for hours. */
const MAX_DRY_TRANCHES = 200;
/** Dashboard dry-run guards check the market this often, and stop after this many checks. */
const DRY_GUARD_CHECK_SEC = 5;
const MAX_DRY_GUARD_CHECKS = 120;
const running = (live: boolean) => [...runs.values()].filter((r) => r.status === "running" && r.live === live).length;

// ---------- rate limits (per client IP, per minute): every analysis spends CoinGecko and Jupiter calls ----------

const hits = new Map<string, number[]>();
function rateLimit(req: IncomingMessage, bucket: string, perMinute: number): void {
  // Behind a hosting proxy the client address is in X-Forwarded-For; without one that header can be faked.
  // The proxy appends the address it saw to the right, so the rightmost entry is the one to trust:
  // anything to its left came from the client.
  const fwd = process.env.TRUST_PROXY === "1" ? req.headers["x-forwarded-for"] : undefined;
  const ip = (typeof fwd === "string" ? fwd.split(",").pop()!.trim() : "") || req.socket.remoteAddress || "?";
  const key = `${bucket}:${ip}`;
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= perMinute) throw new HttpError(429, "Too many requests. Wait a minute and try again.");
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 10_000) {
    // Forget idle clients first, then the oldest, so one flood cannot reset everyone's limit.
    for (const [k, ts] of hits) if (now - ts[ts.length - 1] >= 60_000) hits.delete(k);
    for (const k of hits.keys()) {
      if (hits.size <= 9_000) break;
      hits.delete(k);
    }
  }
}

function send(res: ServerResponse, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}\n\n`);
}

function runView(r: Run) {
  return { id: r.id, live: r.live, status: r.status, summary: r.summary, error: r.error, logFile: r.log.file };
}

function startRun(body: any): Run {
  const live = body.live === true;
  if (live && running(true) > 0) throw new HttpError(409, "A live exit is already running. Stop it first.");
  if (!live && running(false) >= MAX_DRY_RUNS) throw new HttpError(409, "The server is busy with other dry runs. Try again in a minute.");
  if (live && !ALLOW_LIVE) throw new HttpError(403, "Live mode is disabled on this server. Start it with IGRIS_ALLOW_LIVE=1.");
  if (live && !signer) throw new HttpError(403, "Live mode needs AGENT_SECRET_KEY on the server.");

  const id = `${new Date().toISOString().replace(/[:.]/g, "-")}-${Math.random().toString(36).slice(2, 8)}`;
  const run: Run = { id, live, status: "running", log: new DecisionLog("logs", id), abort: new AbortController(), clients: new Set() };
  run.log.on((e: LogEntry) => {
    for (const c of run.clients) send(c, "entry", e);
  });

  const opts = {
    mint: mintOf(body.mint),
    amountTokens: body.amount === undefined || body.amount === "" ? undefined : numberIn(body.amount, "amount", 1e-12, 1e15),
    mode: modeOf(body.mode),
    intervalMin: numberIn(body.interval, "interval", 1, 240, 5),
    minTrancheUsd: numberIn(body.minTranche, "minTranche", 1, 1e6, 5),
    slippageBps: Math.round(numberIn(body.slippage, "slippage", 1, 1000, 100)),
    floorPriceUsd: body.floor ? numberIn(body.floor, "floor", 1e-12, 1e9) : undefined,
    autoUrgent: body.rugCheck !== false,
    maxTranches: body.maxTranches
      ? Math.round(numberIn(body.maxTranches, "maxTranches", 1, live ? 10_000 : MAX_DRY_TRANCHES))
      : live
        ? undefined
        : MAX_DRY_TRANCHES,
    // Dashboard dry runs default to a short wait so a demo does not take hours.
    fastSec: live ? undefined : numberIn(body.fast, "fast", 0, 60, 3),
    live,
  };
  if (!live && opts.amountTokens === undefined) throw new HttpError(400, "amount is required for a dry run.");
  // Guard mode: watch first, exit only on a confirmed rug signal or the stop-loss.
  const guard =
    body.guard === true
      ? {
          checkEveryMin: numberIn(body.checkEvery, "checkEvery", 1, 60, 2),
          confirmations: 2,
          stopLossUsd: body.stopLoss ? numberIn(body.stopLoss, "stopLoss", 1e-12, 1e9) : undefined,
          // A public dashboard's dry-run guard checks every few seconds, so it is capped.
          maxChecks: live ? undefined : MAX_DRY_GUARD_CHECKS,
          fastSec: live ? undefined : DRY_GUARD_CHECK_SEC,
        }
      : undefined;

  runs.set(id, run);
  const deps = { cg, jup, log: run.log, conn, signer, signal: run.abort.signal };
  (guard ? guardPosition(opts, guard, deps).then((g) => g.exit) : runExit(opts, deps))
    .then((summary) => {
      run.summary = summary;
      run.status = "finished";
    })
    .catch((err: Error) => {
      run.status = "failed";
      run.error = err.message;
      run.log.add("error", err.message);
    })
    .finally(() => {
      for (const c of run.clients) {
        send(c, "end", runView(run));
        c.end();
      }
      run.clients.clear();
    });
  // Keep the last 20 finished runs in memory (older ones stay in logs/). A run that is still going is
  // never dropped: the live lock, the dry-run cap and the Stop button all depend on finding it here.
  const finished = [...runs.values()].filter((r) => r.status !== "running");
  for (const r of finished.slice(0, Math.max(0, finished.length - 20))) runs.delete(r.id);
  return run;
}

function streamRun(req: IncomingMessage, res: ServerResponse, run: Run): void {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
  for (const e of run.log.entries) send(res, "entry", e);
  if (run.status !== "running") {
    send(res, "end", runView(run));
    res.end();
    return;
  }
  run.clients.add(res);
  const ping = setInterval(() => res.write(": ping\n\n"), 20_000);
  req.on("close", () => {
    clearInterval(ping);
    run.clients.delete(res);
  });
}

// ---------- static files ----------

const STATIC: Record<string, [file: string, type: string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/favicon.svg": ["favicon.svg", "image/svg+xml"],
};

async function serveStatic(res: ServerResponse, path: string): Promise<boolean> {
  const entry = STATIC[path];
  if (!entry) return false;
  const body = await readFile(new URL(`../web/${entry[0]}`, import.meta.url));
  res.writeHead(200, { "content-type": entry[1], "cache-control": "no-cache" });
  res.end(body);
  return true;
}

// ---------- routes ----------

async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname;
  const method = req.method ?? "GET";

  if (method === "GET" && (await serveStatic(res, path))) return;

  if (method === "GET" && path === "/api/status") {
    return json(res, 200, {
      liveEnabled: ALLOW_LIVE && !!signer,
      agentWallet: signer?.publicKey.toBase58() ?? null,
      coingeckoPlan: cfg.coingecko.plan,
      runningExits: { dry: running(false), live: running(true) },
    });
  }

  if (method === "POST" && path === "/api/analyze") {
    rateLimit(req, "analyze", 12);
    const b = await readJson(req);
    const result = await cachedAnalysis({
      mint: mintOf(b.mint),
      amountTokens: numberIn(b.amount, "amount", 1e-12, 1e15),
      mode: modeOf(b.mode),
      intervalMin: numberIn(b.interval, "interval", 1, 240, 5),
      minTrancheUsd: numberIn(b.minTranche, "minTranche", 1, 1e6, 5),
      slippageBps: Math.round(numberIn(b.slippage, "slippage", 1, 1000, 100)),
    });
    return json(res, 200, result);
  }

  if (method === "POST" && path === "/api/runs") {
    rateLimit(req, "runs", 6);
    const run = startRun(await readJson(req));
    return json(res, 202, runView(run));
  }

  const m = path.match(/^\/api\/runs\/([\w-]+)(\/events|\/stop)?$/);
  if (m) {
    const run = runs.get(m[1]);
    if (!run) throw new HttpError(404, "No such run.");
    if (method === "GET" && m[2] === "/events") return streamRun(req, res, run);
    if (method === "POST" && m[2] === "/stop") {
      run.abort.abort();
      return json(res, 202, runView(run));
    }
    if (method === "GET" && !m[2]) return json(res, 200, { ...runView(run), entries: run.log.entries });
  }

  if (method === "POST" && path === "/api/fund") {
    rateLimit(req, "fund", 12);
    if (!signer) throw new HttpError(403, "This server has no agent wallet (AGENT_SECRET_KEY is not set).");
    const b = await readJson(req);
    const tx = await buildFundTransaction(conn, {
      owner: new PublicKey(mintOf(b.owner, "owner")),
      agent: signer.publicKey,
      mint: new PublicKey(mintOf(b.mint)),
      amountTokens: numberIn(b.amount, "amount", 1e-12, 1e15),
    });
    return json(res, 200, tx);
  }

  if (method === "GET" && path === "/api/agent/balance") {
    if (!signer) throw new HttpError(403, "This server has no agent wallet.");
    const mint = mintOf(url.searchParams.get("mint"));
    const [bal, lamports] = await Promise.all([tokenBalance(conn, signer.publicKey, mint), conn.getBalance(signer.publicKey)]);
    return json(res, 200, {
      wallet: signer.publicKey.toBase58(),
      tokenRaw: bal.raw.toString(),
      decimals: bal.decimals,
      sol: Number(lamports) / 1e9,
    });
  }

  throw new HttpError(404, "Not found.");
}

const server = createServer((req, res) => {
  route(req, res).catch((err: Error) => {
    const status = err instanceof HttpError ? err.status : err instanceof CoinGeckoError && err.status === 429 ? 429 : 500;
    if (status === 500) console.error(err);
    if (!res.headersSent) json(res, status, { error: err.message });
    else res.end();
  });
});

server.listen(PORT, HOST, () => {
  console.log(`Igris dashboard: http://${HOST}:${PORT}`);
  console.log(`Agent wallet: ${signer ? signer.publicKey.toBase58() : "none (dry runs only)"}. Live swaps: ${ALLOW_LIVE && signer ? "ENABLED" : "disabled"}.`);
});
