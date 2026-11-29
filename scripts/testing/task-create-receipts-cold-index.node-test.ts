import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TaskCreateReceipts, newThreadRequest } from "../../server/task-create-receipts.ts";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fingerprint = "a".repeat(64);
const id = (n: number) => "cccccccc-cccc-4ccc-8ccc-" + n.toString(16).padStart(12, "0");
function put(dir: string, name: string, threadId: string) {
  const path = join(dir, digest(name) + ".json");
  fs.writeFileSync(path, JSON.stringify({ threadId, fingerprint, created: false }));
  return path;
}
function readsDuring(dir: string, action: () => void): number {
  const original = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = ((...args: Parameters<typeof original>) => {
    if (typeof args[0] === "string" && args[0].startsWith(dir) && args[0].endsWith(".json")) reads++;
    return original(...args);
  }) as typeof original;
  syncBuiltinESMExports();
  try { action(); } finally {
    fs.readFileSync = original;
    syncBuiltinESMExports();
  }
  return reads;
}

test("the first cold scan warms subsequent historical seals without a second full scan", () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "omb-cold-index-"));
  try {
    const files = Array.from({ length: 100 }, (_, i) => put(dir, "fixture-" + i, id(i)));
    const receipts = new TaskCreateReceipts(dir);
    assert.equal(readsDuring(dir, () => receipts.sealExistingThreads([id(0)])), 101);
    const reads = readsDuring(dir, () => receipts.sealExistingThreads([id(1)]));
    assert.equal(reads, 2, "historical receipt paths should be warmed by the completed scan");
    assert.equal(JSON.parse(fs.readFileSync(files[1]!, "utf8")).created, true);
    assert.equal(JSON.parse(fs.readFileSync(files[2]!, "utf8")).created, false);
    console.log(JSON.stringify({ coldReads: 101, subsequentReads: reads }));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("historical duplicate thread mappings are never reduced to a single cached receipt", () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "omb-cold-alias-"));
  try {
    const first = put(dir, "first", id(0));
    const aliasA = put(dir, "alias-a", id(1));
    const aliasB = put(dir, "alias-b", id(1));
    const receipts = new TaskCreateReceipts(dir);
    receipts.sealExistingThreads([id(0)]);
    assert.equal(JSON.parse(fs.readFileSync(first, "utf8")).created, true);
    receipts.sealExistingThreads([id(1)]);
    assert.equal(JSON.parse(fs.readFileSync(aliasA, "utf8")).created, true);
    assert.equal(JSON.parse(fs.readFileSync(aliasB, "utf8")).created, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a malformed receipt blocks unknown historical deletion until repaired", () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "omb-cold-incomplete-"));
  try {
    const first = put(dir, "first", id(0));
    const second = put(dir, "second", id(1));
    const broken = put(dir, "broken", id(2));
    const original = fs.readFileSync(broken, "utf8");
    fs.writeFileSync(broken, "{");
    const receipts = new TaskCreateReceipts(dir);
    const rejected = { status: 409 };
    assert.throws(() => receipts.sealExistingThreads([id(2)]), rejected);
    assert.throws(() => receipts.sealExistingThreads([id(1)]), rejected);
    assert.equal(fs.readFileSync(broken, "utf8"), "{");
    fs.writeFileSync(broken, original);
    assert.equal(readsDuring(dir, () => receipts.sealExistingThreads([id(2)])), 4);
    assert.equal(JSON.parse(fs.readFileSync(broken, "utf8")).created, true);
    assert.equal(JSON.parse(fs.readFileSync(first, "utf8")).created, false);
    assert.equal(readsDuring(dir, () => receipts.sealExistingThreads([id(1)])), 2);
    assert.equal(JSON.parse(fs.readFileSync(second, "utf8")).created, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a changed cached historical mapping is revalidated before sealing", () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "omb-cold-stale-"));
  try {
    put(dir, "first", id(0));
    const second = put(dir, "second", id(1));
    const receipts = new TaskCreateReceipts(dir);
    receipts.sealExistingThreads([id(0)]);
    put(dir, "second", id(2));
    const moved = put(dir, "moved", id(1));
    receipts.sealExistingThreads([id(1)]);
    assert.equal(JSON.parse(fs.readFileSync(second, "utf8")).created, false);
    assert.equal(JSON.parse(fs.readFileSync(moved, "utf8")).created, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a mixed seal scans all target aliases discovered after cache warming", () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "omb-cold-mixed-alias-"));
  try {
    const warm = put(dir, "warm", id(1));
    const receipts = new TaskCreateReceipts(dir);
    receipts.sealExistingThreads([id(1)]);
    put(dir, "warm", id(1));
    const alias = put(dir, "restored-alias", id(1));
    const cold = put(dir, "cold", id(2));
    const unrelated = put(dir, "unrelated", id(3));

    receipts.sealExistingThreads([id(1), id(2)]);

    for (const file of [warm, alias, cold]) {
      assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).created, true);
    }
    assert.equal(JSON.parse(fs.readFileSync(unrelated, "utf8")).created, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a restored alias invalidates an otherwise fully warm seal", () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "omb-cold-restored-warm-"));
  try {
    const warm = put(dir, "warm", id(1));
    const receipts = new TaskCreateReceipts(dir);
    receipts.sealExistingThreads([id(1)]);
    const scope = ["bot", "restore-fixture", "loopback:owner"];
    const request = newThreadRequest({ createId: "restored-alias-fixture-id", messageFingerprint: fingerprint })!;
    const alias = join(dir, digest([...scope, request.createId]) + ".json");
    fs.writeFileSync(alias, JSON.stringify({ threadId: id(1), fingerprint: request.fingerprint, created: false }));
    const unrelated = put(dir, "unrelated", id(2));
    receipts.sealExistingThreads([id(1)]);
    assert.equal(JSON.parse(fs.readFileSync(warm, "utf8")).created, true);
    assert.equal(JSON.parse(fs.readFileSync(alias, "utf8")).created, true);
    assert.equal(JSON.parse(fs.readFileSync(unrelated, "utf8")).created, false);
    let creates = 0;
    assert.throws(() => new TaskCreateReceipts(dir).run(scope, request, () => undefined, threadId => {
      creates++;
      return { threadId };
    }, () => {}), { status: 409 });
    assert.equal(creates, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("warm seal detects a new alias even when directory stat is unchanged", () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "omb-warm-coarse-clock-"));
  const original = fs.statSync;
  try {
    const target = put(dir, "warm-clock-target", id(1));
    const frozen = original(dir, { bigint: true });
    fs.statSync = ((...args: Parameters<typeof original>) =>
      args[0] === dir ? frozen : original(...args)) as typeof original;
    syncBuiltinESMExports();
    const receipts = new TaskCreateReceipts(dir);
    receipts.sealExistingThreads([id(1)]);
    const alias = put(dir, "warm-clock-alias", id(1));
    receipts.sealExistingThreads([id(1)]);
    assert.equal(JSON.parse(fs.readFileSync(target, "utf8")).created, true);
    assert.equal(JSON.parse(fs.readFileSync(alias, "utf8")).created, true);
  } finally {
    fs.statSync = original;
    syncBuiltinESMExports();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("replacing a receipt directory invalidates a historical warm path", () => {
  const root = fs.mkdtempSync(join(tmpdir(), "omb-receipt-restore-"));
  const dir = join(root, "live"), backup = join(root, "backup");
  try {
    fs.mkdirSync(dir);
    fs.mkdirSync(backup);
    put(dir, "same-name", id(1));
    const receipts = new TaskCreateReceipts(dir);
    receipts.sealExistingThreads([id(1)]);
    put(backup, "same-name", id(1));
    put(backup, "additional-alias", id(1));
    fs.renameSync(dir, join(root, "old"));
    fs.renameSync(backup, dir);
    receipts.sealExistingThreads([id(1)]);
    for (const name of ["same-name", "additional-alias"]) {
      assert.equal(JSON.parse(fs.readFileSync(join(dir, digest(name) + ".json"), "utf8")).created, true);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("receipt directory drift during lookup must refuse before creating a conversation", () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "omb-receipt-lookup-drift-"));
  try {
    const scope = ["bot", "lookup-drift-fixture", "loopback:owner"];
    const request = newThreadRequest({ createId: "lookup-drift-fixture-id", messageFingerprint: fingerprint })!;
    const path = join(dir, digest([...scope, request.createId]) + ".json");
    fs.writeFileSync(path, JSON.stringify({ threadId: id(1), fingerprint: request.fingerprint, created: false }));
    let creates = 0;
    assert.throws(() => new TaskCreateReceipts(dir).run(scope, request, () => {
      put(dir, "lookup-restored-alias", id(1));
      return undefined;
    }, threadId => {
      creates++;
      return { threadId };
    }, () => {}), { status: 409 });
    assert.equal(creates, 0);
    assert.equal(JSON.parse(fs.readFileSync(path, "utf8")).created, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("pending create refuses directory membership drift even with unchanged directory timestamps", () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "omb-receipt-coarse-clock-"));
  const original = fs.statSync;
  try {
    const scope = ["bot", "coarse-clock-fixture", "loopback:owner"];
    const request = newThreadRequest({ createId: "coarse-clock-fixture-id", messageFingerprint: fingerprint })!;
    const path = join(dir, digest([...scope, request.createId]) + ".json");
    fs.writeFileSync(path, JSON.stringify({ threadId: id(1), fingerprint: request.fingerprint, created: false }));
    const frozen = original(dir, { bigint: true });
    fs.statSync = ((...args: Parameters<typeof original>) =>
      args[0] === dir ? frozen : original(...args)) as typeof original;
    syncBuiltinESMExports();
    let creates = 0;
    assert.throws(() => new TaskCreateReceipts(dir).run(scope, request, () => {
      put(dir, "coarse-clock-alias", id(1));
      return undefined;
    }, threadId => {
      creates++;
      return { threadId };
    }, () => {}), { status: 409 });
    assert.equal(creates, 0);
    assert.equal(JSON.parse(fs.readFileSync(path, "utf8")).created, false);
  } finally {
    fs.statSync = original;
    syncBuiltinESMExports();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("in-place sealing during lookup must prevent a stale pending create", () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "omb-receipt-in-place-"));
  try {
    const scope = ["bot", "in-place-fixture", "loopback:owner"];
    const request = newThreadRequest({ createId: "in-place-fixture-id", messageFingerprint: fingerprint })!;
    const path = join(dir, digest([...scope, request.createId]) + ".json");
    const pending = { threadId: id(1), fingerprint: request.fingerprint, created: false };
    const sealed = JSON.stringify({ ...pending, created: true });
    fs.writeFileSync(path, JSON.stringify(pending));
    let creates = 0;
    assert.throws(() => new TaskCreateReceipts(dir).run(scope, request, () => {
      fs.writeFileSync(path, sealed);
      return undefined;
    }, threadId => {
      creates++;
      return { threadId };
    }, () => {}), { status: 409 });
    assert.equal(creates, 0);
    assert.equal(fs.readFileSync(path, "utf8"), sealed);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("replay refuses a mismatched lookup identity and a receipt changed during authorization", () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "omb-receipt-auth-drift-"));
  try {
    const scope = ["bot", "auth-drift-fixture", "loopback:owner"];
    const request = newThreadRequest({ createId: "auth-drift-fixture-id", messageFingerprint: fingerprint })!;
    const path = join(dir, digest([...scope, request.createId]) + ".json");
    const pending = { threadId: id(1), fingerprint: request.fingerprint, created: false };
    fs.writeFileSync(path, JSON.stringify(pending));
    const receipts = new TaskCreateReceipts(dir);
    let authorizations = 0;
    const neverCreate = () => { throw new Error("unexpected create"); };
    assert.throws(() => receipts.run(scope, request, () => ({ threadId: id(2) }), neverCreate, () => {
      authorizations++;
    }), { status: 409 });
    assert.equal(authorizations, 0);
    const changed = JSON.stringify({ ...pending, fingerprint: "b".repeat(64) });
    assert.throws(() => receipts.run(scope, request, threadId => ({ threadId }), neverCreate, () => {
      authorizations++;
      fs.writeFileSync(path, changed);
    }), { status: 409 });
    assert.equal(authorizations, 1);
    assert.equal(fs.readFileSync(path, "utf8"), changed);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("sealing refuses an in-place target change after reading the receipt", () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "omb-seal-drift-"));
  const original = fs.readFileSync;
  try {
    const path = put(dir, "target", id(1));
    const changed = JSON.stringify({ threadId: id(2), fingerprint, created: false });
    let injected = false;
    fs.readFileSync = ((...args: Parameters<typeof original>) => {
      const raw = original(...args);
      if (args[0] === path && !injected) {
        injected = true;
        fs.writeFileSync(path, changed);
      }
      return raw;
    }) as typeof original;
    syncBuiltinESMExports();
    assert.throws(() => new TaskCreateReceipts(dir).sealExistingThreads([id(1)]), { status: 409 });
    assert.equal(injected, true);
    assert.equal(original(path, "utf8"), changed);
  } finally {
    fs.readFileSync = original;
    syncBuiltinESMExports();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a corrupt receipt aborts a mixed batch before sealing any target", () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "omb-cold-mixed-corrupt-"));
  try {
    const warm = put(dir, "warm", id(1));
    const receipts = new TaskCreateReceipts(dir);
    receipts.sealExistingThreads([id(1)]);
    put(dir, "warm", id(1));
    const cold = put(dir, "cold", id(2));
    const broken = put(dir, "broken", id(3));
    fs.writeFileSync(broken, "{");

    assert.throws(() => receipts.sealExistingThreads([id(1), id(2)]), { status: 409 });
    for (const file of [warm, cold]) {
      assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).created, false);
    }
    assert.equal(fs.readFileSync(broken, "utf8"), "{");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
