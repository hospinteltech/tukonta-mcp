import { t, formatDecimal, formatDate, formatDocumentNumber } from "../i18n/index.js";
import { inputDate } from "../tukonta/input-date.js";
import { z } from "zod";
import { invoiceNumberLabel, rectifiedInvoiceSchema, rectificativeSummary } from "../tukonta/read/invoices.js";
import { resolveArticle } from "../tukonta/articles.js";
import { resourceIdSchema, TukontaError, type RequestContext, type TukontaClient } from "../tukonta/client.js";
import { quotedRecordText, documentText, invoiceLanguageIssue, keepOriginalText } from "./document-language.js";
import { euros, invoiceBody, invoiceInput, invoiceLinesFingerprint, invoiceTotals, resolveInvoiceCustomer, todayInMadrid } from "./invoice-draft.js";
import { changedDocumentActivity, editInvoiceSchedule, invoiceActivity, invoiceScheduleKey, invoiceWarnings, paymentScheduleText, rectificativeDateIssue, surchargeIssue } from "./invoice-fields.js";
import { isOssSeries, selectInvoiceSeries } from "./invoice-issue.js";
import {
  applyLines, customerLabel, hash, invoiceCustomerLookup, invoiceCustomerSummary, invoiceRecordId, invoiceUpdateInput,
  readInvoiceDraft, rectificativeCustomerUnchanged, searchMatchingInvoices, storedInvoiceDraft,
} from "./invoice-update.js";
import { idsInSnapshot } from "./pending.js";
import { cents } from "./money.js";

const { customerId, description, descriptionTranslation, lines } = invoiceInput.shape;
const { note, noteTranslation, footer, footerTranslation, dueDate } = invoiceInput.shape;
const lookup = z.union([
  z.strictObject({ serie: z.string().trim().min(1), number: z.union([z.string().trim().min(1), z.int().positive()]) }),
  invoiceCustomerLookup,
]);
export const issuedSelection = z.strictObject({
  profile: z.string().min(1), invoiceId: resourceIdSchema.optional(),
  lookup: lookup.optional(),
});
export const rectificativeInput = issuedSelection.extend({
  customerId: customerId.describe("Original customer"),
  date: inputDate.optional().describe("Defaults to today"),
  description, descriptionTranslation, keepOriginalText,
  lines: lines.optional(),
  fullCancellation: z.boolean().optional(),
  serie: z.string().trim().min(1).optional().describe("IVA-OSS series"),
});
export const issuedUpdateInput = issuedSelection.extend({
  keepOriginalText,
  changes: z.strictObject({
    note, noteTranslation, footer, footerTranslation, dueDate, payments: invoiceUpdateInput.shape.changes.shape.payments, epigraph: invoiceInput.shape.epigraph,
    description: description.optional(), descriptionTranslation,
    customer: invoiceUpdateInput.shape.changes.shape.customer,
    lines: invoiceUpdateInput.shape.changes.shape.lines,
  }),
});

const record = z.object({
  id: invoiceRecordId, issued: z.boolean(), date: z.iso.date(),
  serie: z.string().nullish(), invoice_number: z.union([z.string(), z.int()]).nullish(),
  description: z.string().nullish(), total_amount: storedInvoiceDraft.shape.total_amount,
});
const issuedHeader = record.extend({
  ticketbai_status: z.string().nullish(), locked: z.boolean().nullish(), is_locked: z.boolean().nullish(),
  customer: storedInvoiceDraft.shape.customer,
  epigraph: z.string().nullish(),
  rectificative_invoice: rectifiedInvoiceSchema.nullish(),
});

async function completeInvoiceList<T>(
  client: TukontaClient, query: Parameters<TukontaClient["listAll"]>[1], schema: z.ZodType<T & { id: string }>, request: RequestContext,
) {
  const page = await client.listAll("/invoices/", { ...query, order: "asc" },
    { ...request, maxItems: Number.MAX_SAFE_INTEGER }, schema);
  if (page.complete) {
    return page.items;
  }
}

