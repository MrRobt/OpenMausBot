// The machine's own record of every new-conversation creation key it has closed.
//
// Receipts live inside the workspace, so any restore of an older snapshot can present a key as
// merely reserved. This marker lives under `.backups/` — outside every exported snapshot — and never
// travels with a backup, so restoring an old tree cannot roll it back. A corrupt marker is treated as
// a fault: the caller fails closed rather than losing the record that a key may never reopen.
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomic } from "./atomic.ts";

export type ClosedReceipt = { threadId: string; fingerprint: string; created: true; revoked?: true };

const MAX_ENTRIES = 20_000;

export class ReceiptHighWater {
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  private load(): Array<[string, ClosedReceipt]> {
    let raw: string;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== "object" || (value as { version?: unknown }).version !== 1 ||
        !Array.isArray((value as { entries?: unknown }).entries)) {
      throw new Error("The conversation creation high-water record is damaged.");
    }
    const entries: Array<[string, ClosedReceipt]> = [];
    for (const entry of (value as { entries: unknown[] }).entries) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || !entry[1] || typeof entry[1] !== "object") {
        throw new Error("The conversation creation high-water record is damaged.");
      }
      const receipt = entry[1] as ClosedReceipt;
      if (typeof receipt.threadId !== "string" || typeof receipt.fingerprint !== "string" || receipt.created !== true) {
        throw new Error("The conversation creation high-water record is damaged.");
      }
      entries.push([entry[0], receipt]);
    }
    return entries;
  }

  /** The closed record for one receipt file, or undefined when this machine never closed it. */
  closed(name: string): ClosedReceipt | undefined {
    return this.load().find(([key]) => key === name)?.[1];
  }

  /** Record a closed key. Only ever upgrades an entry; nothing removes one except the size cap. */
  mark(name: string, receipt: ClosedReceipt): void {
    const entries = this.load().filter(([key]) => key !== name);
    entries.push([name, receipt]);
    while (entries.length > MAX_ENTRIES) entries.shift();
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    writeFileAtomic(this.file, JSON.stringify({ version: 1, entries }), { mode: 0o600 });
  }
}
