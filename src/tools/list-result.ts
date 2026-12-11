import { t } from "../i18n/index.js";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { type CompanyContext, toolResult } from "./context.js";

export const listJsonByteLimit = 50_000;

type ListResult = {
  context: CompanyContext;
  items: unknown[];
  unparsed?: unknown[];
  returned: number;
  complete: boolean;
  nextOffset: number | null;
  stopReason: string;
};

type SizeLimited<Result> = Omit<Result, "complete" | "nextOffset" | "stopReason"> & {
  complete: false;
  nextOffset: number | null;
  stopReason: "size" | "list_changed" | "duplicate_ids" | "count_mismatch";
};

export function listToolResult<Result extends ListResult>(
  result: Result, offset: number, summarize: (page: Result | SizeLimited<Result>) => string,
  unparsedOffsets: readonly number[] = [],
): CallToolResult {
  const count = result.items.length + unparsedOffsets.length;
  const render = (page: Result | SizeLimited<Result>) => toolResult(summarize(page), page);
  const fits = ({ content }: CallToolResult) => {
    const json = content[1];
    return json.type === "text" && Buffer.byteLength(json.text, "utf8") <= listJsonByteLimit;
  };
  const full = render(result);
  if (count <= 1 || fits(full)) return full;

  const integrityFailure = result.stopReason === "list_changed" || result.stopReason === "duplicate_ids" || result.stopReason === "count_mismatch"
    ? result.stopReason : undefined;
  const prefix = (length: number): SizeLimited<Result> => {
    const nextOffset = offset + length;
    const unparsedCount = unparsedOffsets.filter((position) => position < nextOffset).length;
    const returned = length - unparsedCount;
    return {
      ...result,
      items: result.items.slice(0, returned),
      ...(result.unparsed && { unparsed: result.unparsed.slice(0, unparsedCount) }),
      complete: false, returned, nextOffset: integrityFailure ? null : nextOffset, stopReason: integrityFailure ?? "size",
    };
  };

  // Keep the first row even if it exceeds the budget. Every cut must advance the offset.
  let page = render(prefix(1));
  let low = 2;
  let high = count - 1;
  while (low <= high) {
    const length = Math.floor((low + high) / 2);
    const candidate = render(prefix(length));
    if (fits(candidate)) {
      page = candidate;
      low = length + 1;
    } else {
      high = length - 1;
    }
  }
  return page;
}

export function listIntegritySummary(stopReason: string) {
  if (stopReason === "list_changed") return t("listResult.listChanged");
  if (stopReason === "duplicate_ids") return t("listResult.duplicateIds");
  if (stopReason === "count_mismatch") return t("listResult.countMismatch");
}

export function sizeLimitSummary(nextOffset: number): string {
  return t("listResult.responseShortenedFitContinueOffset", { nextOffset });
}