export const invoiceMissing = () => t("documents.invoiceNotFoundThisTukonta");
const listIncomplete = () => t("invoiceCorrections.couldNotCheckAllInvoices");
const alreadyDraft = () => t("invoiceCorrections.thisInvoiceStillDraftChoose");
export const updateBlocked = () => t("invoiceCorrections.tukontaRejectedChangeBecauseInvoice");

export async function readCorrectionInvoice(client: TukontaClient, id: string, request: RequestContext) {
  return readInvoiceDraft(client, id, request).catch((error: unknown) => {
    if (!(error instanceof TukontaError) || error.status !== 404) throw error;
  });
}

export async function selectIssuedInvoice(input: z.output<typeof issuedSelection>, client: TukontaClient, request: RequestContext) {
  if (input.invoiceId && !input.lookup) return { id: input.invoiceId };
  if (!input.lookup || input.invoiceId) return { error: t("invoiceCorrections.provideInvoiceIdOrSearch") };
  const filter = input.lookup;
  if ("serie" in filter) {
    const year = /^(\d{4})(?:\/|$)/.exec(filter.serie)?.[1];
    const query = year ? { minDate: `${year}-01-01`, maxDate: `${year}-12-31` } : {};
    const rows = await completeInvoiceList(client, { ...query, issued: true }, record, request);
    if (!rows) return { error: listIncomplete() };
    const matches = (invoice: Pick<z.output<typeof record>, "serie" | "invoice_number" | "date">) =>
      (invoice.serie === filter.serie || seriesName(invoice.serie, invoice.date.slice(0, 4)) === filter.serie) &&
      String(invoice.invoice_number) === String(filter.number);
    const candidates = rows.filter((row) => row.issued && matches(row))
      .map(({ id, date, total_amount, description }) => ({ id, date, total: total_amount, description }));
    return { candidates, matches };
  }
  const { customer, error } = await resolveInvoiceCustomer(filter, client, request);
  if (!customer) return { error };
  const candidates = await searchMatchingInvoices(client, customer.id, { ...filter, issued: true }, request);
  if (!candidates) return { error: listIncomplete() };
  const matches = (invoice: z.output<typeof issuedHeader>) =>
    invoice.customer.id === customer.id && (filter.date === undefined || invoice.date === filter.date) &&
    (filter.total === undefined || invoice.total_amount === filter.total);
  return { candidates, matches };
}

export function parseIssued(value: unknown, id: string) {
  const parsed = issuedHeader.safeParse(value);
  if (value === undefined) return { error: invoiceMissing() };
  if (!parsed.success || parsed.data.id !== id) return { error: t("invoiceCorrections.tukontaReturnedIncompleteInvoiceDetails") };
  if (!parsed.data.issued) return { error: alreadyDraft() };
  return { invoice: parsed.data };
}

type IssuedInvoice = NonNullable<ReturnType<typeof parseIssued>["invoice"]>;

function seriesName(value: string | null | undefined, year: string) {
  return value?.trim().replace(new RegExp(`^${year}/`), "");
}

