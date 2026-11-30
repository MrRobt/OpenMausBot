import { createHash } from "node:crypto";

/**
 * The stable identity of one wake post (post_to_thread with wake), from the host's own thread and the
 * delivery id the caller generated. A retry of the same post keeps the key; the runtime binds the
 * fingerprint to the exact message, so a changed message is a conflict, not a second copy.
 */
export function postDeliveryIdentity(senderThreadId: string, deliveryId: string, message: string) {
  return {
    key: createHash("sha256").update(JSON.stringify(["post-delivery", senderThreadId, deliveryId])).digest("hex"),
    // The runtime's own fingerprint scheme: the brief as sent, and that this is a wake.
    fingerprint: createHash("sha256").update(JSON.stringify([message, true])).digest("hex"),
  };
}

/**
 * Only a wake post that the runtime will accept as such carries the identity: a one-way message
 * (notify, reply none) into a teammate's standing thread, not a room fan-out and not rework. Any
 * other call keeps the older brief-deduplication behavior.
 */
export function carriesPostDelivery(call: {
  post?: { deliveryId: string; wake: boolean };
  groupId?: string;
  rework: boolean;
}, mode: string, reply: string): boolean {
  return Boolean(call.post?.wake) && mode === "notify" && reply === "none" && call.groupId === undefined && !call.rework;
}
