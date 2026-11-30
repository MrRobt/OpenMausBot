import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runHeadless } from "./main.ts";

const bots = [
  { id: "b1", name: "Analyst", title: "Research analyst", section: "Research", activity: "idle", modelSelection: { instanceId: "local", model: "small" }, tasks: [] },
  { id: "b2", name: "Writer", title: "Report writer", section: "Research", busy: true, tasks: [{ busy: true }] },
  { id: "b3", name: "Seller", title: "Sales representative", section: "Sales", tasks: [] },
  { id: "b4", name: "Reviewer", title: "Review lead", section: "Research", tasks: [] },
];
let origin = "";
const requests: string[] = [];
let pausedAvailable = true;
const server = createServer((req, res) => {
  requests.push(req.method + " " + req.url);
  const url = new URL(req.url ?? "/", "http://localhost");
  const data = url.pathname === "/api/bots" ? { bots }
    : url.pathname === "/api/paused" ? (pausedAvailable ? { heldBots: ["b4"] } : null)
    : url.pathname === "/.well-known/openmausbot/environment" ? { label: "Test workspace" }
    : url.pathname === "/api/auth/session" ? { kind: "loopback" } : null;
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
async function status(args: string[]) {
  const out: string[] = [];
  const code = await runHeadless(["status", ...args, "--json"], {
    env: { OPENMAUSBOT_URL: origin },
    io: { out: (text) => out.push(text), err: () => {}, readStdin: async () => "" },
  });
  return { code, result: JSON.parse(out.join("\n")) };
}
it("finds available employees by team and state with real dispatch identities", async () => {
  const { code, result } = await status(["--team", "research", "--state", "idle"]);
  expect(code).toBe(0);
  expect(result.counts).toEqual({ idle: 1 });
  expect(result.bots).toMatchObject([{ id: "b1", name: "Analyst", title: "Research analyst", team: "Research", state: "idle", model: { instanceId: "local", model: "small" } }]);
  expect(requests.every((request) => request.startsWith("GET "))).toBe(true);
});
it("preserves the unfiltered roster and distinguishes paused employees", async () => {
  const all = await status([]);
  expect(all.code).toBe(0);
  expect(all.result.bots).toHaveLength(4);
  const paused = await status(["--team", "Research", "--state", "paused"]);
  expect(paused.code).toBe(0);
  expect(paused.result.bots.map((bot: { id: string }) => bot.id)).toEqual(["b4"]);
  const empty = await status(["--team", "Sales", "--state", "working"]);
  expect(empty.code).toBe(0);
  expect(empty.result.bots).toEqual([]);
});
it("does not present an unknown paused status as available for dispatch", async () => {
  pausedAvailable = false;
  try {
    const unknown = await status(["--state", "idle"]);
    expect(unknown.code).toBe(1);
    expect(unknown.result.error).toContain("availability is unknown");
    const all = await status([]);
    expect(all.code).toBe(0);
    expect(all.result.pausedKnown).toBe(false);
  } finally {
    pausedAvailable = true;
  }
});
it("rejects an invalid state before querying the workspace", async () => {
  const before = requests.length;
  expect((await status(["--state", "nonsense"])).code).toBe(2);
  expect(requests).toHaveLength(before);
});
