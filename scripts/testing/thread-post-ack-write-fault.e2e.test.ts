import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../control-omb.ts";
import { removeTempDir } from "../../server/testing/cleanup.ts";

type Assignment = { id: string; assignee: { destination: { threadId: string } }; status: string; executions: number };
type Turn = { botId: string; threadId: string; evidence: Array<{ step?: { tool?: string }; response?: { result?: { isError?: boolean; content: Array<{ text: string }> } } }> };
type Message = { id: string; threadPost?: { deliveryId: string }; tool?: { output?: string } };

it("reconciles a durable no-wake post after ACK storage fails, holds an uncertain wake, and accepts unrelated work", async () => {
  const first = await launchVerificationServer({}, undefined, undefined, undefined, undefined, { scripted: true });
  let second: Awaited<ReturnType<typeof launchVerificationServer>> | undefined;
  const { url, dataDir } = first.info;
  const port = Number(new URL(url).port);
  const plan = join(dataDir, "room-plan.json");
  const evidence = plan + ".evidence.jsonl";
  try {
    expect(port).not.toBe(8799);
    const { bot } = await runControlOmb(["new-bot", "--name", "ACK fault fixture", "--url", url]) as { bot: { id: string; activeTaskId: string } };
    const newThread = async (title: string) => {
      const response = await fetch(url + "/api/bots/" + bot.id + "/tasks", { method: "POST", headers: { origin: url, "content-type": "application/json" }, body: JSON.stringify({ title }) });
      expect(response.status).toBe(201);
      const id = (await response.json() as { task: { threadId: string } }).task.threadId;
      expect(id).toBeTruthy();
      return id;
    };
    const notes = await newThread("Owned notes");
    const wakeTarget = await newThread("Owned wake target");
    const independent = await newThread("Independent notes");
    expect(new Set([bot.activeTaskId, notes, wakeTarget, independent]).size).toBe(4);
    const noWake = { thread_id: notes, delivery_id: "fault-notes", message: "Persist this original note.", wake: false };
    const wake = { thread_id: wakeTarget, delivery_id: "fault-wake", message: "Run the original wake fixture.", wake: true };
    const other = { thread_id: independent, delivery_id: "independent-post", message: "Independent fixture note.", wake: false };
    const key = (delivery: typeof noWake) => createHash("sha256").update(JSON.stringify([bot.id, delivery.delivery_id])).digest("hex");
    const step = (args: typeof noWake, expectError = false) => ({ tool: "post_to_thread", arguments: args, expectError });
    const send = (base: string, text: string) => runControlOmb(["send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", text, "--url", base]);
    const assignments = (thread: string) => {
      const db = new DatabaseSync(join(dataDir, "runtime.db"), { readOnly: true });
      try { return (db.prepare("SELECT json FROM assignments").all() as Array<{ json: string }>).map(row => JSON.parse(row.json) as Assignment).filter(a => a.assignee.destination.threadId === thread); }
      finally { db.close(); }
    };
    const receipts = (delivery: typeof noWake) => {
      const db = new DatabaseSync(join(dataDir, "messages.db"), { readOnly: true });
      try { return db.prepare("SELECT kind, result FROM command_receipts WHERE key = ? ORDER BY kind").all(key(delivery)) as Array<{ kind: string; result: string }>; }
      finally { db.close(); }
    };
    const posts = async (base: string, delivery: typeof noWake) => {
      const response = await fetch(base + "/api/threads/" + delivery.thread_id + "/messages?limit=100");
      expect(response.ok).toBe(true);
      return (await response.json() as { messages: Message[] }).messages.filter(m => m.threadPost?.deliveryId === delivery.delivery_id);
    };
    const turns = (): Turn[] => existsSync(evidence) ? readFileSync(evidence, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Turn).filter(t => t.botId === bot.id) : [];
    const sourceTurns = () => turns().filter(t => t.threadId === bot.activeTaskId);
    const targetTurns = () => turns().filter(t => t.threadId === wakeTarget);
    const results = (turn: Turn) => turn.evidence.filter(e => e.step?.tool === "post_to_thread").map(e => e.response?.result);
    // Only this fixture's owned messages database is modified. A real SQLite trigger fails ACK insertion, not delivery.
    const fault = new DatabaseSync(join(dataDir, "messages.db"));
    try {
      fault.exec("CREATE TRIGGER fixture_fail_thread_post_ack BEFORE INSERT ON command_receipts WHEN NEW.kind = 'thread-post.ack' BEGIN SELECT RAISE(ABORT, 'fixture ACK unavailable'); END");
    } finally { fault.close(); }
    writeFileSync(plan, JSON.stringify({ [bot.id]: { script: [
      { key: "initial", match: ["Initial ACK fault fixture."], steps: [step(noWake, true), step(wake, true)], reply: "Observed failed acknowledgements." },
      { key: "recover", match: ["Recover ACK fault fixture."], steps: [step(noWake), step(wake, true), step(other)], reply: "Checked recovery and independent delivery." },
      { key: "target", match: [wake.message], repeat: true, reply: "Original wake processed." },
    ] } }));
    await send(url, "Initial ACK fault fixture.");
    await expect.poll(() => assignments(bot.activeTaskId).map(a => a.status), { timeout: 30_000 }).toEqual(["completed"]);
    await expect.poll(() => assignments(wakeTarget).map(a => a.status), { timeout: 30_000 }).toEqual(["completed"]);
    expect(sourceTurns()).toHaveLength(1);
    const initial = results(sourceTurns()[0]!);
    expect(initial).toHaveLength(2);
    for (const r of initial) {
      expect(r?.isError).toBe(true);
      expect(r?.content[0]?.text).toMatch(/receipt could not be verified/i);
    }
    for (const delivery of [noWake, wake]) expect(receipts(delivery).map(r => r.kind)).toEqual(["thread-post.claim"]);
    const original = await posts(url, noWake);
    expect(original).toHaveLength(1);
    expect(original[0]?.tool?.output).toBe(noWake.message);
    expect(original[0]?.id).toBeTruthy();
    const beforeWake = assignments(wakeTarget);
    expect(beforeWake[0]?.executions).toBe(1);
    expect(targetTurns()).toHaveLength(1);
    await first.close(false);
    const repaired = new DatabaseSync(join(dataDir, "messages.db"));
    try { repaired.exec("DROP TRIGGER fixture_fail_thread_post_ack"); } finally { repaired.close(); }
    second = await launchVerificationServer({}, undefined, undefined, undefined, undefined, { scripted: true }, [], undefined, undefined, { dataDir, port });
    expect(second.info.pid).not.toBe(first.info.pid);
    expect(second.info.dataDir).toBe(dataDir);
    await send(second.info.url, "Recover ACK fault fixture.");
    await expect.poll(() => assignments(bot.activeTaskId).map(a => a.status), { timeout: 30_000 }).toEqual(["completed", "completed"]);
    expect(sourceTurns()).toHaveLength(2);
    const recovered = results(sourceTurns()[1]!);
    expect(recovered).toHaveLength(3);
    expect(recovered[0]?.isError).toBeFalsy();
    expect(recovered[0]?.content[0]?.text).toContain("Already posted");
    expect(recovered[1]?.isError).toBe(true);
    expect(recovered[1]?.content[0]?.text).toMatch(/unknown/i);
    expect(recovered[2]?.isError).toBeFalsy();
    expect(recovered[2]?.content[0]?.text).toContain("Nothing started");
    expect(await posts(second.info.url, noWake)).toEqual(original);
    const ack = receipts(noWake);
    expect(ack.map(r => r.kind)).toEqual(["thread-post.ack", "thread-post.claim"]);
    expect(JSON.parse(ack[0]!.result).requestId).toBe(original[0]!.id);
    expect(receipts(wake).map(r => r.kind)).toEqual(["thread-post.claim"]);
    expect(assignments(wakeTarget)).toEqual(beforeWake);
    expect(targetTurns()).toHaveLength(1);
    expect(assignments(notes)).toHaveLength(0);
    expect(await posts(second.info.url, other)).toHaveLength(1);
    expect(receipts(other).map(r => r.kind)).toEqual(["thread-post.ack", "thread-post.claim"]);
    expect(assignments(independent)).toHaveLength(0);
  } finally {
    await first.close(false);
    await second?.close();
    await removeTempDir(dataDir);
  }
}, 180_000);
