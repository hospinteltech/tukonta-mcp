import { expect, test } from "vitest";
import { catalog } from "../src/tukonta/articles.js";

test("коды справочника Tukonta состоят из 10 цифр и уникальны среди всех статей", () => {
  const codes = [...Object.keys(catalog.expense), ...Object.keys(catalog.income)];
  expect(codes).toHaveLength(69);
  expect(codes.every((code) => /^\d{10}$/.test(code))).toBe(true);
  expect(new Set(codes).size).toBe(codes.length);
});
