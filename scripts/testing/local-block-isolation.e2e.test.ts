import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../control-omb.ts";

type Assignment = { id: string; parentId?: string; assignee: { botId: string; destination: { threadId: string } }; status: string; executions: number };

it("completes an independent teammate while its sibling is held, and resumes only after both settle", async () => {
  const fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, { scripted: true });
  const { url, dataDir } = fixture.info;
  const gate = join(dataDir, "release-worker-a");
  try {
    expect(new URL(url).port).not.toBe("8799");
    const control = (...args: string[]) => runControlOmb([...args, "--url", url]);
    const makeBot = async (name: string, section: string) =>
      (await control("new-bot", "--name", name, "--section", section) as { bot: { id: string; activeTaskId: string } }).bot;
    const chief = await makeBot("Isolation coordinator", "Leadership");
    const a = await makeBot("Isolation worker A", "Engineering");
    const b = await makeBot("Isolation worker B", "Engineering");
    const config = await fetch(url + "/api/bots/" + chief.id, {
      method: "PATCH", headers: { origin: url, "content-type": "application/json" },
      body: JSON.stringify({ chiefOfStaff: true, managedSections: ["Engineering"], acknowledgePeerScope: true }),
    });
    expect(config.status).toBe(200);
    writeFileSync(join(dataDir, "room-plan.json"), JSON.stringify({
      [chief.id]: { steps: [{ arguments: { bot_ids: [a.id, b.id], message: "Perform independent fixture checks", thread: "new", reply: "resume" } }], reply: "Assigned.", resumeReply: "Both checks settled." },
      [a.id]: { gateFile: gate, progress: "A waiting on fixture gate", reply: "A finished." },
      [b.id]: { reply: "B independently finished." },
    }));
    const rows = () => {
      const db = new DatabaseSync(join(dataDir, "runtime.db"), { readOnly: true });
      try { return (db.prepare("SELECT json FROM assignments").all() as Array<{ json: string }>).map(row => JSON.parse(row.json) as Assignment); }
      finally { db.close(); }
    };
    const children = (botId: string) => rows().filter(row => row.parentId && row.assignee.botId === botId);
    const roots = () => rows().filter(row => !row.parentId && row.assignee.botId === chief.id && row.assignee.destination.threadId === chief.activeTaskId);
    const eventCount = (id: string, kind: string) => {
      const db = new DatabaseSync(join(dataDir, "runtime.db"), { readOnly: true });
      try { return Number((db.prepare("SELECT COUNT(*) AS count FROM assignment_events WHERE assignment_id = ? AND kind = ?").get(id, kind) as { count: number }).count); }
      finally { db.close(); }
    };
    await control("send", "--bot", chief.id, "--task", chief.activeTaskId, "--text", "Assign A and B independent sample checks.");
    await expect.poll(() => ({
      a: children(a.id).map(row => row.status), b: children(b.id).map(row => row.status), root: roots().map(row => row.status),
    }), { timeout: 25_000 }).toEqual({ a: ["running"], b: ["completed"], root: ["waiting"] });
    expect(existsSync(gate)).toBe(false);
    const firstA = children(a.id)[0]!;
    const firstB = children(b.id)[0]!;
    const root = roots()[0]!;
    expect(firstA.executions).toBe(1);
    expect(firstB.executions).toBe(1);
    expect(root.executions).toBe(1);
    expect(eventCount(firstA.id, "started")).toBe(1);
    expect(eventCount(firstA.id, "settled")).toBe(0);
    expect(eventCount(firstB.id, "started")).toBe(1);
    expect(eventCount(firstB.id, "settled")).toBe(1);
    const transcript = async (thread: string) => {
      const response = await fetch(url + "/api/threads/" + thread + "/messages?limit=100");
      expect(response.ok).toBe(true);
      return (await response.json() as { messages: Array<{ role: string; text?: string }> }).messages;
    };
    expect((await transcript(firstB.assignee.destination.threadId)).filter(row => row.role === "bot" && row.text === "B independently finished.")).toHaveLength(1);
    expect((await transcript(chief.activeTaskId)).some(row => row.text === "Both checks settled.")).toBe(false);
    writeFileSync(gate, "release");
    await expect.poll(() => ({
      a: children(a.id).map(row => row.status), b: children(b.id).map(row => row.status), root: roots().map(row => row.status),
    }), { timeout: 25_000 }).toEqual({ a: ["completed"], b: ["completed"], root: ["completed"] });
    expect(children(a.id)[0]!.executions).toBe(1);
    expect(children(b.id)[0]!.executions).toBe(1);
    expect(roots()[0]!.executions).toBe(2);
    expect(eventCount(firstA.id, "started")).toBe(1);
    expect(eventCount(firstB.id, "started")).toBe(1);
    expect(eventCount(firstA.id, "settled")).toBe(1);
    expect((await transcript(chief.activeTaskId)).filter(row => row.role === "bot" && row.text === "Both checks settled.")).toHaveLength(1);
  } finally {
    writeFileSync(gate, "release");
    await fixture.close();
  }
}, 90_000);
