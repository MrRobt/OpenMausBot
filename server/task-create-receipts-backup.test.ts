import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { TaskCreateReceipts, newThreadRequest } from "./task-create-receipts.ts";
import { applyPendingWorkspaceRestore, commitPendingWorkspaceRestore, createWorkspaceBackup, stageWorkspaceBackup } from "./workspace-backup.ts";

it("preserves sealed and pending creation receipts through an encrypted offline workspace restore", async () => {
  const root = mkdtempSync(join(tmpdir(), "omb-receipt-backup-"));
  const target = mkdtempSync(join(tmpdir(), "omb-receipt-restored-"));
  try {
    const dir = join(root, "task-create-receipts");
    const scope = ["bot", "fixture-bot", "loopback:owner"];
    const request = (name: string) => newThreadRequest({ title: name, createId: "backup-fixture-" + name, messageFingerprint: "a".repeat(64) })!;
    const receipts = new TaskCreateReceipts(dir);
    const missing = () => undefined;
    const allow = () => {};
    const deleted = receipts.run(scope, request("deleted"), missing, threadId => ({ threadId }), allow).task.threadId;
    let reserved = "";
    expect(() => receipts.run(scope, request("pending"), missing, threadId => {
      reserved = threadId;
      throw new Error("fixture interrupted before create");
    }, allow)).toThrow("fixture interrupted");
    expect(reserved).not.toBe(deleted);
    const snapshot = new Map(readdirSync(dir).map(name => [name, readFileSync(join(dir, name), "utf8")]));
    const phrase = randomBytes(24).toString("hex");
    const exported = await createWorkspaceBackup(root, { password: phrase });
    const staged = await stageWorkspaceBackup(target, exported.path, { password: phrase });
    commitPendingWorkspaceRestore(target, staged.id);
    expect(applyPendingWorkspaceRestore(target)).toMatchObject({ restored: true });
    const restoredDir = join(target, "task-create-receipts");
    expect(new Map(readdirSync(restoredDir).map(name => [name, readFileSync(join(restoredDir, name), "utf8")]))).toEqual(snapshot);
    const restored = new TaskCreateReceipts(restoredDir);
    let creates = 0;
    const tasks = new Map<string, { threadId: string }>();
    const lookup = (id: string) => tasks.get(id);
    const create = (threadId: string) => {
      creates++;
      const task = { threadId };
      tasks.set(threadId, task);
      return task;
    };
    expect(() => restored.run(scope, request("deleted"), lookup, create, allow)).toThrow(/no longer exists/);
    expect(creates).toBe(0);
    expect(restored.run(scope, request("pending"), lookup, create, allow)).toEqual({ task: { threadId: reserved }, replayed: false });
    expect(new TaskCreateReceipts(restoredDir).run(scope, request("pending"), lookup, create, allow)).toEqual({ task: { threadId: reserved }, replayed: true });
    expect(creates).toBe(1);
  } finally {
    for (const dir of [root,target]) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}, 120_000);

it("does not reopen completed creation keys when restoring an older snapshot into the same workspace", async () => {
  const root = mkdtempSync(join(tmpdir(), "omb-receipt-rollback-"));
  try {
    const dir = join(root, "task-create-receipts");
    const scope = ["bot", "rollback-bot", "loopback:owner"];
    const request = (name: string) => newThreadRequest({ createId: "rollback-fixture-" + name, messageFingerprint: "b".repeat(64) })!;
    const missing = () => undefined;
    const allow = () => {};
    const receipts = new TaskCreateReceipts(dir);
    expect(() => receipts.run(scope, request("pending"), missing, () => {
      throw new Error("interrupted");
    }, allow)).toThrow("interrupted");
    const phrase = randomBytes(24).toString("hex");
    const exported = await createWorkspaceBackup(root, { password: phrase });
    receipts.run(scope, request("pending"), missing, threadId => ({ threadId }), allow);
    receipts.run(scope, request("newer"), missing, threadId => ({ threadId }), allow);
    const staged = await stageWorkspaceBackup(root, exported.path, { password: phrase });
    commitPendingWorkspaceRestore(root, staged.id);
    expect(applyPendingWorkspaceRestore(root)).toMatchObject({ restored: true });
    const restored = new TaskCreateReceipts(dir);
    let creates = 0;
    const create = (threadId: string) => { creates++; return { threadId }; };
    for (const name of ["pending", "newer"]) {
      expect(() => restored.run(scope, request(name), missing, create, allow)).toThrow(/no longer exists/);
    }
    expect(creates).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}, 120_000);

it("fails closed when a newer live receipt is corrupt during restore", async () => {
  const root = mkdtempSync(join(tmpdir(), "omb-receipt-corrupt-live-"));
  try {
    const dir = join(root, "task-create-receipts");
    const scope = ["bot", "corrupt-live-bot", "loopback:owner"];
    const request = newThreadRequest({ createId: "corrupt-live-receipt", messageFingerprint: "c".repeat(64) })!;
    const missing = () => undefined;
    const allow = () => {};
    const receipts = new TaskCreateReceipts(dir);
    expect(() => receipts.run(scope, request, missing, () => {
      throw new Error("interrupted");
    }, allow)).toThrow("interrupted");
    const phrase = randomBytes(24).toString("hex");
    const exported = await createWorkspaceBackup(root, { password: phrase });
    receipts.run(scope, request, missing, threadId => ({ threadId }), allow);
    const [receipt] = readdirSync(dir);
    writeFileSync(join(dir, receipt!), "{");
    const staged = await stageWorkspaceBackup(root, exported.path, { password: phrase });
    expect(() => commitPendingWorkspaceRestore(root, staged.id)).toThrow(/damaged conversation creation receipt/);
    expect(existsSync(join(root, ".backups", "pending-restore.json"))).toBe(false);
    expect(applyPendingWorkspaceRestore(root)).toEqual({ restored: false });
    let creates = 0;
    expect(() => new TaskCreateReceipts(dir).run(scope, request, missing, threadId => {
      creates++;
      return { threadId };
    }, allow)).toThrow(/Invalid stored conversation creation receipt/);
    expect(creates).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}, 120_000);

it("refuses a revoked key even when its old task is back in the workspace", async () => {
  const root = mkdtempSync(join(tmpdir(), "omb-receipt-revoked-lookup-"));
  try {
    const dir = join(root, "task-create-receipts");
    const scope = ["bot", "revoked-bot", "loopback:owner"];
    const request = newThreadRequest({ createId: "revoked-fixture-receipt", messageFingerprint: "d".repeat(64) })!;
    const allow = () => {};
    const receipts = new TaskCreateReceipts(dir);
    const tasks = new Map<string, { threadId: string }>();
    const created = receipts.run(scope, request, () => undefined, threadId => {
      const task = { threadId };
      tasks.set(threadId, task);
      return task;
    }, allow).task.threadId;
    receipts.sealExistingThreads([created]);
    // An older snapshot can bring the conversation back; the revoked key must still refuse it.
    let creates = 0;
    const lookup = (id: string) => tasks.get(id);
    expect(() => new TaskCreateReceipts(dir).run(scope, request, lookup, threadId => {
      creates++;
      return { threadId };
    }, allow)).toThrow(/no longer exists/);
    expect(creates).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
