import { t, formatDecimal, formatDate, formatDocumentNumber } from "../i18n/index.js";
import { z } from "zod";
import { getDocumentDetail } from "../tukonta/read/documents.js";
import { normalizeNif, partySummarySchema } from "../tukonta/read/parties.js";
import { articleLabel, knownArticleCode } from "../tukonta/articles.js";
import { customsArticle, customsVatSchema, duaBody, duaLabel, duaValidation, expenseArticle, storedDuaFields } from "./customs-vat.js";
import { resourceIdSchema, type RequestContext, type TukontaClient } from "../tukonta/client.js";
import { documentText, quotedRecordText, expenseLanguageWarning } from "./document-language.js";
import { calculateExpenseTotals, expenseLineTotals, expenseInput, investmentLabel, isInvestment, resolveProvider, surchargeActivityWarning } from "./expense.js";
import { decimalVatRate } from "./invoice-draft.js";
import { hash } from "./invoice-update.js";
import { cents, euros } from "./money.js";

const { providerId, providerNif, expenseNumber, date, note, foreignPurchase, epigraph, dueDate } = expenseInput.shape;
const { concept, conceptTranslation, amount, expenseType, vatRate, retentionRate, surchargeRate, imputation } = expenseInput.shape.lines.element.shape;
const share = imputation.unwrap().describe("Accounting allocation, %");
const providerSelection = z.strictObject({ providerId, providerNif });
const lineSelector = z.union([
  z.strictObject({ lineId: resourceIdSchema }),
  z.strictObject({ concept: concept.optional(), amount: amount.optional() })
    .refine((value) => Object.keys(value).length > 0),
]);
const lineEdits = z.strictObject({
  concept: concept.optional(), conceptTranslation, amount: amount.optional(), expenseType, customsVat: customsVatSchema.optional(),
  vatRate: vatRate.optional(), retentionRate: retentionRate.unwrap().optional(),
  surchargeRate: surchargeRate.unwrap().optional(), imputation: share.optional(),
}).refine((value) => Object.keys(value).some((field) => field !== "conceptTranslation"), { error: () => t("expenseUpdate.specifyWhatChangeLine") });
const lineChange = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("add"), concept, conceptTranslation, amount, expenseType, customsVat: customsVatSchema.optional(), vatRate, retentionRate, surchargeRate, imputation: share }),
  z.strictObject({ action: z.literal("change"), line: lineSelector.optional(), changes: lineEdits }),
  z.strictObject({ action: z.literal("remove"), line: lineSelector }),
]);

export const expenseLookup = providerSelection.extend({ expenseNumber });
export const expenseTarget = z.strictObject({
  profile: z.string().min(1),
  expenseId: resourceIdSchema.optional(),
  lookup: expenseLookup.optional(),
});
export const expenseImputations = z.record(resourceIdSchema, share).optional().describe("Allocations by ID, %");
const schedulePayment = expenseInput.shape.payments.unwrap().element.pick({ date: true, amount: true }).extend({
  id: resourceIdSchema.optional().describe("Existing payment ID"),
});
export const expenseUpdateInput = expenseTarget.extend({
  changes: z.strictObject({
    expenseNumber: expenseNumber.optional(), date: date.optional(), provider: providerSelection.optional(),
    note, foreignPurchase, epigraph, dueDate,
    payments: z.array(schedulePayment).min(1).optional().describe("Full schedule"),
    lines: z.array(lineChange).min(1).optional(),
  }).refine((value) => Object.keys(value).length > 0, { error: () => t("prepareExpense.specifyLeastOneChange") }).optional(),
  imputations: expenseImputations,
  noteOnly: z.boolean().optional().describe("Note only"),
});
export const expenseConfirmInput = expenseTarget.extend({ imputations: expenseImputations });
type Changes = NonNullable<z.output<typeof expenseUpdateInput>["changes"]>;

