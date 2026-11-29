import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Runtime } from "../../server/runtime/runtime.ts";
import { openRuntimeStore } from "../../server/runtime/store.ts";
import type { TurnRunner } from "../../server/runtime/types.ts";

const taskId = "source-receipt-fixture";
const sourcePath = "/fixture/" + taskId;

async function worker(dir: string, url: string, phase: string) {
  assert.match(url, /^http:\/\/127\.0\.0\.1:[0-9]+$/);
  const store = openRuntimeStore(join(dir, "runtime.db"));
  let starts = 0;
  let outcome: string[] | null = null;
  if (phase !== "write") {
    const response = await fetch(url + sourcePath, { signal: AbortSignal.timeout(5_000) });
    if (response.ok) {
      const source = await response.json() as { id: string; writes: number };
      assert.equal(source.id, taskId);
      assert.equal(source.writes, 1);
      outcome = ["fixture source write"];
    }
  }
  const runner: TurnRunner = {
    validate: () => undefined,
    canStart: () => true,
    async run() {
      starts++;
      await fetch(url + sourcePath, { method: "POST" });
      return { kind: "completed", text: "source write acknowledged" };
    },
    park() {},
    report() {},
    changed() {},
    names: () => ({ requester: "fixture", assignee: "fixture" }),
    outward: () => outcome,
  };
  const runtime = new Runtime(store, runner);
  try {
    runtime.open();
    if (phase === "write") {
      runtime.begin({
        id: taskId, origin: { kind: "person", source: "chat" },
        requester: { kind: "person", threadId: "fixture-thread" },
        assignee: { botId: "fixture-bot", destination: { kind: "standing_thread", threadId: "fixture-thread" } },
        brief: "Write one reversible local test record", level: "auto",
      });
      writeFileSync(join(dir, "intent.json"), JSON.stringify({ id: taskId, pid: process.pid }), { flush: true });
      await fetch(url + sourcePath, { method: "POST" });
      writeFileSync(join(dir, "ack.json"), JSON.stringify({ id: taskId }), { flush: true });
      throw new Error("fixture should be killed before acknowledgement");
    }
    runtime.tick();
    await new Promise<void>(resolve => setImmediate(resolve));
    const recovered = store.get(taskId);
    assert.equal(starts, 0);
    assert.equal(recovered?.status, "failed");
    assert.equal(recovered?.outcome, "interrupted");
    assert.equal(recovered?.executions, 1);
    assert.equal(recovered?.restarts, 0);
    assert.match(recovered?.outcomeDetail ?? "", outcome === null ? /status is unknown/ : /fixture source write/);
    console.log(JSON.stringify({ phase, pid: process.pid, taskId, status: recovered.status, executions: recovered.executions, starts }));
  } finally {
    runtime.close();
    store.close();
  }
}

if (process.argv[2] === "--fixture-child") {
  await worker(process.argv[3]!, process.argv[4]!, process.argv[5]!);
} else {
  for (const readAvailable of [true, false]) {
    test("hard crash after real local HTTP write before ACK; source read " + (readAvailable ? "available" : "unavailable"), { timeout: 60_000 }, async () => {
      const dir = mkdtempSync(join(tmpdir(), "omb-source-receipt-"));
      const record = join(dir, "source.json");
      let posts = 0, reads = 0;
      let committed!: () => void;
      const written = new Promise<void>(resolve => { committed = resolve; });
      const server = createServer((req, res) => {
        if (req.url !== sourcePath) { res.writeHead(404).end(); return; }
        if (req.method === "POST") {
          posts++;
          writeFileSync(record, JSON.stringify({ id: taskId, writes: posts }), { flush: true });
          committed();
          // Deliberately leave this response pending: the write is durable but the caller has no ACK.
          return;
        }
        if (req.method === "GET") {
          reads++;
          if (!readAvailable) { res.writeHead(503).end(); return; }
          res.writeHead(200, { "content-type": "application/json" }).end(readFileSync(record));
          return;
        }
        res.writeHead(405).end();
      });
      const children: Array<{ child: ReturnType<typeof spawn>; exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>; output: () => string }> = [];
      const launch = (url: string, phase: string) => {
        const child = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(import.meta.url), "--fixture-child", dir, url, phase], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 25_000, killSignal: "SIGKILL" });
        let output = "";
        child.stdout?.on("data", data => { output += String(data); });
        child.stderr?.on("data", data => { output += String(data); });
        const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
          child.once("error", reject);
          child.once("close", (code, signal) => resolve({ code, signal }));
        });
        const launched = { child, exited, output: () => output };
        children.push(launched);
        return launched;
      };
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", resolve);
        });
        const address = server.address();
        assert.ok(address && typeof address !== "string");
        const url = "http://127.0.0.1:" + address.port;
        const first = launch(url, "write");
        await Promise.race([written, first.exited.then(result => { throw new Error(JSON.stringify(result) + first.output()); })]);
        assert.equal(JSON.parse(readFileSync(join(dir, "intent.json"), "utf8")).pid, first.child.pid);
        assert.deepEqual(JSON.parse(readFileSync(record, "utf8")), { id: taskId, writes: 1 });
        assert.equal(existsSync(join(dir, "ack.json")), false);
        assert.equal(first.child.kill("SIGKILL"), true);
        const killed = await first.exited;
        assert.ok(killed.signal === "SIGKILL" || (killed.code !== null && killed.code !== 0));
        console.log(JSON.stringify({ phase: "hard-kill", pid: first.child.pid, taskId, posts, ...killed }));
        const next = launch(url, "reconcile");
        const result = await next.exited;
        assert.equal(result.code, 0, next.output());
        assert.notEqual(next.child.pid, first.child.pid);
        assert.equal(reads, 1);
        assert.equal(posts, 1);
        assert.equal(existsSync(join(dir, "ack.json")), false);
        assert.deepEqual(JSON.parse(readFileSync(record, "utf8")), { id: taskId, writes: 1 });
        console.log(next.output().trim());
      } finally {
        for (const { child } of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await Promise.allSettled(children.map(({ exited }) => exited));
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
}
