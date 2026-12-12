import { t, currentLanguage, formatDate, formatNumber, formatDecimal, formatDocumentNumber } from "../i18n/index.js";
import { companyActivities } from "../tukonta/company.js";
import { inputDate } from "../tukonta/input-date.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { documentFields, optionalMoney } from "../tukonta/read/documents.js";
import { normalizeNif } from "../tukonta/read/parties.js";
import { getProvider } from "../tukonta/read/providers.js";
import { articleLabel, knownArticleCode } from "../tukonta/articles.js";
import { resourceIdSchema, TukontaError, type RequestContext, type TukontaClient } from "../tukonta/client.js";
import { customsArticle, customsVatSchema, duaBody, duaLabel, storedDuaFields } from "./customs-vat.js";
import { quotedRecordText, documentText, expenseLanguageWarning, translation } from "./document-language.js";
import { decimalVatRate } from "./invoice-draft.js";
import { standardSurcharge } from "./invoice-fields.js";
import { cents, euros, multiplyCents } from "./money.js";
import { createdPartySchema, searchExactNif } from "./party.js";

const text = z.string().trim().min(1).refine((value) => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value));
const money = z.number().refine((amount) =>
  Number.isSafeInteger(cents(amount)) && cents(amount) / 100 === amount,
{ error: () => t("expense.enterAmountEurosCent") });
const retentionRange = () => t("expense.enterIrpfWithholdingRate0");

const expensePayment = z.strictObject({
  date: inputDate.describe("Payment or due date"),
  amount: money,
  paid: z.boolean().describe("Payment completed"),
});


export const expenseInput = z.strictObject({
  confirm: z.boolean().optional().describe("Create as confirmed"),
  providerId: resourceIdSchema.optional(),
  providerNif: text.optional(),
  expenseNumber: text,
  date: inputDate,
  lines: z.array(z.strictObject({
    concept: text,
    conceptTranslation: translation,
    amount: money.describe("VAT-exclusive base"),
    expenseType: text.optional().describe("Category"),
    customsVat: customsVatSchema.optional(),
    vatRate: z.number().min(0).max(100),
    retentionRate: z.number().min(0, { error: retentionRange }).max(100, { error: retentionRange }).describe("IRPF, %")
      .default(0),
    surchargeRate: z.number().min(0).max(100).default(0).describe("Equivalence surcharge, %"),
    imputation: z.number().min(0).max(100).default(100).describe("Accounting allocation, %"),
  })).min(1),
  total: money.describe("Amount due"),
  note: z.string().trim().optional(),
  epigraph: text.optional(),
  foreignPurchase: z.boolean().optional().describe("Purchase in the supplier's country"),
  paid: z.boolean().optional().describe("Paid in full"),
  paidDate: inputDate.optional().describe("When paid. Defaults to the expense date"),
  dueDate: inputDate.optional().describe("Due date for full amount"),
  payments: z.array(expensePayment).min(1).optional(),
  moveToActivityStart: z.boolean().optional().describe("Shift date with consent"),
  allowDuplicate: z.boolean().optional().describe("Allow a duplicate only if requested"),
  pdfPath: z.string().min(1).optional().describe("Full path to a PDF in your home or temporary folder"),
  attachPdf: z.boolean().optional().describe("Request an upload link"),
});

export type ExpenseInput = z.output<typeof expenseInput>;
export type ExpenseDocument = {
  providerId: string; providerNif?: string; number: string; date: string; totalCents: number;
  linesFingerprint?: string; paymentsFingerprint?: string; imputationFingerprints?: string[];
  foreignPurchase?: boolean; issued?: true;
  noteFingerprint: string; epigraphFingerprint?: string;
};
const idSchema = createdPartySchema.shape.id.pipe(resourceIdSchema);
export const createdExpenseSchema = z.object({ id: idSchema, issued: z.boolean() });
export const attachedPdfSchema = z.object({
  id: idSchema, file_name: z.string().min(1), file_size: z.string().min(1), mime_type: z.literal("application/pdf"),
});

export function expenseAttachment({ id, file_name, file_size, mime_type }: z.output<typeof attachedPdfSchema>) {
  return { attachmentId: id, fileName: file_name, fileSize: file_size, mimeType: mime_type };
}

export function isInvestment(expenseType: string | undefined) {
  return expenseType?.startsWith("2") ?? false;
}

type TaxableExpenseLine = {
  amount: number; vat_rate: number; retention_rate?: number; surcharge_rate?: number; customs_vat?: boolean;
};