const id = z.union([resourceIdSchema, z.int().positive().transform(String)]);
const money = z.union([amount, z.string().regex(/^-?\d+(?:\.\d{1,2})?$/).transform(Number).pipe(amount)]);
const rate = z.number().min(0).max(1);
const apiArticle = z.unknown().transform((value, ctx) => {
  const code = knownArticleCode("expense", value);
  if (code) return code;
  ctx.addIssue({ code: "custom", message: t("expenseUpdate.expenseCategoryNotFoundTukonta") });
  return z.NEVER;
});
const writableLine = z.object({
  concept: z.string().min(1), amount: money, expense_type: apiArticle,
  vat_rate: rate, imputation: rate.nullable().optional().transform((value) => value ?? undefined),
  retention_rate: rate.nullish().transform((value) => value ?? 0),
  surcharge_rate: rate.nullish().transform((value) => value ?? 0),
  investment: z.boolean().nullish().transform((value) => value ?? undefined),
  customs_vat: z.boolean().nullish().transform((value) => value ?? false),
  ...storedDuaFields,
});
const storedLine = writableLine.extend({ id });
const payment = z.object({
  id, date: date.optional(), due_date: date.optional(), amount: money, paid: z.boolean(),
  company_payment_method: z.string().nullish().transform((value) => value ?? undefined),
}).refine((row) => row.date !== undefined || row.due_date !== undefined)
  .transform(({ id, date, due_date, amount, paid, company_payment_method }) =>
    ({ id, date: date ?? (due_date as string), amount, paid, company_payment_method }));
const status = z.object({ id, issued: z.boolean(), locked: z.boolean().nullish(), is_locked: z.boolean().nullish() });
const storedDraft = status.extend({
  date, expense_number: z.string().nullish(), note: z.string().nullish().transform((value) => value ?? ""),
  epigraph: z.string().nullish(),
  is_purchased_in_foreign_provider_country: z.boolean().nullish().transform((value) => value ?? undefined),
  provider: partySummarySchema.extend({ id }),
  expense_lines: z.array(storedLine).min(1).refine((rows) => new Set(rows.map((line) => line.id)).size === rows.length),
  transactions: z.array(payment).nullish().transform((value) => value ?? [])
    .refine((rows) => new Set(rows.map((item) => item.id)).size === rows.length),
  total_amount: money,
});

type WritableLine = Omit<z.output<typeof writableLine>, keyof typeof storedDuaFields> &
  Partial<Pick<z.output<typeof writableLine>, keyof typeof storedDuaFields>> & { id?: string };
export type ExpenseSnapshot = z.output<typeof storedDraft>;
type Draft = ExpenseSnapshot;
type Provider = { id: string; name: string; nif?: string };
export const protectedExpense = () => t("expenseUpdate.thisExpenseConfirmedEditDirectly");
const incompleteDraft = () => t("expenseUpdate.tukontaReturnedIncompleteExpenseDetails");
export const missingExpense = () => t("recordPayment.expenseNotFoundThisTukonta");

export function parseExpenseDraft(value: unknown, expenseId: string, allowIssued = false) {
  const parsedStatus = status.safeParse(value);
  if (!parsedStatus.success || parsedStatus.data.id !== expenseId) return { error: incompleteDraft() };
  if (!allowIssued && (parsedStatus.data.issued || parsedStatus.data.locked || parsedStatus.data.is_locked)) return { error: protectedExpense() };
  const draft = storedDraft.safeParse(value);
  return draft.success ? { draft: draft.data } : { error: incompleteDraft() };
}

export function readExpenseDraft(client: TukontaClient, expenseId: string, request: RequestContext) {
  return getDocumentDetail(client, "expense", expenseId, request, z.unknown(), missingExpense());
}

const listRecord = status.pick({ id: true }).extend({
  expense_number: z.string().nullish(), total_amount: money, date,
  provider: z.object({ id: id.nullish(), cif: z.string().nullish() }).nullish(),
});
export async function searchExpensesForUpdate(client: TukontaClient, provider: Provider, number: string, request: RequestContext) {
  const page = await client.listAll("/expenses/", { provider_cif: provider.nif, order: "asc" },
    { ...request, maxItems: Number.MAX_SAFE_INTEGER }, listRecord);
  if (!page.complete) return;
  const matches = [];
  for (const row of page.items) {
    if (row.expense_number?.trim() !== number) continue;
    const nif = normalizeNif(row.provider?.cif ?? "");
    if (!row.provider?.id && !(nif && provider.nif)) return;
    if (row.provider?.id ? row.provider.id === provider.id : nif === normalizeNif(provider.nif ?? "")) {
      matches.push({ id: row.id, date: row.date, total: row.total_amount });
    }
  }
  return matches;
}

