import { expect, it } from "vitest";
import { Runtime } from "./runtime.ts";
import { openRuntimeStore } from "./store.ts";
import { FakeRunner } from "./testing/fake-runner.ts";
import type { EnqueueRequest } from "./types.ts";

it("rejects conflicting completion criteria or reply semantics for the same brief", async () => {
  const store = openRuntimeStore(":memory:");
  const runner = new FakeRunner();
  const rt = new Runtime(store, runner);
  runner.attach(rt);
  rt.open();
  try {
    const origin = { kind: "person", source: "chat", quote: "Verify export" } as const;
    const root = rt.begin({ origin, requester: { kind: "person", threadId: "chief-chat" }, assignee: { botId: "chief", destination: { kind: "standing_thread", threadId: "chief-chat" } }, brief: "Verify export", level: "ask" });
    const req: EnqueueRequest = { parentId: root.id, origin, requester: { kind: "bot_turn", botId: "chief", threadId: "chief-chat" }, assignee: { botId: "builder", destination: { kind: "work_thread", threadId: "builder-work" } }, brief: "Verify export", doneWhen: "Check header", reply: "resume", levels: { own: "ask" } };
    const first = rt.enqueue(req);
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error(first.reason);
    expect(rt.enqueue(req)).toMatchObject({ ok: true, duplicate: true, assignment: { id: first.assignment.id } });
    for (const changed of [{ ...req, doneWhen: "Check rows" }, { ...req, reply: "none" as const }, { ...req, doneWhen: "" }]) {
      expect(rt.enqueue(changed)).toMatchObject({ ok: false, outcome: "refused", reason: /conflict/i });
    }
    expect(store.children(root.id)).toHaveLength(1);
    expect(store.get(root.id)?.budgets?.requests).toBe(1);
    rt.tick();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(store.get(first.assignment.id)?.status).toBe("completed");
    expect(rt.enqueue({ ...req, doneWhen: "Check rows" })).toMatchObject({ ok: false, reason: /conflict/i });
    expect(rt.enqueue({ ...req, doneWhen: "Check rows", rework: true })).toMatchObject({ ok: true, duplicate: false, assignment: { doneWhen: "Check rows" } });
  } finally {
    rt.close();
    store.close();
  }
});
