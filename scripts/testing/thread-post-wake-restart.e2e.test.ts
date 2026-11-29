import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../control-omb.ts";
import { removeTempDir } from "../../server/testing/cleanup.ts";

type Assignment = { id: string; assignee: { destination: { threadId: string } }; status: string; executions: number };
type Turn = { botId: string; threadId: string; evidence: Array<{ step?: { tool?: string }; response?: { result?: { isError?: boolean; content: Array<{ text: string }> } } }> };

it("does not wake an already delivered thread a second time after a real service restart", async () => {
  const first = await launchVerificationServer({}, undefined, undefined, undefined, undefined, { scripted: true });
  let second: Awaited<ReturnType<typeof launchVerificationServer>> | undefined;
  const { dataDir, url } = first.info;
  const port = Number(new URL(url).port);
  const plan = join(dataDir, "room-plan.json");
  const evidence = plan + ".evidence.jsonl";
  try {
    expect(port).not.toBe(8799);
    const { bot } = await runControlOmb(["new-bot", "--name", "Wake restart fixture", "--url", url]) as { bot: { id: string; activeTaskId: string } };
    const created = await fetch(url + "/api/bots/" + bot.id + "/tasks", { method: "POST", headers: { origin: url, "content-type": "application/json" }, body: JSON.stringify({ title: "Owned wake target" }) });
    expect(created.status).toBe(201);
    const target = (await created.json() as { task: { threadId: string } }).task.threadId;
    expect(target).toBeTruthy();
    expect(target).not.toBe(bot.activeTaskId);
    const args = { thread_id: target, delivery_id: "restart-wake-fixture", message: "Process the wake fixture.", wake: true };
    const step = { tool: "post_to_thread", arguments: args };
    const send = (base: string, text: string) => runControlOmb(["send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", text, "--url", base]);
    const assignments = (thread: string) => {
      const db = new DatabaseSync(join(dataDir, "runtime.db"), { readOnly: true });
      try { return (db.prepare("SELECT json FROM assignments").all() as Array<{ json: string }>).map(row => JSON.parse(row.json) as Assignment).filter(a => a.assignee.destination.threadId === thread); }
      finally { db.close(); }
    };
    const turns = (): Turn[] => existsSync(evidence) ? readFileSync(evidence, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Turn).filter(t => t.botId === bot.id) : [];
    const sourceTurns = () => turns().filter(t => t.threadId === bot.activeTaskId);
    const targetTurns = () => turns().filter(t => t.threadId === target);
    const response = (turn: Turn) => turn.evidence.find(e => e.step?.tool === "post_to_thread")?.response?.result;
    writeFileSync(plan, JSON.stringify({ [bot.id]: { script: [
      { key: "first", match: ["Send initial wake fixture."], steps: [step], reply: "First sent." },
      { key: "retry", match: ["Retry wake fixture."], steps: [step], reply: "Retry checked." },
      { key: "target", match: [args.message], repeat: true, reply: "Wake fixture processed." },
    ] } }));
    await send(url, "Send initial wake fixture.");
    await expect.poll(() => assignments(bot.activeTaskId).map(a => a.status), { timeout: 25_000 }).toEqual(["completed"]);
    await expect.poll(() => assignments(target).map(a => a.status), { timeout: 25_000 }).toEqual(["completed"]);
    expect(sourceTurns()).toHaveLength(1);
    expect(response(sourceTurns()[0]!)?.isError).toBeFalsy();
    expect(response(sourceTurns()[0]!)?.content[0]?.text).toContain("Wake requested");
    expect(targetTurns()).toHaveLength(1);
    const before = assignments(target);
    expect(before[0]?.executions).toBe(1);
    await first.close(false);
    second = await launchVerificationServer({}, undefined, undefined, undefined, undefined, { scripted: true }, [], undefined, undefined, { dataDir, port });
    expect(second.info.pid).not.toBe(first.info.pid);
    expect(assignments(target)).toEqual(before);
    await send(second.info.url, "Retry wake fixture.");
    await expect.poll(() => assignments(bot.activeTaskId).map(a => a.status), { timeout: 25_000 }).toEqual(["completed", "completed"]);
    expect(sourceTurns()).toHaveLength(2);
    expect(response(sourceTurns()[1]!)?.isError).toBeFalsy();
    expect(response(sourceTurns()[1]!)?.content[0]?.text).toContain("Already posted");
    expect(assignments(target)).toEqual(before);
    expect(targetTurns()).toHaveLength(1);
  } finally {
    await first.close(false);
    await second?.close();
    await removeTempDir(dataDir);
  }
}, 180_000);
