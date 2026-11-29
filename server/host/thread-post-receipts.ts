import { createHash } from "node:crypto";
import { z } from "zod";
import { readCommandReceipt, withCommandReceipt } from "../message-db.ts";

const CLAIM = "thread-post.claim";
const ACK = "thread-post.ack";
const Contract = z.object({ threadId: z.string().min(1), botId: z.string().min(1), fingerprint: z.string().regex(/^[a-f0-9]{64}$/u) });
const Acknowledgement = Contract.extend({ requestId: z.string().min(1).optional() });
export type DeliveryContract = z.infer<typeof Contract>;

export function threadPostKey(senderId: string, deliveryId: string): string {
  return createHash("sha256").update(JSON.stringify([senderId, deliveryId])).digest("hex");
}

export function sameDelivery(a: DeliveryContract, b: DeliveryContract): boolean {
  return a.threadId === b.threadId && a.botId === b.botId && a.fingerprint === b.fingerprint;
}

export function threadPostReceipt(key: string): { contract: DeliveryContract; acknowledged: boolean } | undefined {
  const claim = readCommandReceipt(CLAIM, key);
  const ack = readCommandReceipt(ACK, key);
  if (!claim) {
    if (ack) throw new Error("Delivery acknowledgement has no claim");
    return undefined;
  }
  const contract = Contract.parse(JSON.parse(claim.result));
  if (ack && !sameDelivery(contract, Acknowledgement.parse(JSON.parse(ack.result)))) {
    throw new Error("Delivery acknowledgement disagrees with claim");
  }
  return { contract, acknowledged: Boolean(ack) };
}

/** Commit the claim before awaiting any delivery. A claim without its acknowledgement must never be blindly replayed. */
export function claimThreadPost(key: string, contract: DeliveryContract): boolean {
  return !withCommandReceipt(CLAIM, key, () => JSON.stringify(contract), Date.now()).replayed;
}

export function acknowledgeThreadPost(key: string, contract: DeliveryContract, requestId?: string): void {
  const claim = threadPostReceipt(key);
  if (!claim || !sameDelivery(claim.contract, contract)) {
    throw new Error("Delivery acknowledgement requires a matching claim");
  }
  const expected = Acknowledgement.parse({ ...contract, ...(requestId !== undefined ? { requestId } : {}) });
  const result = withCommandReceipt(ACK, key, () => JSON.stringify(expected), Date.now());
  const actual = Acknowledgement.parse(JSON.parse(result.result));
  if (!sameDelivery(contract, actual) || actual.requestId !== expected.requestId) {
    throw new Error("Delivery acknowledgement disagrees with claim");
  }
}
