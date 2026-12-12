import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { normalizeNif } from "../src/tukonta/read/parties.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const taxId = /(?<![A-Za-z0-9])(?:ES[ .-]?)?(?:(?:X0?|[KLMYZ])[ .-]?(?:\d[ .-]?){7}[A-Z]|(?:\d[ .-]?){8}[A-Z]|[A-HJ-NP-SUVW][ .-]?(?:\d[ .-]?){7}[0-9A-J])(?![A-Za-z0-9])/gu;
const allowed = new Set([
  // Synthetic numbers used in fixtures, including intentional invalid input.
  "12345678A", "12345678Z",
  "A00000000", "A76549210",
  "B00000000", "B00000001", "B00000002", "B00000019",
  "B00000101", "B00000102", "B00000103", "B00000201", "B00000202", "B00000400", "B00000999",
  "B12345674", "B12345678", "B12345679", "B87654321", "B99999990", "B99999997",
  "G12345674", "G1234567D", "K1234567A", "K1234567L", "N12345674", "N1234567D", "P1234567A", "P1234567D",
  "X1234567I", "X1234567L", "X1234567M", "Y1234567L", "Y1234567X",
]);

function hasUnexpectedId(line: string) {
  return [...line.matchAll(taxId)].some(([id]) => !allowed.has(normalizeNif(id)));
}

test("checks normalized matches, including padded NIE and personal NIF", () => {
  const sample = "X01234567L K1234567L ES B-12.345.674";
  expect([...sample.matchAll(taxId)].map(([id]) => normalizeNif(id))).toEqual(["X1234567L", "K1234567L", "B12345674"]);
  expect(hasUnexpectedId(sample)).toBe(false);
  expect(hasUnexpectedId(["B", "7654", "3210"].join("-"))).toBe(true);
});

test("fixtures and scripts use only approved synthetic tax IDs", () => {
  const unexpected: string[] = [];
  for (const directory of ["test", "scripts"]) {
    for (const entry of readdirSync(join(root, directory), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || (directory === "test" && !/\.(json|mjs|ts)$/u.test(entry.name))) continue;
      const path = join(entry.parentPath, entry.name);
      const lines = readFileSync(path, "utf8").split(/\r?\n/u);
      for (const [index, line] of lines.entries()) {
        if (hasUnexpectedId(line)) {
          unexpected.push(relative(root, path) + ":" + (index + 1));
        }
      }
    }
  }
  expect(unexpected, "Unapproved tax ID at the reported file and line").toEqual([]);
});