export function expenseLineTotals({
  amount, vat_rate, retention_rate = 0, surcharge_rate = 0, customs_vat,
}: TaxableExpenseLine) {
  const baseCents = cents(amount);
  return {
    baseCents, vatCents: multiplyCents(baseCents, vat_rate),
    retentionCents: customs_vat ? 0 : multiplyCents(baseCents, retention_rate),
    surchargeCents: customs_vat ? 0 : multiplyCents(baseCents, surcharge_rate),
  };
}

export function calculateExpenseTotals(input: TaxableExpenseLine[]) {
  const lines = input.map(expenseLineTotals);
  const absoluteCents = lines.reduce((sum, line) =>
    sum + Math.abs(line.baseCents) + Math.abs(line.vatCents) + Math.abs(line.retentionCents) + Math.abs(line.surchargeCents), 0);
  if (!Number.isSafeInteger(absoluteCents)) return;
  const baseCents = lines.reduce((sum, line, index) => sum + (input[index].customs_vat ? 0 : line.baseCents), 0);
  const vatCents = lines.reduce((sum, line) => sum + line.vatCents, 0);
  const retentionCents = lines.reduce((sum, line) => sum + line.retentionCents, 0);
  const surchargeCents = lines.reduce((sum, line) => sum + line.surchargeCents, 0);
  return { lines, baseCents, vatCents, retentionCents, surchargeCents,
    totalCents: baseCents + vatCents + surchargeCents - retentionCents };
}

function expenseRates({ vatRate, retentionRate, surchargeRate, imputation }: ExpenseInput["lines"][number]) {
  return {
    vat_rate: decimalVatRate(vatRate), imputation: decimalVatRate(imputation),
    ...(retentionRate > 0 && { retention_rate: decimalVatRate(retentionRate) }),
    ...(surchargeRate > 0 && { surcharge_rate: decimalVatRate(surchargeRate) }),
  };
}

export function expenseTotals(input: ExpenseInput) {
  const totals = calculateExpenseTotals(input.lines.map((line) => ({
    amount: line.amount, customs_vat: Boolean(line.customsVat), ...expenseRates(line),
  })));
  if (!totals) return;
  return { ...totals, differenceCents: cents(input.total) - totals.totalCents,
    lines: totals.lines.map((line, index) => ({ ...line,
      investment: !input.lines[index].customsVat && isInvestment(input.lines[index].expenseType),
    })),
  };
}

export function expensePaymentPlan(input: ExpenseInput, totalCents: number, documentDate: string) {
  const { paid, paidDate, dueDate, payments } = input;
  if (paidDate && !paid) return { error: t("expense.providePaymentDateWhenExpense") };
  if ((paid && (dueDate || payments)) || (dueDate && payments)) {
    return { error: t("expense.chooseOnePaymentOptionPaid") };
  }
  const wholeAmount = (date: string, paid: boolean) => [{ date, amount: totalCents / 100, paid }];
  const transactions = payments ?? (paid ? wholeAmount(paidDate ?? documentDate, true) : dueDate ? wholeAmount(dueDate, false) : undefined);
  if (transactions && (transactions.some(({ amount }) => amount < 0) ||
    transactions.reduce((sum, payment) => sum + BigInt(cents(payment.amount)), 0n) !== BigInt(totalCents))) {
    return { error: t("expense.paymentsMustAddUpExpense") };
  }
  return { transactions, schedule: transactions ?? wholeAmount(input.date, false) };
}

export function expenseBody(input: ExpenseInput, providerId: string, transactions?: z.infer<typeof expensePayment>[]) {
  return {
    provider: providerId,
    issued: input.confirm === true,
    date: input.date,
    expense_number: input.expenseNumber,
    expense_lines: input.lines.map((line) => ({
      concept: line.concept, amount: line.amount, expense_type: line.customsVat ? customsArticle : line.expenseType,
      ...expenseRates(line),
      ...(!line.customsVat && isInvestment(line.expenseType) && { investment: true }),
      ...(line.customsVat && duaBody(line.customsVat)),
    })),
    ...(input.note && { note: input.note }),
    ...(input.epigraph && { epigraph: input.epigraph }),
    ...(input.foreignPurchase !== undefined && { is_purchased_in_foreign_provider_country: input.foreignPurchase }),
    ...(transactions && { transactions }),
  };
}

