import { t } from "../i18n/index.js";
import { closeSync, fstatSync, futimesSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

const leaseMs = 30_000;

function ignoreMissing<T>(run: () => T): T | undefined {
  try { return run(); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function sameFile(a: Stats, b: Stats | undefined): boolean {
  return b !== undefined && a.dev === b.dev && a.ino === b.ino;
}

function processIsGone(pid: number): boolean {
  try { process.kill(pid, 0); } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  return false;
}

const ownerSchema = z.object({ pid: z.int().positive(), time: z.number() });

function removeAbandonedLock(path: string): void {
  const before = ignoreMissing(() => lstatSync(path));
  if (!before) return;
  if (!before.isFile()) throw new Error(t("fileLock.couldNotAccessLockFile"));
  const raw = ignoreMissing(() => readFileSync(path, "utf8"));
  if (raw === undefined) return;
  let owner: z.infer<typeof ownerSchema> | undefined;
  try { owner = ownerSchema.parse(JSON.parse(raw)); } catch { /* An interrupted creation may leave an empty lock. */ }
  // An empty legacy lock has no owner. Give a process opening a new lock time to publish its PID.
  const age = Date.now() - Math.max(before.mtimeMs, owner?.time ?? 0);
  if (age <= (owner || raw ? leaseMs : 250) && !(owner && processIsGone(owner.pid))) {
    return;
  }
  const current = ignoreMissing(() => lstatSync(path));
  if (sameFile(before, current) && current?.mtimeMs === before.mtimeMs) ignoreMissing(() => unlinkSync(path));
}

function acquire(path: string) {
  let fd: number;
  try { fd = openSync(path, "wx", 0o600); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    removeAbandonedLock(path);
    return;
  }
  const stat = fstatSync(fd);
  const ownsLock = () => sameFile(stat, ignoreMissing(() => lstatSync(path)));
  const release = () => {
    closeSync(fd);
    if (ownsLock()) ignoreMissing(() => unlinkSync(path));
  };
  try { writeFileSync(fd, JSON.stringify({ pid: process.pid, time: Date.now() })); }
  catch (error) { release(); throw error; }
  if (!ownsLock()) {
    release();
    return;
  }
  let lost = false;
  const heartbeat = setInterval(() => {
    try {
      if (!ownsLock()) lost = true;
      else futimesSync(fd, new Date(), new Date());
    } catch { lost = true; }
  }, leaseMs / 5).unref();
  return {
    assertOwner() {
      if (lost || !ownsLock()) throw new Error(t("fileLock.lockLeaseExpired"));
    },
    release() {
      clearInterval(heartbeat);
      release();
    },
  };
}

export async function lockFile(path: string, remaining: () => number, signal?: AbortSignal) {
  for (;;) {
    const budget = remaining();
    const lock = acquire(path);
    if (lock) return lock;
    await delay(Math.min(25, budget), undefined, { signal }).catch(() => remaining());
  }
}
