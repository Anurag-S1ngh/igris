// The agent's own Solana wallet: reads balances and signs the swaps Igris decides to make.
// Use a dedicated wallet that holds only what you want Igris to sell, never your main wallet.

import { Connection, Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";

export async function loadKeypair(secret: string): Promise<Keypair> {
  const s = secret.trim();
  const bytes = s.startsWith("[") ? Uint8Array.from(JSON.parse(s) as number[]) : bs58.decode(s);
  if (bytes.length !== 64) throw new Error("AGENT_SECRET_KEY must be a 64-byte secret key (base58 or a JSON byte array).");
  return Keypair.fromSecretKey(bytes);
}

export interface TokenBalance {
  raw: bigint;
  decimals: number;
}

/** Total balance of `mint` across all of the owner's token accounts (SPL Token and Token-2022). */
export async function tokenBalance(conn: Connection, owner: PublicKey, mint: string): Promise<TokenBalance> {
  const res = await conn.getParsedTokenAccountsByOwner(owner, { mint: new PublicKey(mint) });
  let raw = 0n;
  let decimals = -1;
  for (const acc of res.value) {
    const info = (acc.account.data as any)?.parsed?.info?.tokenAmount;
    if (!info) continue;
    raw += BigInt(info.amount);
    decimals = Number(info.decimals);
  }
  return { raw, decimals };
}

/** Signs a Jupiter swap transaction with the agent key, sends it and waits for confirmation. */
export async function signAndSend(conn: Connection, signer: Keypair, base64Tx: string, lastValidBlockHeight: number): Promise<string> {
  const tx = VersionedTransaction.deserialize(Uint8Array.from(Buffer.from(base64Tx, "base64")));
  await tx.sign([signer]);
  const signature = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 2n });
  let err: unknown;
  try {
    const result = await conn.confirmTransaction(
      { signature, blockhash: tx.message.recentBlockhash, lastValidBlockHeight },
      "confirmed",
    );
    err = result.value.err;
  } catch (waitError) {
    // Confirmation timed out or the blockhash expired while waiting. The swap may still have
    // landed, so ask the chain before reporting a failure.
    const status = (await conn.getSignatureStatuses([signature], { searchTransactionHistory: true })).value[0];
    const landed = status && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized");
    if (!landed) throw new Error(`Swap ${signature} was not confirmed: ${(waitError as Error).message}`);
    err = status.err;
  }
  if (err) throw new Error(`Swap ${signature} failed on chain: ${JSON.stringify(err, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
  return signature;
}