export async function resolveProvider(
  input: Pick<ExpenseInput, "providerId" | "providerNif">, client: TukontaClient, request: RequestContext,
) {
  const normalized = normalizeNif(input.providerNif ?? "");
  if (Boolean(input.providerId) === Boolean(input.providerNif) || (input.providerNif && !normalized)) {
    return { error: t("expense.provideIdOrNifOne") } as const;
  }
  let id = input.providerId;
  if (!id) {
    const matches = await searchExactNif(client, normalized, request, ["provider"]);
    if (!matches) return { error: t("expense.couldNotCheckEntireSupplier") } as const;
    if (matches.length === 0) return { error: t("expense.noSupplierMatchesThisNif") } as const;
    if (matches.length > 1) return { error: t("expense.severalSuppliersShareThisNif") } as const;
    id = matches[0].id;
  }
  const provider = await getProvider(client, id, request).catch((error: unknown) => {
    if (error instanceof TukontaError && error.code === "not_found") return undefined;
    throw error;
  });
  if (!provider) return { error: t("expense.supplierNotFoundThisTukonta") } as const;
  const nif = provider.cif || undefined;
  if (provider.id !== id || (normalized && normalized !== normalizeNif(nif ?? ""))) {
    return { error: t("expense.supplierDetailsChangedCheckRecord") } as const;
  }
  const name = provider.business_name || [provider.name, provider.surname_1, provider.surname_2].filter(Boolean).join(" ")
    || provider.trade_name || t("companies.unnamed");
  return { provider: { id, name, nif, country: provider.country_code?.trim().toUpperCase() || undefined } };
}

const expenseRecord = z.object({
  id: idSchema,
  date: documentFields.date,
  expense_number: z.string().nullish(),
  total_amount: documentFields.total_amount,
  provider: z.object({ id: idSchema.nullish(), cif: z.string().nullish() }).nullish(),
});

function documentMatch(record: z.infer<typeof expenseRecord>, document: ExpenseDocument): boolean | undefined {
  if (record.expense_number !== document.number || record.date !== document.date ||
      cents(record.total_amount) !== document.totalCents) return false;
  if (record.provider?.id) return record.provider.id === document.providerId;
  const nif = normalizeNif(record.provider?.cif ?? "");
  if (nif && document.providerNif) return nif === document.providerNif;
}

export async function findExpenseMatches(client: TukontaClient, document: ExpenseDocument, request: RequestContext) {
  const page = await client.listAll("/expenses/", { minDate: document.date, maxDate: document.date, order: "asc" },
    { ...request, maxItems: Number.MAX_SAFE_INTEGER }, expenseRecord);
  if (!page.complete) return;
  const matches: string[] = [];
  for (const record of page.items) {
    const matchesDocument = documentMatch(record, document);
    if (matchesDocument === undefined) return;
    if (matchesDocument) matches.push(record.id);
  }
  return matches.sort();
}

const comparisonRate = z.number().min(0).max(1);
const comparisonLine = z.object({
  concept: z.string().optional(), expense_type: z.unknown(), retention_rate: comparisonRate.nullish(),
  surcharge_rate: comparisonRate.nullish(), investment: z.boolean().nullish(),
  customs_vat: z.boolean().nullish(), ...storedDuaFields,
  amount: optionalMoney.catch(undefined), vat_rate: comparisonRate.nullish().catch(undefined), imputation: comparisonRate.nullish(),
});
const comparisonPayment = z.object({
  date: z.iso.date().nullish(), due_date: z.iso.date().nullish(), amount: documentFields.total_amount, paid: z.boolean(),
});
const comparisonFields = z.object({
  expense_lines: z.array(comparisonLine).nullish(),
  transactions: z.array(comparisonPayment).nullish(),
  is_purchased_in_foreign_provider_country: z.boolean().nullish(),
});
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const missingImputation = digest(null);
const fullImputation = digest(1);

function fieldFingerprints({
  expense_lines, transactions, is_purchased_in_foreign_provider_country,
}: z.infer<typeof comparisonFields>) {
  const lines = expense_lines?.map(({ concept, expense_type, retention_rate, surcharge_rate, investment, customs_vat, dua_number,
    dua_admission_date, dua_supplier_expense, amount, vat_rate }) => {
    const code = knownArticleCode("expense", expense_type);
    if (!concept || amount == null || vat_rate == null || !code) return;
    return [concept.trim().normalize(), cents(amount), vat_rate, retention_rate ?? 0, surcharge_rate ?? 0,
      code, investment ?? isInvestment(code), ...(customs_vat ? [true, dua_number, dua_admission_date, dua_supplier_expense] : [])];
  });
  const shares = expense_lines?.map(({ imputation }) => imputation == null ? missingImputation : digest(imputation));
  const payments = transactions?.map(({ date, due_date, amount, paid }) => JSON.stringify([date ?? due_date, cents(amount), paid])).sort();
  return {
    ...(lines?.every((line) => line !== undefined) && { linesFingerprint: digest(lines) }),
    ...(payments && { paymentsFingerprint: digest(payments) }),
    ...(shares?.some((share) => share !== missingImputation) && { imputationFingerprints: shares }),
    ...(is_purchased_in_foreign_provider_country != null && { foreignPurchase: is_purchased_in_foreign_provider_country }),
  };
}

