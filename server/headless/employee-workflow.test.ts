import "../testing/scrub-ambient-omb-env.ts";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { removeTempDir } from "../testing/cleanup.ts";
import { runHeadless } from "./main.ts";

type Employee = { id: string; name: string; title: string; description: string; section: string; threadId: string; tasks: { threadId: string }[] };
const employees: Employee[] = [];
const deliveries: { botId: string; threadId: string; text: string }[] = [];
const writes: string[] = [];
let origin = "";
const dir = mkdtempSync(join(tmpdir(), "omb-employee-workflow-"));
const server = createServer(async (req, res) => {
  let raw = "";
  for await (const part of req) raw += part;
  const url = new URL(req.url ?? "/", "http://localhost");
  const reply = (code: number, payload: unknown) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  };
  if (req.method === "POST") writes.push(url.pathname);
  if (url.pathname === "/api/bots") {
    if (req.method === "GET") return reply(200, { bots: employees, groups: [] });
    const body = JSON.parse(raw);
    const id = "employee-" + (employees.length + 1);
    const threadId = "thread-" + id;
    const employee = { id, name: body.name, title: body.title, description: body.description, section: body.section, threadId, tasks: [{ threadId }] };
    employees.push(employee);
    return reply(200, { bot: employee });
  }
  if (url.pathname === "/api/paused") return reply(200, { heldBots: [] });
  if (url.pathname === "/.well-known/openmausbot/environment") return reply(200, { label: "Workflow fixture" });
  if (url.pathname === "/api/auth/session") return reply(200, { kind: "loopback" });
  const bot = employees.find((employee) => url.pathname === "/api/bots/" + employee.id + "/messages");
  if (bot && req.method === "POST") {
    const body = JSON.parse(raw);
    deliveries.push({ botId: bot.id, threadId: body.threadId, text: body.text });
    return reply(200, { message: { id: "message-1", at: 1000, text: body.text } });
  }
  const owner = employees.find((employee) => url.pathname.startsWith("/api/threads/" + employee.threadId + "/"));
  if (owner) {
    const delivered = deliveries.some((delivery) => delivery.threadId === owner.threadId);
    if (url.pathname.endsWith("/job")) return reply(200, { threadId: owner.threadId, state: delivered ? "completed" : "idle", version: delivered ? "v2" : "v1", since: 1000, now: 1000, reason: delivered ? "completed" : "idle", nodes: [], counts: {} });
    if (url.pathname.endsWith("/messages") || url.pathname.endsWith("/export")) return reply(200, { name: "Research report", messages: delivered ? [{ id: "reply-1", role: "bot", kind: "text", text: "Research report ready." }] : [] });
  }
  reply(404, { error: "unexpected fixture route" });
});
beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
  await removeTempDir(dir);
});
async function command(args: string[]) {
  const out: string[] = [];
  const code = await runHeadless([...args, "--json"], {
    env: { OPENMAUSBOT_URL: origin },
    io: { out: (text) => out.push(text), err: () => {}, readStdin: async () => "" },
  });
  return { code, result: JSON.parse(out.join("\n")) };
}

it("provisions distinct employees with responsibilities, then dispatches and collects one identified employee's job", async () => {
  const profile = ["--team", "Research", "--title", "Analyst", "--description", "Prepare a concise research report"];
  const preview = await command(["new-bot", "Scout", ...profile, "--dry-run"]);
  expect(preview.code).toBe(0);
  expect(preview.result).toMatchObject({ dryRun: true, tool: "create_bot", arguments: { name: "Scout", title: "Analyst", section: "Research", description: "Prepare a concise research report" } });
  expect(writes).toEqual([]);
  const first = await command(["new-bot", "Scout", ...profile]);
  const second = await command(["new-bot", "Reader", ...profile]);
  expect(first.code).toBe(0);
  expect(second.code).toBe(0);
  expect(first.result.bot).toMatchObject({ id: "employee-1", title: "Analyst", description: "Prepare a concise research report", section: "Research" });
  expect(second.result.bot.id).not.toBe(first.result.bot.id);
  const available = await command(["status", "--team", "Research", "--state", "idle"]);
  expect(available.code).toBe(0);
  expect(available.result.bots.map((bot: Employee) => bot.id)).toEqual([first.result.bot.id, second.result.bot.id]);
  const dispatch = await command(["run", "--bot", second.result.bot.id, "--task", "current", "--wait", "none", "Write a short research report"]);
  expect(dispatch.code).toBe(0);
  expect(dispatch.result).toMatchObject({ threadId: "thread-employee-2", since: 1000 });
  const output = join(dir, "report");
  const collected = await command(["wait", "--thread", dispatch.result.threadId, "--since", String(dispatch.result.since), "--export", output]);
  expect(collected.code).toBe(0);
  expect(collected.result).toMatchObject({ threadId: dispatch.result.threadId, since: 1000, state: "completed", reply: { text: "Research report ready." }, export: { ok: true } });
  expect(JSON.parse(readFileSync(join(output, "manifest.json"), "utf8"))).toMatchObject({ ok: true, threadId: dispatch.result.threadId });
  expect(deliveries).toEqual([{ botId: second.result.bot.id, threadId: dispatch.result.threadId, text: "Write a short research report" }]);
  expect(writes).toEqual(["/api/bots", "/api/bots", "/api/bots/employee-2/messages"]);
});
