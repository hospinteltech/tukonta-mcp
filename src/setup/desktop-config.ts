import { jsonConfig, record } from "./files.js";

type Property = { name: string; start: number; valueStart: number; valueEnd: number };

// Inspect direct properties of an already validated JSON object without serializing its values.
function properties(text: string, start: number) {
  const tokens = /"(?:\\.|[^"\\])*"|[{}\[\],:]|[^\s{}\[\],:"]+/gu;
  tokens.lastIndex = start + 1;
  const next = () => tokens.exec(text)!;
  const result: Property[] = [];
  for (let key = next(); key[0] !== "}"; key = next()) {
    next(); // colon
    let value = next();
    const valueStart = value.index;
    let depth = 0;
    for (;;) {
      if (value[0] === "{" || value[0] === "[") depth++;
      else if (value[0] === "}" || value[0] === "]") depth--;
      if (depth === 0) break;
      value = next();
    }
    result.push({ name: JSON.parse(key[0]), start: key.index, valueStart, valueEnd: tokens.lastIndex });
    if (next()[0] === "}") break;
  }
  return result;
}

function splice(text: string, start: number, end: number, value: string) {
  return text.slice(0, start) + value + text.slice(end);
}

function append(text: string, start: number, members: Property[], name: string, value: unknown) {
  const last = members.at(-1);
  const offset = last?.valueEnd ?? start + 1;
  const indent = last && /(?:^|\r?\n)([ \t]*)$/u.exec(text.slice(0, last.start));
  const separator = indent ? (text.includes("\r\n") ? "\r\n" : "\n") + indent[1] : " ";
  return splice(text, offset, offset, (last ? "," : "") + separator + JSON.stringify(name) + ": " + JSON.stringify(value));
}

export function editDesktopConfig(before: string | undefined, value: unknown) {
  if (before === undefined) return JSON.stringify({ mcpServers: { tukonta: value } }, null, 2) + "\n";
  const config = jsonConfig(before);
  record(config.mcpServers);
  const root = before.indexOf("{");
  const top = properties(before, root);
  const servers = top.filter(({ name }) => name === "mcpServers").at(-1);
  if (!servers) return value === undefined ? before : append(before, root, top, "mcpServers", { tukonta: value });
  const members = properties(before, servers.valueStart);
  const index = members.findIndex(({ name }) => name === "tukonta");
  if (index < 0) return value === undefined ? before : append(before, servers.valueStart, members, "tukonta", value);
  if (members.some(({ name }, position) => name === "tukonta" && position !== index)) throw new Error();
  const entry = members[index];
  if (value !== undefined) return splice(before, entry.valueStart, entry.valueEnd, JSON.stringify(value));
  const following = members[index + 1];
  const from = following ? entry.start : members[index - 1]?.valueEnd ?? entry.start;
  return splice(before, from, following?.start ?? entry.valueEnd, "");
}
