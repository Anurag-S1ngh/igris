// Builds the transaction a user signs in Phantom to hand tokens to the Igris agent wallet:
// create the agent's token account if needed, move the tokens, and top up SOL for swap fees.

import { Connection, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import bs58 from "bs58";
import { toBaseUnits } from "./jupiter.ts";

export const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const TOKEN_2022_PROGRAM = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
export const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efNCyJL8knL");

/** SOL sent along when the agent wallet is low, to pay for its swaps. */
export const FEE_TOP_UP_LAMPORTS = 10_000_000n; // 0.01 SOL
const LOW_SOL_LAMPORTS = 5_000_000n;

export async function associatedTokenAddress(owner: PublicKey, mint: PublicKey, tokenProgram: PublicKey): Promise<PublicKey> {
  const [address] = await PublicKey.findProgramAddress([owner.toBytes(), tokenProgram.toBytes(), mint.toBytes()], ATA_PROGRAM);
  return address;
}

/** TransferChecked: instruction 12, then the amount (u64, little-endian) and the mint's decimals. */
export function transferCheckedData(amount: bigint, decimals: number): Uint8Array {
  const data = new Uint8Array(10);
  data[0] = 12;
  new DataView(data.buffer).setBigUint64(1, amount, true);
  data[9] = decimals;
  return data;
}

export interface FundTx {
  /** Base58 serialized message, as Phantom's signAndSendTransaction request expects. */
  message: string;
  amountRaw: string;
  decimals: number;
  includesSolTopUp: boolean;
}

export async function buildFundTransaction(
  conn: Connection,
  p: { owner: PublicKey; agent: PublicKey; mint: PublicKey; amountTokens: number },
): Promise<FundTx> {
  const mintInfo = await conn.getAccountInfo(p.mint);
  if (!mintInfo) throw new Error("That mint does not exist on Solana mainnet.");
  const tokenProgram = mintInfo.owner;
  if (!tokenProgram.equals(TOKEN_PROGRAM) && !tokenProgram.equals(TOKEN_2022_PROGRAM)) throw new Error("That address is not a token mint.");
  // A mint account stores its decimals at byte 44.
  const decimals = mintInfo.data[44];
  const amount = toBaseUnits(p.amountTokens, decimals);
  if (amount <= 0n) throw new Error("Amount is too small.");

  const source = await associatedTokenAddress(p.owner, p.mint, tokenProgram);
  const dest = await associatedTokenAddress(p.agent, p.mint, tokenProgram);

  const tx = new Transaction();
  // CreateIdempotent (instruction 1): creates the agent's token account, or does nothing if it exists.
  tx.add(
    new TransactionInstruction({
      programId: ATA_PROGRAM,
      keys: [
        { pubkey: p.owner, isSigner: true, isWritable: true },
        { pubkey: dest, isSigner: false, isWritable: true },
        { pubkey: p.agent, isSigner: false, isWritable: false },
        { pubkey: p.mint, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        { pubkey: tokenProgram, isSigner: false, isWritable: false },
      ],
      data: Uint8Array.of(1),
    }),
    new TransactionInstruction({
      programId: tokenProgram,
      keys: [
        { pubkey: source, isSigner: false, isWritable: true },
        { pubkey: p.mint, isSigner: false, isWritable: false },
        { pubkey: dest, isSigner: false, isWritable: true },
        { pubkey: p.owner, isSigner: true, isWritable: false },
      ],
      data: transferCheckedData(amount, decimals),
    }),
  );

  const agentSol = BigInt(await conn.getBalance(p.agent));
  const includesSolTopUp = agentSol < LOW_SOL_LAMPORTS;
  if (includesSolTopUp) {
    tx.add(SystemProgram.transfer({ fromPubkey: p.owner, toPubkey: p.agent, lamports: FEE_TOP_UP_LAMPORTS }));
  }

  const { blockhash } = await conn.getLatestBlockhash();
  tx.feePayer = p.owner;
  tx.recentBlockhash = blockhash;
  return { message: bs58.encode(tx.serializeMessage()), amountRaw: amount.toString(), decimals, includesSolTopUp };
}