const noteFingerprint = (note?: string | null) => digest(note?.trim().normalize() || null);

export function expenseWriteFingerprints(body: ReturnType<typeof expenseBody>, effectiveEpigraph?: string) {
  return {
    ...fieldFingerprints(comparisonFields.parse(body)),
    noteFingerprint: noteFingerprint(body.note),
    epigraphFingerprint: effectiveEpigraph && digest(effectiveEpigraph),
  };
}

export async function expenseMatchesFingerprint(client: TukontaClient, matches: string[], request: RequestContext) {
  const snapshots = [];
  for (const id of matches) {
    const record = await client.get(`/expenses/${encodeURIComponent(id)}`, {}, request,
      expenseRecord.extend(comparisonFields.shape)).catch(() => undefined);
    if (!record || record.id !== id) return;
    snapshots.push([id, fieldFingerprints(record)]);
  }
  return digest(snapshots);
}

const draftRecord = expenseRecord.extend({
  issued: z.boolean(), note: z.string().nullish(), epigraph: z.string().trim().min(1).nullish(), ...comparisonFields.shape,
});

export async function checkExpenseDraft(
  client: TukontaClient, id: string, document: ExpenseDocument, request: RequestContext, activities: unknown,
) {
  const record = await client.get(`/expenses/${encodeURIComponent(id)}`, {}, request, draftRecord).catch(() => undefined);
  if (record?.id !== id || record.issued !== (document.issued ?? false) || documentMatch(record, document) !== true) return;
  const entries = companyActivities.safeParse(activities).data;
  const epigraph = record.epigraph ?? (entries?.length === 1 ? entries[0].epigraph : undefined);
  if (!epigraph || digest(epigraph) !== document.epigraphFingerprint || noteFingerprint(record.note) !== document.noteFingerprint) return;
  const fields = fieldFingerprints(record);
  const expectedPayments = document.paymentsFingerprint ?? (document.linesFingerprint && record.transactions?.length
    ? fieldFingerprints({ transactions: [{ date: document.date, amount: document.totalCents / 100, paid: false }] }).paymentsFingerprint
    : undefined);
  const expectedShares = document.imputationFingerprints;
  const expectedForeign = document.foreignPurchase ?? (document.linesFingerprint && fields.foreignPurchase === true ? false : undefined);
  if ((document.linesFingerprint !== undefined && document.linesFingerprint !== fields.linesFingerprint) ||
    (expectedPayments !== undefined && expectedPayments !== fields.paymentsFingerprint) ||
    fields.imputationFingerprints?.some((share, index) =>
      share !== missingImputation && share !== (expectedShares ? expectedShares[index] : fullImputation)) ||
    (expectedForeign !== undefined && expectedForeign !== fields.foreignPurchase)) return;
  return { missingShares: record.expense_lines?.some(({ imputation }) => imputation == null) ?? false };
}

function format(cents: number) { return euros.format(cents / 100); }

export function expenseSurchargeHint(input: ExpenseInput, totals: NonNullable<ReturnType<typeof expenseTotals>>): string {
  if (totals.differenceCents <= 0) return "";
  for (const [index, line] of input.lines.entries()) {
    const rate = standardSurcharge.get(decimalVatRate(line.vatRate));
    if (rate === undefined || line.surchargeRate !== 0 || line.customsVat) continue;
    const quota = multiplyCents(totals.lines[index].baseCents, rate);
    if (quota > 0 && Math.abs(totals.differenceCents - quota) <= 1) {
      return t("expense.documentAppearsIncludeRecargoDe", { value: formatDecimal(rate * 100), quota: format(quota), value2: index + 1 });
    }
  }
  return "";
}

export function hasSurchargeActivity(activities: unknown) {
  return Array.isArray(activities) && activities.some((activity) => activity?.vat_regime === "surcharge");
}

export const surchargeActivityWarning = () => t("expense.companyHasNoActivityUnder");
export const investmentLabel = () => t("expense.fixedAssetAccountedThroughDepreciation");

