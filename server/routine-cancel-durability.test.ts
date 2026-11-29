import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { RoutineManager } from "./routines.ts";
import { AppTriggerManager } from "./app-triggers.ts";
import type { AppTriggerBroker } from "./app-trigger-broker.ts";

it("recovers a delete interrupted after queued cancellations are durable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-trigger-second-write-"));
  const file = join(dir, "routines.json"), triggerFile = join(dir, "triggers.json");
  const backup = join(dir, "original-trigger.json");
  const makeRoutines = () => new RoutineManager({
    file, botState: () => "busy", createTask: () => ({ threadId: "fixture-thread" }), startTurn: async () => {},
  });
  let routines = makeRoutines(), removed = 0, failSecondWrite = true;
  const broker: AppTriggerBroker = {
    triggerTypes: async () => ({}),
    triggerType: async () => ({ slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", toolkit: "slack", name: "Message", description: "", config: {}, payload: {} }),
    create: async () => ({ triggerId: "remote" }), setEnabled: async () => {}, remove: async () => { removed++; },
    inventory: async () => ({ triggers: [], unbound: [], limits: { plan: "desktop", eventsPerDay: 100 }, usage: { eventsToday: 0 } }),
    testEvent: async () => {}, poll: async () => ({ events: [], cursor: 0 }),
  };
  const makeTriggers = () => new AppTriggerManager({
    file: triggerFile, broker, service: () => ({ available: true }),
    connectedApps: async () => ({ slack: { connected: true, accounts: [{ id: "account", status: "ACTIVE" }] } }),
    botState: () => "ready",
    runs: {
      enqueue: input => routines.enqueueWebhook(input),
      merge: (id, delivery, same, merge) => routines.mergeIntoQueuedRun(id, delivery, same, merge),
      receipt: (id, delivery) => routines.webhookRunReceipt(id, delivery),
      pending: id => routines.activeWebhookRunCount(id),
      cancelQueued: (id, message) => {
        routines.cancelQueuedWebhook(id, message);
        if (failSecondWrite) { renameSync(triggerFile, backup); mkdirSync(triggerFile); }
      },
    },
  });
  let triggers = makeTriggers();
  try {
    const trigger = await triggers.create({ botId: "fixture-bot", name: "Watch", prompt: "Summarize", app: "slack", event: "SLACK_CHANNEL_MESSAGE_RECEIVED" });
    triggers.receive([{ id: "delivery", seq: 1, kind: "message", triggerId: "remote", receivedAt: Date.now(), event: { data: { text: "Fixture" } } }], 1);
    const run = routines.listRuns()[0]!;
    const before = readFileSync(triggerFile);
    await expect(triggers.remove(trigger.id)).rejects.toThrow();
    expect(triggers.get(trigger.id)).not.toBeNull();
    expect(routines.listRuns()[0]?.status).toBe("cancelled");
    expect(removed).toBe(0);
    rmdirSync(triggerFile);
    renameSync(backup, triggerFile);
    expect(readFileSync(triggerFile)).toEqual(before);
    routines.close();
    routines = makeRoutines();
    triggers = makeTriggers();
    failSecondWrite = false;
    expect(routines.webhookRunReceipt(trigger.id, "delivery")?.id).toBe(run.id);
    expect(routines.listRuns()[0]?.status).toBe("cancelled");
    const results = await Promise.all([triggers.remove(trigger.id), triggers.remove(trigger.id)]);
    expect(results).toEqual([true, false]);
    expect(makeTriggers().get(trigger.id)).toBeNull();
    expect(removed).toBe(1);
    expect(routines.webhookRunReceipt(trigger.id, "delivery")?.id).toBe(run.id);
  } finally {
    routines.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps an automation retryable when cancelling its queued events fails to persist", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-trigger-cancel-durable-"));
  const file = join(dir, "routines.json"), triggerFile = join(dir, "triggers.json");
  const backup = join(dir, "original.json");
  const routines = new RoutineManager({
    file, botState: () => "busy", createTask: () => ({ threadId: "fixture-thread" }), startTurn: async () => {},
  });
  let removed = 0;
  const broker: AppTriggerBroker = {
    triggerTypes: async () => ({}),
    triggerType: async () => ({ slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", toolkit: "slack", name: "Message", description: "", config: {}, payload: {} }),
    create: async () => ({ triggerId: "remote" }), setEnabled: async () => {}, remove: async () => { removed++; },
    inventory: async () => ({ triggers: [], unbound: [], limits: { plan: "desktop", eventsPerDay: 100 }, usage: { eventsToday: 0 } }),
    testEvent: async () => {}, poll: async () => ({ events: [], cursor: 0 }),
  };
  const makeTriggers = () => new AppTriggerManager({
    file: triggerFile, broker, service: () => ({ available: true }),
    connectedApps: async () => ({ slack: { connected: true, accounts: [{ id: "account", status: "ACTIVE" }] } }),
    botState: () => "ready",
    runs: {
      enqueue: input => routines.enqueueWebhook(input),
      merge: (id, delivery, same, merge) => routines.mergeIntoQueuedRun(id, delivery, same, merge),
      receipt: (id, delivery) => routines.webhookRunReceipt(id, delivery),
      pending: id => routines.activeWebhookRunCount(id),
      cancelQueued: (id, message) => routines.cancelQueuedWebhook(id, message),
    },
  });
  const triggers = makeTriggers();
  try {
    const trigger = await triggers.create({ botId: "fixture-bot", name: "Watch", prompt: "Summarize", app: "slack", event: "SLACK_CHANNEL_MESSAGE_RECEIVED" });
    triggers.receive([{ id: "delivery", seq: 1, kind: "message", triggerId: "remote", receivedAt: Date.now(), event: { data: { text: "Fixture" } } }], 1);
    const run = routines.listRuns()[0]!;
    const before = readFileSync(triggerFile);
    renameSync(file, backup);
    mkdirSync(file);
    await expect(triggers.remove(trigger.id)).rejects.toThrow();
    expect(triggers.get(trigger.id)).not.toBeNull();
    expect(routines.listRuns()[0]?.status).toBe("queued");
    expect(readFileSync(triggerFile)).toEqual(before);
    expect(removed).toBe(0);
    rmdirSync(file);
    renameSync(backup, file);
    await expect(triggers.remove(trigger.id)).resolves.toBe(true);
    expect(makeTriggers().get(trigger.id)).toBeNull();
    expect(routines.listRuns().find(candidate => candidate.id === run.id)?.status).toBe("cancelled");
    expect(removed).toBe(1);
  } finally {
    routines.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("does not acknowledge or lose a queued cancellation when persistence fails", () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-cancel-durable-"));
  const file = join(dir, "routines.json");
  const backup = join(dir, "original.json");
  const makeManager = () => new RoutineManager({
    file, botState: () => "busy", createTask: () => ({ threadId: "fixture-thread" }), startTurn: async () => {},
  });
  let manager = makeManager();
  try {
    const first = manager.enqueueWebhook({ webhookId: "fixture-hook", webhookName: "Watch", prompt: "Summarize", botId: "fixture-bot", runOn: "maus", deliveryId: "event-1", receivedAt: Date.now(), eventSource: "app" });
    const second = manager.enqueueWebhook({ webhookId: "fixture-hook", webhookName: "Watch", prompt: "Summarize", botId: "fixture-bot", runOn: "maus", deliveryId: "event-2", receivedAt: Date.now(), eventSource: "app" });
    const other = manager.enqueueWebhook({ webhookId: "other-hook", webhookName: "Other", prompt: "Summarize", botId: "fixture-bot", runOn: "maus", deliveryId: "event-3", receivedAt: Date.now(), eventSource: "app" });
    const before = manager.listRuns();
    const diskBefore = readFileSync(file);
    renameSync(file, backup);
    mkdirSync(file);
    expect(() => manager.cancelQueuedWebhook("fixture-hook", "deleted")).toThrow();
    expect(manager.listRuns()).toEqual(before);
    rmdirSync(file);
    renameSync(backup, file);
    expect(readFileSync(file)).toEqual(diskBefore);
    manager.cancelQueuedWebhook("fixture-hook", "deleted");
    expect(manager.listRuns().find(run => run.id === first.id)?.status).toBe("cancelled");
    expect(manager.listRuns().find(run => run.id === second.id)?.status).toBe("cancelled");
    expect(manager.listRuns().find(run => run.id === other.id)?.status).toBe("queued");
    manager.close();
    manager = makeManager();
    expect(manager.listRuns().find(run => run.id === first.id)?.status).toBe("cancelled");
    expect(manager.listRuns().find(run => run.id === second.id)?.status).toBe("cancelled");
    expect(manager.webhookRunReceipt("fixture-hook", "event-1")?.id).toBe(first.id);
    expect(manager.webhookRunReceipt("fixture-hook", "event-2")?.id).toBe(second.id);
  } finally {
    manager.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
