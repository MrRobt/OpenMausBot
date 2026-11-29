import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../control-omb.ts";

type Root = { id: string; parentId?: string; assignee: { botId: string; destination: { threadId: string } }; status: string; executions: number };
type Row = { id: string; role: string; kind: string; text?: string; tool?: { name: string; itemId?: string; ok?: boolean } };

it("starts and settles a first message on both a new and an existing empty bot thread", async () => {
  const fixture = await launchVerificationServer({ FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_TOOL_CALLS: JSON.stringify([{ name: "Read", input: { file_path: "dispatch-fixture" }, output: "dispatch-fixture-read", ok: true }]) });
  try {
    const { url, dataDir } = fixture.info;
    expect(new URL(url).port).not.toBe("8799");
    const control = async (...args: string[]) => runControlOmb([...args, "--url", url]);
    const { bot } = await control("new-bot", "--name", "Dispatch start fixture") as { bot: { id: string; activeTaskId: string } };
    const messages = async (threadId: string) => {
      const response = await fetch(url + "/api/threads/" + threadId + "/messages?limit=100");
      expect(response.ok).toBe(true);
      return (await response.json() as { messages: Row[] }).messages;
    };
    const readRoots = (threadId: string) => {
      const db = new DatabaseSync(join(dataDir, "runtime.db"), { readOnly: true });
      try {
        return (db.prepare("SELECT json FROM assignments").all() as Array<{ json: string }>).map(row => JSON.parse(row.json) as Root)
          .filter(root => !root.parentId && root.assignee.botId === bot.id && root.assignee.destination.threadId === threadId);
      } finally { db.close(); }
    };
    const events = (id: string) => {
      const db = new DatabaseSync(join(dataDir, "runtime.db"), { readOnly: true });
      try {
        return (db.prepare("SELECT kind FROM assignment_events WHERE assignment_id = ? ORDER BY id").all(id) as Array<{ kind: string }>).map(row => row.kind);
      } finally { db.close(); }
    };
    expect((await messages(bot.activeTaskId)).filter(row => row.role === "user")).toHaveLength(0);
    for (const [kind, task] of [["new", "new"], ["empty", bot.activeTaskId]]) {
      const marker = "dispatch-start-" + kind;
      const key = "dispatch-start-fixture-" + kind;
      const send = () => control("send", bot.id, marker, "--task", task, "--send-id", key) as Promise<{ taskId: string; messageId: string }>;
      const first = await send();
      const second = await send();
      expect(first.taskId).toBeTruthy();
      expect(second).toMatchObject({ taskId: first.taskId, messageId: first.messageId });
      if (kind === "empty") expect(first.taskId).toBe(bot.activeTaskId);
      else expect(first.taskId).not.toBe(bot.activeTaskId);
      await expect.poll(() => readRoots(first.taskId).map(root => root.status), { timeout: 20_000 }).toEqual(["completed"]);
      const root = readRoots(first.taskId)[0]!;
      expect(root.executions).toBe(1);
      const kinds = events(root.id);
      expect(kinds.filter(kind => kind === "started")).toHaveLength(1);
      expect(kinds.filter(kind => kind === "settled")).toHaveLength(1);
      expect(kinds.indexOf("enqueued")).toBeLessThan(kinds.indexOf("started"));
      expect(kinds.indexOf("started")).toBeLessThan(kinds.indexOf("settled"));
      const rows = await messages(first.taskId);
      expect(rows.filter(row => row.role === "user" && row.text === marker)).toHaveLength(1);
      expect(rows.filter(row => row.kind === "activity" && row.tool?.name === "Read" && row.tool.itemId && row.tool.ok === true)).toHaveLength(1);
      expect(rows.some(row => row.role === "bot" && row.kind === "text" && row.text)).toBe(true);
    }
  } finally {
    await fixture.close();
  }
}, 90_000);

