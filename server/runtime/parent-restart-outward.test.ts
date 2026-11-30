import { expect, it } from "vitest";
import { Runtime } from "./runtime.ts";
import { openRuntimeStore } from "./store.ts";
import { FakeRunner } from "./testing/fake-runner.ts";
import type { EnqueueRequest } from "./types.ts";

const origin = { kind: "person", source: "chat", quote: "Ship it" } as const;

function begin(rt: Runtime) {
  return rt.begin({
    origin,
    requester: { kind: "person", threadId: "chief-chat" },
    assignee: { botId: "chief", destination: { kind: "standing_thread", threadId: "chief-chat" } },
    brief: "Ship it", level: "ask",
  });
}

function toBot(botId: string, parentId: string): EnqueueRequest {
  return {
    parentId, origin, requester: { kind: "bot_turn", botId: "chief", threadId: "chief-chat" },
    assignee: { botId, destination: { kind: "standing_thread", threadId: `${botId}-work` } },
    brief: `Work ${botId}`, mode: "work", reply: "none", levels: { own: "ask" },
  };
}

it("fails a restored parent whose own outward state is unknown instead of waiting and resuming", async () => {
  const store = openRuntimeStore(":memory:");
  const first = new FakeRunner();
  const one = new Runtime(store, first);
  first.attach(one);
  one.open();
  const root = begin(one);
  const child = one.enqueue(toBot("child", root.id));
  if (!child.ok) throw new Error(child.reason);
  one.tick();
  expect(store.get(root.id)?.status).toBe("running");
  expect(store.children(root.id)).toHaveLength(1);

  one.close();
  // After the restart the runner cannot say whether the parent's own outward action happened.
  const second = new FakeRunner();
  second.outward = (a) => {
    if (a.id === root.id) throw new Error("outward status unavailable");
    return [];
  };
  const two = new Runtime(store, second);
  second.attach(two);
  two.open();

  expect(store.get(root.id)).toMatchObject({ status: "failed", outcome: "interrupted" });
  expect(store.events(root.id).filter((e) => e.kind === "restart_reconciled").at(-1)?.detail).toBe("failed: outward action status unknown");
  expect(store.get(root.id)?.result).toMatch(/Check the source before retrying/);
});

it("fails a restored parent whose own outward action is recorded, even when it handed work out", async () => {
  const store = openRuntimeStore(":memory:");
  const first = new FakeRunner();
  const one = new Runtime(store, first);
  first.attach(one);
  one.open();
  const root = begin(one);
  const child = one.enqueue(toBot("child", root.id));
  if (!child.ok) throw new Error(child.reason);
  one.tick();
  one.close();

  const second = new FakeRunner();
  second.outward = (a) => (a.id === root.id ? ["gh:comment"] : []);
  const two = new Runtime(store, second);
  second.attach(two);
  two.open();

  expect(store.get(root.id)).toMatchObject({ status: "failed", outcome: "interrupted" });
  expect(store.events(root.id).filter((e) => e.kind === "restart_reconciled").at(-1)?.detail).toBe("failed: outward action done");
});

it("still waits for handed-out work when the parent's own outward state is provably empty", async () => {
  const store = openRuntimeStore(":memory:");
  const first = new FakeRunner();
  const one = new Runtime(store, first);
  first.attach(one);
  one.open();
  const root = begin(one);
  const child = one.enqueue(toBot("child", root.id));
  if (!child.ok) throw new Error(child.reason);
  one.tick();
  one.close();

  const second = new FakeRunner();
  const two = new Runtime(store, second);
  second.attach(two);
  two.open();

  expect(store.get(root.id)).toMatchObject({ status: "waiting", restart: "cut" });
  expect(store.events(root.id).filter((e) => e.kind === "restart_reconciled").at(-1)?.detail).toBe("waiting: cut after handing out work");
});
