# Igris

**An autonomous exit agent for Solana tokens.** Selling a large position in one swap can cost 10 to 20% in price impact. Igris sells it in tranches sized to the market's real pool depth and trading volume, checks every tranche against a live Jupiter quote before it sends it, and switches to a faster exit if the token starts to look like a rug.

It can also **guard** a position you are not selling yet: it watches the token's CoinGecko market and, when liquidity is pulled, the price crashes or sellers swamp buyers, it gets you out on its own.

**Live demo: https://igris-09i5.onrender.com** (dry runs only; the free instance may take up to a minute to wake). Try the [5M JUP plan](https://igris-09i5.onrender.com/?mint=JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN&amount=5000000), a [BONK dry-run exit](https://igris-09i5.onrender.com/?mint=DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263&amount=40000000000&autorun=1) or a [WIF guard](https://igris-09i5.onrender.com/?mint=EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm&amount=150000&guard=1&stopLoss=0.2&autorun=1).

Built for the [Long Tail: AI Agents with CoinGecko Data](https://superteam.fun/earn/listing/long-tail-ai-agents-with-coingecko-data) track.

> Example, from live data on 11 Dec 2026: selling 5,000,000 JUP ($940k) in one swap had **22.6%** price impact. Igris's plan (74 tranches over about 6 hours) keeps about **$212,000** more.

![Igris plan for 5M JUP](docs/plan.png)

## How it works

1. **Read the market.** Igris pulls every pool for the token from CoinGecko's onchain API: liquidity, hourly and daily volume, buys and sells, price change, and hourly candles.
2. **Plan the exit.** Each tranche is the smaller of:
   - the largest sale the pools can absorb within the mode's impact limit (constant-product model on the sell-side liquidity), and
   - the mode's share of normal trading volume over one interval. A listed coin is paced on its volume across all markets (arbitrage spreads a DEX sale across them); an unlisted token on its onchain pool volume, using the lower of the last hour and an average hour so a sudden spike does not cause oversizing.
3. **Compare.** Before selling, Igris quotes the whole position on Jupiter and shows what selling it all at once would cost, next to the plan. If the whole position already fits within the impact limit, it sells it in one swap: splitting it would only add fees and time.
4. **Sell, one checked tranche at a time.** Before each tranche Igris refreshes the CoinGecko data, re-sizes the tranche, and gets a live Jupiter quote. If everything left can go within the limit, it sells the rest at once. If the measured impact is over the limit it halves the tranche (up to 3 times); if it is still too high, it waits.
5. **Watch for a rug.** Every step compares the market with how it was at the start. Liquidity pulled, a price crash or heavy sell pressure switches Igris to urgent mode.
6. **Log every decision** with the CoinGecko numbers behind it, to the terminal and to `logs/*.jsonl`.

**Guard mode** runs steps 1 and 5 on a timer before any selling: Igris re-reads the market every few minutes and runs the rug check against the market as it was when the watch began. On two danger readings in a row (one bad data point is never enough to sell on), or a price below your stop-loss, it starts an urgent exit through the same checked steps 2 to 6.

| Mode | Max impact per tranche | Max share of volume |
|---|---|---|
| patient | 0.5% | 5% |
| normal (default) | 1% | 10% |
| urgent (rug check fired) | 3% | 25% |

## Setup

Requires Node.js 22.18 or later (runs TypeScript directly, no build step).

```bash
git clone https://github.com/Anurag-S1ngh/igris.git && cd igris
npm install
cp .env.example .env    # then add your COINGECKO_API_KEY
npm test                # 42 tests, no network needed
```

A free CoinGecko **Demo** key works too: put it in `COINGECKO_API_KEY` and set `COINGECKO_PLAN=demo`. Live swaps are never needed to try Igris: plans, dry runs and guards all use live market data and send nothing.

**See it work in two minutes:** run `npm start`, then open

- `http://127.0.0.1:3000/?mint=JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN&amount=5000000` (the plan for 5M JUP),
- `http://127.0.0.1:3000/?mint=DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263&amount=40000000000&autorun=1` (a dry-run exit of 40B BONK),
- `http://127.0.0.1:3000/?mint=EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm&amount=150000&guard=1&stopLoss=0.2&autorun=1` (a guard on WIF whose stop-loss fires).

## Dashboard

```bash
npm start               # http://127.0.0.1:3000
```

Enter a token mint and an amount (or click JUP, BONK or WIF) and press **Plan exit**. You get:

- what selling it all at once returns, the Igris plan, and how much more it keeps;
- a chart of price impact by sale size: live Jupiter quotes at ten sizes against CoinGecko's depth model and the mode's limit;
- the reasoning behind the plan and the CoinGecko market data it used;
- **Start dry run**: the agent runs against the live market and streams every decision to the page, each with the CoinGecko data behind it;
- **Guard: sell on a rug signal**, with an optional stop-loss: the agent watches the market and starts the exit itself when the rug check or the stop-loss fires. Set the stop-loss just above the current price to see it fire.

Plan links: `/?mint=<MINT>&amount=<TOKENS>` opens with the plan already made. Add `&autorun=1` to start a dry run too, and `&guard=1&stopLoss=<USD>` to guard instead.

**Agent wallet.** If `AGENT_SECRET_KEY` is set, the page shows the agent's address and lets you connect Phantom and send it the tokens to sell, with 0.01 SOL for swap fees if it is low, in one transaction you approve in Phantom. Live swaps from the dashboard are off unless the server is started with `IGRIS_ALLOW_LIVE=1`, so a public deployment can only ever run dry runs.

`PORT` and `HOST` set where it listens (default `127.0.0.1:3000`; use `HOST=0.0.0.0` to deploy).

**Deploy.** The `Dockerfile` runs the dashboard on any container host (Render, Railway, Fly). Set `COINGECKO_API_KEY` in the host's environment. Up to 3 dry runs can run at once, each capped at 200 tranches, and each visitor is limited to 12 plans and 6 runs a minute, since every plan spends CoinGecko and Jupiter calls.

```bash
docker build -t igris . && docker run -p 3000:3000 -e COINGECKO_API_KEY=... igris
```

On **Render** (free plan), click [Deploy to Render](https://render.com/deploy?repo=https://github.com/Anurag-S1ngh/igris) and paste your CoinGecko key when asked: `render.yaml` sets up the rest. A free Render service sleeps after 15 minutes idle and takes about a minute to wake.

On **Cloudflare** it runs as a Cloudflare Container behind a small Worker (`deploy/cloudflare/`). It needs Docker running locally and a Workers Paid plan:

```bash
cd deploy/cloudflare && npm install
npx wrangler deploy
npx wrangler secret put COINGECKO_API_KEY
```

The Cloudflare deployment never gets an agent key, so it can only plan, dry-run and guard: it cannot send a swap.

## Use it from an AI assistant (MCP)

Igris is also an MCP server, so Claude Desktop, Claude Code, Cursor or any MCP client can plan exits and run them as dry runs in conversation ("what would it cost to sell 2M WIF, and how should I do it?").

| Tool | What it does |
|---|---|
| `plan_exit` | Cost of selling at once (live Jupiter quote) vs the Igris plan, with reasoning and CoinGecko citations |
| `check_market` | Price, liquidity, onchain and all-market volume, buy/sell flow and warning signs for a token |
| `start_dry_run` | Run the exit agent against the live market (simulated) |
| `start_guard` | Watch a position and exit (simulated) on a confirmed rug signal or stop-loss |
| `get_run` / `stop_run` | Read a run's decision log, or stop it |

Live selling is deliberately not exposed over MCP: an assistant can plan and simulate, but a real exit is started by a person from the CLI or dashboard.

Claude Code:

```bash
claude mcp add igris -- node /absolute/path/to/igris/src/mcp.ts
```

Claude Desktop (`claude_desktop_config.json`):

```json
{ "mcpServers": { "igris": { "command": "node", "args": ["/absolute/path/to/igris/src/mcp.ts"] } } }
```

It reads `COINGECKO_API_KEY` from the project's `.env`, wherever the client starts it from.

## Command line

Plan an exit and compare it with selling everything at once (reads the market, sends nothing):

```bash
npm run plan -- --mint JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN --amount 5000000
```

Run the agent as a dry run (live market data and quotes, no transactions). `--fast 2` waits 2 seconds between tranches instead of the real interval:

```bash
npm run agent -- --mint <MINT> --amount 250000 --fast 2
```

Run it for real from a dedicated agent wallet (`AGENT_SECRET_KEY` in `.env`). Without `--amount` it sells the wallet's whole balance of the token:

```bash
npm run agent -- --mint <MINT> --live --max-tranches 3
```

Guard a position: check the market every 2 minutes and start an urgent exit on a confirmed rug signal or a price under the stop-loss (add `--live` to sell for real):

```bash
npm run igris -- watch --mint <MINT> --amount 250000 --stop-loss 0.09
```

Run `npm run igris -- --help` for every option (`--mode`, `--interval`, `--floor`, `--slippage`, `--no-rug-check`, ...).

Press Ctrl+C at any time: Igris stops after the current step and sells nothing further.

## How CoinGecko API is used

CoinGecko data drives every decision. Nothing is hard-coded per token.

| Endpoint | What Igris uses it for |
|---|---|
| `GET /onchain/networks/solana/tokens/{mint}/pools` | Price, liquidity (`reserve_in_usd`), volume (`volume_usd.h1`, `.h24`), buys/sells/buyers/sellers (`transactions.h1`) and `price_change_percentage` across every pool holding the token. Fetched before every tranche. |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/hour` | Hourly candles for the deepest pool, giving the token's hourly volatility. |
| `GET /simple/price?ids={coin_id}&include_24hr_vol=true` | For tokens CoinGecko lists as coins (`coingecko_coin_id` from the pools response): 24h volume across all markets, which sets the pace of the exit. |

- **Tranche size** comes from pool liquidity; **pace** from trading volume.
- **The rug check** compares liquidity, price and the seller-to-buyer ratio with the start of the exit.
- Pools with under $1,000 of liquidity are ignored, and when the token is the quote side of a pool its buys/sells are flipped so they always refer to the token being sold.
- Every log entry carries `citations`: the CoinGecko value and the endpoint it came from.

Market data provided by [CoinGecko](https://www.coingecko.com/en/api).

## How Solana is used

- **Phantom funding**: the dashboard builds a transaction that creates the agent's token account if needed, moves the tokens with `TransferChecked` (SPL Token or Token-2022), and tops up SOL for fees. The user signs it in Phantom.
- **Jupiter Swap API** (`/quote`, `/swap`) quotes and builds each tranche as a swap from the token to USDC on Solana mainnet.
- Igris measures price impact itself: each tranche's quote is compared with a $1 reference quote for the same pair.
- In live mode the agent **signs and sends each swap** from its own dedicated wallet and waits for confirmation. Each log entry links the transaction on Solscan.
- The agent **reads its wallet's token and USDC balances from the chain** before and after every tranche: what is left to sell, what was sold and the USDC actually received all come from the chain, not from its own bookkeeping or the quote.

## Safety

- Dry run is the default. Real transactions need both `--live` and `AGENT_SECRET_KEY`.
- Use a dedicated wallet holding only what Igris should sell, plus a little SOL for fees.
- Every tranche is capped by the impact limit, checked by a live quote, and sent with your slippage limit.
- After 12 holds in a row Igris stops instead of forcing a sale.
- **Failures don't end an exit, and don't cause double sales.** A failed step (CoinGecko or Jupiter outage, rate limit, RPC error, a swap that did not confirm) is logged and retried with backoff; after 5 failures in a row the agent stops. Live, what has been sold and received is always read back from the wallet's balances, never assumed from a quote, so a swap that landed while its confirmation timed out is counted once and never repeated. When a confirmation times out, Igris asks the chain for the signature's status before reporting a failure. Tokens added to the agent wallet during a run never make it sell more than you asked.
- Igris refuses to sell SOL (the agent wallet's SOL pays the fees) or USDC (what it sells for).
- A guard needs two danger readings in a row to act, and a CoinGecko outage counts as a missed check, never as a rug signal.
- No keys are committed: `.env` is git-ignored and `.env.example` holds no real values.

## Screenshots

Plan for 5,000,000 JUP: one swap would cost 22.6%; Igris keeps about $212k more.

![Plan](docs/plan.png)

Dry run selling 40B BONK: 14 checked tranches, then the agent sees the remaining $25.6k fits under the 1% limit and sells it in one swap.

![Run](docs/run.png)

Guard mode: the agent watches WIF, the stop-loss fires on the first check, and it exits on its own in urgent mode.

![Guard](docs/guard.png)

## Built during the hackathon

All of Igris was built from scratch from 11 Dec 2026.
