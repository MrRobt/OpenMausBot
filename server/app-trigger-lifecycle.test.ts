import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { BrokerError, brokerClient, type AppTriggerBroker, type BrokerInventory, type BrokerEvent } from "./app-trigger-broker.ts";
import { AppTriggerManager, type AppTriggerManagerOptions } from "./app-triggers.ts";
import { RoutineManager } from "./routines.ts";

// tsconfig.server.json targets ES2023: Promise.withResolvers is ES2024.
function withResolvers<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void, reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const folders: string[] = [];
afterEach(() => { for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const inventory: BrokerInventory = {
  triggers: [{ triggerId: "remote", slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", toolkit: "slack", connectedAccountId: "account", enabled: true, remote: { state: "enabled" }, dropped: {} }],
  unbound: [], limits: { plan: "desktop", eventsPerDay: 100 }, usage: { eventsToday: 0 },
};

async function harness(overrides: Partial<AppTriggerBroker>, options: Pick<AppTriggerManagerOptions, "log" | "sleep"> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omb-trigger-lifecycle-"));
  folders.push(dir);
  const enqueue = vi.fn(() => ({ id: "run" }));
  const broker: AppTriggerBroker = {
    triggerTypes: async () => ({}),
    triggerType: async () => ({ slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", toolkit: "slack", name: "Message", description: "", config: {}, payload: {} }),
    create: async () => ({ triggerId: "remote" }), setEnabled: async () => {}, remove: async () => {},
    inventory: async () => inventory, poll: async () => ({ events: [], cursor: 0 }), testEvent: async () => {}, ...overrides,
  };
  const reopen = () => new AppTriggerManager({
    ...options, file: join(dir, "triggers.json"), broker, service: () => ({ available: true }),
    connectedApps: async () => ({ slack: { connected: true, accounts: [{ id: "account", status: "ACTIVE" }] } }), botState: () => "ready",
    runs: { enqueue, merge: () => null, receipt: () => null, pending: () => 0, cancelQueued: () => {} },
  });
  const manager = reopen();
  await manager.create({ botId: "bot", name: "Watch", prompt: "Summarize", app: "slack", event: "SLACK_CHANNEL_MESSAGE_RECEIVED" });
  return { manager, enqueue, file: join(dir, "triggers.json"), reopen };
}

it.each([false, true])("reconciles the last deleted automation after a failed remote release and restart (legacy=%s)", async (legacy) => {
  const sleeping = withResolvers<void>();
  let failing = true, exists = true;
  const remove = vi.fn(async () => {
    if (failing) throw new Error("fixture service unavailable");
    exists = false;
  });
  const { manager, reopen, file } = await harness({
    remove,
    inventory: async () => exists ? inventory : { ...inventory, triggers: [] },
  }, { sleep: async (_ms, signal) => {
    sleeping.resolve();
    await new Promise<void>(resolve => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", () => resolve(), { once: true });
    });
  } });
  const id = manager.list()[0]!.id;
  await expect(manager.remove(id)).resolves.toBe(true);
  expect(manager.list()).toHaveLength(0);
  expect(remove).toHaveBeenCalledTimes(1);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  expect(saved.releasePending).toBe(true);
  if (legacy) {
    delete saved.releasePending;
    writeFileSync(file, JSON.stringify(saved));
  }
  failing = false;
  const restarted = reopen();
  restarted.start();
  try {
    await sleeping.promise;
    expect(remove).toHaveBeenCalledTimes(2);
    expect(exists).toBe(false);
    expect(restarted.list()).toHaveLength(0);
    expect(JSON.parse(readFileSync(file, "utf8")).releasePending).toBe(false);
  } finally {
    await restarted.stop();
  }
});

it("persists the restored automation before recreating its remote binding", async () => {
  let file: string | undefined, observed: unknown, creates = 0;
  const fixture = await harness({ create: async () => {
    creates++;
    if (file) observed = JSON.parse(readFileSync(file, "utf8"));
    return { triggerId: "remote" };
  } });
  file = fixture.file;
  const id = fixture.manager.list()[0]!.id;
  await expect(fixture.manager.remove(id)).resolves.toBe(true);
  const restored = await fixture.manager.restore(id);
  expect(creates).toBe(2);
  expect(observed).toMatchObject({ triggers: [{ id, remote: { state: "pending" } }], deleted: [] });
  expect(restored).toMatchObject({ id });
  expect(fixture.reopen().get(id)).toMatchObject({ id });
  expect(JSON.parse(readFileSync(file, "utf8")).triggers[0].remote.state).toBe("active");
});

it("keeps a restored automation pending when recording the remote binding fails", async () => {
  let file: string | undefined, fail = false, creates = 0;
  const fixture = await harness({ create: async () => {
    creates++;
    if (file && fail) {
      renameSync(file, file + ".backup");
      mkdirSync(file);
    }
    return { triggerId: "remote" };
  } });
  file = fixture.file;
  const id = fixture.manager.list()[0]!.id;
  await expect(fixture.manager.remove(id)).resolves.toBe(true);
  fail = true;
  await expect(fixture.manager.restore(id)).rejects.toThrow();
  expect(creates).toBe(2);
  expect(fixture.manager.get(id)).not.toBeNull();
  rmdirSync(file);
  renameSync(file + ".backup", file);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  expect(saved.triggers).toMatchObject([{ id, remote: { state: "pending" } }]);
  expect(saved.deleted).toEqual([]);
  fail = false;
  const restarted = fixture.reopen();
  expect(restarted.get(id)).not.toBeNull();
  await restarted.reconcile();
  expect(creates).toBe(3);
  expect(JSON.parse(readFileSync(file, "utf8")).triggers[0].remote.state).toBe("active");
  expect(fixture.reopen().get(id)).not.toBeNull();
});

it.each([false, true])("does not acknowledge events against a half-restored binding (aborted=%s)", async (aborted) => {
  const entered = withResolvers<void>(), binding = withResolvers<{ triggerId: string }>();
  let creates = 0;
  const event = { id: "during-restore", seq: 1, kind: "message" as const, triggerId: "restored-remote", receivedAt: Date.now(), event: { data: { text: "Fixture" } } };
  const seenCursors: number[] = [];
  const { manager, enqueue, file } = await harness({
    create: async () => {
      if (++creates === 1) return { triggerId: "remote" };
      entered.resolve();
      return binding.promise;
    },
    poll: async ({ after }) => {
      seenCursors.push(after);
      return { events: after === 0 ? [event] : [], cursor: 1 };
    },
  });
  const id = manager.list()[0]!.id;
  await manager.remove(id);
  const restoring = manager.restore(id);
  await entered.promise;
  const controller = new AbortController();
  const polled = manager.pollOnce(controller.signal, 0);
  try {
    // Give the completed network response a chance to enter the local queue.
    await Promise.resolve();
    expect(JSON.parse(readFileSync(file, "utf8")).cursor).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
    if (aborted) controller.abort();
  } finally {
    binding.resolve({ triggerId: "restored-remote" });
    await restoring;
    await polled;
  }
  expect(await polled).toBe(aborted ? 0 : 1);
  if (aborted) {
    expect(JSON.parse(readFileSync(file, "utf8")).cursor).toBe(0);
    expect(await manager.pollOnce(undefined, 0)).toBe(1);
    expect(seenCursors).toEqual([0, 0]);
  }
  expect(enqueue).toHaveBeenCalledOnce();
  expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ webhookId: id, deliveryId: event.id }));
  expect(JSON.parse(readFileSync(file, "utf8")).cursor).toBe(1);
});

it("retires an old loop when restarted during reconciliation and keeps the replacement joinable", async () => {
  const first = withResolvers<BrokerInventory>(), second = withResolvers<BrokerInventory>();
  const entered = withResolvers<void>(), unexpectedPoll = withResolvers<void>();
  let inventories = 0;
  const { manager } = await harness({
    inventory: () => { inventories++; entered.resolve(); return inventories === 1 ? first.promise : second.promise; },
    poll: async ({ signal }) => {
      signal?.throwIfAborted();
      unexpectedPoll.resolve();
      return new Promise((resolve) => signal!.addEventListener("abort", () => resolve({ events: [], cursor: 0 }), { once: true }));
    },
  });
  manager.start();
  await entered.promise;
  const firstStop = manager.stop();
  manager.start();
  try {
    first.resolve(inventory);
    expect(await Promise.race([firstStop.then(() => "stopped"), unexpectedPoll.promise.then(() => "polled")])).toBe("stopped");
    let joined = false;
    const secondStop = manager.stop().then(() => { joined = true; });
    await Promise.resolve();
    await Promise.resolve();
    expect(joined).toBe(false);
    second.resolve(inventory);
    await secondStop;
    expect(inventories).toBe(2);
  } finally {
    first.resolve(inventory);
    second.resolve(inventory);
    await manager.stop();
    await firstStop;
  }
});

it("does not silently acknowledge malformed rows or an inconsistent broker cursor", async () => {
  const good = { id: "valid-event", seq: 3, kind: "message" as const, triggerId: "remote", receivedAt: Date.now(), event: { data: { text: "Fixture" } } };
  const malformed = { ...good, id: "bad-event", seq: 4, kind: "unknown" };
  let body: unknown = { events: [good, malformed], cursor: 4 };
  const fetchFixture = vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }));
  const client = brokerClient(() => ({ url: "https://broker.example", token: "fixture" }), fetchFixture);
  const { manager, enqueue, file } = await harness({ poll: client.poll });
  await expect(manager.pollOnce(undefined, 0)).rejects.toThrow(/invalid.*batch|invalid.*event/i);
  expect(enqueue).not.toHaveBeenCalled();
  expect(JSON.parse(readFileSync(file, "utf8")).cursor).toBe(0);
  body = { events: [good], cursor: 9 };
  await expect(manager.pollOnce(undefined, 0)).rejects.toThrow(/cursor/i);
  body = { events: [{ ...good, seq: 5 }, good], cursor: 3 };
  await expect(manager.pollOnce(undefined, 0)).rejects.toThrow(/sequence|order/i);
  expect(enqueue).not.toHaveBeenCalled();
  expect(JSON.parse(readFileSync(file, "utf8")).cursor).toBe(0);
  body = { events: [good], cursor: 3 };
  await expect(manager.pollOnce(undefined, 0)).resolves.toBe(1);
  expect(enqueue).toHaveBeenCalledTimes(1);
  expect(JSON.parse(readFileSync(file, "utf8")).cursor).toBe(3);
});

