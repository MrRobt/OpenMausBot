import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { TaskCreateReceipts, newThreadRequest } from "./task-create-receipts.ts";
import { ReceiptHighWater } from "./task-create-receipts-high-water.ts";

const scope = (name: string) => ["bot", name, "loopback:owner"];

it("refuses a completed key after its live receipt file is lost, while the high-water record remains", async () => {
  const root = mkdtempSync(join(tmpdir(), "omb-receipt-high-water-lost-"));
  try {
    const dir = join(root, "task-create-receipts");
    const guardFile = join(root, ".backups", "receipt-high-water.json");
    const sc = scope("lost");
    const request = newThreadRequest({ createId: "high-water-lost-fixture", messageFingerprint: "e".repeat(64) })!;
    const allow = () => {};
    const receipts = new TaskCreateReceipts(dir, { highWater: guardFile });
    const tasks = new Map<string, { threadId: string }>();
    receipts.run(sc, request, () => undefined, threadId => {
      const task = { threadId };
      tasks.set(threadId, task);
      return task;
    }, allow);
    expect(new ReceiptHighWater(guardFile).closed(TaskCreateReceipts.fileName(sc, request))).toBeDefined();

    // A snapshot restore or manual cleanup that loses the receipt file must not reopen the key.
    rmSync(dir, { recursive: true, force: true });
    let creates = 0;
    const lookup = (id: string) => tasks.get(id);
    expect(() => new TaskCreateReceipts(dir, { highWater: guardFile }).run(sc, request, lookup, threadId => {
      creates++;
      return { threadId };
    }, allow)).toThrow(/no longer exists/);
    expect(creates).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

it("a snapshot's open receipt cannot reopen a key this machine already completed", async () => {
  const root = mkdtempSync(join(tmpdir(), "omb-receipt-high-water-restore-"));
  try {
    const live = join(root, "live");
    const prepared = join(root, "prepared");
    const guardFile = join(root, ".backups", "receipt-high-water.json");
    const sc = scope("restore");
    const request = newThreadRequest({ createId: "high-water-restore-fixture", messageFingerprint: "f".repeat(64) })!;
    const allow = () => {};
    const receipts = new TaskCreateReceipts(live, { highWater: guardFile });
    const created = receipts.run(sc, request, () => undefined, threadId => ({ threadId }), allow).task.threadId;
    // The live receipts vanish (what an older snapshot restoring over this workspace leaves), but the
    // machine's own completion record under .backups stays outside every snapshot.
    rmSync(live, { recursive: true, force: true });

    const name = TaskCreateReceipts.fileName(sc, request);
    mkdirSync(join(prepared, "task-create-receipts"), { recursive: true });
    writeFileSync(join(prepared, "task-create-receipts", name),
      JSON.stringify({ threadId: created, fingerprint: request.fingerprint, created: false }));

    TaskCreateReceipts.mergeIntoRestore(live, prepared, { highWater: guardFile });
    const merged = JSON.parse(readFileSync(join(prepared, "task-create-receipts", name), "utf8")) as { created?: boolean; revoked?: boolean };
    expect(merged.created === true || merged.revoked === true).toBe(true);

    let creates = 0;
    expect(() => new TaskCreateReceipts(join(prepared, "task-create-receipts"), { highWater: guardFile }).run(sc, request, () => undefined, threadId => {
      creates++;
      return { threadId };
    }, allow)).toThrow(/no longer exists/);
    expect(creates).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