it("observes an acknowledged bot handoff start exactly once in its new work thread", async () => {
  const fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, { scripted: true });
  try {
    const { url, dataDir } = fixture.info;
    expect(new URL(url).port).not.toBe("8799");
    const control = async (...args: string[]) => runControlOmb([...args, "--url", url]);
    const { bot: chief } = await control("new-bot", "--name", "Dispatch chief", "--section", "Leadership") as { bot: { id: string; activeTaskId: string } };
    const { bot: worker } = await control("new-bot", "--name", "Dispatch worker", "--section", "Engineering") as { bot: { id: string; activeTaskId: string } };
    const chiefConfig = await fetch(url + "/api/bots/" + chief.id, {
      method: "PATCH", headers: { origin: url, "content-type": "application/json" },
      body: JSON.stringify({ chiefOfStaff: true, managedSections: ["Engineering"], acknowledgePeerScope: true }),
    });
    expect(chiefConfig.status).toBe(200);
    const brief = "Dispatch worker fixture: verify the local sample.";
    const result = "Dispatch worker actually ran.";
    writeFileSync(join(dataDir, "room-plan.json"), JSON.stringify({
      [chief.id]: { steps: [{ arguments: { bot_ids: [worker.id], message: brief, thread: "new", reply: "none" } }], reply: "Dispatched to worker." },
      [worker.id]: { reply: result },
    }));
    await control("send", "--bot", chief.id, "--task", chief.activeTaskId, "--text", "Assign the sample verification to Dispatch worker.");
    const workerRows = () => {
      const db = new DatabaseSync(join(dataDir, "runtime.db"), { readOnly: true });
      try {
        return (db.prepare("SELECT json FROM assignments").all() as Array<{ json: string }>).map(row => JSON.parse(row.json) as Root)
          .filter(row => row.parentId && row.assignee.botId === worker.id);
      } finally { db.close(); }
    };
    await expect.poll(() => workerRows().map(row => row.status), { timeout: 25_000 }).toEqual(["completed"]);
    const child = workerRows()[0]!;
    const thread = child.assignee.destination.threadId;
    expect(thread).not.toBe(worker.activeTaskId);
    const evidencePath = join(dataDir, "room-plan.json.evidence.jsonl");
    type Turn = { botId: string; evidence: Array<{ step?: { arguments?: { bot_ids?: string[] } }; response?: { result?: { isError?: boolean; content: Array<{ text: string }> } } }> };
    const turns = (): Turn[] => existsSync(evidencePath)
      ? readFileSync(evidencePath, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Turn)
      : [];
    await expect.poll(() => turns().filter(turn => turn.botId === chief.id).length, { timeout: 10_000 }).toBe(1);
    const sent = turns().find(turn => turn.botId === chief.id)!.evidence.find(entry => entry.step?.arguments?.bot_ids?.includes(worker.id))?.response?.result;
    expect(sent).toBeDefined();
    expect(sent!.isError).toBeFalsy();
    const receipt = JSON.parse(sent!.content[0]!.text).receipts[0];
    expect(receipt).toMatchObject({ botId: worker.id, threadId: thread });
    await expect.poll(() => turns().filter(turn => turn.botId === worker.id).length, { timeout: 10_000 }).toBe(1);
    expect(child.executions).toBe(1);
    const db = new DatabaseSync(join(dataDir, "runtime.db"), { readOnly: true });
    try {
      const kinds = (db.prepare("SELECT kind FROM assignment_events WHERE assignment_id = ? ORDER BY id").all(child.id) as Array<{ kind: string }>).map(row => row.kind);
      expect(kinds.filter(kind => kind === "started")).toHaveLength(1);
      expect(kinds.filter(kind => kind === "settled")).toHaveLength(1);
      expect(kinds.indexOf("enqueued")).toBeLessThan(kinds.indexOf("started"));
      expect(kinds.indexOf("started")).toBeLessThan(kinds.indexOf("settled"));
    } finally { db.close(); }
    const response = await fetch(url + "/api/threads/" + thread + "/messages?limit=100");
    expect(response.ok).toBe(true);
    const { messages } = await response.json() as { messages: Row[] };
    expect(messages.filter(row => row.role === "bot" && row.kind === "text" && row.text === result)).toHaveLength(1);
  } finally {
    await fixture.close();
  }
}, 90_000);
