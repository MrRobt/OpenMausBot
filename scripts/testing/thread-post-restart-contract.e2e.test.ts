import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../control-omb.ts";
import { removeTempDir } from "../../server/testing/cleanup.ts";

type Turn = { botId: string; evidence: Array<{ step?: { tool?: string }; response?: { error?: unknown; result?: { isError?: boolean; content: Array<{ text: string }> } } }> };
type Assignment = { parentId?: string; assignee: { botId: string; destination: { threadId: string } }; status: string; executions: number };
type Message = { id: string; threadPost?: { deliveryId: string }; tool?: { output?: string } };

it("preserves a no-wake message delivery identity through a real fixture restart", async () => {
  const first = await launchVerificationServer({}, undefined, undefined, undefined, undefined, { scripted: true });
  let second: Awaited<ReturnType<typeof launchVerificationServer>> | undefined;
  const { dataDir, url } = first.info;
  const port = Number(new URL(url).port);
  const plan = join(dataDir, "room-plan.json");
  const evidence = plan + ".evidence.jsonl";
  try {
    expect(port).not.toBe(8799);
    const { bot } = await runControlOmb(["new-bot", "--name", "Thread post restart fixture", "--url", url]) as { bot: { id: string; activeTaskId: string } };
    const created = await fetch(url + "/api/bots/" + bot.id + "/tasks", { method: "POST", headers: { origin: url, "content-type": "application/json" }, body: JSON.stringify({ title: "Owned notes" }) });
    expect(created.status).toBe(201);
    const target = (await created.json() as { task: { threadId: string } }).task.threadId;
    expect(target).not.toBe(bot.activeTaskId);
    const args = { thread_id: target, delivery_id: "restart-no-wake-fixture", message: "The original fixture result.", wake: false };
    const step = (patch: object = {}, expectError = false) => ({ tool: "post_to_thread", arguments: { ...args, ...patch }, expectError });
    const send = (base: string, text: string) => runControlOmb(["send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", text, "--url", base]);
    const turns = (): Turn[] => existsSync(evidence) ? readFileSync(evidence, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Turn).filter(t => t.botId === bot.id) : [];
    const roots = () => {
      const db = new DatabaseSync(join(dataDir, "runtime.db"), { readOnly: true });
      try { return (db.prepare("SELECT json FROM assignments").all() as Array<{ json: string }>).map(row => JSON.parse(row.json) as Assignment).filter(a => !a.parentId && a.assignee.botId === bot.id && a.assignee.destination.threadId === bot.activeTaskId); }
      finally { db.close(); }
    };
    const posts = async (base: string) => {
      const response = await fetch(base + "/api/threads/" + target + "/messages?limit=100");
      expect(response.ok).toBe(true);
      return (await response.json() as { messages: Message[] }).messages.filter(m => m.threadPost?.deliveryId === args.delivery_id);
    };
    const responses = (turn: Turn) => turn.evidence.filter(e => e.step?.tool === "post_to_thread").map(e => e.response!);
    writeFileSync(plan, JSON.stringify({ [bot.id]: { steps: [step()], reply: "First post sent." } }));
    await send(url, "Send the original fixture message to the notes thread.");
    await expect.poll(() => roots().map(a => a.status), { timeout: 25_000 }).toEqual(["completed"]);
    expect(turns()).toHaveLength(1);
    expect(responses(turns()[0]!)).toHaveLength(1);
    expect(responses(turns()[0]!)[0]!.result?.isError).toBeFalsy();
    expect(responses(turns()[0]!)[0]!.result?.content[0]?.text).toContain("Nothing started");
    const before = await posts(url);
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ tool: { output: args.message } });
    const originalId = before[0]!.id;
    expect(originalId).toBeTruthy();
    await first.close(false);
    second = await launchVerificationServer({}, undefined, undefined, undefined, undefined, { scripted: true }, [], undefined, undefined, { dataDir, port });
    expect(second.info.dataDir).toBe(dataDir);
    expect(second.info.pid).not.toBe(first.info.pid);
    expect((await posts(second.info.url)).map(m => m.id)).toEqual([originalId]);
    writeFileSync(plan, JSON.stringify({ [bot.id]: { steps: [step(), step({ message: "Changed fixture result." }, true), step({ wake: true }, true)], reply: "Retry contract checked." } }));
    await send(second.info.url, "Retry the fixture delivery and check conflicting requests.");
    await expect.poll(() => roots().map(a => a.status), { timeout: 25_000 }).toEqual(["completed", "completed"]);
    expect(turns()).toHaveLength(2);
    const after = responses(turns()[1]!);
    expect(after).toHaveLength(3);
    expect(after[0]!.result?.isError).toBeFalsy();
    expect(after[0]!.result?.content[0]?.text).toContain("Already posted");
    for (const conflict of after.slice(1)) {
      expect(Boolean(conflict.error || conflict.result?.isError)).toBe(true);
      expect(JSON.stringify(conflict)).toMatch(/conflict/i);
    }
    expect(await posts(second.info.url)).toEqual(before);
    const db = new DatabaseSync(join(dataDir, "runtime.db"), { readOnly: true });
    try {
      const assignments = (db.prepare("SELECT json FROM assignments").all() as Array<{ json: string }>).map(row => JSON.parse(row.json) as Assignment);
      expect(assignments.filter(a => a.assignee.destination.threadId === target)).toHaveLength(0);
    } finally { db.close(); }
  } finally {
    await first.close(false);
    await second?.close();
    await removeTempDir(dataDir);
  }
}, 180_000);
