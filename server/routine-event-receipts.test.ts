import { describe, expect, it } from "vitest";
import { EVENT_RETRY_WINDOW_MS, loadEventReceipts } from "./routine-event-receipts.ts";

describe("event receipt reconstruction", () => {
  const now = EVENT_RETRY_WINDOW_MS * 3;
  const receipt = { webhookId: "fixture-trigger", deliveryId: "fixture-event", runId: "previous-run", acceptedAt: now - EVENT_RETRY_WINDOW_MS - 1 };
  it("does not let an expired receipt mask a recent run for the same event", () => {
    const recent = { id: "recent-run", webhookId: receipt.webhookId, deliveryId: receipt.deliveryId, createdAt: now - 100 };
    const actual = loadEventReceipts([receipt], [recent], now);
    expect(actual).toEqual([{ webhookId: recent.webhookId, deliveryId: recent.deliveryId, runId: recent.id, acceptedAt: recent.createdAt }]);
  });
  it("keeps a valid receipt for a merged event and reconstructs other recent runs", () => {
    const merged = { ...receipt, runId: "merged-run", acceptedAt: now - 10 };
    const boundary = { ...receipt, deliveryId: "boundary", acceptedAt: now - EVENT_RETRY_WINDOW_MS };
    const recent = { id: "recent-run", webhookId: receipt.webhookId, deliveryId: "different", createdAt: now - 100 };
    const actual = loadEventReceipts([merged, boundary, receipt], [recent], now);
    expect(actual).toEqual([merged, boundary, { webhookId: recent.webhookId, deliveryId: recent.deliveryId, runId: recent.id, acceptedAt: recent.createdAt }]);
  });
});
