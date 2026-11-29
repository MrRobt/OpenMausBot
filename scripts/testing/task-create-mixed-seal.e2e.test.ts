import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../control-omb.ts";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

it("seals every restored alias in a mixed HTTP delete and rejects all old keys", async () => {
  const fixture = await launchVerificationServer();
  try {
    const url = fixture.info.url;
    expect(new URL(url).port).not.toBe("8799");
    const { bot } = await runControlOmb(["new-bot", "--name", "Mixed seal fixture", "--url", url]) as { bot: { id: string } };
    const route = url + "/api/bots/" + bot.id + "/tasks";
    const post = async (endpoint: string, body: object) => {
      const response = await fetch(endpoint, { method: "POST", headers: { origin: url, "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() as { task?: { threadId: string }; deleted?: string[] } };
    };
    const request = { title: "Mixed seal fixture", createId: "mixed-seal-warm-fixture", messageFingerprint: "a".repeat(64) };
    const alias = { ...request, createId: "mixed-seal-alias-fixture" };
    const coldRequest = { ...request, createId: "mixed-seal-cold-fixture" };
    const warm = await post(route, request);
    const cold = await post(route, { title: request.title });
    expect(warm.status).toBe(201);
    expect(cold.status).toBe(201);
    const warmId = warm.body.task!.threadId;
    const coldId = cold.body.task!.threadId;
    expect(warmId).not.toBe(coldId);
    const dir = join(fixture.info.dataDir, "task-create-receipts");
    const fileFor = (key: string) => join(dir, digest(["bot", bot.id, "loopback:owner", key]) + ".json");
    const warmFile = fileFor(request.createId);
    expect(readdirSync(dir).filter(name => name.endsWith(".json"))).toEqual([digest(["bot", bot.id, "loopback:owner", request.createId]) + ".json"]);
    const stored = JSON.parse(readFileSync(warmFile, "utf8")) as { threadId: string; fingerprint: string; created: boolean };
    expect(stored.threadId).toBe(warmId);
    const aliasFile = fileFor(alias.createId);
    const coldFile = fileFor(coldRequest.createId);
    const brokenFile = fileFor("mixed-seal-broken-fixture");
    const pending = { ...stored, created: false };
    writeFileSync(warmFile, JSON.stringify(pending));
    writeFileSync(aliasFile, JSON.stringify(pending));
    writeFileSync(coldFile, JSON.stringify({ ...pending, threadId: coldId }));
    writeFileSync(brokenFile, "{");

    const rejected = await post(route + "/delete", { threadIds: [warmId, coldId] });
    expect(rejected.status).toBe(409);
    expect(rejected.body.deleted).toBeUndefined();
    for (const file of [warmFile, aliasFile, coldFile]) {
      expect(JSON.parse(readFileSync(file, "utf8")).created).toBe(false);
    }
    expect(readFileSync(brokenFile, "utf8")).toBe("{");

    writeFileSync(brokenFile, JSON.stringify({ ...stored, threadId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", created: true }));
    const deleted = await post(route + "/delete", { threadIds: [warmId, coldId] });
    expect(deleted.status).toBe(200);
    expect(deleted.body.deleted).toEqual(expect.arrayContaining([warmId, coldId]));
    for (const file of [warmFile, aliasFile, coldFile]) {
      expect(JSON.parse(readFileSync(file, "utf8")).created).toBe(true);
    }
    const taskIds = async () => {
      const fleet = await fetch(url + "/api/bots?messages=0").then(response => response.json()) as { bots: Array<{ id: string; tasks: Array<{ threadId: string }> }> };
      return fleet.bots.find(item => item.id === bot.id)!.tasks.map(task => task.threadId).sort();
    };
    const remaining = await taskIds();
    expect(remaining).not.toContain(warmId);
    expect(remaining).not.toContain(coldId);
    for (const key of [request, alias, coldRequest]) {
      expect((await post(route, key)).status).toBe(409);
      expect(await taskIds()).toEqual(remaining);
    }

    const hotRequest = { ...request, createId: "restored-warm-http-fixture" };
    const hotAlias = { ...request, createId: "restored-alias-http-fixture" };
    const hot = await post(route, hotRequest);
    expect(hot.status).toBe(201);
    const hotId = hot.body.task!.threadId;
    const hotReceipt = JSON.parse(readFileSync(fileFor(hotRequest.createId), "utf8"));
    writeFileSync(fileFor(hotAlias.createId), JSON.stringify({ ...hotReceipt, created: false }));
    const hotDeleted = await post(route + "/delete", { threadIds: [hotId] });
    expect(hotDeleted.status).toBe(200);
    expect(hotDeleted.body.deleted).toEqual([hotId]);
    expect(JSON.parse(readFileSync(fileFor(hotAlias.createId), "utf8")).created).toBe(true);
    for (const key of [hotRequest, hotAlias]) {
      expect((await post(route, key)).status).toBe(409);
      expect(await taskIds()).toEqual(remaining);
    }
  } finally {
    await fixture.close();
  }
}, 180_000);
