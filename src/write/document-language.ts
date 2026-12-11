import { languages, t, translate } from "../i18n/index.js";
import { z } from "zod";
import { documentDateNotes } from "../i18n/locales/document-dates.js";

export const translation = z.string().trim().min(1).optional().describe("Translation for chat");
export const keepOriginalText = z.boolean().optional().describe("Keep original on request");
export function quotedRecordText(text: string): string {
  const multiline = /[\r\n\p{Zl}\p{Zp}]/u.test(text);
  const visible = text.replaceAll("«", "‹").replaceAll("»", "›")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) => {
      const code = character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
      return "[U+" + code + "]" + (/[\n\p{Zl}\p{Zp}]/u.test(character) ? "\n  " : "");
    });
  return (multiline ? "\n  " : "") + "«" + visible + "»";
}

export function documentText(text: string, translated?: string): string {
  const quoted = text ? quotedRecordText(text) : "";
  return translated && translated !== text
    ? t("documentLanguage.document", { text: quoted, translated: quotedRecordText(translated) }) : quoted;
}

export function invoiceLanguageIssue(
  language: string, document: { description: string; note?: string | null; footer?: string | null; invoice_lines: { concept: string }[] },
) {
  const expected = language.split("-")[0].toLowerCase();
  if (expected !== "es" && expected !== "en") return;
  const fields = [
    ...document.invoice_lines.map(({ concept }) => ({ label: t("documentLanguage.lineText"), text: concept })),
    { label: t("documentLanguage.description"), text: document.description },
    { label: t("documentLanguage.note"), text: document.note ?? "" },
    { label: t("documentLanguage.invoiceFooter"), text: document.footer ?? "" },
  ];
  const field = fields.find(({ text }) => hasCyrillic(text));
  if (!field) return;
  const example = expected === "es" ? "Consultoría" : "Consulting";
  const languageName = expected === "es" ? t("documentLanguage.spanish") : t("documentLanguage.english");
  return t("documentLanguage.containsCyrillicWhileInvoice", { label: field.label, text: quotedRecordText(field.text), languageName }) +
    t("documentLanguage.translateExampleConsultingOrConfirm", { example });
}

export function expenseLanguageWarning(language: string, lines: { concept: string }[]): string {
  if (!/^(es|en)(-|$)/i.test(language) || !lines.some(({ concept }) => hasCyrillic(concept))) return "";
  const languageName = /^es/i.test(language) ? t("documentLanguage.spanishLanguage") : t("documentLanguage.englishLanguage");
  return t("documentLanguage.someExpenseLinesContainCyrillic", { languageName });
}

function hasCyrillic(text: string): boolean {
  return /\p{Script=Cyrillic}/u.test(text);
}

export function expenseDocumentDateNote(language: string, documentDate: string): string {
  const code = language.trim().toLowerCase().split(/[-_.@]/u, 1)[0];
  const date = documentDate.split("-").reverse().join(".");
  if (Object.hasOwn(documentDateNotes, code)) {
    return documentDateNotes[code as keyof typeof documentDateNotes].replace("{date}", date);
  }
  const primary = languages.find((language) => language === code);
  return translate(primary ?? "es", "createExpense.documentDate", { date: primary ? date : documentDate });
}