it("records a permanent invalid timestamp and continues with the following event", async () => {
  const events: BrokerEvent[] = [
    { id: "invalid-time", seq: 1, kind: "message", triggerId: "remote", receivedAt: 9e15, event: { data: { text: "Invalid timestamp fixture" } } },
    { id: "valid-time", seq: 2, kind: "message", triggerId: "remote", receivedAt: Date.now(), event: { data: { text: "Valid fixture" } } },
  ];
  const { manager, enqueue, file, reopen } = await harness({
    poll: async ({ after }) => ({ events: events.filter(event => event.seq > after), cursor: 2 }),
  });
  await expect(manager.pollOnce(undefined, 0)).resolves.toBe(2);
  expect(enqueue).toHaveBeenCalledOnce();
  expect(manager.attempts()).toMatchObject([
    { eventId: "invalid-time", outcome: "rejected", reason: expect.stringMatching(/timestamp/i) },
    { eventId: "valid-time", outcome: "started" },
  ]);
  expect(JSON.parse(readFileSync(file, "utf8")).cursor).toBe(2);
  const restarted = reopen();
  expect(restarted.attempts()).toMatchObject(manager.attempts());
  await expect(restarted.pollOnce(undefined, 0)).resolves.toBe(0);
  expect(enqueue).toHaveBeenCalledOnce();
});