export async function selectExpense(
  { expenseId, lookup }: Pick<z.output<typeof expenseTarget>, "expenseId" | "lookup">,
  client: TukontaClient, request: RequestContext,
) {
  if (expenseId && !lookup) return { id: expenseId };
  if (!lookup || expenseId) return { error: t("expenseUpdate.provideExpenseIdOrSupplier") };
  const { provider, error } = await resolveProvider(lookup, client, request);
  if (!provider) return { error };
  const candidates = await searchExpensesForUpdate(client, provider, lookup.expenseNumber, request);
  if (!candidates) return { error: t("expenseUpdate.couldNotCheckAllExpenses") };
  if (!candidates.length) return { error: missingExpense() };
  if (candidates.length !== 1) return { candidates };
  return {
    id: candidates[0].id,
    matches: (expense: { provider: { id: string }; expense_number?: string | null }) =>
      expense.provider.id === provider.id && expense.expense_number?.trim() === lookup.expenseNumber,
  };
}

export function expenseWithImputations(draft: Draft, imputations: z.output<typeof expenseImputations>, requireAll = true) {
  if (Object.keys(imputations ?? {}).some((id) => !draft.expense_lines.some((line) => line.id === id))) {
    return { error: t("expenseUpdate.oneSelectedLinesNoLonger") };
  }
  const lines = [...draft.expense_lines];
  for (const [index, line] of lines.entries()) {
    if (!imputations || !Object.hasOwn(imputations, line.id)) continue;
    const value = decimalVatRate(imputations[line.id]);
    if (line.imputation !== undefined && line.imputation !== value) {
      return { error: t("expenseUpdate.allocationDiffersTukontaPrepareSeparate", { concept: quotedRecordText(line.concept) }) };
    }
    lines[index] = { ...line, imputation: value };
  }
  const sharesError = requireAll ? missingImputations(lines) : undefined;
  if (sharesError) return { error: sharesError };
  return { expense: { ...draft, expense_lines: lines } };
}

function missingImputations(lines: WritableLine[]) {
  const missing = lines.filter(({ imputation }) => imputation === undefined);
  if (!missing.length) return;
  const rows = missing.map(({ concept, id }) => t("expenseUpdate.enterAccountingAllocationId", {
    concept: quotedRecordText(concept), id: id && quotedRecordText(id),
  }));
  return t("expenseUpdate.example100Or50Tukonta", { value: rows.join("\n") });
}

export function fullExpenseBody(draft: Draft) {
  return {
    issued: draft.issued, provider: draft.provider.id, date: draft.date, expense_number: draft.expense_number,
    expense_lines: draft.expense_lines.map(({ surcharge_rate, ...line }) => ({
      ...line, investment: isInvestment(line.expense_type) || undefined, ...(surcharge_rate > 0 && { surcharge_rate }),
    })),
    ...(draft.is_purchased_in_foreign_provider_country !== undefined && {
      is_purchased_in_foreign_provider_country: draft.is_purchased_in_foreign_provider_country,
    }),
    ...(draft.epigraph && { epigraph: draft.epigraph }),
    ...(draft.note && { note: draft.note }),
  };
}

type ExpenseShareLine = Pick<WritableLine, "concept" | "id" | "imputation">;

const percent = (value: number) => formatDecimal(value, "percent");

export function expenseShareCard(lines: readonly ExpenseShareLine[], original: ExpenseSnapshot, explicitIds: readonly string[] = []) {
  return lines.map(({ concept, id, imputation }) => {
    const fromTukonta = id && !explicitIds.includes(id) &&
      original.expense_lines.some((line) => line.id === id && line.imputation === imputation);
    if (imputation === undefined) return "";
    return "\n• " + quotedRecordText(concept) + " · " + t(fromTukonta ? "expenseUpdate.shareFromTukonta" : "expenseUpdate.shareFromRequest", {
      share: percent(imputation),
    });
  }).join("");
}

export function unverifiedExpenseShares(sent: readonly ExpenseShareLine[], actual: ExpenseSnapshot) {
  return sent.flatMap(({ id, concept, imputation }, index) => {
    const recorded = (id ? actual.expense_lines.find((line) => line.id === id) : actual.expense_lines[index])?.imputation;
    return imputation !== undefined && recorded === undefined ? [
      "\n• " + quotedRecordText(concept) + " · " + t("expenseUpdate.shareUnavailableAfterWrite", { share: percent(imputation) }),
    ] : [];
  }).join("");
}
function lineDescription(line: WritableLine, translated?: string) {
  const share = line.imputation === undefined ? t("expenseUpdate.notProvidedTukonta") : percent(line.imputation);
  const { vatCents, retentionCents, surchargeCents } = expenseLineTotals(line);
  if (line.customs_vat) {
    const vat = vatCents / 100;
    return t("expenseUpdate.accountingAllocation", {
      value: documentText(line.concept, translated),
      value2: duaLabel(line, line.amount, vat),
      share,
    });
  }
  const retention = line.retention_rate > 0
    ? t("expenseUpdate.irpfWithholding", {
      retention_rate: percent(line.retention_rate),
      value: euros.format(retentionCents / 100),
    }) : "";
  const surcharge = line.surcharge_rate > 0
    ? `, ${t("invoiceFields.surchargeWithAmount", {
      rate: percent(line.surcharge_rate), value: euros.format(surchargeCents / 100),
    })}` : "";
  const asset = isInvestment(line.expense_type) ? `, ${investmentLabel()}` : "";
  return t("expenseUpdate.vat", {
    value: documentText(line.concept, translated),
    amount: euros.format(line.amount),
    vat_rate: percent(line.vat_rate),
    surcharge,
    retention,
  }) +
    t("expenseUpdate.categoryAndAllocation", { expense_type: articleLabel("expense", line.expense_type), asset, share });
}

