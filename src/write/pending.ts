import { t } from "../i18n/index.js";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { lockFile } from "../config/file-lock.js";
import { environmentSchema } from "../config/index.js";
import { timeRemaining, TukontaError, type RequestContext } from "../tukonta/client.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const pendingSchema = z.strictObject({
  operationId: z.uuid(), tool: z.string().min(1), profile: z.string().min(1), env: environmentSchema,
  companyId: z.string().min(1), businessKey: z.string().regex(/^[a-f0-9]{64}(?::[a-f0-9]{64})?$/u), targetId: z.string().min(1).optional(),
  before: digest.optional(), expected: digest.optional(), requestHash: digest.optional(),
  formRequired: z.boolean().optional(),
  acknowledged: z.literal(true).optional(),
  evidence: z.record(z.string(), digest.or(z.array(digest))).optional(),
  time: z.iso.datetime(), state: z.enum(["sent", "unknown"]),
});
export type PendingOperation = z.infer<typeof pendingSchema>;

export function businessKey(group: string, ...parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify([group, ...parts])).digest("hex");
}

export function sameBusinessKey(entry: PendingOperation, key: string): boolean {
  return entry.businessKey.split(":")[0] === key;
}

export function idsInSnapshot(ids: readonly string[], hashes: readonly string[]): string[] {
  const snapshot = new Set(hashes);
  return ids.filter((id) => snapshot.has(businessKey("id", id)));
}

export function snapshotIds(ids: readonly string[]): string[] {
  return ids.map((id) => businessKey("id", id));
}

export function creationSnapshot(ids: readonly string[]): string {
  return businessKey("creation-before", [...ids].sort());
}

export function createdCandidate<T>(
  entry: PendingOperation, records: T[], id: (item: T) => string,
): { state: "done"; item: T } | { state: "not_found" | "unknown" } {
  if (!entry.before || !entry.expected) return { state: "unknown" };
  const ids = records.map(id);
  if (new Set(ids).size !== ids.length) return { state: "unknown" };
  if (creationSnapshot(ids) === entry.before) return { state: "not_found" };
  const added = records.filter((_, index) => creationSnapshot(ids.filter((_, n) => n !== index)) === entry.before);
  return added.length === 1 ? { state: "done", item: added[0] } : { state: "unknown" };
}

export class JournalError extends Error {
  constructor(readonly archive?: string) {
    super(archive ? t("pending.unreadableJournalArchived", { archive }) : t("pending.couldNotSavePendingOperation"));
  }
}

function storage<T>(run: () => T): T {
  try { return run(); } catch (error) {
    throw error instanceof JournalError ? error : new JournalError();
  }
}

function ignoreMissing<T>(run: () => T): T | undefined {
  try { return run(); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function readIfPresent(path: string): string | undefined {
  return ignoreMissing(() => readFileSync(path, "utf8"));
}

function syncDirectory(directory: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(directory, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function save(directory: string, path: string, data: unknown, assertOwner: () => void): void {
  const temp = join(directory, `pending-${randomUUID()}.tmp`);
  try {
    const fd = openSync(temp, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(data) + "\n");
      fsyncSync(fd);
    } finally { closeSync(fd); }
    assertOwner();
    renameSync(temp, path);
    syncDirectory(directory);
  } finally { ignoreMissing(() => unlinkSync(temp)); }
}

const receiptSchema = z.strictObject({ time: z.iso.datetime(), recipientHash: digest });
type Receipt = z.infer<typeof receiptSchema>;
const receiptFile = "email-receipts.json";
const receiptKey = (env: string, companyId: string, invoiceId: string) => businessKey("email-receipt", env, companyId, invoiceId);

function loadReceipts(directory: string): Record<string, Receipt> {
  const raw = readIfPresent(join(directory, receiptFile));
  return raw === undefined ? {} : z.record(digest, receiptSchema).parse(JSON.parse(raw));
}

export type PendingChanges = {
  entries: readonly PendingOperation[];
  save(entry: PendingOperation): void;
  receipt(env: string, companyId: string, invoiceId: string): Receipt | undefined;
  saveReceipt(env: string, companyId: string, invoiceId: string, receipt: Receipt): void;
  remove(entry: PendingOperation): void;
};

export class PendingJournal {
  #warning?: () => string;

  constructor(private readonly directory = join(homedir(), ".local", "state", "tukonta-mcp")) {}

  generation(): string | undefined {
    return storage(() => readIfPresent(join(this.directory, "pending-generation.json")));
  }

  takeWarning(): string | undefined {
    const warning = this.#warning;
    this.#warning = undefined;
    return warning?.();
  }

  #load(path: string, assertOwner: () => void): PendingOperation[] {
    const raw = readIfPresent(path);
    const entries: PendingOperation[] = [];
    if (raw !== undefined) {
      let records: unknown;
      try { records = JSON.parse(raw); } catch { /* Preserve the unreadable file as-is. */ }
      const quarantine = join(this.directory, `pending.broken-${Date.now()}-${randomUUID()}.json`);
      if (Array.isArray(records)) {
        const invalid: unknown[] = [];
        for (const record of records) {
          const row = pendingSchema.safeParse(record);
          if (row.success) entries.push(row.data);
          else invalid.push(record);
        }
        if (invalid.length) {
          save(this.directory, quarantine, invalid, assertOwner);
          save(this.directory, path, entries, assertOwner);
          this.#warning = () => t("pending.journalCorruptCheckPendingOperations");
        }
      } else {
        // Publish the new generation under the lock before the damaged file disappears.
        save(this.directory, join(this.directory, "pending-generation.json"), randomUUID(), assertOwner);
        assertOwner();
        renameSync(path, quarantine);
        syncDirectory(this.directory);
        throw new JournalError(quarantine);
      }
    }

    return entries;
  }

  async locked<T>(request: RequestContext, run: (changes: PendingChanges) => Promise<T> | T): Promise<T> {
    const { directory } = this;
    storage(() => mkdirSync(directory, { recursive: true, mode: 0o700 }));
    const lock = await lockFile(join(directory, "pending.lock"), () => timeRemaining(request), request.signal).catch((error: unknown) => {
      if (error instanceof TukontaError) throw error;
      throw new JournalError();
    });
    const { assertOwner } = lock;
    try {
      const path = join(directory, "pending.json");
      let entries = storage(() => this.#load(path, assertOwner));
      const change = (next: PendingOperation[]) => storage(() => {
        save(directory, path, next, assertOwner);
        entries = next;
      });
      const without = (entry: PendingOperation) => entries.filter((row) =>
        row.operationId !== entry.operationId || row.tool !== entry.tool);
      return await run({
        get entries() { return entries; },
        save: (entry) => change([...without(entry), pendingSchema.parse(entry)]),
        receipt: (env, companyId, invoiceId) => storage(() => loadReceipts(directory)[receiptKey(env, companyId, invoiceId)]),
        saveReceipt: (env, companyId, invoiceId, receipt) => storage(() => {
          const receipts = loadReceipts(directory);
          receipts[receiptKey(env, companyId, invoiceId)] = receiptSchema.parse(receipt);
          save(directory, join(directory, receiptFile), receipts, assertOwner);
        }),
        remove: (entry) => change(without(entry)),
      });
    } finally {
      storage(lock.release);
    }
  }
}
