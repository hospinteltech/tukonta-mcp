import { beforeEach, expect, test, vi } from "vitest";
import { readExpensePdf } from "../src/write/expense-pdf.js";

const { realpath } = vi.hoisted(() => ({ realpath: vi.fn(async (path: string) => path) }));
vi.mock("node:fs/promises", async (original) => ({ ...await original<object>(), realpath }));
vi.mock("node:path", async (original) => {
  const path = await original<typeof import("node:path")>();
  return { ...path, ...path.win32 };
});

beforeEach(() => realpath.mockClear());

test.each([String.raw`\\server\share\file.pdf`, String.raw`\\?\C:\file.pdf`, "//server/share/file.pdf"])(
  "отклоняет путь Windows %s до realpath", async (path) => {
    await expect(readExpensePdf(path)).rejects.toThrow();
    expect(realpath).not.toHaveBeenCalled();
  },
);
