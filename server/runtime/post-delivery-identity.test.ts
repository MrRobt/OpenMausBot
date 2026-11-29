import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Runtime } from "./runtime.ts";
import { openRuntimeStore } from "./store.ts";
import { FakeRunner } from "./testing/fake-runner.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import type { EnqueueRequest } from "./types.ts";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

it("persists distinct wake delivery identities on native tasks and refuses a reused identity", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-native-post-fixture-"));
  const file = join(dir, "runtime.db");
  const store = openRuntimeStore(file);
  const runner = new FakeRunner();
  const rt = new Runtime(store, runner);
  runner.attach(rt);
  rt.open();
  let reopened: ReturnType<typeof openRuntimeStore> | undefined;
  let closed = false;
  try {
    const origin = { kind: "person", source: "chat", quote: "Send notes" } as const;
    const root = rt.begin({ origin, requester: { kind: "person", threadId: "chief-chat" }, assignee: { botId: "chief", destination: { kind: "standing_thread", threadId: "chief-chat" } }, brief: "Send notes", level: "ask" });
    const brief = "The same fixture note";
    const postDelivery = (id: string) => ({ key: hash(JSON.stringify(["chief", id])), fingerprint: hash(JSON.stringify([brief, true])) });
    const req: EnqueueRequest = {
      parentId: root.id, origin, requester: { kind: "bot_turn", botId: "chief", threadId: "chief-chat" },
      assignee: { botId: "builder", destination: { kind: "standing_thread", threadId: "builder-work" } },
      brief, mode: "notify", reply: "none", levels: { own: "ask" }, postDelivery: postDelivery("first"),
    };
    const first = rt.enqueue(req);
    expect(first.ok).toBe(true);
    if (!first.ok) throw Error(first.reason);
    const second = rt.enqueue({ ...req, postDelivery: postDelivery("second") });
    expect(second).toMatchObject({ ok: true, duplicate: false });
    if (!second.ok) throw Error(second.reason);
    expect(second.assignment.id).not.toBe(first.assignment.id);
    expect(rt.enqueue(req)).toMatchObject({ ok: false, outcome: "refused" });
    expect(rt.enqueue({ ...req, rework: true })).toMatchObject({ ok: false, outcome: "refused" });
    expect(rt.enqueue({ ...req, postDelivery: postDelivery("bad-mode"), mode: "work" })).toMatchObject({ ok: false });
    expect(rt.enqueue({ ...req, postDelivery: postDelivery("bad-content"), brief: "Changed" })).toMatchObject({ ok: false });
    expect(rt.enqueue({ ...req, postDelivery: postDelivery("bad-source"), requester: { ...req.requester, botId: "other" } })).toMatchObject({ ok: false });
    expect(store.children(root.id)).toHaveLength(2);
    expect(store.get(root.id)?.budgets?.requests).toBe(2);
    rt.close(); store.close(); closed = true;
    reopened = openRuntimeStore(file);
    expect(reopened.all({ postDeliveryKey: req.postDelivery!.key })).toMatchObject([{ id: first.assignment.id, postDelivery: req.postDelivery }]);
    expect(reopened.all({ postDeliveryKey: postDelivery("second").key })).toMatchObject([{ id: second.assignment.id, postDelivery: postDelivery("second") }]);
    expect(reopened.all({ postDeliveryKey: postDelivery("unknown").key })).toEqual([]);
    const secondRunner = new FakeRunner();
    const restarted = new Runtime(reopened, secondRunner);
    secondRunner.attach(restarted);
    restarted.open();
    try {
      const nextRoot = restarted.begin({ origin, requester: { kind: "person", threadId: "chief-retry" }, assignee: { botId: "chief", destination: { kind: "standing_thread", threadId: "chief-retry" } }, brief: "Retry notes", level: "ask" });
      const retry = { ...req, parentId: nextRoot.id, requester: { ...req.requester, threadId: "chief-retry" } };
      expect(restarted.enqueue(retry)).toMatchObject({ ok: false, reason: /already recorded/i });
      expect(restarted.enqueue({ ...retry, assignee: { botId: "other", destination: { kind: "standing_thread", threadId: "other-thread" } } })).toMatchObject({ ok: false, reason: /already recorded/i });
      expect(reopened.children(nextRoot.id)).toHaveLength(0);
      expect(reopened.get(nextRoot.id)?.budgets?.requests).toBe(0);
      expect(reopened.all({ postDeliveryKey: req.postDelivery!.key })).toMatchObject([{ id: first.assignment.id }]);
    } finally { restarted.close(); }
  } finally {
    if (!closed) { rt.close(); store.close(); }
    reopened?.close();
    await removeTempDir(dir);
  }
});
