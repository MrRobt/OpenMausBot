import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import type { AppTriggerBroker, BrokerInventory } from "../../server/app-trigger-broker.ts";
import { AppTriggerManager } from "../../server/app-triggers.ts";
import { RoutineManager } from "../../server/routines.ts";

const eventId = "hard-crash-delivery";
const inventory: BrokerInventory = {
  triggers: [{ triggerId: "remote", slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", toolkit: "slack", connectedAccountId: "account", enabled: true, remote: { state: "enabled" }, dropped: {} }],
  unbound: [], limits: { plan: "desktop", eventsPerDay: 100 }, usage: { eventsToday: 0 },
};

async function worker(dir: string, phase: string) {
  const triggerFile = join(dir, "triggers.json");
  const marker = join(dir, "persisted.json");
  const routines = new RoutineManager({
    file: join(dir, "routines.json"), botState: () => "busy",
    createTask: () => ({ threadId: "fixture-thread" }), startTurn: async () => {},
  });
  const event = { id: eventId, seq: 1, kind: "message" as const, triggerId: "remote", receivedAt: Date.now(), event: { data: { text: "Synthetic crash fixture" } } };
  const cursors: number[] = [];
  const broker: AppTriggerBroker = {
    triggerTypes: async () => ({}),
    triggerType: async () => ({ slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", toolkit: "slack", name: "Message", description: "", config: {}, payload: {} }),
    create: async () => ({ triggerId: "remote" }), setEnabled: async () => {}, remove: async () => {},
    inventory: async () => inventory, testEvent: async () => {},
    poll: async ({ after }) => { cursors.push(after); return { events: after < 1 ? [event] : [], cursor: 1 }; },
  };
  const manager = new AppTriggerManager({
    file: triggerFile, broker, service: () => ({ available: true }),
    connectedApps: async () => ({ slack: { connected: true, accounts: [{ id: "account", status: "ACTIVE" }] } }), botState: () => "ready",
    runs: {
      enqueue: input => {
        const receipt = routines.enqueueWebhook(input);
        if (phase === "crash") {
          // Durable routine receipt exists, but AppTriggerManager has not recorded
          // the attempt or advanced its cursor. Parent kills this exact child.
          writeFileSync(marker + ".tmp", JSON.stringify({ pid: process.pid, triggerId: input.webhookId, runId: receipt.id }));
          renameSync(marker + ".tmp", marker);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
          throw new Error("parent did not terminate the crash fixture");
        }
        return receipt;
      },
      merge: (id, delivery, same, merge) => routines.mergeIntoQueuedRun(id, delivery, same, merge),
      receipt: (id, delivery) => routines.webhookRunReceipt(id, delivery),
      pending: id => routines.activeWebhookRunCount(id),
      cancelQueued: (id, reason) => routines.cancelQueuedWebhook(id, reason),
    },
  });
  try {
    if (phase === "crash") await manager.create({ botId: "bot", name: "Watch", prompt: "Summarize", app: "slack", event: "SLACK_CHANNEL_MESSAGE_RECEIVED" });
    const before = phase === "crash" ? undefined : JSON.parse(readFileSync(marker, "utf8"));
    await manager.pollOnce(undefined, 0);
    assert.ok(before, "crash child should never reach post-poll assertions");
    assert.notEqual(process.pid, before.pid);
    assert.equal(routines.listRuns().length, 1);
    assert.deepEqual(routines.webhookRunReceipt(before.triggerId, eventId), { id: before.runId });
    assert.deepEqual(cursors, phase === "replay" ? [0] : [1]);
    assert.equal(JSON.parse(readFileSync(triggerFile, "utf8")).cursor, 1);
    assert.deepEqual(manager.attempts().map(a => [a.eventId, a.outcome, a.runId]), [[eventId, "duplicate", before.runId]]);
    console.log(JSON.stringify({ phase, pid: process.pid, runId: before.runId, cursor: 1, runs: 1 }));
  } finally {
    routines.close();
  }
}

if (process.argv[2] === "--fixture-child") {
  await worker(process.argv[3]!, process.argv[4]!);
} else {
  test("hard-killed delivery process recovers a persisted receipt before cursor ACK", { timeout: 90_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-app-trigger-hard-crash-"));
    const children: ReturnType<typeof spawn>[] = [];
    const exits: Promise<unknown>[] = [];
    const launch = (phase: string) => {
      const child = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(import.meta.url), "--fixture-child", dir, phase], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 30_000, killSignal: "SIGKILL" });
      children.push(child);
      let output = "";
      child.stdout?.on("data", data => { output += String(data); });
      child.stderr?.on("data", data => { output += String(data); });
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code, signal) => resolve({ code, signal }));
      });
      exits.push(exited);
      return { child, exited, output: () => output };
    };
    try {
      const first = launch("crash");
      const marker = join(dir, "persisted.json");
      const deadline = Date.now() + 20_000;
      while (!existsSync(marker) && Date.now() < deadline) {
        assert.equal(first.child.exitCode, null, first.output());
        await delay(25);
      }
      assert.ok(existsSync(marker), first.output());
      const committed = JSON.parse(readFileSync(marker, "utf8"));
      assert.equal(committed.pid, first.child.pid);
      assert.equal(JSON.parse(readFileSync(join(dir, "triggers.json"), "utf8")).cursor, 0);
      assert.equal(first.child.kill("SIGKILL"), true);
      const killed = await first.exited;
      assert.ok(killed.signal === "SIGKILL" || (killed.code !== null && killed.code !== 0), JSON.stringify(killed));
      console.log(JSON.stringify({ phase: "hard-kill", pid: committed.pid, runId: committed.runId, cursor: 0, ...killed }));
      for (const phase of ["replay", "recheck"]) {
        const next = launch(phase);
        const result = await next.exited;
        assert.equal(result.code, 0, next.output());
        assert.notEqual(next.child.pid, first.child.pid);
        console.log(next.output().trim());
      }
    } finally {
      for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await Promise.allSettled(exits);
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
