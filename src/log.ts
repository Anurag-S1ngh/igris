// The decision log: every step the agent takes, with the numbers behind it.
// Written as JSON Lines to logs/, and streamed to listeners (the terminal, later the dashboard).

import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Citation } from "./market.ts";

export type EntryKind = "start" | "safety" | "watch" | "plan" | "compare" | "risk" | "mode" | "quote" | "sell" | "hold" | "done" | "error";

export interface LogEntry {
  t: string;
  kind: EntryKind;
  summary: string;
  data?: Record<string, unknown>;
  citations?: Citation[];
  /** Transaction signature, for executed sales. */
  signature?: string;
}

type Listener = (e: LogEntry) => void;

const bigintSafe = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);

export class DecisionLog {
  readonly file: string;
  readonly entries: LogEntry[] = [];
  private listeners: Listener[] = [];

  constructor(dir = "logs", runId = new Date().toISOString().replace(/[:.]/g, "-")) {
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, `igris-${runId}.jsonl`);
  }

  on(fn: Listener): void {
    this.listeners.push(fn);
  }

  add(kind: EntryKind, summary: string, extra: Omit<LogEntry, "t" | "kind" | "summary"> = {}): LogEntry {
    const entry: LogEntry = { t: new Date().toISOString(), kind, summary, ...extra };
    this.entries.push(entry);
    appendFileSync(this.file, JSON.stringify(entry, bigintSafe) + "\n");
    for (const fn of this.listeners) fn(entry);
    return entry;
  }
}
