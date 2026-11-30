// New-thread sends are two HTTP operations. Reserve the conversation before creating it,
// so a lost create response or a process restart cannot allocate another conversation.
// The server's data-directory lease ensures only one server writes these synchronous receipts.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import { ReceiptHighWater } from "./task-create-receipts-high-water.ts";
import { DATA_DIR } from "./config.ts";
import type { RequestAuth } from "./request-auth.ts";
import { parseSendId } from "./send-idempotency.ts";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const hex = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const refusal = (message: string, status: number): never => { throw Object.assign(new Error(message), { status }); };
// `revoked` is the only transition a receipt may not leave: once its conversation is deleted, no
// snapshot, restart or later restore may make that sendId allocate a conversation again.
type Receipt = { threadId: string; fingerprint: string; created: boolean; revoked?: true };

/** Only the ordinary CLI new-thread creation is keyed. It cannot change folders, approval mode, or other settings. */
export function newThreadRequest(body: Record<string, unknown>): { createId: string; fingerprint: string } | undefined {
  if (body.createId === undefined && body.messageFingerprint === undefined) return;
  const createId = parseSendId(body.createId as string);
  if (!createId || typeof body.messageFingerprint !== "string" || !hex.test(body.messageFingerprint) ||
      Object.keys(body).some(key => !["title", "createId", "messageFingerprint"].includes(key)) ||
      (body.title !== undefined && typeof body.title !== "string")) {
    return refusal("Invalid keyed new conversation request", 400);
  }
  return { createId, fingerprint: digest([body.title ?? null, body.messageFingerprint]) };
}

export function createReceiptActor(auth: RequestAuth): string {
  // Never share a replay receipt between distinct authenticated sessions or trust levels.
  return auth.kind === "session" ? "session:" + auth.session.id :
    auth.companionDevice ? "companion:" + auth.companionDevice :
    auth.trust === "service" ? "loopback:service" : "loopback:owner";
}

export class TaskCreateReceipts {
  private readonly dir: string;
  private readonly reservedHere = new Map<string, string>();
  private readonly highWater?: ReceiptHighWater;
  private directoryRevision: string | null = null;
  constructor(dir = join(DATA_DIR, "task-create-receipts"), options: { highWater?: string } = {}) {
    this.dir = dir;
    if (options.highWater) this.highWater = new ReceiptHighWater(options.highWater);
  }

  /** The receipt file one keyed request uses, in this class's own digest scheme. */
  static fileName(scope: readonly string[], request: { createId: string }): string {
    return digest([...scope, request.createId]) + ".json";
  }

  private readDirectoryRevision(): string | null {
    try {
      const st = statSync(this.dir, { bigint: true });
      return [st.dev, st.ino, st.mtimeNs, st.ctimeNs, this.readMembership()].join(":");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  private readMembership(): string {
    return digest(readdirSync(this.dir).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).sort());
  }

  private refreshDirectory(): void {
    const revision = this.readDirectoryRevision();
    if (revision !== this.directoryRevision) this.reservedHere.clear();
    this.directoryRevision = revision;
  }

  private assertDirectoryCurrent(): void {
    if (this.readDirectoryRevision() !== this.directoryRevision) {
      this.refreshDirectory();
      refusal("Conversation creation receipts changed during operation", 409);
    }
  }

  // Damaged receipts still fail closed, and the revoked flag stays optional so files written before
  // revocation existed keep their exact meaning.
  private static valid(receipt: unknown): receipt is Receipt {
    return !!receipt && typeof receipt === "object" &&
      typeof (receipt as Receipt).threadId === "string" && uuid.test((receipt as Receipt).threadId) &&
      typeof (receipt as Receipt).fingerprint === "string" && hex.test((receipt as Receipt).fingerprint) &&
      typeof (receipt as Receipt).created === "boolean" &&
      ((receipt as Receipt).revoked === undefined || (receipt as Receipt).revoked === true);
  }

  // Directory metadata does not change for an in-place rewrite of a file.
  // Recheck the exact receipt after a callback and before any further mutation.
  private assertReceiptCurrent(file: string, expected: string): void {
    this.assertDirectoryCurrent();
    let actual: string;
    try {
      actual = readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return refusal("Conversation creation receipt changed during operation", 409);
      throw error;
    }
    if (actual !== expected) return refusal("Conversation creation receipt changed during operation", 409);
    this.assertDirectoryCurrent();
  }

  private saveReceipt(file: string, receipt: Receipt): void {
    this.assertDirectoryCurrent();
    writeFileAtomic(file, JSON.stringify(receipt), { mode: 0o600 });
    if (receipt.created || receipt.revoked) {
      // Recorded outside every snapshot, so no restore of an older workspace can roll it back.
      this.highWater?.mark(basename(file), {
        threadId: receipt.threadId, fingerprint: receipt.fingerprint, created: true,
        ...(receipt.revoked ? { revoked: true as const } : {}),
      });
    }
    this.directoryRevision = this.readDirectoryRevision();
  }

  private rememberReservation(threadId: string, file: string): void {
    this.reservedHere.set(threadId, file);
    if (this.reservedHere.size > 4096) this.reservedHere.delete(this.reservedHere.keys().next().value!);
  }

  // A closed receipt (created or revoked) is a durable record: restoring an older snapshot may never
  // reopen that key. Restores rewrite conversation files for path changes; receipts are not
  // conversation content, so they are merged instead of rolled back. A file that cannot be read as a
  // receipt is damaged, not open: the restore must refuse rather than let an older snapshot win.
  private static receiptState(text: string): "closed" | "open" | "damaged" {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return "damaged";
    }
    if (!TaskCreateReceipts.valid(value)) return "damaged";
    return value.created || value.revoked === true ? "closed" : "open";
  }