const seriesRecord = record.pick({ id: true, date: true, issued: true, invoice_number: true, serie: true });
function sequence(value: z.output<typeof record>["invoice_number"]) {
  const number = /^\d+$/.test(String(value)) ? Number(value) : NaN;
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

function issuedInvoiceRestriction(invoice: IssuedInvoice) {
  switch (invoice.ticketbai_status) {
    case "pending": return t("invoices.haciendaStatusInvoiceAwaitingConfirmation");
    case "accepted": return t("invoiceCorrections.invoiceWasSentHaciendaThrough");
    case "not_sent": return t("invoices.haciendaStatusInvoiceNotSent");
  }
  if (invoice.locked || invoice.is_locked || invoice.ticketbai_status) return t("invoiceCorrections.invoiceWasDeclaredOrLocked");
}

export async function inspectUndo(invoice: IssuedInvoice, client: TukontaClient, request: RequestContext) {
  const restriction = issuedInvoiceRestriction(invoice);
  if (restriction) return { error: restriction };
  const year = invoice.date.slice(0, 4);
  const serie = seriesName(invoice.serie, year);
  const number = invoiceNumberLabel(invoice);
  if (!serie || !number || !sequence(invoice.invoice_number)) return { error: t("invoiceCorrections.couldNotVerifyInvoiceNumber") };
  const rows = await completeInvoiceList(client,
    { minDate: `${year}-01-01`, maxDate: `${year}-12-31`, issued: true }, seriesRecord, request);
  if (!rows || rows.some((row) => row.issued && (!row.serie?.trim() || !sequence(row.invoice_number)))) {
    return { error: t("invoiceCorrections.couldNotCheckAllIssued") };
  }
  const sameSeries = rows.filter((row) => row.issued && row.date.startsWith(year) && seriesName(row.serie, year) === serie);
  const last = sameSeries.sort((a, b) => Number(b.invoice_number) - Number(a.invoice_number))[0];
  const current = sameSeries.find((row) => row.id === invoice.id);
  if (!current || sequence(current.invoice_number) !== sequence(invoice.invoice_number) ||
    new Set(sameSeries.map((row) => sequence(row.invoice_number))).size !== sameSeries.length) {
    return { error: t("invoiceCorrections.serieListAndInvoiceRecord") };
  }
  if (last.id !== invoice.id) return {
    error: t("invoiceCorrections.issuanceCanOnlyBeUndone", { serie: quotedRecordText(serie), year, last: formatDocumentNumber(quotedRecordText(invoiceNumberLabel(last) ?? String(last.invoice_number))) }),
  };
  return {
    card: t("invoiceCorrections.invoiceWillRevertDraftAnd", { number: formatDocumentNumber(quotedRecordText(number)) }),
    action: t("invoiceCorrections.undoIssuanceInvoice", { number: formatDocumentNumber(quotedRecordText(number)) }),
  };
}

const invoiceRows = storedInvoiceDraft.shape.invoice_lines;
const percent = (value: number) => formatDecimal(value, "percent");

export async function inspectRectificative(
  invoice: IssuedInvoice, raw: unknown, input: z.output<typeof rectificativeInput>, series: unknown, language: string,
  client: TukontaClient, request: RequestContext, activities: unknown,
) {
  if (input.customerId !== undefined && input.customerId !== invoice.customer.id) {
    return { error: t("invoiceCorrections.correctiveInvoiceMustUseOriginal") };
  }
  if (Boolean(input.lines) === (input.fullCancellation === true)) {
    return { error: t("invoiceCorrections.specifyAdjustmentLinesOrChoose") };
  }
  const number = invoiceNumberLabel(invoice);
  if (!number || !invoice.serie?.trim()) return { error: t("invoiceCorrections.couldNotVerifyOriginalInvoice") };

  const date = input.date ?? todayInMadrid();
  const dateIssue = rectificativeDateIssue(date, invoice.date);
  if (dateIssue) return { error: dateIssue };
  const activity = invoiceActivity(activities, date, undefined, invoice.epigraph);
  if (activity.error) return { error: activity.error };

  let serie: string | undefined;
  if (isOssSeries(invoice.serie) || input.serie) {
    const selection = selectInvoiceSeries(series, input.serie, isOssSeries(invoice.serie));
    if (!selection.serie) return { error: selection.error ?? t("invoiceCorrections.chooseIvaOssSerieCorrective"), series: selection.series };
    serie = selection.serie.name;
  }
  const { customer, error } = await resolveInvoiceCustomer({ customerId: invoice.customer.id }, client, request);
  if (!customer) return { error };
  const enteredLines: z.output<typeof lines> = [];
  for (const line of input.lines ?? []) {
    const article = resolveArticle("income", line.incomeType);
    if ("error" in article) return { error: article.error };
    enteredLines.push({ ...line, incomeType: article.code });
  }
  const draft = invoiceBody({ description: input.description, date, lines: enteredLines, allowDuplicate: false }, customer.id);
  let invoice_lines = draft.invoice_lines;
  if (input.fullCancellation) {
    const original = z.object({ invoice_lines: invoiceRows }).safeParse(raw);
    if (!original.success) return { error: t("invoiceCorrections.couldNotReadAllOriginal") };
    invoice_lines = original.data.invoice_lines.map(({ concept, quantity, unit_price, vat_rate, income_type, retention_rate, surcharge_rate }) => ({
      concept, quantity, unit_price: -unit_price, vat_rate, income_type, retention_rate, surcharge_rate,
    }));
  }
  const body = { ...draft, invoice_lines, rectificative_invoice: invoice.id,
    ...(serie && { serie }), ...(invoice.epigraph && { epigraph: invoice.epigraph }) };
  const totals = invoiceTotals(body);
  const originalTotal = cents(invoice.total_amount);
  if (!totals || (input.fullCancellation && totals.totalCents !== -originalTotal) ||
    !Number.isSafeInteger(originalTotal + totals.totalCents)) {
    return { error: t("invoiceCorrections.couldNotReconcileAdjustmentOriginal") };
  }
  const issue = !input.keepOriginalText && invoiceLanguageIssue(language, body);
  if (issue) return { error: issue };
  const surcharge = !input.fullCancellation && surchargeIssue(body.invoice_lines, customer.hasSurcharge);
  if (surcharge) return { error: surcharge };

  const action = t("invoiceCorrections.createRectificativaDraftInvoice", { number: formatDocumentNumber(quotedRecordText(number)) });
  const card = [
    t("invoiceCorrections.correctiveInvoiceDraftRectificativa"),
    rectificativeSummary(invoice),
    t("invoiceCorrections.customerDraftDate", { name: quotedRecordText(customer.name), date: formatDate(body.date) }),
    ...(serie ? [t("invoiceCorrections.correctionSerie", { serie: quotedRecordText(serie) })] : []),
    t("invoiceCorrections.reason", { descriptionTranslation: documentText(body.description, input.descriptionTranslation) }),
    ...body.invoice_lines.map((line, index) => {
      const taxes = [t("invoiceCorrections.vat", { vat_rate: percent(line.vat_rate) }), ...(line.retention_rate ? [t("invoiceCorrections.retentionRate", { rate: percent(line.retention_rate) })] : []),
        ...(line.surcharge_rate ? [t("invoiceCorrections.surchargeRate", { rate: percent(line.surcharge_rate) })] : [])];
      return `• ${documentText(line.concept, enteredLines[index]?.conceptTranslation)} — ${formatDecimal(line.quantity)} × ${euros.format(line.unit_price)}, ${taxes.join(", ")}.`;
    }),
    t("invoiceCorrections.originalInvoiceTotalAdjustmentCorrected", {
      total_amount: euros.format(invoice.total_amount),
      value: euros.format(totals.totalCents / 100),
      value2: euros.format((originalTotal + totals.totalCents) / 100),
    }),
    ...invoiceWarnings(body.invoice_lines, customer.hasSurcharge),
    t("invoiceCorrections.youCanIssueDraftSeparately"),
  ].join("\n");
  const document = { date: body.date, totalCents: totals.totalCents,
    contentHash: rectificativeFingerprint({ ...body, total_amount: totals.totalCents / 100, sourceId: invoice.id }) };
  return { card, action, body, document };
}

const rectificativeMatch = record.extend({
  rectificative_invoice: rectifiedInvoiceSchema.nullish(),
  customer: z.object({ id: invoiceRecordId }).nullish(),
  invoice_lines: invoiceRows.optional().catch(undefined),
});
type RectificativeMatch = z.output<typeof rectificativeMatch>;
type RectificativeFingerprint = Pick<RectificativeMatch, "date" | "total_amount" | "description"> & {
  customer: string; sourceId: string; invoice_lines: Parameters<typeof invoiceLinesFingerprint>[0];
};
function rectificativeFingerprint(data: RectificativeFingerprint) {
  return hash(JSON.stringify([data.sourceId, data.customer, data.date, data.description,
    cents(data.total_amount), invoiceLinesFingerprint(data.invoice_lines)]));
}
export function matchesRectificative(value: unknown, sourceId: string, expected: string) {
  const parsed = rectificativeMatch.safeParse(value);
  if (!parsed.success) return;
  const { id, customer, invoice_lines, rectificative_invoice } = parsed.data;
  if (customer && invoice_lines && rectificative_invoice?.id?.toString() === sourceId &&
    rectificativeFingerprint({ ...parsed.data, customer: customer.id, sourceId, invoice_lines }) === expected) {
    const { issued, serie, invoice_number } = parsed.data;
    const number = issued && invoice_number ? [serie, invoice_number].filter(Boolean).join(" / ") : undefined;
    return { id, issued, number };
  }
}

export function rectificativeRange(date: string, totalCents: number) {
  return hash(JSON.stringify([date, totalCents]));
}

export async function rectificativeCandidates(
  client: TukontaClient, sourceId: string,
  document: { date?: string; contentHash: string; range: string },
  request: RequestContext,
) {
  const rows = await completeInvoiceList(client, document.date ? { minDate: document.date, maxDate: document.date } : {}, record, request);
  if (!rows) return;
  const found: NonNullable<ReturnType<typeof matchesRectificative>>[] = [];
  for (const row of rows) {
    if (rectificativeRange(row.date, cents(row.total_amount)) !== document.range) continue;
    const value = await readCorrectionInvoice(client, row.id, request);
    const parsed = rectificativeMatch.safeParse(value);
    if (!parsed.success || parsed.data.id !== row.id) return;
    if (parsed.data.rectificative_invoice?.id?.toString() === sourceId && (!parsed.data.customer || !parsed.data.invoice_lines)) return;
    const match = matchesRectificative(parsed.data, sourceId, document.contentHash);
    if (match) {
      if (match.issued && !match.number) return;
      found.push(match);
    }
  }
  return found.sort((a, b) => a.id.localeCompare(b.id));
}

const issuedPatchField = z.enum(["note", "footer", "description", "epigraph", "invoice_lines", "transactions", "total_amount", "customer"]);
type PatchField = z.output<typeof issuedPatchField>;
const patchState = z.object({
  id: invoiceRecordId, issued: z.boolean(),
  customer: z.object({ id: invoiceRecordId }),
  note: z.string().nullish(), footer: z.string().nullish(), description: z.string().nullish(), epigraph: z.string().nullish(),
  invoice_lines: invoiceRows.optional().catch(undefined),
  transactions: storedInvoiceDraft.shape.transactions.optional().catch(undefined),
  total_amount: storedInvoiceDraft.shape.total_amount,
});

function scheduleKey(value: NonNullable<z.output<typeof patchState>["transactions"]> | {date: string; amount: number; charged: boolean}[]) {
  return value.map(({ date, amount, charged }) => JSON.stringify([date, cents(amount), charged])).sort();
}
type PatchFields = Partial<Record<PatchField, string>>;
function patchHashes(data: {
  note?: string | null; footer?: string | null; description?: string | null; epigraph?: string | null; total_amount?: number;
  customer?: string;
  invoice_lines?: (Parameters<typeof invoiceLinesFingerprint>[0][number] & { id?: string })[];
  transactions?: Parameters<typeof scheduleKey>[0];
}, fields: PatchField[], lineIds: string[], paymentIds?: string[]): PatchFields {
  const preserved = new Set(lineIds);
  const projections = { ...data,
    ...(data.invoice_lines && { invoice_lines: data.invoice_lines.map((line) =>
      JSON.stringify([line.id && preserved.has(line.id) ? line.id : null, invoiceLinesFingerprint([line])])).sort() }),
    ...(data.transactions && { transactions: paymentIds ? invoiceScheduleKey(data.transactions, paymentIds) : scheduleKey(data.transactions) }),
  };
  return Object.fromEntries(fields.flatMap((field) => {
    const value = field === "note" || field === "footer" ? projections[field] ?? "" : projections[field];
    return value == null ? [] : [[field, hash(JSON.stringify(value))]];
  }));
}

export function issuedPatchFingerprint(value: unknown, id: string) {
  const { data } = patchState.safeParse(value);
  if (data?.id === id && data.issued) return hash(JSON.stringify(data));
}

export function issuedPatchLineIds(value: unknown): string[] {
  return patchState.safeParse(value).data?.invoice_lines?.flatMap(({ id }) => id ? [id] : []) ?? [];
}

export function readIssuedPatch(value: unknown, id: string, expected: PatchFields, lineIds: string[], paymentHashes?: string[]) {
  const parsed = patchState.safeParse(value);
  if (!parsed.success || parsed.data.id !== id || !parsed.data.issued) return;
  const fields = issuedPatchField.options.filter((field) => expected[field] !== undefined);
  if (!fields.length || fields.some((field) => typeof expected[field] !== "string")) return;
  const paymentIds = paymentHashes && idsInSnapshot(parsed.data.transactions?.map(row => row.id) ?? [], paymentHashes);
  const actual = patchHashes({ ...parsed.data, customer: parsed.data.customer.id }, fields, lineIds, paymentIds);
  if (fields.some((field) => actual[field] === undefined)) return;
  return { complete: fields.every((field) => actual[field] === expected[field]),
    partial: fields.some((field) => field !== "total_amount" && actual[field] === expected[field]) };
}

export async function inspectIssuedUpdate(
  invoice: IssuedInvoice, raw: unknown, input: z.output<typeof issuedUpdateInput>, language: string,
  client: TukontaClient, request: RequestContext, activities: unknown,
) {
  const { changes } = input;
  const number = invoiceNumberLabel(invoice);
  if (!number) return { error: t("invoiceCorrections.invoiceNumberUnknown") };
  if (changes.customer && invoice.rectificative_invoice) return { error: rectificativeCustomerUnchanged() };
  const locked = issuedInvoiceRestriction(invoice);
  if (locked && changes.customer) {
    return { error: t("invoiceCorrections.invoiceLockedChangingCustomerRequires") };
  }
  if (locked && (changes.footer !== undefined || changes.description !== undefined || changes.lines !== undefined || changes.epigraph !== undefined)) {
    return { error: t("invoiceCorrections.onlyNoteAndPaymentSchedule") };
  }
  const parsed = patchState.safeParse(raw);
  if (!parsed.success) return { error: t("invoiceCorrections.couldNotReadDataNeeded") };
  const current = parsed.data;
  const activity = changes.epigraph === undefined ? undefined
    : changedDocumentActivity(activities, invoice.date, changes.epigraph, t("invoiceCorrections.invoice"));
  if (activity?.error) return { error: activity.error };
  const newCustomer = changes.customer && await resolveInvoiceCustomer(changes.customer, client, request);
  if (newCustomer?.error) return { error: newCustomer.error };
  const selectedCustomer = newCustomer?.customer;
  const changedCustomer = selectedCustomer && selectedCustomer.id !== invoice.customer.id ? selectedCustomer : undefined;

  const body = {
    ...(changedCustomer && { customer: changedCustomer.id }),
    ...(activity?.epigraph && activity.epigraph !== current.epigraph && { epigraph: activity.epigraph }),
    ...(changes.note !== undefined && changes.note !== (current.note ?? "") && { note: changes.note }),
    ...(changes.footer !== undefined && changes.footer !== (current.footer ?? "") && { footer: changes.footer }),
    ...(changes.description !== undefined && changes.description !== current.description && { description: changes.description }),
  };
  const rows = changes.lines;
  if (rows && !current.invoice_lines) return { error: t("invoiceCorrections.couldNotReadAllInvoice") };
  const items = rows && current.invoice_lines ? applyLines({ invoice_lines: current.invoice_lines }, rows) : undefined;
  if (items && !items.lines) return { error: items.error };
  const changedLines = items?.diff?.length ? items.lines : undefined;
  const totals = changedLines && invoiceTotals({ invoice_lines: changedLines });
  if (changedLines && !totals) return { error: t("invoiceCorrections.couldNotCalculateNewInvoice") };
  const newTotal = totals?.totalCents ?? cents(invoice.total_amount);
  const totalChanged = newTotal !== cents(invoice.total_amount);
  const textIssue = !input.keepOriginalText && invoiceLanguageIssue(language, {
    description: body.description ?? "", note: body.note, footer: body.footer,
    invoice_lines: rows?.flatMap((edit) => edit.action === "add" ? [{ concept: edit.concept }] :
      edit.action === "change" && edit.changes.concept ? [{ concept: edit.changes.concept }] : []) ?? [],
  });
  if (textIssue) return { error: textIssue };
  const changesSurcharge = rows?.some((edit) => edit.action === "add" ? edit.surchargeRate > 0 :
    edit.action === "change" && (edit.changes.surchargeRate ?? 0) > 0);
  if (changedCustomer || (changedLines && changesSurcharge)) {
    const finalLines = changedLines ?? current.invoice_lines;
    if (!finalLines) return { error: t("invoiceCorrections.couldNotReadAllInvoice") };
    const selection = selectedCustomer ? { customer: selectedCustomer }
      : await resolveInvoiceCustomer({ customerId: invoice.customer.id }, client, request);
    if (!selection.customer) return { error: selection.error };
    const issue = surchargeIssue(finalLines, selection.customer.hasSurcharge);
    if (issue) return { error: issue };
  }
  const oldSchedule = current.transactions;
  const schedule = editInvoiceSchedule(changes, newTotal, oldSchedule);
  if (schedule.error) return { error: schedule.error };
  if (totalChanged && !oldSchedule) return { error: t("invoiceCorrections.couldNotVerifyCurrentInvoice") };
  if (totalChanged && oldSchedule?.length && !changes.dueDate && !changes.payments) {
    return { error: t("invoiceCorrections.newTotalEnterNewPayment", { value: euros.format(newTotal / 100) }) };
  }
  const editedSchedule = schedule.transactions;
  const patch = { ...body, ...(changedLines && { invoice_lines: changedLines }), ...(editedSchedule && { transactions: editedSchedule }) };
  if (!Object.keys(patch).length) return { error: t("invoiceCorrections.invoiceAlreadyHasTheseDetails") };
  const expectedData = { ...patch, ...(schedule.expected && { transactions: schedule.expected }), ...(changedLines && { total_amount: newTotal / 100 }) };
  const fields = issuedPatchField.options.filter((field) => field in expectedData);
  const lineIds = changedLines?.flatMap(({ id }) => id === undefined ? [] : [id]).sort() ?? [];
  const expected = patchHashes(expectedData, fields, lineIds, schedule.originalIds);
  const card = [
    t("invoiceCorrections.editIssuedInvoiceDated", { number: formatDocumentNumber(quotedRecordText(number)), date: formatDate(invoice.date) }),
    ...(changedCustomer ? [
      t("invoiceCorrections.customer", {
        customer: customerLabel(invoiceCustomerSummary(invoice.customer)),
        changedCustomer: customerLabel(changedCustomer),
      }),
      t("invoiceCorrections.invoiceAmount", { total_amount: euros.format(invoice.total_amount) }),
      t("invoiceCorrections.ifInvoiceWasSentPrevious"),
    ] : []),
    ...(body.description !== undefined ? [t("invoiceCorrections.description", {
      value: current.description ? quotedRecordText(current.description) : t("expenseUpdate.empty"),
      descriptionTranslation: documentText(body.description, changes.descriptionTranslation),
    })] : []),
    ...(body.note !== undefined ? [t("expenseUpdate.note", {
      value: current.note ? quotedRecordText(current.note) : t("expenseUpdate.empty"),
      value2: documentText(body.note, changes.noteTranslation) || t("expenseUpdate.empty"),
    })] : []),
    ...(body.footer !== undefined ? [t("invoiceCorrections.footer", {
      value: current.footer ? quotedRecordText(current.footer) : t("expenseUpdate.empty"),
      value2: documentText(body.footer, changes.footerTranslation) || t("expenseUpdate.empty"),
    })] : []),
    ...(body.epigraph ? [t("invoiceCorrections.activity", {
      value: current.epigraph ? quotedRecordText(current.epigraph) : t("expenseUpdate.primary"),
      epigraph: activity?.label ?? quotedRecordText(body.epigraph),
    })] : []),
    ...(items?.diff ?? []),
    ...(totalChanged ? [t("invoiceCorrections.total", {
      total_amount: euros.format(invoice.total_amount),
      value: euros.format(newTotal / 100),
    })] : []),
    ...(editedSchedule ? [t("invoiceCorrections.paymentSchedule", {
      value: paymentScheduleText(oldSchedule ?? []) || t("expenseUpdate.empty"),
      editedSchedule: paymentScheduleText(editedSchedule),
    }), ...(schedule.warnings ?? [])] : []),
  ].join("\n");
  return { card, body: patch, expected, lineIds, paymentIds: schedule.originalIds, action: t("invoiceCorrections.saveChangesInvoice", { number: formatDocumentNumber(quotedRecordText(number)) }) };
}
