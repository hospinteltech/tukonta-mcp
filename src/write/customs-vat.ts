import { quotedRecordText } from "./document-language.js";
import { t, formatDate, formatDocumentNumber } from "../i18n/index.js";
import { inputDate } from "../tukonta/input-date.js";
import { z } from "zod";
import { resolveArticle } from "../tukonta/articles.js";
import { resourceIdSchema, TukontaError } from "../tukonta/client.js";
import { euros } from "./money.js";
import { upstreamRejection } from "./rejection.js";

export const customsArticle = "6990000000";
export const missingDua = () => t("customsVat.confirmThisExpenseEnterDua");

function normalizeDua(value: string) {
  return value.replace(/\s/gu, "").toUpperCase();
}

const duaPattern = /^(?:\d{2}ES[A-Z0-9]{14}|(?:LC|QZC|QRC|A01|A02)[A-Z0-9]+)$/;
export const customsVatSchema = z.strictObject({
  duaNumber: z.string().transform(normalizeDua).pipe(z.string().regex(duaPattern, {
    error: () => t("customsVat.enterValidDuaOrAdditional"),
  })).optional(),
  admissionDate: inputDate.optional(),
  supplierExpenseId: resourceIdSchema.optional(),
}).describe("Import VAT, DUA base");

type CustomsVat = z.output<typeof customsVatSchema>;

export const storedDuaFields = {
  dua_number: z.string().nullish().transform((value) => value ? normalizeDua(value) || undefined : undefined),
  dua_admission_date: z.string().nullish().transform((value) => value || undefined),
  dua_supplier_expense: z.string().nullish().transform((value) => value || undefined),
};

export function duaBody({ duaNumber, admissionDate, supplierExpenseId }: CustomsVat) {
  return {
    customs_vat: true as const,
    ...(duaNumber !== undefined && { dua_number: duaNumber }),
    ...(admissionDate !== undefined && { dua_admission_date: admissionDate }),
    ...(supplierExpenseId !== undefined && { dua_supplier_expense: supplierExpenseId }),
  };
}

export function expenseArticle(value: string | undefined, customsVat: boolean): ReturnType<typeof resolveArticle> {
  if (value === undefined) {
    return customsVat ? { code: customsArticle } : { error: t("customsVat.selectExpenseCategory") };
  }
  const article = resolveArticle("expense", value);
  return customsVat && "code" in article && article.code !== customsArticle
    ? { error: t("customsVat.importVatUseGastosNo") }
    : article;
}

export function duaValidation(line: {
  vat_rate: number; retention_rate: number; surcharge_rate: number; dua_number?: string; dua_admission_date?: string;
}, confirmed: boolean) {
  if (line.vat_rate <= 0) return t("customsVat.enterVatRateAbove0");
  if (line.retention_rate !== 0 || line.surcharge_rate !== 0) {
    return t("customsVat.importVatLineIncludesVat");
  }
  if (confirmed && (!line.dua_number || !line.dua_admission_date)) return missingDua();
  if (line.dua_number && !duaPattern.test(line.dua_number)) return t("customsVat.checkDuaNumberFormat");
  if (line.dua_admission_date && !z.iso.date().safeParse(line.dua_admission_date).success) return t("customsVat.checkDuaAcceptanceDate");
}

export function duaLabel(line: { dua_number?: string | null; dua_admission_date?: string | null; dua_supplier_expense?: string | null },
  base: number, vat: number) {
  const number = line.dua_number ? ` ${formatDocumentNumber(quotedRecordText(line.dua_number))}` : t("customsVat.numberStillMissing");
  const date = line.dua_admission_date ? t("customsVat.dated", { dua_admission_date: formatDate(line.dua_admission_date) }) : "";
  const related = line.dua_supplier_expense ? t("customsVat.relatedExpense", { dua_supplier_expense: quotedRecordText(line.dua_supplier_expense) }) : "";
  return t("customsVat.importVatDuaBaseExcluded", {
    number,
    date,
    value: euros.format(base),
    value2: euros.format(vat),
    related,
  });
}

export function expenseRejection(error: unknown, body: { expense_lines: Array<{ dua_supplier_expense?: string }> }) {
  const reason = upstreamRejection(error);
  if (!(error instanceof TukontaError) || error.status !== 400 ||
    !body.expense_lines.some((line) => line.dua_supplier_expense)) return reason;
  const hint = t("customsVat.checkRelatedDuaExpenseEnter");
  return reason ? `${reason} ${hint}` : hint;
}
