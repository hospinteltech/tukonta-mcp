import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { expect } from "vitest";

export function expectJsonToolResult(result: CallToolResult, contentLength = 2): CallToolResult {
  expect(JSON.stringify(result)).not.toMatch(/tuk_/i);
  if (result.structuredContent !== undefined) {
    expect(result.content).toHaveLength(contentLength);
    const [summary, json] = result.content;
    if (summary?.type !== "text") throw new Error("Ожидалась сводка в первом текстовом блоке");
    if (json?.type !== "text") throw new Error("Ожидался JSON в текстовом блоке");
    expect(result.structuredContent.summary).toBe(summary.text);
    expect(JSON.parse(json.text)).toEqual(result.structuredContent);
    expect(json.text).toBe(JSON.stringify(result.structuredContent));
  } else {
    expect(result.isError).toBe(true);
  }
  return result;
}