function applyLines(draft: Draft, changes: NonNullable<Changes["lines"]>) {
  const original = draft.expense_lines;
  const lines: WritableLine[] = [...original];
  const edited = new Set<string>();
  const diff: string[] = [];
  for (const change of changes) {
    if (change.action === "add") {
      const article = expenseArticle(change.expenseType, !!change.customsVat);
      if ("error" in article) return { error: article.error };
      const added: WritableLine = {
        concept: change.concept, amount: change.amount, expense_type: article.code,
        vat_rate: decimalVatRate(change.vatRate), imputation: decimalVatRate(change.imputation),
        retention_rate: decimalVatRate(change.retentionRate), surcharge_rate: decimalVatRate(change.surchargeRate),
        investment: isInvestment(article.code) || undefined, customs_vat: false,
        ...(change.customsVat && duaBody(change.customsVat)),
      };
      lines.push(added);
      diff.push(t("expenseUpdate.addLine", { conceptTranslation: lineDescription(added, change.conceptTranslation) }));
      continue;
    }
    const selector = change.line;
    const matches = !selector ? original : original.filter((line) => "lineId" in selector ? line.id === selector.lineId :
      (selector.amount === undefined || line.amount === selector.amount) &&
      (selector.concept === undefined || line.concept.trim().normalize() === selector.concept.normalize()));
    if (matches.length !== 1) {
      const choices = matches.map((line) => `• ${lineDescription(line)} (ID ${quotedRecordText(line.id)})`).join("\n");
      return { error: choices ? t("expenseUpdate.severalLinesMatchChooseOne", { choices }) : t("expenseUpdate.noMatchingLineSpecifyIts") };
    }
    const before = matches[0];
    if (edited.has(before.id)) return { error: t("expenseUpdate.provideAllChangesSameLine") };
    edited.add(before.id);
    const index = lines.findIndex((line) => line.id === before.id);
    if (change.action === "remove") {
      lines.splice(index, 1);
      diff.push(t("expenseUpdate.removeLineLineDeleted", { before: lineDescription(before) }));
      continue;
    }
    const fields = change.changes;
    const customs = before.customs_vat || fields.customsVat !== undefined;
    const article = expenseArticle(fields.expenseType ?? (before.customs_vat || !customs ? before.expense_type : undefined), customs);
    if ("error" in article) return { error: article.error };
    const after: WritableLine = {
      ...before, concept: fields.concept ?? before.concept, amount: fields.amount ?? before.amount,
      vat_rate: fields.vatRate === undefined ? before.vat_rate : decimalVatRate(fields.vatRate), expense_type: article.code,
      retention_rate: fields.retentionRate === undefined ? before.retention_rate : decimalVatRate(fields.retentionRate),
      surcharge_rate: fields.surchargeRate === undefined ? before.surcharge_rate : decimalVatRate(fields.surchargeRate),
      investment: fields.expenseType === undefined ? before.investment : isInvestment(article.code) || undefined,
      imputation: fields.imputation === undefined ? before.imputation : decimalVatRate(fields.imputation),
      ...(fields.customsVat && duaBody(fields.customsVat)),
    };
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      lines[index] = after;
      diff.push(t("expenseUpdate.editLine", {
        before: lineDescription(before),
        conceptTranslation: lineDescription(after, fields.conceptTranslation),
      }));
    }
  }
  if (!lines.length) return { error: t("expenseUpdate.keepLeastOneLineDraft") };
  const error = missingImputations(lines);
  if (error) return { error };
  return { lines, diff };
}

