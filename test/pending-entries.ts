import { existsSync, readFileSync } from "node:fs";
import type { PendingOperation } from "../src/write/pending.js";

export function pendingEntries(path: string): PendingOperation[] {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as PendingOperation[] : [];
}
