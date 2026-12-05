import "../testing/scrub-ambient-omb-env.ts";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runHeadless } from "./main.ts";

const requests: string[] = [];
let origin = "";
const employees = [
  { id: "work-1", name: "Analyst", title: "Research", description: "Prepare reports", section: "Work", soul: "Local instructions", tasks: [{ threadId: "local-thread" }] },
  { id: "work-2", name: "Analyst", title: "Research", description: "Review reports", section: "Work", tasks: [] },
  { id: "personal-1", name: "Personal", section: "Home", tasks: [] },
];
const server = createServer((req, res) => {
  requests.push(req.method + " " + req.url);
  const path = new URL(req.url ?? "/", "http://localhost").pathname;
  const data = path === "/api/bots" ? { bots: employees } : path === "/api/paused" ? { heldBots: ["work-2"] } : path === "/.well-known/openmausbot/environment" ? { environmentId: "fixture-pc", capabilities: { jobs: true } } : null;
  res.writeHead(data ? 200 : 404, { "content-type": "application/json" });
  res.end(JSON.stringify(data ?? { error: "unexpected route" }));
});
beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
});
async function get(id: string, ...args: string[]) {
  const out: string[] = [];
  const code = await runHeadless(["bots", "get", id, ...args, "--json"], {
    env: { OPENMAUSBOT_URL: origin },
    io: { out: (text) => out.push(text), err: () => {}, readStdin: async () => "" },
  });
  return { code, result: JSON.parse(out.join("\n")) };
}
it("exports only the selected employee's registration profile", async () => {
  const before = requests.length;
  const first = await get("work-1", "--profile");
  expect(first.code).toBe(0);
  expect(first.result).toEqual({ botId: "work-1", name: "Analyst", title: "Research", description: "Prepare reports", team: "Work" });
  const second = await get("work-2", "--profile");
  expect(second.code).toBe(0);
  expect(second.result).toMatchObject({ botId: "work-2", description: "Review reports" });
  expect(requests.slice(before)).toEqual(["GET /api/bots?messages=0", "GET /api/bots?messages=0"]);
});
it("refuses name-based or missing identifiers in registration profile mode", async () => {
  expect((await get("Analyst", "--profile")).code).not.toBe(0);
  expect((await get("missing", "--profile")).code).not.toBe(0);
  expect((await get("Personal", "--profile")).code).not.toBe(0);
});
it("returns only the selected employee's live availability and environment", async () => {
  const first = await get("work-1", "--profile", "--live");
  expect(first.code).toBe(0);
  expect(first.result).toEqual({
    botId: "work-1", name: "Analyst", title: "Research", description: "Prepare reports", team: "Work",
    environmentId: "fixture-pc", state: "idle", jobsSupported: true,
  });
  const second = await get("work-2", "--profile", "--live");
  expect(second.code).toBe(0);
  expect(second.result.state).toBe("paused");
  expect((await get("Analyst", "--profile", "--live")).code).not.toBe(0);
  expect((await get("work-1", "--live")).code).not.toBe(0);
});
it("preserves the existing full local inspection contract", async () => {
  const { code, result } = await get("work-1");
  expect(code).toBe(0);
  expect(result).toMatchObject({ id: "work-1", state: "idle", soul: "Local instructions", tasks: [{ threadId: "local-thread" }] });
});