it("does not fall back to a second local run when the broker accepted a test event but lost its response", async () => {
  const events: BrokerEvent[] = [];
  const { manager, enqueue } = await harness({
    testEvent: async () => {
      events.push({ seq: 1, id: "accepted-test", kind: "test", triggerId: "remote", receivedAt: Date.now(), event: { data: { omb_test: true } } });
      throw new BrokerError("connection lost after acceptance", 0);
    },
    poll: async () => ({ events, cursor: 1 }),
  });
  await expect(manager.runNow(manager.list()[0]!.id)).rejects.toThrow(/confirm|unknown|may have/i);
  expect(enqueue).not.toHaveBeenCalled();
  await expect(manager.pollOnce(undefined, 0)).resolves.toBe(1);
  expect(enqueue).toHaveBeenCalledTimes(1);
});

it("refuses an update whose automation was deleted during its remote type lookup", async () => {
  const type = { slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", toolkit: "slack", name: "Message", description: "", config: {}, payload: {} };
  const waiting = withResolvers<typeof type>();
  const entered = withResolvers<void>();
  let lookups = 0;
  const create = vi.fn(async () => ({ triggerId: "remote" }));
  const enable = vi.fn(async () => {});
  const { manager, reopen } = await harness({
    create, setEnabled: enable,
    triggerType: async () => {
      if (++lookups === 1) return type;
      entered.resolve();
      return waiting.promise;
    },
  });
  const id = manager.list()[0]!.id;
  const updating = manager.update(id, { name: "Stale update", config: {} }).then(
    value => ({ value, error: null }), error => ({ value: null, error }),
  );
  await entered.promise;
  try {
    expect(await manager.remove(id)).toBe(true);
    const before = [create.mock.calls.length, enable.mock.calls.length];
    waiting.resolve(type);
    expect((await updating).error).toMatchObject({ status: 409 });
    expect([create.mock.calls.length, enable.mock.calls.length]).toEqual(before);
    expect(manager.get(id)).toBeNull();
    expect(reopen().get(id)).toBeNull();
  } finally {
    waiting.resolve(type);
    await updating;
  }
});

it("preserves fields changed by a concurrent update during a type lookup", async () => {
  const type = { slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", toolkit: "slack", name: "Message", description: "", config: {}, payload: {} };
  const waiting = withResolvers<typeof type>();
  const entered = withResolvers<void>();
  let lookups = 0;
  const { manager, reopen } = await harness({
    triggerType: async () => {
      if (++lookups === 1) return type;
      entered.resolve();
      return waiting.promise;
    },
  });
  const id = manager.list()[0]!.id;
  const updating = manager.update(id, { config: {}, prompt: "New instructions" });
  await entered.promise;
  try {
    await manager.update(id, { name: "Renamed concurrently" });
    waiting.resolve(type);
    expect(await updating).toMatchObject({ name: "Renamed concurrently", prompt: "New instructions" });
    expect(reopen().get(id)).toMatchObject({ name: "Renamed concurrently", prompt: "New instructions" });
  } finally {
    waiting.resolve(type);
    await updating;
  }
});

it("preserves a concurrently updated filter when a delayed config change commits", async () => {
  const type = { slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", toolkit: "slack", name: "Message", description: "", config: { properties: { channel: {} } }, payload: {} };
  const waiting = withResolvers<typeof type>();
  const entered = withResolvers<void>();
  let lookups = 0;
  const { manager, reopen } = await harness({
    triggerType: async () => {
      if (++lookups !== 2) return type;
      entered.resolve();
      return waiting.promise;
    },
  });
  const id = manager.list()[0]!.id;
  const updating = manager.update(id, { config: { channel: "new-channel" } });
  await entered.promise;
  try {
    await manager.update(id, { filter: { text: "urgent" } });
    waiting.resolve(type);
    expect(await updating).toMatchObject({ filter: { text: "urgent" }, config: { channel: "new-channel" } });
    expect(reopen().get(id)).toMatchObject({ filter: { text: "urgent" }, config: { channel: "new-channel" } });
  } finally {
    waiting.resolve(type);
    await updating;
  }
});

it("uses the latest config when a delayed filter change commits", async () => {
  const type = { slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", toolkit: "slack", name: "Message", description: "", config: { properties: { channel: {} } }, payload: {} };
  const waiting = withResolvers<typeof type>();
  const entered = withResolvers<void>();
  let lookups = 0;
  const { manager, reopen } = await harness({
    triggerType: async () => {
      if (++lookups !== 2) return type;
      entered.resolve();
      return waiting.promise;
    },
  });
  const id = manager.list()[0]!.id;
  const updating = manager.update(id, { filter: { text: "urgent" } });
  await entered.promise;
  try {
    await manager.update(id, { config: { channel: "latest-channel" } });
    waiting.resolve(type);
    expect(await updating).toMatchObject({ filter: { text: "urgent" }, config: { channel: "latest-channel" } });
    expect(reopen().get(id)).toMatchObject({ filter: { text: "urgent" }, config: { channel: "latest-channel" } });
  } finally {
    waiting.resolve(type);
    await updating;
  }
});

it("rejects a stale concurrent poll response instead of rewinding the persisted cursor", async () => {
  const first = withResolvers<Awaited<ReturnType<AppTriggerBroker["poll"]>>>();
  const second = withResolvers<Awaited<ReturnType<AppTriggerBroker["poll"]>>>();
  let calls = 0;
  const { manager, enqueue, file } = await harness({ poll: () => ++calls === 1 ? first.promise : second.promise });
  const pending = manager.pollOnce(undefined, 0);
  const newer = manager.pollOnce(undefined, 0);
  const event = { id: "newer", seq: 5, kind: "message" as const, triggerId: "remote", receivedAt: Date.now(), event: { data: { text: "Fixture" } } };
  second.resolve({ events: [event], cursor: 5 });
  await expect(newer).resolves.toBe(1);
  first.resolve({ events: [{ ...event, id: "older", seq: 3 }], cursor: 3 });
  await expect(pending).rejects.toThrow(/stale event batch cursor/i);
  expect(enqueue).toHaveBeenCalledTimes(1);
  expect(JSON.parse(readFileSync(file, "utf8")).cursor).toBe(5);
});

it("leaves an aborted poll's late events unacknowledged and unstarted", async () => {
  const received = withResolvers<Awaited<ReturnType<AppTriggerBroker["poll"]>>>();
  const seenCursors: number[] = [];
  const { manager, enqueue } = await harness({ poll: ({ after }) => { seenCursors.push(after); return received.promise; } });
  const controller = new AbortController();
  const polled = manager.pollOnce(controller.signal);
  controller.abort();
  received.resolve({ events: [{ id: "event", seq: 1, kind: "message", triggerId: "remote", receivedAt: Date.now(), event: { data: { text: "New message" } } }], cursor: 1 });
  expect(await polled).toBe(0);
  expect(enqueue).not.toHaveBeenCalled();
  expect(manager.attempts()).toEqual([]);
  await manager.pollOnce();
  expect(seenCursors).toEqual([0, 0]);
  expect(enqueue).toHaveBeenCalledOnce();
});

it("keeps a failed delivery pending beyond the retry threshold and resumes after recovery", async () => {
  const events = [1, 2].map(seq => ({
    id: "event-" + seq, seq, kind: "message" as const, triggerId: "remote",
    receivedAt: Date.now(), event: { data: { text: "Message " + seq } },
  }));
  const seenCursors: number[] = [];
  const { manager, enqueue } = await harness({
    poll: async ({ after }) => {
      seenCursors.push(after);
      return { events: events.filter(event => event.seq > after), cursor: 2 };
    },
  });
  enqueue.mockImplementationOnce(() => ({ id: "first-run" }));
  enqueue.mockImplementation(() => { throw new Error("storage unavailable"); });
  for (let retry = 0; retry < 6; retry++) {
    await expect(manager.pollOnce(undefined, 0)).rejects.toThrow("storage unavailable");
  }
  expect(seenCursors).toEqual([0, 1, 1, 1, 1, 1]);
  expect(manager.attempts().filter(attempt => attempt.eventId === "event-2")).toEqual([]);
  enqueue.mockImplementation(() => ({ id: "second-run" }));
  await manager.pollOnce(undefined, 0);
  await manager.pollOnce(undefined, 0);
  expect(seenCursors.slice(-2)).toEqual([1, 2]);
  expect(manager.attempts().map(attempt => [attempt.eventId, attempt.outcome])).toEqual([
    ["event-1", "started"], ["event-2", "started"],
  ]);
});

it("keeps test and real app events in separate persisted queued runs in both arrival orders", async () => {
  for (const testFirst of [true, false]) {
    const dir = mkdtempSync(join(tmpdir(), "omb-trigger-test-isolation-"));
    folders.push(dir);
    const runFile = join(dir, "routines.json");
    const makeRoutines = () => new RoutineManager({
      file: runFile, botState: () => "busy", createTask: () => ({ threadId: "fixture-thread" }), startTurn: async () => {},
    });
    let routines = makeRoutines();
    const broker: AppTriggerBroker = {
      triggerTypes: async () => ({}),
      triggerType: async () => ({ slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", toolkit: "slack", name: "Message", description: "", config: {}, payload: {} }),
      create: async () => ({ triggerId: "remote" }), setEnabled: async () => {}, remove: async () => {},
      inventory: async () => inventory, testEvent: async () => {}, poll: async () => ({ events: [], cursor: 0 }),
    };
    const manager = new AppTriggerManager({
      file: join(dir, "triggers.json"), broker, service: () => ({ available: true }),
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
      const trigger = await manager.create({ botId: "bot", name: "Watch", prompt: "Summarize", app: "slack", event: "SLACK_CHANNEL_MESSAGE_RECEIVED" });
      const events: BrokerEvent[] = (testFirst ? ["test", "message", "message"] : ["message", "test", "message"]).map((kind, i) => ({
        id: "isolation-" + i, seq: i + 1, kind: kind as "test" | "message", triggerId: "remote", receivedAt: Date.now(),
        event: { data: { text: "fixture " + i } },
      }));
      manager.receive([events[0]!], 1);
      routines.close();
      routines = makeRoutines();
      manager.receive(events.slice(1), 3);
      const ids = events.map(event => routines.webhookRunReceipt(trigger.id, event.id)?.id);
      expect(ids.every(Boolean)).toBe(true);
      const testIndex = testFirst ? 0 : 1;
      expect(ids.filter((_, i) => i !== testIndex)).not.toContain(ids[testIndex]);
      expect(routines.listRuns().find(run => run.id === ids[testIndex])?.prompt).toContain("TEST EVENT, started from OpenMausBot");
      for (const id of ids.filter((_, i) => i !== testIndex)) {
        expect(routines.listRuns().find(run => run.id === id)?.prompt).not.toContain("TEST EVENT, started from OpenMausBot");
      }
      routines.close();
      routines = makeRoutines();
      expect(events.map(event => routines.webhookRunReceipt(trigger.id, event.id)?.id)).toEqual(ids);
    } finally {
      routines.close();
    }
  }
});

it("does not merge newly received events into a queued run with superseded instructions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-trigger-instruction-isolation-"));
  folders.push(dir);
  const file = join(dir, "routines.json");
  const makeRoutines = () => new RoutineManager({
    file, botState: () => "busy", createTask: () => ({ threadId: "fixture-thread" }), startTurn: async () => {},
  });
  let routines = makeRoutines();
  const broker: AppTriggerBroker = {
    triggerTypes: async () => ({}),
    triggerType: async () => ({ slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", toolkit: "slack", name: "Message", description: "", config: {}, payload: {} }),
    create: async () => ({ triggerId: "remote" }), setEnabled: async () => {}, remove: async () => {},
    inventory: async () => inventory, testEvent: async () => {}, poll: async () => ({ events: [], cursor: 0 }),
  };
  const manager = new AppTriggerManager({
    file: join(dir, "triggers.json"), broker, service: () => ({ available: true }),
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
    const trigger = await manager.create({ botId: "bot", name: "Watch", prompt: "Draft a reply", app: "slack", event: "SLACK_CHANNEL_MESSAGE_RECEIVED" });
    const events: BrokerEvent[] = [1, 2, 3].map(seq => ({
      id: "instruction-" + seq, seq, kind: "message", triggerId: "remote", receivedAt: Date.now(), event: { data: { text: "fixture " + seq } },
    }));
    manager.receive([events[0]!], 1);
    await manager.update(trigger.id, { prompt: "Summarize without replying" });
    routines.close();
    routines = makeRoutines();
    manager.receive(events.slice(1), 3);
    const ids = events.map(event => routines.webhookRunReceipt(trigger.id, event.id)?.id);
    expect(ids.every(Boolean)).toBe(true);
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids[1]).toBe(ids[2]);
    expect(routines.listRuns().find(run => run.id === ids[0])?.prompt).toContain("Draft a reply");
    expect(routines.listRuns().find(run => run.id === ids[1])?.prompt).toContain("Summarize without replying");
    routines.close();
    routines = makeRoutines();
    expect(events.map(event => routines.webhookRunReceipt(trigger.id, event.id)?.id)).toEqual(ids);
  } finally {
    routines.close();
  }
});

it("does not merge new events into a queued run at a superseded execution location", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-trigger-location-isolation-"));
  folders.push(dir);
  const file = join(dir, "routines.json");
  const makeRoutines = () => new RoutineManager({
    file, botState: () => "busy", createTask: () => ({ threadId: "fixture-thread" }), startTurn: async () => {},
  });
  let routines = makeRoutines();
  const broker: AppTriggerBroker = {
    triggerTypes: async () => ({}),
    triggerType: async () => ({ slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", toolkit: "slack", name: "Message", description: "", config: {}, payload: {} }),
    create: async () => ({ triggerId: "remote" }), setEnabled: async () => {}, remove: async () => {},
    inventory: async () => inventory, testEvent: async () => {}, poll: async () => ({ events: [], cursor: 0 }),
  };
  const manager = new AppTriggerManager({
    file: join(dir, "triggers.json"), broker, service: () => ({ available: true }),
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
    const trigger = await manager.create({ botId: "bot", name: "Watch", prompt: "Summarize", runOn: "maus", app: "slack", event: "SLACK_CHANNEL_MESSAGE_RECEIVED" });
    const events: BrokerEvent[] = [1, 2, 3].map(seq => ({
      id: "instruction-" + seq, seq, kind: "message", triggerId: "remote", receivedAt: Date.now(), event: { data: { text: "fixture " + seq } },
    }));
    manager.receive([events[0]!], 1);
    await manager.update(trigger.id, { runOn: "cloud" });
    routines.close();
    routines = makeRoutines();
    manager.receive(events.slice(1), 3);
    const ids = events.map(event => routines.webhookRunReceipt(trigger.id, event.id)?.id);
    expect(ids.every(Boolean)).toBe(true);
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids[1]).toBe(ids[2]);
    expect(routines.listRuns().find(run => run.id === ids[0])?.runOn).toBe("maus");
    expect(routines.listRuns().find(run => run.id === ids[1])?.runOn).toBe("cloud");
    routines.close();
    routines = makeRoutines();
    expect(events.map(event => routines.webhookRunReceipt(trigger.id, event.id)?.id)).toEqual(ids);
  } finally {
    routines.close();
  }
});

it("retains an event across real file write failures and manager reconstruction", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-trigger-file-fault-"));
  folders.push(dir);
  const runFile = join(dir, "routines.json");
  const triggerFile = join(dir, "triggers.json");
  const makeRoutines = () => new RoutineManager({
    file: runFile, botState: () => "busy", createTask: () => ({ threadId: "fixture-thread" }), startTurn: async () => {},
  });
  let routines = makeRoutines();
  const event = { id: "file-fault", seq: 1, kind: "message" as const, triggerId: "remote", receivedAt: Date.now(), event: { data: { text: "Synthetic event" } } };
  const cursors: number[] = [];
  const broker: AppTriggerBroker = {
    triggerTypes: async () => ({}),
    triggerType: async () => ({ slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", toolkit: "slack", name: "Message", description: "", config: {}, payload: {} }),
    create: async () => ({ triggerId: "remote" }), setEnabled: async () => {}, remove: async () => {},
    inventory: async () => inventory, testEvent: async () => {},
    poll: async ({ after }) => { cursors.push(after); return { events: after < 1 ? [event] : [], cursor: 1 }; },
  };
  const makeManager = () => new AppTriggerManager({
    file: triggerFile, broker, service: () => ({ available: true }),
    connectedApps: async () => ({ slack: { connected: true, accounts: [{ id: "account", status: "ACTIVE" }] } }), botState: () => "ready",
    runs: {
      enqueue: input => routines.enqueueWebhook(input),
      merge: (id, delivery, same, merge) => routines.mergeIntoQueuedRun(id, delivery, same, merge),
      receipt: (id, delivery) => routines.webhookRunReceipt(id, delivery),
      pending: id => routines.activeWebhookRunCount(id),
      cancelQueued: (id, reason) => routines.cancelQueuedWebhook(id, reason),
    },
  });
  let manager = makeManager();
  try {
    const trigger = await manager.create({ botId: "bot", name: "Watch", prompt: "Summarize", app: "slack", event: "SLACK_CHANNEL_MESSAGE_RECEIVED" });
    mkdirSync(runFile);
    for (let retry = 0; retry < 6; retry++) {
      await expect(manager.pollOnce(undefined, 0)).rejects.toThrow();
      expect(routines.listRuns()).toHaveLength(0);
      expect(routines.webhookRunReceipt(trigger.id, event.id)).toBeNull();
      expect(JSON.parse(readFileSync(triggerFile, "utf8")).cursor).toBe(0);
    }
    expect(cursors).toEqual([0, 0, 0, 0, 0, 0]);
    expect(manager.attempts()).toEqual([]);
    rmdirSync(runFile);
    routines.close();
    routines = makeRoutines();
    manager = makeManager();
    await manager.pollOnce(undefined, 0);
    const receipt = routines.webhookRunReceipt(trigger.id, event.id);
    expect(receipt).not.toBeNull();
    expect(routines.listRuns()).toHaveLength(1);
    expect(JSON.parse(readFileSync(triggerFile, "utf8")).cursor).toBe(1);
    routines.close();
    routines = makeRoutines();
    manager = makeManager();
    await manager.pollOnce(undefined, 0);
    expect(cursors.slice(-2)).toEqual([0, 1]);
    expect(routines.webhookRunReceipt(trigger.id, event.id)).toEqual(receipt);
    expect(routines.listRuns()).toHaveLength(1);
  } finally {
    routines.close();
  }
});

it("fails closed without deleting remote bindings or acknowledging events when saved automations are unreadable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-trigger-corrupt-"));
  folders.push(dir);
  const file = join(dir, "triggers.json");
  const original = "{";
  writeFileSync(file, original);
  const event = { id: "unreadable", seq: 1, kind: "message" as const, triggerId: "remote", receivedAt: Date.now(), event: { data: { text: "Fixture" } } };
  const remove = vi.fn(async () => {});
  const poll = vi.fn(async () => ({ events: [event], cursor: 1 }));
  const remoteInventory = vi.fn(async () => inventory);
  const enqueue = vi.fn(() => ({ id: "run" }));
  const manager = new AppTriggerManager({
    file, service: () => ({ available: true }),
    broker: {
      triggerTypes: async () => ({}), triggerType: async () => null,
      create: async () => ({ triggerId: "remote" }), setEnabled: async () => {}, remove,
      inventory: remoteInventory, poll, testEvent: async () => {},
    },
    connectedApps: async () => ({}), botState: () => "ready",
    runs: { enqueue, merge: () => null, receipt: () => null, pending: () => 0, cancelQueued: () => {} },
  });
  expect(manager.snapshot().service).toEqual({ available: false, reason: "unavailable" });
  const calls = await Promise.allSettled([manager.reconcile(), manager.pollOnce(undefined, 0)]);
  expect(remove).not.toHaveBeenCalled();
  expect(remoteInventory).not.toHaveBeenCalled();
  expect(poll).not.toHaveBeenCalled();
  expect(calls.map(call => call.status)).toEqual(["rejected", "rejected"]);
  expect(() => manager.receive([event], 1)).toThrow(/could not be read/);
  expect(enqueue).not.toHaveBeenCalled();
  expect(readFileSync(file, "utf8")).toBe(original);
});

it("refuses a scheduled app turn when its automation was removed during setup", async () => {
  const { manager, reopen } = await harness({});
  const id = manager.list()[0]!.id;
  expect(manager.runRefusal(id)).toBeNull();
  await expect(manager.remove(id)).resolves.toBe(true);
  expect(manager.runRefusal(id)).toMatch(/deleted|no longer exists/i);
  expect(reopen().runRefusal(id)).toMatch(/deleted|no longer exists/i);
});

it("refuses an already queued app run when its authorization state becomes unreadable", async () => {
  const { manager, file, reopen } = await harness({});
  const id = manager.list()[0]!.id;
  const original = readFileSync(file, "utf8");
  expect(manager.runRefusal(id)).toBeNull();
  writeFileSync(file, "{");
  expect(manager.runRefusal(id)).toMatch(/repair|restart/i);
  expect(reopen().runRefusal(id)).toMatch(/repair|restart/i);
  expect(readFileSync(file, "utf8")).toBe("{");
  writeFileSync(file, original);
  expect(manager.runRefusal(id)).toMatch(/restart/i);
  expect(reopen().runRefusal(id)).toBeNull();
});

it("preserves a runtime-corrupted trigger file and refuses a late poll without acknowledging it", async () => {
  const incoming = withResolvers<{ events: BrokerEvent[]; cursor: number }>();
  const poll = vi.fn(async () => incoming.promise);
  const { manager, enqueue, file, reopen } = await harness({ poll });
  const original = readFileSync(file, "utf8");
  const pending = manager.pollOnce(undefined, 0);
  writeFileSync(file, "{");
  const event = { id: "late-corruption", seq: 1, kind: "message" as const, triggerId: "remote", receivedAt: Date.now(), event: { data: { text: "Fixture" } } };
  incoming.resolve({ events: [event], cursor: 1 });
  await expect(pending).rejects.toThrow(/could not be read|changed/);
  expect(enqueue).not.toHaveBeenCalled();
  expect(readFileSync(file, "utf8")).toBe("{");
  expect(manager.snapshot().service.available).toBe(false);
  await expect(manager.pollOnce(undefined, 0)).rejects.toThrow();
  expect(poll).toHaveBeenCalledTimes(1);
  writeFileSync(file, original);
  await expect(manager.pollOnce(undefined, 0)).rejects.toThrow(/restart/);
  await reopen().pollOnce(undefined, 0);
  expect(enqueue).toHaveBeenCalledTimes(1);
  expect(JSON.parse(readFileSync(file, "utf8")).cursor).toBe(1);
});

it("refuses remote reconciliation after the persisted state changes during inventory", async () => {
  const response = withResolvers<BrokerInventory>(), started = withResolvers<void>();
  const remove = vi.fn(async () => {});
  const testEvent = vi.fn(async () => {});
  const remoteInventory = vi.fn(async () => { started.resolve(); return response.promise; });
  const { manager, file, enqueue, reopen } = await harness({ inventory: remoteInventory, remove, testEvent });
  const original = readFileSync(file, "utf8");
  const pending = manager.reconcile();
  await started.promise;
  const replacement = JSON.stringify({ ...JSON.parse(original), cursor: 99 });
  writeFileSync(file, replacement);
  response.resolve({ ...inventory, triggers: [...inventory.triggers, { ...inventory.triggers[0]!, triggerId: "orphan" }] });
  await expect(pending).rejects.toThrow(/changed on disk/);
  expect(remove).not.toHaveBeenCalled();
  expect(readFileSync(file, "utf8")).toBe(replacement);
  await expect(manager.runNow(manager.list()[0]!.id)).rejects.toThrow(/changed on disk/);
  expect(testEvent).not.toHaveBeenCalled();
  expect(enqueue).not.toHaveBeenCalled();
  writeFileSync(file, original);
  await expect(manager.reconcile()).rejects.toThrow(/restart/);
  await reopen().reconcile();
  expect(remove).toHaveBeenCalledExactlyOnceWith("orphan");
  expect(JSON.parse(readFileSync(file, "utf8")).cursor).toBe(0);
});

it("reports repeated polling failure with bounded diagnostics and recovery without logging payloads", async () => {
  const logs: string[] = [];
  const delays: number[] = [];
  const recovered = withResolvers<void>();
  let polls = 0;
  const { manager } = await harness({
    poll: async ({ signal }) => {
      polls++;
      if (polls <= 6) throw new Error("private fixture payload");
      if (polls === 7) return { events: [], cursor: 0 };
      recovered.resolve();
      return new Promise(resolve => signal!.addEventListener("abort", () => resolve({ events: [], cursor: 0 }), { once: true }));
    },
  }, { log: line => logs.push(line), sleep: async ms => { delays.push(ms); } });
  manager.start();
  try {
    await recovered.promise;
    expect(delays).toEqual([2000, 4000, 8000, 16000, 32000, 60000]);
    expect(logs.filter(line => line.includes("event delivery failed"))).toHaveLength(3);
    expect(logs.filter(line => line.includes("event delivery recovered"))).toHaveLength(1);
    expect(logs.join(" ")).toContain("6 consecutive failures");
    expect(logs.join(" ")).not.toContain("private fixture payload");
  } finally {
    await manager.stop();
  }
});

it("persists a sanitized delivery alert across restart until a valid poll succeeds", async () => {
  const sleeping = withResolvers<void>(), sleepingAgain = withResolvers<void>(), recovered = withResolvers<void>();
  let failing = true, polls = 0, waits = 0;
  const event = { seq: 1, id: "recovered-event", kind: "message" as const, triggerId: "remote", receivedAt: Date.now(), event: { data: { text: "Recovered" } } };
  const { manager, file, enqueue, reopen } = await harness({
    poll: async ({ after, signal }) => {
      polls++;
      if (failing) throw new Error("private-failure-fixture");
      if (polls === 3) {
        expect(after).toBe(0);
        return { events: [event], cursor: 1 };
      }
      recovered.resolve();
      return new Promise(resolve => signal!.addEventListener("abort", () => resolve({ events: [], cursor: after }), { once: true }));
    },
  }, { sleep: async (_ms, signal) => {
    (++waits === 1 ? sleeping : sleepingAgain).resolve();
    await new Promise<void>(resolve => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", () => resolve(), { once: true });
    });
  } });
  manager.start();
  try {
    await sleeping.promise;
    const issue = manager.snapshot().service.deliveryIssue;
    expect(issue).toMatchObject({ kind: "local", consecutiveFailures: 1, cursor: 0 });
    expect(JSON.parse(readFileSync(file, "utf8")).deliveryIssue).toEqual(issue);
    expect(readFileSync(file, "utf8")).not.toContain("private-failure-fixture");
    expect(JSON.parse(readFileSync(file, "utf8")).cursor).toBe(0);
  } finally {
    await manager.stop();
  }
  const restarted = reopen();
  const firstIssue = restarted.snapshot().service.deliveryIssue;
  expect(firstIssue).toMatchObject({ consecutiveFailures: 1, cursor: 0 });
  restarted.start();
  try {
    await sleepingAgain.promise;
    expect(restarted.snapshot().service.deliveryIssue).toMatchObject({ consecutiveFailures: 2, cursor: 0, firstAt: firstIssue!.firstAt });
    expect(JSON.parse(readFileSync(file, "utf8")).deliveryIssue).toEqual(restarted.snapshot().service.deliveryIssue);
  } finally {
    await restarted.stop();
  }
  const repaired = reopen();
  expect(repaired.snapshot().service.deliveryIssue).toMatchObject({ consecutiveFailures: 2, cursor: 0 });
  failing = false;
  repaired.start();
  try {
    await recovered.promise;
    expect(repaired.snapshot().service.deliveryIssue).toBeUndefined();
    const persisted = JSON.parse(readFileSync(file, "utf8"));
    expect(persisted.deliveryIssue).toBeUndefined();
    expect(persisted.cursor).toBe(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
  } finally {
    await repaired.stop();
  }
});

it("keeps start idempotent and lets wake replace only the current wait", async () => {
  const first = withResolvers<void>(), second = withResolvers<void>();
  const signals: AbortSignal[] = [];
  const { manager } = await harness({ poll: async ({ signal }) => {
    signals.push(signal!);
    (signals.length === 1 ? first : second).resolve();
    return new Promise((resolve) => signal!.addEventListener("abort", () => resolve({ events: [], cursor: 0 }), { once: true }));
  } });
  manager.start();
  manager.start();
  try {
    await first.promise;
    expect(signals).toHaveLength(1);
    manager.wake();
    await second.promise;
    expect(signals).toHaveLength(2);
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[1]!.aborted).toBe(false);
  } finally { await manager.stop(); }
  expect(signals[1]!.aborted).toBe(true);
});
