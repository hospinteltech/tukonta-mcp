import { readFileSync, statSync } from "node:fs";

type RecordValue = Record<string, unknown>;

export function record(value: unknown): RecordValue {
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error();
  return value as RecordValue;
}

export function stringMap(value: unknown): Record<string, string> {
  const values = Object.entries(record(value));
  if (values.some(([, item]) => typeof item !== "string")) throw new Error();
  return Object.fromEntries(values) as Record<string, string>;
}

export function readText(path: string) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function isDirectory(path: string) {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

export function jsonConfig(text: string | undefined) {
  return text === undefined ? {} : record(JSON.parse(text.replace(/^\uFEFF/u, "")));
}
