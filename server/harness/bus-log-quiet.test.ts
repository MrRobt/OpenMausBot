import { expect, it } from "vitest";
import type { RuntimeEvent } from "../contracts.ts";
import { EventBus } from "./bus.ts";

it("keeps buffered deltas visible to the log-quiet check until their append finishes", async () => {
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const writes: string[] = [];
  const bus = new EventBus(async (_path, data) => { writes.push(data); await hold; });
  const delta = (threadId: string, eventId: string, text: string): RuntimeEvent => ({
    eventId, provider: "fake", threadId, createdAt: "2026-11-28T00:00:00Z",
    type: "content.delta", streamKind: "assistant_text", turnId: "turn-fixture", itemId: "item-fixture", delta: text,
  });
  try {
    expect(bus.logQuiet("fixture-a")).toBe(true);
    bus.publish(delta("fixture-a", "a1", "Hello "));
    bus.publish(delta("fixture-a", "a2", "world"));
    expect(writes).toHaveLength(0);
    expect(bus.logQuiet("fixture-a")).toBe(false);
    expect(bus.logQuiet("fixture-b")).toBe(true);
    const flushing = bus.flush();
    await Promise.resolve();
    expect(bus.logQuiet("fixture-a")).toBe(false);
    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0]!.trim())).toMatchObject({ eventId: "a1", delta: "Hello world" });
    release();
    await flushing;
    expect(bus.logQuiet("fixture-a")).toBe(true);
    expect(bus.logQuiet("fixture-b")).toBe(true);
  } finally {
    release();
    await bus.flush();
  }
});