function paymentPlan(draft: Draft, newTotal: number) {
  const { transactions } = draft;
  const scheduled = transactions.reduce((sum, item) => sum + cents(item.amount), 0);
  if (!transactions.length || scheduled === newTotal) return { transactions };
  const [before] = transactions;
  if (transactions.length === 1 && !before.paid && newTotal > 0 && before.amount > 0 &&
    newTotal !== cents(draft.total_amount)) {
    const after = { ...before, amount: newTotal / 100 };
    return {
      transactions: [after],
      adjustment: { id: after.id, date: after.date, amount: after.amount, paid: false as const },
      text: t("expenseUpdate.paymentDated", {
        date: formatDate(before.date),
        amount: euros.format(before.amount),
        amount2: euros.format(after.amount),
      }),
    };
  }
  return { error: t("expenseUpdate.paymentScheduleDoesNotMatch") };
}

type ScheduleRow = Omit<Draft["transactions"][number], "id"> & { id?: string };

function replacementSchedule(draft: Draft, { payments, dueDate }: Changes, newTotal: number) {
  if (payments && dueDate) return { error: t("expenseUpdate.provideEitherOneDateOr") };
  const desired = payments ?? (dueDate ? [{ date: dueDate, amount: newTotal / 100 }] : []);
  const existing = draft.transactions;
  if (desired.some(({ amount }) => amount < 0) ||
    desired.reduce((sum, item) => sum + BigInt(cents(item.amount)), 0n) !== BigInt(newTotal)) {
    return { error: t("expenseUpdate.scheduleMustAddUpExpense", { value: euros.format(newTotal / 100) }) };
  }
  const explicitIds = desired.flatMap((row) => row.id ? [row.id] : []);
  if (new Set(explicitIds).size !== explicitIds.length || explicitIds.some((id) => !existing.some((row) => row.id === id))) {
    return { error: t("expenseUpdate.provideDistinctExistingPaymentIds") };
  }
  const taken = new Set(explicitIds);
  const transactions: ScheduleRow[] = desired.map((row) => {
    const matches = existing.filter((old) => !taken.has(old.id) && old.date === row.date && old.amount === row.amount);
    const previous = row.id ? existing.find((old) => old.id === row.id)
      : matches.length === 1 ? matches[0]
        : desired.length === 1 && existing.length === 1 ? existing[0] : undefined;
    if (previous) taken.add(previous.id);
    return { ...row, id: previous?.id, paid: previous?.paid ?? false, company_payment_method: previous?.company_payment_method };
  });
  if (existing.some((old) => old.paid && !transactions.some((row) =>
    row.id === old.id && row.date === old.date && row.amount === old.amount))) {
    return { error: t("expenseUpdate.keepIdsDatesAndAmounts") };
  }
  const format = (rows: ScheduleRow[]) => rows.map(({ date, amount, paid }) =>
    `${date} · ${euros.format(amount)} · ${paid ? t("expenseUpdate.paid") : t("expenseUpdate.awaitingPayment")}`).join(", ") || t("expenseUpdate.empty");
  return {
    transactions,
    originalIds: existing.map(({ id }) => id),
    body: transactions.map(({ id, date, amount, paid }) => ({ id, date, amount, paid })),
    text: t("expenseUpdate.paymentSchedule", { existing: format(existing), transactions: format(transactions) }),
  };
}

function providerLabel({ name, nif }: Provider) {
  return quotedRecordText(name) + (nif ? ", NIF " + quotedRecordText(nif) : "");
}

function foreignPurchaseLabel(value: boolean | undefined) {
  return value === undefined ? t("expenseUpdate.noDataTukonta") : value ? t("yes") : t("no");
}

function validateCustomsLines(lines: WritableLine[], confirmed: boolean) {
  for (const [index, line] of lines.entries()) {
    if (!line.customs_vat) continue;
    const error = line.expense_type !== customsArticle ? t("customsVat.importVatUseGastosNo")
      : duaValidation(line, confirmed);
    if (error) return t("createExpense.lineCategoryError", { value: index + 1, error });
  }
}

