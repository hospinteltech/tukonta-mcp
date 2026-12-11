import { t } from "../i18n/index.js";
import { parse } from "smol-toml";
import { SetupError } from "./errors.js";
import { record, stringMap } from "./files.js";

function toml(text: string) {
  return parse(text.replace(/^\uFEFF/u, ""));
}

export function codexEntry(text = "", path?: string) {
  try {
    const { mcp_servers } = toml(text);
    return record(mcp_servers).tukonta;
  } catch (error) {
    throw new SetupError("parse-codex", t("codexConfig.couldNotParseCodexSettings"), path ? [path] : [], error);
  }
}

type Span = { start: number; end: number; text: string };
type Section = { start: number; headerEnd: number; kind: "server" | "env" | "child" | "other" };

function precedingTomlIsComplete(text: string) {
  try {
    toml(text);
    return true;
  } catch {
    return false;
  }
}

function sections(text: string) {
  const result: Section[] = [];
  for (const match of text.matchAll(/^\uFEFF?[\t ]*\[[^\r\n]*(?:\r?\n|$)/gmu)) {
    const start = match.index + (match[0].startsWith("\uFEFF") ? 1 : 0);
    if (!precedingTomlIsComplete(match[0]) || !precedingTomlIsComplete(text.slice(0, start))) continue;
    const entry = codexEntry(match[0]);
    const kind = entry === undefined ? "other" : Object.hasOwn(record(entry), "env") ? "env"
      : Object.keys(record(entry)).length === 0 ? "server" : "child";
    result.push({ start, headerEnd: match.index + match[0].length, kind });
  }
  return result;
}

function assignments(text: string, start: number, end: number) {
  const result: { start: number; end: number; values: Record<string, unknown> }[] = [];
  let statement = start;
  for (const line of text.slice(start, end).matchAll(/[^\n]*\n|[^\n]+$/gu)) {
    const offset = start + line.index;
    if (statement === offset && /^[\s]*(?:#|$)/u.test(line[0])) {
      statement += line[0].length;
      continue;
    }
    const finish = offset + line[0].length;
    const content = text.slice(statement, finish);
    if (!precedingTomlIsComplete(content)) continue;
    result.push({ start: statement, end: finish, values: toml(content) });
    statement = finish;
  }
  if (statement !== end) throw new Error();
  return result;
}

function quote(value: string) {
  // TOML basic strings share JSON's escapes except for DEL, which TOML also requires escaped.
  return JSON.stringify(value).replaceAll("\x7f", "\\u007f");
}

export function editCodex(
  source: string, change: {
    launch?: { command: string; args: string[] }; remove?: boolean; env?: Record<string, string>;
  },
) {
  const original = record(codexEntry(source));
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const blocks = sections(source);
  const patches: Span[] = [];
  let inserted = false;
  const originalEnv = stringMap(original.env);
  const nextEnv = change.env ?? originalEnv;
  const additions = Object.entries(nextEnv).filter(([name]) => !Object.hasOwn(originalEnv, name));
  const lines = (values: [string, string][], prefix = "") =>
    values.map(([key, value]) => `${prefix}${quote(key)} = ${quote(value)}${newline}`).join("");
  for (const [index, section] of blocks.entries()) {
    if (section.kind === "other") continue;
    const end = blocks[index + 1]?.start ?? source.length;
    const entries = assignments(source, section.headerEnd, end);
    if (change.remove) {
      patches.push({ start: section.start, end: section.headerEnd, text: "" });
      for (const entry of entries) patches.push({ ...entry, text: "" });
      continue;
    }
    if (change.launch && section.kind === "server") {
      const { command, args } = change.launch;
      const leading = source[section.headerEnd - 1] === "\n" ? "" : newline;
      patches.push({ start: section.headerEnd, end: section.headerEnd,
        text: `${leading}command = ${quote(command)}${newline}args = [${args.map(quote).join(", ")}]${newline}` });
      inserted = true;
    }
    if (additions.length && section.kind === "env") {
      const leading = source[section.headerEnd - 1] === "\n" ? "" : newline;
      patches.push({ start: section.headerEnd, end: section.headerEnd,
        text: leading + lines(additions.splice(0)) });
    }
    for (const entry of entries) {
      const [name] = Object.keys(entry.values);
      if (section.kind === "server" && change.launch && (name === "command" || name === "args")) {
        patches.push({ ...entry, text: "" });
      }
      if (section.kind === "env" && change.env && nextEnv[name] !== originalEnv[name]) {
        patches.push({ ...entry, text: Object.hasOwn(nextEnv, name) ? lines([[name, nextEnv[name]]]) : "" });
      }
      if (section.kind === "server" && name === "env" && change.env) {
        const env = Object.entries(stringMap(entry.values.env));
        if (!additions.length && !env.some(([key, value]) => nextEnv[key] !== value)) continue;
        const remaining = env.filter(([key]) => Object.hasOwn(nextEnv, key)).map(([key]): [string, string] => [key, nextEnv[key]]);
        patches.push({ ...entry, text: lines([...remaining, ...additions.splice(0)], "env.") });
      }
    }
  }

  // Insert before an existing assignment that begins at the same offset.
  let offset = 0;
  let result = "";
  for (const patch of patches.sort((a, b) => a.start - b.start || a.end - b.end)) {
    if (patch.start < offset) throw new Error();
    result += source.slice(offset, patch.start) + patch.text;
    offset = patch.end;
  }
  result += source.slice(offset);
  if (change.launch && !inserted) {
    const { command, args } = change.launch;
    const leading = result && !result.endsWith("\n") ? newline : "";
    result += `${leading}[mcp_servers.tukonta]${newline}command = ${quote(command)}${newline}args = [${args.map(quote).join(", ")}]${newline}`;
  }
  if (additions.length) {
    const leading = result && !result.endsWith("\n") ? newline : "";
    result += `${leading}[mcp_servers.tukonta.env]${newline}` + lines(additions);
  }
  const actual = codexEntry(result);
  if (change.remove && actual !== undefined) throw new Error();
  if (change.launch && (record(actual).command !== change.launch.command ||
      JSON.stringify(record(actual).args) !== JSON.stringify(change.launch.args))) throw new Error();
  const actualEnv = stringMap(record(actual).env);
  if (!change.remove && (Object.keys(actualEnv).length !== Object.keys(nextEnv).length ||
    Object.entries(nextEnv).some(([name, value]) => actualEnv[name] !== value))) throw new Error();
  return result;
}
