// Igris on Cloudflare: a Worker in front of one Igris container (the repo's Dockerfile).
//
// Every request goes to the same named container, because runs and their live feeds are kept in
// the server's memory. The container sleeps when idle, but never while an exit or guard is running.

import { Container, getContainer } from "@cloudflare/containers";

interface Env {
  IGRIS: DurableObjectNamespace<Igris>;
  /** Set with `wrangler secret put COINGECKO_API_KEY`. */
  COINGECKO_API_KEY: string;
  COINGECKO_PLAN?: string;
  JUPITER_API_KEY?: string;
  SOLANA_RPC_URL?: string;
}

export class Igris extends Container<Env> {
  defaultPort = 3000;
  sleepAfter = "20m";
  enableInternet = true; // CoinGecko, Jupiter and Solana RPC

  constructor(ctx: DurableObjectState<{}>, env: Env) {
    super(ctx, env);
    // Only the market-data settings are passed in. No agent key: this deployment runs plans,
    // dry runs and guards, and can never send a swap.
    this.envVars = {
      COINGECKO_API_KEY: env.COINGECKO_API_KEY,
      COINGECKO_PLAN: env.COINGECKO_PLAN ?? "pro",
      ...(env.JUPITER_API_KEY ? { JUPITER_API_KEY: env.JUPITER_API_KEY } : {}),
      ...(env.SOLANA_RPC_URL ? { SOLANA_RPC_URL: env.SOLANA_RPC_URL } : {}),
      HOST: "0.0.0.0",
      PORT: "3000",
      TRUST_PROXY: "1",
    };
  }

  // Idle timeout: keep the container up while a run is in progress, so it is not cut off mid-exit.
  override async onActivityExpired(): Promise<void> {
    try {
      const res = await this.containerFetch("http://igris/api/status");
      const s = (await res.json()) as { runningExits?: { dry: number; live: number } };
      if ((s.runningExits?.dry ?? 0) + (s.runningExits?.live ?? 0) > 0) {
        this.renewActivityTimeout();
        return;
      }
    } catch {
      /* not answering: fall through and stop it */
    }
    await this.stop();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // The container's rate limit reads the rightmost X-Forwarded-For entry: set it to the visitor's
    // real address, as Cloudflare saw it, so a client cannot fake its own.
    const headers = new Headers(request.headers);
    const ip = request.headers.get("cf-connecting-ip");
    if (ip) headers.set("x-forwarded-for", ip);
    return getContainer(env.IGRIS, "igris").fetch(new Request(request, { headers }));
  },
};