export function buildExpenseUpdate(draft: Draft, changes: Changes, language: string, hasSurchargeActivity: boolean, nextProvider?: Provider, mode: "update" | "confirm" | "unconfirm" | "note" | "locked_schedule" = "update") {
  if (mode === "note") {
    const invalid = validateCustomsLines(draft.expense_lines, draft.issued);
    if (invalid) return { error: invalid };
    if (changes.note === undefined || changes.note === draft.note) return { error: t("expenseUpdate.enterNewExpenseNote") };
    const originalLineIds = draft.expense_lines.map((line) => line.id);
    return {
      card: t("expenseUpdate.noteExpense", { value: draft.expense_number ? formatDocumentNumber(quotedRecordText(draft.expense_number)) : t("attachExpensePdf.noNumber") }) +
        t("expenseUpdate.note", { value: draft.note ? quotedRecordText(draft.note) : t("expenseUpdate.empty"), value2: changes.note ? quotedRecordText(changes.note) : t("expenseUpdate.empty") }),
      action: t("expenseUpdate.saveNote"), scheduleOriginalIds: undefined, body: { ...fullExpenseBody(draft), note: changes.note }, noteOnly: true as const,
      fingerprint: expenseStateFingerprint({ ...draft, note: changes.note }, originalLineIds),
      imputationHashes: draft.expense_lines.map((line) => hash(String(line.imputation))),
      observableChange: true, adjustsPayment: false, beforeCents: cents(draft.total_amount), afterCents: cents(draft.total_amount),
      surchargeWarning: false, foreignPurchase: draft.is_purchased_in_foreign_provider_country, partialFingerprints: [],
    };
  }
  if (mode === "locked_schedule") {
    const total = cents(draft.total_amount);
    const schedule = replacementSchedule(draft, changes, total);
    if (!schedule.transactions) return { error: schedule.error };
    const originalLineIds = draft.expense_lines.map(({ id }) => id);
    const fingerprint = expenseStateFingerprint({ ...draft, transactions: schedule.transactions }, originalLineIds, schedule.originalIds);
    if (expenseStateFingerprint(draft, originalLineIds, schedule.originalIds) === fingerprint) {
      return { error: t("expenseUpdate.expenseAlreadyHasThisPayment") };
    }
    return {
      card: t("expenseUpdate.paymentScheduleExpense", {
        value: draft.expense_number ? formatDocumentNumber(quotedRecordText(draft.expense_number)) : t("attachExpensePdf.noNumber"),
        text: schedule.text,
      }),
      action: undefined, body: { transactions: schedule.body }, fingerprint, scheduleOriginalIds: schedule.originalIds,
      imputationHashes: draft.expense_lines.map((line) => hash(String(line.imputation))),
      observableChange: true, adjustsPayment: false, beforeCents: total, afterCents: total, surchargeWarning: false,
      foreignPurchase: draft.is_purchased_in_foreign_provider_country, partialFingerprints: [],
    };
  }
  const items = applyLines(draft, changes.lines ?? []);
  if (!items.lines) return { error: items.error };
  const issued = mode === "confirm" || (mode !== "unconfirm" && draft.issued);
  const invalid = validateCustomsLines(items.lines, issued);
  if (invalid) return { error: invalid };
  const provider = draft.provider;
  const previousProvider = {
    id: provider.id, name: provider.business_name || [provider.name, provider.surname_1, provider.surname_2].filter(Boolean).join(" ")
      || provider.trade_name || t("companies.unnamed"), nif: provider.cif ?? undefined,
  };
  const next = nextProvider ?? previousProvider;
  const number = changes.expenseNumber ?? draft.expense_number;
  if (!number?.trim()) return { error: t("expenseUpdate.enterSupplierSDocumentNumber") };
  const beforeCents = cents(draft.total_amount);
  const beforeTotals = calculateExpenseTotals(draft.expense_lines);
  const afterTotals = calculateExpenseTotals(items.lines);
  if (!afterTotals || beforeTotals?.totalCents !== beforeCents) {
    return { error: t("expenseUpdate.couldNotVerifyExpenseTotal") };
  }
  const afterCents = afterTotals.totalCents;
  const previousForeignPurchase = draft.is_purchased_in_foreign_provider_country;
  const foreignPurchase = changes.foreignPurchase ?? previousForeignPurchase;
  const lines = items.lines.map((line) => ({ ...line, investment: isInvestment(line.expense_type) || undefined }));
  const selectedEpigraph = changes.epigraph ?? draft.epigraph;
  const body = {
    issued, provider: next.id, date: changes.date ?? draft.date, expense_number: number,
    expense_lines: lines.map(({ surcharge_rate, ...line }) => ({
      ...line, ...(surcharge_rate > 0 && { surcharge_rate }),
    })),
    ...(foreignPurchase !== undefined && { is_purchased_in_foreign_provider_country: foreignPurchase }),
    ...(changes.note !== undefined ? { note: changes.note } : draft.note && { note: draft.note }),
    ...(selectedEpigraph && { epigraph: selectedEpigraph }),
  };
  const headerChanged = next.id !== provider.id || body.date !== draft.date || number !== draft.expense_number;
  const noteChanged = changes.note !== undefined && changes.note !== draft.note;
  const foreignChanged = foreignPurchase !== previousForeignPurchase;
  const activityChanged = selectedEpigraph !== draft.epigraph;
  const replacement = changes.payments || changes.dueDate ? replacementSchedule(draft, changes, afterCents) : undefined;
  if (replacement && !replacement.transactions) return { error: replacement.error };
  const payments = replacement?.transactions ? replacement : paymentPlan(draft, afterCents);
  if (!payments.transactions) return { error: payments.error };
  const expected = {
    ...draft, issued: body.issued, date: body.date, expense_number: number, note: changes.note ?? draft.note, provider: { id: next.id },
    epigraph: selectedEpigraph, expense_lines: lines, transactions: payments.transactions, total_amount: afterCents / 100,
  };
  const originalLineIds = draft.expense_lines.map((line) => line.id);
  const scheduleOriginalIds = replacement?.originalIds;
  const fingerprint = expenseStateFingerprint(expected, originalLineIds, scheduleOriginalIds);
  const originalFingerprint = expenseStateFingerprint(draft, originalLineIds, scheduleOriginalIds);
  const scheduleChanged = replacement !== undefined && fingerprint !== originalFingerprint;
  if (mode === "update" && !items.diff.length && !headerChanged && !noteChanged && !foreignChanged && !activityChanged && !scheduleChanged) {
    return { error: t("expenseUpdate.expenseAlreadyHasTheseDetails") };
  }
  const header = [
    t("expenseUpdate.supplier", {
      previousProvider: providerLabel(previousProvider),
      value: next.id !== provider.id ? ` → ${providerLabel(next)}` : "",
    }),
    t("expenseUpdate.expenseNumber", {
      value: draft.expense_number ? formatDocumentNumber(quotedRecordText(draft.expense_number)) : t("expenseUpdate.noNumber"),
      value2: number !== draft.expense_number ? ` → ${formatDocumentNumber(quotedRecordText(number))}` : "",
    }),
    t("expenseUpdate.date", { date: formatDate(draft.date), value: body.date !== draft.date ? ` → ${formatDate(body.date)}` : "" }),
    ...(foreignChanged ? [t("expenseUpdate.purchaseForeignSupplierSCountry", {
      previousForeignPurchase: foreignPurchaseLabel(previousForeignPurchase),
      foreignPurchase: foreignPurchaseLabel(foreignPurchase),
    })] : []),
    ...(activityChanged ? [t("expenseUpdate.activity", {
      value: draft.epigraph ? quotedRecordText(draft.epigraph) : t("expenseUpdate.primary"),
      selectedEpigraph: selectedEpigraph && quotedRecordText(selectedEpigraph),
    })] : []),
    ...(noteChanged ? [t("expenseUpdate.note", {
      value: draft.note ? quotedRecordText(draft.note) : t("expenseUpdate.empty"),
      value2: changes.note ? quotedRecordText(changes.note) : t("expenseUpdate.empty"),
    })] : []),
  ];
  const hasSurcharge = [...draft.expense_lines, ...lines].some((line) => line.surcharge_rate > 0);
  const surchargeWarning = lines.some((line) => line.surcharge_rate > 0) && !hasSurchargeActivity;
  const card = [
    mode === "confirm" ? t("expenseUpdate.confirmingExpense", { number: formatDocumentNumber(quotedRecordText(number)) }) : mode === "unconfirm" ? t("expenseUpdate.revertingExpenseDraft", { number: formatDocumentNumber(quotedRecordText(number)) })
      : draft.issued ? t("expenseUpdate.editConfirmedExpense") : t("expenseUpdate.editExpenseDraft"),
    ...(mode === "unconfirm" ? [t("expenseUpdate.expenseWillRevertDraftAnd")] : []),
    ...header, ...items.diff,
    ...(mode === "confirm" ? [
      ...lines.map((line) => `• ${lineDescription(line)}.`),
      ...(draft.note.trim() ? [t("expenseUpdate.currentNote", { note: quotedRecordText(draft.note) })] : []),
      ...lines.filter((line) => line.vat_rate === 0)
        .map((line) => draft.note.trim() ? t("expenseUpdate.0VatCheckWhetherNote", { concept: quotedRecordText(line.concept) }) :
          t("expenseUpdate.unexplained0VatCheckBasis", { concept: quotedRecordText(line.concept) })),
      t("expenseUpdate.makeSurePdfAttached"),
    ] : []),
    ...([...draft.expense_lines, ...items.lines].some((line) => line.retention_rate > 0)
      ? [t("expenseUpdate.irpfWithholdingChange", {
        value: euros.format(beforeTotals.retentionCents / 100),
        value2: euros.format(afterTotals.retentionCents / 100),
      })] : []),
    ...(hasSurcharge ? [t("common.surchargeChange", {
      before: euros.format(beforeTotals.surchargeCents / 100), after: euros.format(afterTotals.surchargeCents / 100),
    })] : []),
    ...(surchargeWarning ? [surchargeActivityWarning()] : []),
    t("expenseUpdate.total", { total_amount: euros.format(draft.total_amount), total_amount2: euros.format(expected.total_amount) }),
    ...(payments.text ? [payments.text] : []),
    ...(mode === "confirm" ? [] : [t("expenseUpdate.pdfStaysAs")]),
  ].join("\n") + expenseLanguageWarning(language, items.lines);
  const adjustment = "adjustment" in payments ? payments.adjustment : undefined;
  const transactions = replacement?.body ?? (mode === "unconfirm"
    ? draft.transactions.map(({ id, date, amount, paid }) => ({ id, date, amount, paid }))
    : adjustment && [adjustment]);
  return {
    card, action: mode === "confirm" ? t("expenseUpdate.confirmExpense", { number: formatDocumentNumber(quotedRecordText(number)), total_amount: euros.format(draft.total_amount) })
      : mode === "unconfirm" ? t("expenseUpdate.revertExpenseDraft", { number: formatDocumentNumber(quotedRecordText(number)) }) : undefined,
    noteOnly: false as const, body: { ...body, ...(transactions && { transactions }) },
    fingerprint, scheduleOriginalIds,
    imputationHashes: items.lines.map((line) => hash(String(line.imputation))),
    observableChange: foreignChanged || originalFingerprint !== fingerprint,
    adjustsPayment: !!adjustment, beforeCents, afterCents, surchargeWarning, foreignPurchase,
    partialFingerprints: !draft.issued ||
      expenseContentFingerprint(draft, originalLineIds) === expenseContentFingerprint(expected, originalLineIds) ? [] :
      [...new Set([
        expenseStateFingerprint({ ...draft, note: expected.note }, originalLineIds, scheduleOriginalIds),
        expenseStateFingerprint({ ...draft, transactions: expected.transactions }, originalLineIds, scheduleOriginalIds),
        expenseStateFingerprint({ ...draft, note: expected.note, transactions: expected.transactions }, originalLineIds, scheduleOriginalIds),
      ])].filter((fingerprint) => fingerprint !== originalFingerprint),
  };
}

