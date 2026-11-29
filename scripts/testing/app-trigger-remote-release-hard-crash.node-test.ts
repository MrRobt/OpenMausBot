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

const eventId = "delete-crash-delivery";
const inventory: BrokerInventory = {
  triggers: [{ triggerId: "remote", slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", toolkit: "slack", connectedAccountId: "account", enabled: true, remote: { state: "enabled" }, dropped: {} }],
  unbound: [], limits: { plan: "desktop", eventsPerDay: 100 }, usage: { eventsToday: 0 },
};

async function worker(dir: string, phase: string) {
  const triggerFile = join(dir, "triggers.json");
  const marker = join(dir, "cancelled.json");
  const routines = new RoutineManager({
    file: join(dir, "routines.json"), botState: () => "busy",
    createTask: () => ({ threadId: "fixture-thread" }), startTurn: async () => {},
  });
  const event = { id: eventId, seq: 1, kind: "message" as const, triggerId: "remote", receivedAt: Date.now(), event: { data: { text: "Synthetic delete fixture" } } };
  let releases = 0;
  const remoteState = join(dir, "broker-resource.json");
  const remoteExists = () => existsSync(remoteState);
  const broker: AppTriggerBroker = {
    triggerTypes: async () => ({}),
    triggerType: async () => ({ slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", toolkit: "slack", name: "Message", description: "", config: {}, payload: {} }),
    create: async () => {
      writeFileSync(remoteState, "{}");
      return { triggerId: "remote" };
    },
    setEnabled: async () => {},
    remove: async () => {
      releases++;
      if (phase.startsWith("crash-")) {
        const persisted = JSON.parse(readFileSync(triggerFile, "utf8"));
        assert.equal(persisted.releasePending, true);
        assert.equal(persisted.triggers.length, 0);
        const id = persisted.deleted[0].trigger.id;
        const receipt = routines.webhookRunReceipt(id, eventId);
        assert.ok(receipt);
        if (phase === "crash-after") rmSync(remoteState);
        writeFileSync(marker + ".tmp", JSON.stringify({ pid: process.pid, triggerId: id, runId: receipt.id, remoteExists: remoteExists() }));
        renameSync(marker + ".tmp", marker);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
        throw new Error("parent did not terminate the crash fixture");
      }
      assert.equal(remoteExists(), true, "must reconcile inventory before retrying removal");
      rmSync(remoteState);
    },
    inventory: async () => remoteExists() ? inventory : { ...inventory, triggers: [] }, testEvent: async () => {},
    poll: async () => ({ events: [], cursor: 1 }),
  };
  let idle!: () => void;
  const idleReached = new Promise<void>(resolve => { idle = resolve; });
  const manager = new AppTriggerManager({
    file: triggerFile, broker, service: () => ({ available: true }),
    sleep: async (_ms, signal) => {
      idle();
      await new Promise<void>(resolve => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
    connectedApps: async () => ({ slack: { connected: true, accounts: [{ id: "account", status: "ACTIVE" }] } }), botState: () => "ready",
    runs: {
      enqueue: input => routines.enqueueWebhook(input),
      merge: (id, delivery, same, merge) => routines.mergeIntoQueuedRun(id, delivery, same, merge),
      receipt: (id, delivery) => routines.webhookRunReceipt(id, delivery),
      pending: id => routines.activeWebhookRunCount(id),
      cancelQueued: (id, reason) => routines.cancelQueuedWebhook(id, reason),
    },
  });
  try {
    if (phase.startsWith("crash-")) {
      const trigger = await manager.create({ botId: "bot", name: "Watch", prompt: "Summarize", app: "slack", event: "SLACK_CHANNEL_MESSAGE_RECEIVED" });
      manager.receive([event], 1);
      await manager.remove(trigger.id);
      assert.fail("crash child unexpectedly returned");
    }
    const before = JSON.parse(readFileSync(marker, "utf8"));
    assert.notEqual(process.pid, before.pid);
    assert.equal(routines.listRuns().length, 1);
    assert.equal(routines.listRuns()[0]?.status, "cancelled");
    assert.deepEqual(routines.webhookRunReceipt(before.triggerId, eventId), { id: before.runId });
    assert.equal(manager.get(before.triggerId), null);
    manager.start();
    try {
      await idleReached;
      assert.equal(remoteExists(), false);
      assert.equal(releases, phase === "retry" && before.remoteExists ? 1 : 0);
      assert.equal(JSON.parse(readFileSync(triggerFile, "utf8")).releasePending, false);
    } finally {
      await manager.stop();
    }
    assert.equal(manager.get(before.triggerId), null);
    assert.equal(routines.listRuns().length, 1);
    assert.equal(routines.listRuns()[0]?.status, "cancelled");
    console.log(JSON.stringify({ phase, pid: process.pid, runId: before.runId, status: "cancelled", releases }));
  } finally {
    routines.close();
  }
}

if (process.argv[2] === "--fixture-child") {
  await worker(process.argv[3]!, process.argv[4]!);
} else {
  for (const crashPhase of ["crash-before", "crash-after"]) test("hard-killed remote release reconciles durable inventory: " + crashPhase, { timeout: 90_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-delete-hard-crash-"));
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
      const first = launch(crashPhase);
      const marker = join(dir, "cancelled.json");
      const deadline = Date.now() + 20_000;
      while (!existsSync(marker) && Date.now() < deadline) {
        assert.equal(first.child.exitCode, null, first.output());
        await delay(25);
      }
      assert.ok(existsSync(marker), first.output());
      const committed = JSON.parse(readFileSync(marker, "utf8"));
      assert.equal(committed.remoteExists, crashPhase === "crash-before");
      assert.equal(committed.pid, first.child.pid);
      assert.equal(first.child.kill("SIGKILL"), true);
      const killed = await first.exited;
      assert.ok(killed.signal === "SIGKILL" || (killed.code !== null && killed.code !== 0), JSON.stringify(killed));
      console.log(JSON.stringify({ phase: "hard-kill", pid: committed.pid, runId: committed.runId, ...killed }));
      for (const phase of ["retry", "recheck"]) {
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
