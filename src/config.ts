// Runtime configuration, read from environment variables (see .env.example).

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export type CoinGeckoPlan = "demo" | "pro";

export interface Config {
  coingecko: { apiKey: string; plan: CoinGeckoPlan; baseUrl: string; keyHeader: string };
  jupiter: { apiKey?: string; baseUrl: string };
  rpcUrl: string;
  /** Secret key of the dedicated agent wallet (base58 or JSON byte array). Only needed for --live. */
  agentSecretKey?: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const apiKey = env.COINGECKO_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      "COINGECKO_API_KEY is not set. Copy .env.example to .env and add your CoinGecko key " +
        "(the hackathon Analyst key, or a free Demo key with COINGECKO_PLAN=demo).",
    );
  }
  const plan: CoinGeckoPlan = env.COINGECKO_PLAN?.trim() === "demo" ? "demo" : "pro";
  const jupKey = env.JUPITER_API_KEY?.trim() || undefined;

  return {
    coingecko: {
      apiKey,
      plan,
      baseUrl: plan === "pro" ? "https://pro-api.coingecko.com/api/v3" : "https://api.coingecko.com/api/v3",
      keyHeader: plan === "pro" ? "x-cg-pro-api-key" : "x-cg-demo-api-key",
    },
    jupiter: {
      apiKey: jupKey,
      // Keyless requests go to Jupiter's free lite host; a key unlocks the main host.
      baseUrl: env.JUPITER_BASE_URL?.trim() || (jupKey ? "https://api.jup.ag/swap/v1" : "https://lite-api.jup.ag/swap/v1"),
    },
    rpcUrl: env.SOLANA_RPC_URL?.trim() || "https://api.mainnet-beta.solana.com",
    agentSecretKey: env.AGENT_SECRET_KEY?.trim() || undefined,
  };
}