type ExpenseState = Omit<Draft, "expense_lines" | "provider" | "transactions"> & {
  expense_lines: WritableLine[]; provider: { id: string }; transactions: ScheduleRow[];
};
function expenseContentFingerprint(draft: ExpenseState, originalIds: string[]) {
  const ids = new Set(originalIds);
  return hash(JSON.stringify({
    id: draft.id, issued: draft.issued, expense_number: draft.expense_number, date: draft.date,
    provider: draft.provider.id, total_amount: draft.total_amount, epigraph: draft.epigraph ?? "",
    expense_lines: draft.expense_lines.map(({ id, concept, amount, expense_type, vat_rate, retention_rate, surcharge_rate, investment, customs_vat,
      dua_number, dua_admission_date, dua_supplier_expense }) =>
      [id && ids.has(id) ? id : null, concept, amount, expense_type, vat_rate, retention_rate, surcharge_rate, investment ?? isInvestment(expense_type), customs_vat,
        ...(customs_vat ? [dua_number, dua_admission_date, dua_supplier_expense] : [])]),
  }));
}

export function expenseStateFingerprint(draft: ExpenseState, originalIds: string[], scheduleOriginalIds?: string[]) {
  const payments = scheduleOriginalIds === undefined
    ? [...draft.transactions].sort((a, b) => (a.id ?? "").localeCompare(b.id ?? ""))
    : draft.transactions.map(({ id, date, amount, paid, company_payment_method }) =>
      JSON.stringify(id && scheduleOriginalIds.includes(id) ? [id, date, amount, paid, company_payment_method] : [date, amount, paid])).sort();
  return hash(JSON.stringify([expenseContentFingerprint(draft, originalIds), draft.note, payments]));
}