export function expenseCard(
  input: ExpenseInput, supplier: { name: string; nif?: string; country?: string }, totals: NonNullable<ReturnType<typeof expenseTotals>>,
  language: string, matches: string[] | undefined, pdf?: { name: string; size: number }, dateText?: string,
  transactions?: z.infer<typeof expensePayment>[], surchargeWarning = false,
): string {
  const rows = input.lines.map((line, index) => {
    const { baseCents, vatCents, retentionCents, surchargeCents, investment } = totals.lines[index];
    if (line.customsVat) return t("expense.accountingAllocation", {
      conceptTranslation: documentText(line.concept, line.conceptTranslation),
      value: duaLabel(duaBody(line.customsVat), baseCents / 100, vatCents / 100),
      imputation: formatDecimal(line.imputation),
    });
    const retention = line.retentionRate > 0 ? t("expense.irpfWithholding", {
      retentionRate: formatDecimal(line.retentionRate),
      retentionCents: format(retentionCents),
    }) : "";
    const surcharge = line.surchargeRate > 0 ? `, ${t("invoiceFields.surchargeWithAmount", {
      rate: formatDecimal(line.surchargeRate / 100, "percent"), value: format(surchargeCents),
    })}` : "";
    const asset = investment ? `, ${investmentLabel()}` : "";
    return t("expense.vatAccountingAllocation", {
      conceptTranslation: documentText(line.concept, line.conceptTranslation),
      baseCents: format(baseCents),
      vatRate: formatDecimal(line.vatRate),
      vatCents: format(vatCents),
      surcharge,
      retention,
      expenseType: articleLabel("expense", line.expenseType),
      asset,
      imputation: formatDecimal(line.imputation),
    });
  });
  const recargo = input.lines.some((line) => line.surchargeRate > 0) ? t("expense.surchargeTotal", { value: format(totals.surchargeCents) }) : "";
  const total = input.lines.some((line) => line.retentionRate > 0)
    ? t("expense.irpfWithholdingTotalDue", { retentionCents: format(totals.retentionCents), totalCents: format(totals.totalCents) })
    : t("expense.total", { totalCents: format(totals.totalCents) });
  const country = supplier.country;
  const foreignQuestion = country && /^[A-Z]{2}$/.test(country) && country !== "ES" && input.foreignPurchase === undefined
    ? t("expense.supplierCountryWasPurchaseMade", { value: new Intl.DisplayNames(currentLanguage(), { type: "region" }).of(country) }) : undefined;
  const paymentText = transactions?.map(({ date, amount, paid }) =>
    `${paid ? t("expenseUpdate.paid") : t("expense.due")} ${euros.format(amount)} ${paid ? "" : t("expense.message")}${formatDate(date, { dateStyle: "short", timeZone: "UTC" })}`).join(", ");
  return [
    t("expense.dated", {
      value: input.confirm ? t("attachExpensePdf.confirmedExpense") : t("attachExpensePdf.expenseDraft"),
      expenseNumber: formatDocumentNumber(quotedRecordText(input.expenseNumber)),
      date: formatDate(input.date),
    }),
    ...(dateText ? [dateText] : []),
    t("expense.supplierNif", { name: quotedRecordText(supplier.name), value: supplier.nif ? quotedRecordText(supplier.nif) : t("companies.unspecified") }),
    ...rows,
    t("expense.baseVat", { baseCents: format(totals.baseCents), vatCents: format(totals.vatCents), recargo, total }),
    t("expense.documentAmountDifference", { total: format(cents(input.total)), differenceCents: format(totals.differenceCents) }),
    ...(input.foreignPurchase !== undefined ? [t("expense.purchaseForeignSupplierSCountry", { value: input.foreignPurchase ? t("yes") : t("no") })] : []),
    ...(foreignQuestion ? [foreignQuestion] : []),
    ...(surchargeWarning ? [surchargeActivityWarning()] : []),
    ...(paymentText ? [t("expense.payment", { paymentText })] : []),
    ...(input.note ? [t("expenseUpdate.currentNote", { note: quotedRecordText(input.note) })] : input.confirm
      ? input.lines.filter((line) => line.vatRate === 0).map((line) => t("expenseUpdate.unexplained0VatCheckBasis", { concept: quotedRecordText(line.concept) })) : []),
    ...(input.epigraph ? [t("expense.accountingSection", { epigraph: quotedRecordText(input.epigraph) })] : []),
    ...(!matches ? [] : [matches.length ? t("expense.matchesFoundTukonta", { value: matches.length }) : t("expense.noMatchesTukonta")]),
    pdf ? t("expense.pdfBytes", {
      name: quotedRecordText(pdf.name),
      size: formatNumber(pdf.size),
    }) : input.attachPdf ? t("expense.pdfAwaitingUpload") : t("expense.noPdf"),
  ].join("\n") + expenseLanguageWarning(language, input.lines);
}
