import { describe, expect, it } from "vitest";
import { closeMessageDb, readCommandReceipt } from "../message-db.ts";
import { acknowledgeThreadPost, claimThreadPost, threadPostKey, threadPostReceipt } from "./thread-post-receipts.ts";

const contract = { botId: "fixture-bot", threadId: "fixture-thread", fingerprint: "a".repeat(64) };

describe("thread post durable acknowledgement identity", () => {
  it("cannot create an acknowledgement without an original claim", () => {
    const key = threadPostKey("receipt-fixture", "missing-claim");
    expect(() => acknowledgeThreadPost(key, contract, "task-one")).toThrow();
    expect(readCommandReceipt("thread-post.ack", key)).toBeNull();
    expect(threadPostReceipt(key)).toBeUndefined();
  });
  it("cannot acknowledge a different target or fingerprint, even after reopening the database", () => {
    const key = threadPostKey("receipt-fixture", "wrong-contract");
    expect(claimThreadPost(key, contract)).toBe(true);
    closeMessageDb();
    for (const other of [{ ...contract, threadId: "other-thread" }, { ...contract, botId: "other-bot" }, { ...contract, fingerprint: "b".repeat(64) }]) {
      expect(() => acknowledgeThreadPost(key, other, "task-other")).toThrow();
      expect(readCommandReceipt("thread-post.ack", key)).toBeNull();
      expect(threadPostReceipt(key)).toEqual({ contract, acknowledged: false });
    }
    acknowledgeThreadPost(key, contract, "task-one");
    expect(threadPostReceipt(key)).toEqual({ contract, acknowledged: true });
  });
  it("cannot silently replace the original confirmed task identity", () => {
    const key = threadPostKey("receipt-fixture", "different-source");
    expect(claimThreadPost(key, contract)).toBe(true);
    acknowledgeThreadPost(key, contract, "task-one");
    closeMessageDb();
    acknowledgeThreadPost(key, contract, "task-one");
    expect(() => acknowledgeThreadPost(key, contract, "task-other")).toThrow();
    expect(JSON.parse(readCommandReceipt("thread-post.ack", key)!.result).requestId).toBe("task-one");
    expect(threadPostReceipt(key)?.acknowledged).toBe(true);
  });
});
