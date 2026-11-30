import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { carriesPostDelivery, postDeliveryIdentity } from "./post-delivery.ts";

const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

it("keeps one key per sender thread and delivery id, and changes it for either", () => {
  const first = postDeliveryIdentity("thread-a", "delivery-1", "Build is green.");
  const retry = postDeliveryIdentity("thread-a", "delivery-1", "Build is green.");
  expect(first).toEqual(retry);
  expect(first.key).toMatch(/^[a-f0-9]{64}$/u);
  expect(postDeliveryIdentity("thread-a", "delivery-2", "Build is green.").key).not.toBe(first.key);
  expect(postDeliveryIdentity("thread-b", "delivery-1", "Build is green.").key).not.toBe(first.key);
});

it("uses the runtime's fingerprint: the message as sent, waking", () => {
  const message = "The deploy finished.";
  expect(postDeliveryIdentity("thread-a", "delivery-1", message).fingerprint).toBe(sha([message, true]));
  expect(postDeliveryIdentity("thread-a", "delivery-1", `${message} `).fingerprint).not.toBe(sha([message, true]));
});

it("carries the identity only for a waking one-way direct post", () => {
  const post = { deliveryId: "delivery-1", wake: true };
  expect(carriesPostDelivery({ post, rework: false }, "notify", "none")).toBe(true);
  expect(carriesPostDelivery({ post: { ...post, wake: false }, rework: false }, "notify", "none")).toBe(false);
  expect(carriesPostDelivery({ post, rework: false }, "work", "resume")).toBe(false);
  expect(carriesPostDelivery({ post, rework: false }, "consult", "resume")).toBe(false);
  expect(carriesPostDelivery({ post, rework: false }, "notify", "poll")).toBe(false);
  expect(carriesPostDelivery({ post, groupId: "room-1", rework: false }, "notify", "none")).toBe(false);
  expect(carriesPostDelivery({ post, rework: true }, "notify", "none")).toBe(false);
});