  /**
   * Restores install an older tree over the live one. Receipts are merged, never rolled back: a key
   * closed by a deletion before the restore stays closed, and a key completed after the snapshot keeps
   * the conversation it already created instead of being replayed as an open reservation.
   * The live folder is passed in because the prepared tree sits below it, so a path derived from that
   * tree would read the copy instead of the record this workspace actually holds.
   */
  static mergeIntoRestore(live: string, prepared: string, options: { highWater?: string } = {}): void {
    let names: string[] = [];
    try {
      names = readdirSync(join(live, "task-create-receipts"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const incoming = join(prepared, "task-create-receipts");
    for (const name of names) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      let previous: string;
      try {
        previous = readFileSync(join(live, "task-create-receipts", name), "utf8");
      } catch (error) {
        // Enumerated a moment ago but unreadable now: the workspace changed under the restore. Its
        // newer state is unknown, so refuse instead of letting the older snapshot's copy win.
        throw new Error("A live conversation creation receipt could not be read; the workspace was not changed. Close other programs writing this workspace and retry the restore.", { cause: error });
      }
      const state = TaskCreateReceipts.receiptState(previous);
      if (state === "damaged") {
        throw new Error(`The workspace holds a damaged conversation creation receipt (${name}); the restore was refused so an older snapshot cannot reopen its key. Repair or remove that file deliberately, then retry.`);
      }
      if (state !== "closed") continue;
      mkdirSync(incoming, { recursive: true, mode: 0o700 });
      // Recorded as it stands: the restore stores the newest closed receipt, not an older open one.
      writeFileSync(join(incoming, name), previous, { mode: 0o600 });
    }
    if (!options.highWater || !existsSync(incoming)) return;
    // Keys this machine closed survive even when the live receipts themselves were lost: the record
    // under .backups is outside every snapshot, so the restored open receipt is replaced by the
    // closed record rather than reopening the key.
    const highWater = new ReceiptHighWater(options.highWater);
    for (const name of readdirSync(incoming)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const closed = highWater.closed(name);
      if (!closed) continue;
      const file = join(incoming, name);
      if (TaskCreateReceipts.receiptState(readFileSync(file, "utf8")) === "closed") continue;
      writeFileSync(file, JSON.stringify(closed), { mode: 0o600 });
    }
  }

  /**
   * Close the creation keys of threads that are being deleted; a failed seal must prevent deletion.
   * The receipt file stays on disk marked revoked: it is the record that this sendId may never
   * allocate a conversation again, and it is what an older snapshot restored over this workspace
   * cannot roll back. Deleting the file instead made the key reopenable by any restore.
   */
  sealExistingThreads(threadIds: readonly string[]): void {
    if (!threadIds.length) return;
    this.refreshDirectory();
    const targets = new Set(threadIds);
    const files = new Map<string, { file: string; receipt: Receipt; raw: string }>();
    const collect = (file: string, raw: string, receipt: Receipt) => {
      if (!targets.has(receipt.threadId)) return;
      // Two files for one conversation: both stay sealed rather than leaving one key open.
      files.set(file, { file, receipt, raw });
    };
    // A reservation allocated by this leased process has a known receipt path.
    // Re-read it before sealing; never treat the cache as a durable receipt.
    for (const id of targets) {
      const file = this.reservedHere.get(id);
      if (!file) continue;
      // A cached path is only a hint; the disk is the single source of truth.
      // A deleted/unreadable cached file, malformed JSON, or a shape mismatch
      // drops the stale entry and falls back to the authoritative full scan,
      // exactly like a cache miss. The scan revalidates every on-disk receipt,
      // so damaged receipts still fail closed with 409 and genuine IO faults are
      // still rethrown as native errors: no fail-closed / 409 invariant changes.
      let receipt: Receipt | undefined;
      let raw = "";
      try {
        raw = readFileSync(file, "utf8");
        receipt = JSON.parse(raw) as Receipt;
      } catch {
        receipt = undefined;
      }
      if (!TaskCreateReceipts.valid(receipt) || receipt.threadId !== id) {
        this.reservedHere.delete(id);
        continue;
      }
      collect(file, raw, receipt);
      targets.delete(id);
    }
    if (targets.size) {
      // Once a cold scan is required, its complete readback supersedes the cache
      // for every target, including aliases of targets already found in the cache.
      files.clear();
      this.reservedHere.clear();
      let names: string[];
      try {
        names = readdirSync(this.dir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      const candidates = new Map<string, string | null>();
      for (const name of names) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
        const file = join(this.dir, name);
        const raw = readFileSync(file, "utf8");
        let receipt: unknown;
        try {
          receipt = JSON.parse(raw);
        } catch {
          return refusal("Invalid stored conversation creation receipt", 409);
        }
        if (!TaskCreateReceipts.valid(receipt)) return refusal("Invalid stored conversation creation receipt", 409);
        const id = receipt.threadId;
        if (candidates.has(id)) candidates.set(id, null);
        else if (candidates.size < 4096) candidates.set(id, file);
        collect(file, raw, receipt);
      }
      // An unreadable mapping could belong to any unresolved target. Validate the
      // entire scan before sealing its reservations or publishing cached paths.
      this.assertDirectoryCurrent();
      for (const [id, file] of candidates) {
        if (file === null) this.reservedHere.delete(id);
        else this.rememberReservation(id, file);
      }
    }
    // A revoked key is never reopened, so already-revoked files are the same value and skip the write.
    for (const { file, receipt, raw } of files.values()) {
      this.assertReceiptCurrent(file, raw);
      if (receipt.revoked) continue;
      this.saveReceipt(file, { ...receipt, created: true, revoked: true });
    }
  }

  run<T extends { threadId: string }>(
    scope: readonly string[], request: { createId: string; fingerprint: string },
    lookup: (id: string) => T | null | undefined,
    create: (id: string) => T | null,
    authorize: (id: string) => void,
  ): { task: T; replayed: boolean } {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.refreshDirectory();
    const file = join(this.dir, TaskCreateReceipts.fileName(scope, request));
    let receipt: Receipt;
    let raw: string | undefined;
    // A read failure other than "missing" is a genuine storage fault: fail closed by
    // rethrowing (EACCES/ENOSPC stay distinguishable) rather than risking an unkeyed create.
    try {
      raw = readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (raw === undefined) {
      // The high-water record survives every restore: a key this machine closed may never reserve a
      // conversation again, even when the receipt file itself was lost with the restored tree.
      if (this.highWater?.closed(basename(file))) return refusal("The conversation for this sendId no longer exists", 409);
      receipt = { threadId: randomUUID(), fingerprint: request.fingerprint, created: false };
      this.saveReceipt(file, receipt);
      raw = JSON.stringify(receipt);
      this.rememberReservation(receipt.threadId, file);
    } else {
      // Parsing and shape checks are also storage faults, but must surface a stable
      // status so callers can map them consistently instead of leaking a SyntaxError.
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return refusal("Invalid stored conversation creation receipt", 409);
      }
      receipt = parsed as Receipt;
      if (!TaskCreateReceipts.valid(receipt)) {
        return refusal("Invalid stored conversation creation receipt", 409);
      }
    }
    if (receipt.fingerprint !== request.fingerprint) return refusal("sendId already belongs to another new conversation request", 409);
    // A revoked key is closed for good. Refuse before looking the conversation up: a task record
    // that an older snapshot restored must not be handed out again under the same sendId.
    if (receipt.revoked) return refusal("The conversation for this sendId no longer exists", 409);
    const assertCurrent = () => this.assertReceiptCurrent(file, raw);
    const found = lookup(receipt.threadId);
    assertCurrent();
    if (found) {
      if (found.threadId !== receipt.threadId) return refusal("Conversation lookup returned another identity", 409);
      authorize(found.threadId);
      assertCurrent();
      if (!receipt.created) this.saveReceipt(file, { ...receipt, created: true });
      return { task: found, replayed: true };
    }
    // A receipt for a created task whose conversation is gone is a tombstone, not permission to
    // resurrect it.
    if (receipt.created) return refusal("The conversation for this sendId no longer exists", 409);
    const task = create(receipt.threadId);
    if (!task || task.threadId !== receipt.threadId) return refusal("Could not create the reserved conversation", 500);
    assertCurrent();
    this.saveReceipt(file, { ...receipt, created: true });
    return { task, replayed: false };
  }
}
