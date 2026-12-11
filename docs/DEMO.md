# Demo video script (under 3 minutes)

Record the dashboard at 1280 px wide. Numbers below are from 11 Dec 2026; read out the ones on screen.

**Before recording:** `npm start`, open each link once so the data is warm, and close other tabs.

| Time | Screen | Say |
|---|---|---|
| 0:00 to 0:15 | Plan link for 5,000,000 JUP: `/?mint=JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN&amount=5000000` | "Selling $940k of JUP in one swap costs 22% in price impact: over $200,000 gone. Igris is an agent that gets you out of a Solana position without that." |
| 0:15 to 0:50 | The three cards, then the chart, then "Why this plan" and the Market table | "It reads every pool for the token from CoinGecko's onchain API: liquidity, volume, trades, candles, plus the coin's volume across all markets. From that it sizes each tranche: the most the pools can absorb within a 1% impact limit, and no more than 10% of normal volume. The red line is live Jupiter quotes at ten sizes; the dashed line is the CoinGecko model. They agree. Every number here is cited from CoinGecko." |
| 0:50 to 1:40 | BONK link with `&autorun=1`: `/?mint=DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263&amount=40000000000&autorun=1` | "Now the agent runs. Before every tranche it refreshes CoinGecko, re-sizes, and checks a live Jupiter quote. Too much impact, it halves; still too much, it waits." Open one 'CoinGecko data behind this'. "Here it sees the rest fits under the limit and sells it in one go. It ends ahead of selling everything at once." |
| 1:40 to 2:15 | WIF guard link: `/?mint=EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm&amount=150000&guard=1&stopLoss=0.2&autorun=1` | "It can also guard a position you're holding. It re-checks the market on a timer and runs a rug check: liquidity pulled, a price crash, sellers swamping buyers. Two danger readings in a row, or the stop-loss, and it exits on its own. I set the stop-loss above the price so you can see it fire." |
| 2:15 to 2:40 | Claude (Desktop or Code) with the Igris MCP server: ask "What would it cost to sell 2 million WIF, and how should I do it?" | "Igris is also an MCP server, so any AI assistant can plan and simulate exits with grounded data. Real selling stays with a person." |
| 2:40 to 3:00 | Agent-wallet panel (Phantom), then the README's safety section or a Solscan link from a live run | "On Solana: you fund a dedicated agent wallet from Phantom in one transaction; in live mode it signs each Jupiter swap itself, and what it sold is always read back from the chain, so a timed-out swap is never sold twice. Market data by CoinGecko. That's Igris." |

If a live run has been done, show its Solscan link in the last section: proof the agent sends real swaps.
