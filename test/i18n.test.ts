import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import ts from "typescript";
import { formatDocumentNumber, formatNumber, resolveLanguage, t, withLanguage, type MessageKey } from "../src/i18n/index.js";
import { en } from "../src/i18n/locales/en.js";
import { locales } from "../src/i18n/locales/index.js";
import { expenseDocumentDateNote } from "../src/write/document-language.js";

const placeholders = (text: string) => [...new Set(text.match(/\{[a-zA-Z][a-zA-Z0-9_]*\}/gu))].sort();

test.each(Object.entries(locales))("%s has the complete English message and parameter set", (_language, dictionary) => {
  expect(Object.keys(dictionary).sort()).toEqual(Object.keys(en).sort());
  for (const [key, message] of Object.entries(dictionary)) {
    expect(message.trim(), key).not.toBe("");
    expect(placeholders(message), key).toEqual(placeholders(en[key as MessageKey]));
  }
});

test("Basque document number placeholders have no attached suffix", () => {
  const suffix = /\{(?:number|documentNumber|expenseNumber|document_number|last)\}-?\p{L}/u;
  const keys = Object.entries(locales.eu).filter(([, message]) => suffix.test(message)).map(([key]) => key);
  expect(keys).toEqual([]);
});

const sourceFiles = readdirSync(new URL("../src/", import.meta.url), { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith(".ts") && !entry.parentPath.endsWith(join("i18n", "locales")));

test("only the 0.2.0 and 0.2.1 launcher messages contain Cyrillic outside dictionaries", () => {
  const matches = sourceFiles.flatMap(({ name, parentPath }) => {
    const path = join(parentPath, name);
    return readFileSync(path, "utf8").split(/\r?\n/u)
      .filter((line) => /\p{Script=Cyrillic}/u.test(line))
      .map((line) => ({ path, line }));
  });
  const path = fileURLToPath(new URL("../src/setup/install.ts", import.meta.url));
  expect(matches).toEqual([
    { path, line: 'if (!/^version-[a-zA-Z0-9]+$/.test(version)) throw new Error("Не удалось запустить Tukonta.");' },
    { path, line: '  launcher.replace("Не удалось запустить Tukonta.", "Не удалось запустить коннектор."),' },
  ]);
});

const dynamicPluralKeys = [
  "partyChange.invoiceCount.one", "partyChange.invoiceCount.few", "partyChange.invoiceCount.other",
  "partyChange.incomeCount.one", "partyChange.incomeCount.few", "partyChange.incomeCount.other",
  "partyChange.expenseCount.one", "partyChange.expenseCount.few", "partyChange.expenseCount.other",
] as const satisfies readonly MessageKey[];

test("every message key is referenced in src or used for a dynamic plural", () => {
  const used = new Set<string>(dynamicPluralKeys);
  function visit(node: ts.Node) {
    if (ts.isStringLiteralLike(node)) used.add(node.text);
    ts.forEachChild(node, visit);
  }
  for (const { name, parentPath } of sourceFiles) {
    visit(ts.createSourceFile(name, readFileSync(join(parentPath, name), "utf8"), ts.ScriptTarget.Latest));
  }
  expect(Object.keys(en).filter((key) => !used.has(key))).toEqual([]);
});

const sharedLabels = ["common.production", "common.sandbox", "party.fax"] as const satisfies readonly MessageKey[];

const unchangedLabels = {
  es: [
    ...sharedLabels,
    "expense.pdfBytes",
    "expense.total",
    "expenseUpdate.total",
    "income.total",
    "income.totalInParentheses",
    "invoiceCorrections.total",
    "invoiceDraft.total",
    "invoiceEmail.total",
    "invoicePayment.total",
    "no",
    "recordPayment.numberedDocument",
  ],
  eu: sharedLabels,
} as const satisfies Record<"es" | "eu", readonly MessageKey[]>;

test.each(["es", "eu"] as const)("%s translates every message except the listed shared labels", (language) => {
  const keys = Object.keys(en) as MessageKey[];
  const unchanged = keys.filter((key) => locales[language][key] === en[key]);
  expect(unchanged.sort()).toEqual([...unchangedLabels[language]].sort());
});

test.each([
  ["es", "1234,50\u00a0€"],
  ["eu", "1.234,50\u00a0€"],
] as const)("%s uses the regional EUR format", (language, expected) => {
  expect(withLanguage(language, () => formatNumber(1234.5, { style: "currency", currency: "EUR" }))).toBe(expected);
});

test("language precedence follows environment, profiles, setup locale and system defaults", () => {
  const dir = mkdtempSync(join(tmpdir(), "tukonta-i18n-"));
  const path = join(dir, "profiles.json");
  try {
    writeFileSync(path, JSON.stringify({ default: null, companies: {}, language: "ru" }));
    const settings = { path, systemLocale: "en-GB" };
    expect(resolveLanguage({ ...settings, env: {} })).toBe("ru");
    expect(resolveLanguage({ ...settings, env: { TUKONTA_MCP_LANG: "en" } })).toBe("en");
    expect(resolveLanguage({ ...settings, env: { TUKONTA_MCP_LANG: "es" } })).toBe("es");
    writeFileSync(path, JSON.stringify({ default: null, companies: {}, language: "es" }));
    expect(resolveLanguage({ ...settings, env: { LANG: "ru_RU.UTF-8" }, setup: true })).toBe("es");

    writeFileSync(path, JSON.stringify({ default: null, companies: {} }));
    const shell = { ...settings, env: { LANG: "ru_RU.UTF-8" } };
    expect(resolveLanguage(shell)).toBe("en");
    expect(resolveLanguage({ ...shell, setup: true })).toBe("ru");
    expect(resolveLanguage({ ...shell, env: { ...shell.env, LC_ALL: "en_GB.UTF-8" }, setup: true })).toBe("en");
    expect(resolveLanguage({ path, env: {}, systemLocale: "ru-RU" })).toBe("ru");
    expect(resolveLanguage({ path, env: {}, systemLocale: "eu-ES" })).toBe("eu");
    expect(resolveLanguage({ path, env: {}, systemLocale: "fr-FR" })).toBe("en");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent operations keep their locale and use it to format EUR", async () => {
  const [english, russian] = await Promise.all((["en", "ru"] as const).map((language) =>
    withLanguage(language, async () => {
      await Promise.resolve();
      const value = formatNumber(1234.5, { style: "currency", currency: "EUR" });
      return t("income.total", { value });
    })));
  expect(english).toBe("Total: €1,234.50.");
  expect(russian.replace(/\s/gu, " ")).toBe("Итог — 1 234,50 €.");
});

test.each([
  ["en", "No. S-12"], ["es", "n.º S-12"], ["eu", "S-12 zk."], ["ru", "№S-12"],
] as const)("formats a document number in %s", (language, expected) => {
  expect(withLanguage(language, () => formatDocumentNumber("S-12"))).toBe(expected);
});

test.each([
  ["ca", "Data del document"], ["de", "Belegdatum"], ["en", "Document date"], ["es", "Fecha del documento"],
  ["eu", "Dokumentuaren data"], ["fr-FR", "Date du document "], ["gl", "Data do documento"], ["it", "Data del documento"],
  ["pt-PT", "Data do documento"], ["ru", "Дата документа"], ["uk", "Дата первинного документа"],
])("writes a date note for document language %s", (language, label) => {
  expect(withLanguage("ru", () => expenseDocumentDateNote(language, "2026-11-15"))).toBe(label + ": 15.11.2026.");
});

test("writes a Spanish date note with an ISO date for an unsupported document language", () => {
  expect(withLanguage("ru", () => expenseDocumentDateNote("nl", "2026-11-15"))).toBe("Fecha del documento: 2026-11-15.");
});
