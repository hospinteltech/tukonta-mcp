import { t } from "../i18n/index.js";
import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { lockFile } from "./file-lock.js";

export function writeProfileFile(path: string, data: unknown, assertOwner: () => void) {
  const temp = join(dirname(path), `.config-${randomUUID()}.tmp`);
  try {
    const fd = openSync(temp, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(data, null, 2) + "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    assertOwner();
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

export async function lockProfileFile<T>(path: string, run: (assertOwner: () => void) => Promise<T>): Promise<T> {
  mkdirSync(dirname(path), { mode: 0o700, recursive: true });
  const deadline = Date.now() + 5000;
  const lock = await lockFile(path + ".lock", () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(t("profileFile.couldNotLockSettings"));
    return remaining;
  });
  try {
    return await run(lock.assertOwner);
  } finally { lock.release(); }
}
