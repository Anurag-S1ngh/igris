// Token safety: what CoinGecko knows about who controls the token, read once before an exit.
// Unlike the rug check (which watches the market move), these facts say whether the token itself
// can be used against holders: new supply minted, wallets frozen, or a few wallets able to dump.

import type { CoinGeckoClient, TokenInfo } from "./coingecko.ts";
import type { Citation } from "./market.ts";
import type { RiskLevel } from "./risk.ts";

export interface SafetyFlag {
  id: "honeypot" | "freeze_authority" | "mint_authority" | "holder_concentration" | "low_score";
  level: Exclude<RiskLevel, "ok">;
  message: string;
}

export interface SafetyReport {
  level: RiskLevel;
  flags: SafetyFlag[];
  info: TokenInfo;
  citations: Citation[];
}

export const SAFETY_THRESHOLDS = {
  /** Percent of supply held by the 10 largest wallets. */
  top10Pct: { watch: 50, danger: 80 },
  /** GeckoTerminal's 0-100 trust score. */
  lowGtScore: 30,
} as const;

export function assessTokenSafety(mint: string, info: TokenInfo): SafetyReport {
  const t = SAFETY_THRESHOLDS;
  const flags: SafetyFlag[] = [];
  if (info.honeypot) {
    flags.push({ id: "honeypot", level: "danger", message: "CoinGecko flags this token as a honeypot: sales may be blocked or taxed." });
  }
  if (info.freezeAuthority) {
    flags.push({
      id: "freeze_authority",
      level: "watch",
      message: "Freeze authority is active: the issuer can freeze any wallet's tokens, the agent's included, and block the exit.",
    });
  }
  if (info.mintAuthority) {
    flags.push({ id: "mint_authority", level: "watch", message: "Mint authority is active: new supply can be printed at any time." });
  }
  if (info.top10Pct !== undefined && info.top10Pct >= t.top10Pct.watch) {
    flags.push({
      id: "holder_concentration",
      level: info.top10Pct >= t.top10Pct.danger ? "danger" : "watch",
      message: `The 10 largest wallets hold ${info.top10Pct.toFixed(1)}% of the supply (often team, treasury or exchange wallets): one of them selling can move the price.`,
    });
  }
  if (info.gtScore !== undefined && info.gtScore < t.lowGtScore) {
    flags.push({ id: "low_score", level: "watch", message: `GeckoTerminal trust score is ${info.gtScore.toFixed(0)}/100.` });
  }

  // Same rule as the rug check: one danger, or two warnings together.
  const dangers = flags.filter((f) => f.level === "danger").length;
  const level: RiskLevel = dangers > 0 || flags.length >= 2 ? "danger" : flags.length === 1 ? "watch" : "ok";

  const source = `CoinGecko /onchain/networks/solana/tokens/${mint}/info`;
  const citations: Citation[] = [];
  if (info.gtScore !== undefined) citations.push({ label: "gt_score", value: info.gtScore, source });
  if (info.holders !== undefined) citations.push({ label: "holders_count", value: info.holders, source });
  if (info.top10Pct !== undefined) citations.push({ label: "top_10_holders_pct", value: info.top10Pct, source });
  if (info.mintAuthority !== undefined) citations.push({ label: "mint_authority_active", value: info.mintAuthority ? 1 : 0, source });
  if (info.freezeAuthority !== undefined) citations.push({ label: "freeze_authority_active", value: info.freezeAuthority ? 1 : 0, source });
  return { level, flags, info, citations };
}

/** One-line summary for logs and tool answers. */
export function describeSafety(r: SafetyReport): string {
  const known = r.citations.length > 0 || r.info.honeypot !== undefined;
  if (!known) return "Token safety: CoinGecko has no holder or authority data for this token yet (common for very new tokens).";
  const facts: string[] = [];
  if (r.info.mintAuthority === false && r.info.freezeAuthority === false) facts.push("mint and freeze authority revoked");
  if (r.info.holders !== undefined) facts.push(`${r.info.holders.toLocaleString("en-US")} holders`);
  if (r.info.gtScore !== undefined) facts.push(`GeckoTerminal score ${r.info.gtScore.toFixed(0)}/100`);
  const head = `Token safety: ${r.level.toUpperCase()}${facts.length ? ` (${facts.join(", ")})` : ""}.`;
  return [head, ...r.flags.map((f) => f.message)].join(" ");
}

/** Reads and assesses the token's safety facts. Returns undefined if CoinGecko cannot be reached: an exit never waits on it. */
export async function fetchSafety(cg: CoinGeckoClient, mint: string): Promise<SafetyReport | undefined> {
  try {
    return assessTokenSafety(mint, await cg.tokenInfo(mint));
  } catch {
    return undefined;
  }
}
