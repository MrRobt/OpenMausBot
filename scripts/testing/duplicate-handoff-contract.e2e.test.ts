import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../control-omb.ts";

type Assignment = { id: string; parentId?: string; assignee: { botId: string; destination: { threadId: string } }; status: string; executions: number; doneWhen?: string; reply: string };
type ToolResponse = { error?: unknown; result?: { isError?: boolean; content: Array<{ text: string }> } };
type Turn = { botId: string; evidence: Array<{ step?: { arguments?: { bot_ids?: string[] } }; response?: ToolResponse }> };

it("rejects conflicting duplicate handoffs through the actual injected MCP proxy", async () => {
  const fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, { scripted: true });
  const { url, dataDir } = fixture.info;
  const gate = join(dataDir, "release-worker");
  try {
    expect(new URL(url).port).not.toBe("8799");
    const control = (...args: string[]) => runControlOmb([...args, "--url", url]);
    const makeBot = async (name: string, section: string) =>
      (await control("new-bot", "--name", name, "--section", section) as { bot: { id: string; activeTaskId: string } }).bot;
    const chief = await makeBot("Contract chief", "Leadership");
    const worker = await makeBot("Contract worker", "Engineering");
    const taskIds = async () => {
      const response = await fetch(url + "/api/bots?messages=0");
      expect(response.ok).toBe(true);
      const fleet = await response.json() as { bots: Array<{ id: string; tasks: Array<{ threadId: string }> }> };
      const ids = fleet.bots.find(b => b.id === worker.id)!.tasks.map(t => t.threadId);
      expect(ids.every(id => typeof id === "string" && id.length > 0)).toBe(true);
      expect(new Set(ids).size).toBe(ids.length);
      return ids.sort();
    };
    const initialTaskIds = await taskIds();
    expect(initialTaskIds).toContain(worker.activeTaskId);
    const config = await fetch(url + "/api/bots/" + chief.id, {
      method: "PATCH", headers: { origin: url, "content-type": "application/json" },
      body: JSON.stringify({ chiefOfStaff: true, managedSections: ["Engineering"], acknowledgePeerScope: true }),
    });
    expect(config.status).toBe(200);
    const original = { bot_ids: [worker.id], message: "Verify the local export fixture.", thread: "new", reply: "none", done_when: "Check the header." };
    const plan = join(dataDir, "room-plan.json");
    writeFileSync(plan, JSON.stringify({
      [chief.id]: { steps: [
        { arguments: original },
        { arguments: original },
        { arguments: { ...original, done_when: "Check every row." }, expectError: true },
        { arguments: { ...original, done_when: "" }, expectError: true },
      ], reply: "Checked the contract." },
      [worker.id]: { gateFile: gate, reply: "Original contract fulfilled." },
    }));
    await control("send", "--bot", chief.id, "--task", chief.activeTaskId, "--text", "Check duplicate handoff contract.");
    const evidence = plan + ".evidence.jsonl";
    const turns = (): Turn[] => existsSync(evidence) ? readFileSync(evidence, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Turn) : [];
    await expect.poll(() => turns().filter(t => t.botId === chief.id).length, { timeout: 30_000 }).toBe(1);
    const responses = turns().find(t => t.botId === chief.id)!.evidence.filter(e => e.step?.arguments?.bot_ids?.includes(worker.id)).map(e => e.response!);
    expect(responses).toHaveLength(4);
    const receipts = responses.slice(0,2).map(r => {
      expect(r.error).toBeUndefined();
      expect(r.result?.isError).toBeFalsy();
      return JSON.parse(r.result!.content[0]!.text).receipts[0];
    });
    expect(receipts[0]).toMatchObject({ botId: worker.id });
    expect(receipts[0].threadId).toBeTruthy();
    expect(receipts[0].requestId).toBeTruthy();
    expect(receipts[1]).toMatchObject({ botId: worker.id, threadId: receipts[0].threadId, requestId: receipts[0].requestId });
    for (const response of responses.slice(2)) {
      expect(Boolean(response.error || response.result?.isError), JSON.stringify(response).slice(0, 1200)).toBe(true);
      expect(JSON.stringify(response)).toMatch(/conflict/i);
    }
    const children = () => {
      const db = new DatabaseSync(join(dataDir, "runtime.db"), { readOnly: true });
      try { return (db.prepare("SELECT json FROM assignments").all() as Array<{ json: string }>).map(row => JSON.parse(row.json) as Assignment).filter(row => row.parentId && row.assignee.botId === worker.id); }
      finally { db.close(); }
    };
    await expect.poll(() => children().map(a => a.status), { timeout: 20_000 }).toEqual(["running"]);
    const child = children()[0]!;
    expect(child).toMatchObject({ id: receipts[0].requestId, executions: 1, doneWhen: original.done_when, reply: original.reply, assignee: { destination: { threadId: receipts[0].threadId } } });
    expect(await taskIds()).toEqual([...initialTaskIds, child.assignee.destination.threadId].sort());
    writeFileSync(gate, "release");
    await expect.poll(() => children().map(a => a.status), { timeout: 20_000 }).toEqual(["completed"]);
    const db = new DatabaseSync(join(dataDir, "runtime.db"), { readOnly: true });
    try {
      const kinds = (db.prepare("SELECT kind FROM assignment_events WHERE assignment_id = ? ORDER BY id").all(child.id) as Array<{ kind: string }>).map(row => row.kind);
      expect(kinds.filter(k => k === "started")).toHaveLength(1);
      expect(kinds.filter(k => k === "settled")).toHaveLength(1);
    } finally { db.close(); }
    await expect.poll(() => turns().filter(t => t.botId === worker.id).length, { timeout: 10_000 }).toBe(1);
    const response = await fetch(url + "/api/threads/" + child.assignee.destination.threadId + "/messages?limit=100");
    expect(response.ok).toBe(true);
    const { messages } = await response.json() as { messages: Array<{ role: string; text?: string }> };
    expect(messages.filter(m => m.role === "bot" && m.text === "Original contract fulfilled.")).toHaveLength(1);
  } finally {
    writeFileSync(gate, "release");
    await fixture.close();
  }
}, 90_000);
