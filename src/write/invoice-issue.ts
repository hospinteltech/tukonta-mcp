import { t, formatNumber, formatDecimal, formatDate, formatDocumentNumber } from "../i18n/index.js";
import { z } from "zod";
import { getCustomer } from "../tukonta/read/customers.js";
import { optionalMoney } from "../tukonta/read/documents.js";
import { rectificativeSummary, ticketbaiStatus } from "../tukonta/read/invoices.js";
import { normalizeNif } from "../tukonta/read/parties.js";
import { articleLabel } from "../tukonta/articles.js";
import { resourceIdSchema, TukontaError, type RequestContext, type TukontaClient } from "../tukonta/client.js";
import { isOssSeries } from "../tukonta/invoice-series.js";
import { companySeries } from "../tukonta/company.js";
import { quotedRecordText, invoiceLanguageIssue, keepOriginalText } from "./document-language.js";
import { euros, invoiceTotals, todayInMadrid } from "./invoice-draft.js";
import { invoiceScheduleKey, lineTaxDescription, rectificativeDateIssue, retentionWarnings } from "./invoice-fields.js";
import {
  hash, invoiceCustomerLookup, invoiceRecordId, readInvoiceDraft, storedInvoiceDraft,
} from "./invoice-update.js";
import { invoiceScheduleHasExpectedSign } from "../tukonta/money.js";
import { cents } from "./money.js";
import { spanishNifKind, validSpanishNif } from "./spain.js";

export const issueInvoiceInput = z.strictObject({
  profile: z.string().min(1),
  invoiceId: resourceIdSchema.optional(),
  lookup: invoiceCustomerLookup.optional(),
  serie: z.string().trim().min(1).optional(),
  keepOriginalText,
});

const seriesSchema = companySeries
  .refine((series) => new Set(series.map(({ name }) => name)).size === series.length);
type Serie = z.output<typeof seriesSchema>[number];

export { isOssSeries } from "../tukonta/invoice-series.js";

export function selectInvoiceSeries(value: unknown, chosen?: string, ossOnly = false) {
  const available = seriesSchema.safeParse(value);
  if (!available.success || !available.data.length) {
    return { error: t("invoiceIssue.tukontaDidNotListAvailable") };
  }
  const series = ossOnly ? available.data.filter(({ name }) => isOssSeries(name)) : available.data;
  const names = series.map(({ name }) => name);
  if (ossOnly && (!names.length || (chosen && !names.includes(chosen)))) {
    return { error: t("invoiceIssue.correctIvaOssInvoiceChoose"), series: names };
  }
  if (chosen) {
    const serie = series.find(({ name }) => name === chosen);
    return serie ? { serie } :
      { error: t("invoiceIssue.serieWasNotFoundAvailable", { chosen, value: names.map(quotedRecordText).join(", ") }), series: names };
  }
  const defaults = series.filter((serie) => serie.default);
  if (defaults.length === 1) return { serie: defaults[0] };
  return series.length === 1 ? { serie: series[0] } : { series: names };
}

const issueDraft = storedInvoiceDraft.extend({
  total_tax_base: optionalMoney, total_vat_quota: optionalMoney,
});
const invoiceState = z.object({ id: invoiceRecordId, issued: z.boolean() });
const chronologyRecord = invoiceState.extend({ date: z.iso.date(), serie: z.string().nullish() });

export const invoiceAlreadyIssued = () => t("invoiceIssue.invoiceAlreadyIssued");
export const issueDraftChanged = () => t("invoiceIssue.draftOrIssuanceDetailsChanged");

async function lastLaterInvoiceDate(client: TukontaClient, date: string, name: string, request: RequestContext) {
  const year = date.slice(0, 4);
  const end = `${year}-12-31`;
  const page = await client.listAll("/invoices/", { minDate: date, maxDate: end, issued: true, order: "desc" },
    { ...request, maxItems: Number.MAX_SAFE_INTEGER }, chronologyRecord);
  if (!page.complete ||
    page.items.some((invoice) => invoice.issued && !invoice.serie?.trim())) {
    throw new TukontaError("invalid_response");
  }
  return page.items.filter((invoice) => invoice.issued && invoice.date > date && invoice.date <= end &&
    (invoice.serie === name || invoice.serie === `${year}/${name}`))
    .reduce<string | undefined>((latest, item) => !latest || item.date > latest ? item.date : latest, undefined);
}

const missingResource = (error: unknown) => error instanceof TukontaError && error.status === 404;

const originalForIssue = chronologyRecord.extend({
  invoice_number: z.union([z.number(), z.string()]).nullish(),
  customer: z.object({ id: invoiceRecordId }),
});

export async function readDraftForIssue(client: TukontaClient, invoiceId: string, request: RequestContext) {
  const current = await readInvoiceDraft(client, invoiceId, request).catch((error: unknown) => {
    if (!missingResource(error)) throw error;
  });
  if (current === undefined) return { error: t("documents.invoiceNotFoundThisTukonta") };
  const state = invoiceState.safeParse(current);
  if (state.success && state.data.id === invoiceId && state.data.issued) return { error: invoiceAlreadyIssued() };
  const result = issueDraft.safeParse(current);
  if (!result.success || result.data.id !== invoiceId) {
    return { error: t("invoiceIssue.couldNotVerifyDraftDetails") };
  }

  const draft = result.data;
  if (!draft.rectificative_invoice) return { draft };
  const originalId = draft.rectificative_invoice.id?.toString();
  const original = originalId && originalForIssue.safeParse(await readInvoiceDraft(client, originalId, request)
    .catch((error: unknown) => { if (!missingResource(error)) throw error; }));
  if (!original || !original.success || original.data.id !== originalId || !original.data.issued ||
    original.data.customer.id !== draft.customer.id || !knownNumber(original.data.invoice_number) || !original.data.serie?.trim()) {
    return { error: t("invoiceIssue.couldNotVerifyOriginalInvoice") };
  }
  const dateIssue = rectificativeDateIssue(draft.date, original.data.date);
  if (dateIssue) return { error: dateIssue };
  return { draft, original: original.data };
}

export async function inspectInvoiceForIssue(
  client: TukontaClient, draft: z.output<typeof issueDraft>, serie: Serie, language: string, keepText: boolean,
  request: RequestContext, original?: z.output<typeof originalForIssue>,
) {
  if (!original && draft.total_amount <= 0) return { error: t("invoiceIssue.invoiceTotalMustBePositive") };
  if (draft.date > todayInMadrid()) return { error: t("invoiceIssue.invoiceCannotBeIssuedFuture") };
  const languageIssue = !keepText && invoiceLanguageIssue(language, draft);
  if (languageIssue) return { error: languageIssue };

  const customer = await getCustomer(client, draft.customer.id, request).catch((error: unknown) => {
    if (!missingResource(error)) throw error;
  });
  if (!customer || customer.id !== draft.customer.id) return { error: t("invoiceIssue.invoiceCustomerNotFoundCheck") };
  const name = customer.business_name?.trim() || [customer.name, customer.surname_1, customer.surname_2].filter(Boolean).join(" ").trim()
    || customer.trade_name?.trim() || t("invoiceIssue.unnamed");
  const rawNif = customer.cif ?? "";
  const nif = normalizeNif(rawNif);
  const nifKind = spanishNifKind(nif);
  if (!nif || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(rawNif) ||
    (nifKind ? !validSpanishNif(nif, nifKind) : customer.country_code?.trim().toUpperCase() === "ES")) {
    return { error: t("invoiceIssue.customerLacksCompleteValidNif", { name: quotedRecordText(name) }) };
  }
  const address = [customer.address, customer.postal_code, customer.town, customer.region, customer.country_code]
    .map((item) => item?.trim());
  if (!address.every(Boolean) || !/^[A-Z]{2}$/i.test(address[4] ?? "")) {
    return { error: t("invoiceIssue.customerMissingAddressDetailsAdd", { name: quotedRecordText(name) }) };
  }

  const latest = await lastLaterInvoiceDate(client, draft.date, serie.name, request).catch((error: unknown) => {
    if (!(error instanceof TukontaError) || error.code !== "invalid_response") throw error;
    return null;
  });
  if (latest === null) return { error: t("invoiceIssue.couldNotCheckDatesIssued") };
  if (latest) {
    return { error: t("invoiceIssue.invoiceDatePrecedesLastIssued", { name: quotedRecordText(serie.name), latest: formatDate(latest) }) };
  }

  const totals = invoiceTotals(draft);
  const scheduled = draft.transactions.reduce((sum, row) => sum + BigInt(cents(row.amount)), 0n);
  if (!totals || (draft.total_tax_base != null && cents(draft.total_tax_base) !== totals.baseCents) ||
    (draft.total_vat_quota != null && cents(draft.total_vat_quota) !== totals.vatCents) ||
    cents(draft.total_amount) !== totals.totalCents || !draft.transactions.length ||
    !invoiceScheduleHasExpectedSign(totals.totalCents, draft.transactions) || scheduled !== BigInt(totals.totalCents)) {
    return { error: t("invoiceIssue.couldNotVerifyInvoiceAmounts") };
  }
  const base = draft.total_tax_base ?? totals.baseCents / 100;
  const vat = draft.total_vat_quota ?? totals.vatCents / 100;
  const expected = issueEvidence(draft, serie.name);

  const customerSnapshot = { id: customer.id, name, nif, address };
  const fingerprint = hash(JSON.stringify({ draft, original, customer: customerSnapshot, serie, language }));
  const body = {
    issued: true as const, serie: serie.name, customer: customer.id, date: draft.date,
    description: draft.description, invoice_lines: draft.invoice_lines,
    ...(draft.note != null && { note: draft.note }),
    ...(draft.footer != null && { footer: draft.footer }),
    ...(draft.epigraph != null && { epigraph: draft.epigraph }),
    ...(original && { rectificative_invoice: original.id }),
  };
  const number = knownNumber(draft.invoice_number);
  const total = euros.format(draft.total_amount);
  const action = number ? t("invoiceIssue.issueInvoice", { number: formatDocumentNumber(quotedRecordText(number)) }) : t("invoiceIssue.issueInvoiceSerie", { name: quotedRecordText(serie.name), total });
  const percent = (value: number) => formatDecimal(value, "percent");
  const card = [
    t("invoiceIssue.invoiceIssuance"),
    ...(original ? [rectificativeSummary(original)] : []),
    t("deleteDraft.customerNif", { name: quotedRecordText(name), nif: quotedRecordText(nif) }),
    t("invoiceIssue.address", { value: quotedRecordText(address.join(", ")) }),
    t("invoiceIssue.dateSerie", { date: formatDate(draft.date), name: quotedRecordText(serie.name) }),
    number ? t("invoiceIssue.invoiceNumber", { number: quotedRecordText(number) }) : t("invoiceIssue.numberWillBeAssignedIssuance"),
    t("invoiceUpdate.description", { value: "", descriptionTranslation: quotedRecordText(draft.description) }),
    ...draft.invoice_lines.map((line, index) => t("invoiceIssue.vat", {
      concept: quotedRecordText(line.concept),
      quantity: formatDecimal(line.quantity),
      unit_price: euros.format(line.unit_price),
      vat_rate: percent(line.vat_rate),
      value: lineTaxDescription(line, totals.lines[index]),
      income_type: articleLabel("income", line.income_type),
    })),
    ...(draft.note ? [t("expenseUpdate.currentNote", { note: quotedRecordText(draft.note) })] : []),
    ...(draft.footer ? [t("invoiceIssue.invoiceFooter", { footer: quotedRecordText(draft.footer) })] : []),
    t("invoiceIssue.baseVatTotal", { value: euros.format(base), value2: euros.format(vat), total }),
    ...retentionWarnings(draft.invoice_lines),
    t("invoiceIssue.issuanceRestrictsEditsAndCancellation"),
  ].join("\n");
  return { snapshot: { fingerprint, body, card, action, expected } };
}

function knownNumber(value: string | number | null | undefined) {
  const number = String(value ?? "").trim();
  return number && !/^0+$/.test(number) ? number : undefined;
}

const issuedFields = invoiceState.extend({
  invoice_number: z.union([z.string(), z.int().positive()]).nullish(),
  serie: z.string().nullish(),
  ticketbai_status: z.string().nullish(),
});

export function readIssuedInvoice(payload: unknown, id: string) {
  const result = issuedFields.safeParse(payload);
  if (!result.success || result.data.id !== id || !result.data.issued) return;
  const number = knownNumber(result.data.invoice_number);
  if (!number) return;
  const serie = result.data.serie?.trim();
  return { number: serie ? `${serie}-${number}` : number,
    ticketbaiStatus: ticketbaiStatus.safeParse(result.data.ticketbai_status).data };
}

const issueAmounts = storedInvoiceDraft.pick({ date: true, total_amount: true, transactions: true });
const issuedPayload = z.object({
  ...invoiceState.shape, serie: z.string().nullish(),
  date: issueAmounts.shape.date.optional(),
  total_amount: issueAmounts.shape.total_amount.optional().catch(undefined),
  transactions: issueAmounts.shape.transactions.optional().catch(undefined),
});
const issueEvidenceSchema = z.object({ total: z.string(), serie: z.string(), schedule: z.string(), date: z.string(), year: z.string() });
type IssueEvidence = z.output<typeof issueEvidenceSchema>;
const seriesName = (serie: string, year: string) =>
  serie.replace(/^\d{4}\//u, (prefix) => hash(prefix.slice(0, 4)) === year ? "" : prefix);
const issueSchedule = (rows: z.output<typeof issueAmounts>["transactions"]) =>
  hash(JSON.stringify(invoiceScheduleKey(rows, rows.map(({ id }) => id))));

function issueEvidence(invoice: z.output<typeof issueAmounts>, serie: string): IssueEvidence {
  return {
    total: hash(String(cents(invoice.total_amount))),
    serie: hash(serie),
    date: hash(invoice.date),
    year: hash(invoice.date.slice(0, 4)),
    schedule: issueSchedule(invoice.transactions),
  };
}

export function expectedIssue(evidence: unknown) {
  return issueEvidenceSchema.safeParse(evidence).data;
}

export function verifyIssuedInvoice(payload: unknown, id: string, expected: IssueEvidence) {
  const result = issuedPayload.safeParse(payload);
  if (!result.success) return {};
  const { id: actualId, issued, date, total_amount: total, transactions: schedule } = result.data;
  if (actualId !== id || !issued || (date !== undefined && hash(date) !== expected.date)) return { mismatch: true };
  const serie = result.data.serie?.trim();
  if ((serie && hash(serie) !== expected.serie && hash(seriesName(serie, expected.year)) !== expected.serie) ||
    (total !== undefined && hash(String(cents(total))) !== expected.total) ||
    (schedule && issueSchedule(schedule) !== expected.schedule)) return { mismatch: true };
  if (!date || !serie || total === undefined || !schedule) return {};
  return { issued: readIssuedInvoice(payload, id) };
}

export function unchangedIssueDraft(payload: unknown, id: string, expected: IssueEvidence) {
  const draft = issueDraft.safeParse(payload).data;
  return draft?.id === id && hash(draft.date) === expected.date &&
    hash(String(cents(draft.total_amount))) === expected.total &&
    issueSchedule(draft.transactions) === expected.schedule;
}

const conflictBody = z.object({
  ticketbai_pending: z.boolean().optional(),
  invoice: z.unknown().optional(),
  message: z.string().optional(),
});

export function describeIssueConflict(payload: unknown, id: string) {
  const parsed = conflictBody.safeParse(payload);
  if (!parsed.success) return {};
  const { ticketbai_pending, invoice, message } = parsed.data;
  if (ticketbai_pending) return { pending: true as const, invoice };
  if (message && /retenci[oó]n|retention_rate|irpf/i.test(message)) {
    const line = message.match(/(?:l[ií]nea|line)\s*(\d+)/iu)?.[1];
    if (line) {
      return { rejection: t("invoiceIssue.lineTukontaRejectedIrpfWithholding", { line: formatNumber(Number(line)) }) };
    }
  }
  const state = invoiceState.safeParse(invoice);
  if (state.success && state.data.id === id && !state.data.issued) {
    return { rejection: t("invoiceIssue.haciendaDidNotConfirmReceipt") };
  }
  if (!invoice && message && /hacienda/i.test(message) && /confirm|pendiente/i.test(message) &&
    /otr[ao]|no se puede[n]? emitir|no se permite emitir/i.test(message)) {
    const number = message.match(/factura\s+(?:n[úu]mero\s+|n[º°]\s*)?([\d][\d/.-]*[\d]|\d)\b/i)?.[1];
    return { rejection: t("invoiceIssue.anotherInvoiceStillAwaitingHacienda", { value: number ? ` ${formatDocumentNumber(quotedRecordText(number))}` : "" }) };
  }
  if (message && /anterior.*última factura.*serie/i.test(message)) {
    return { rejection: t("invoiceIssue.invoiceDatePrecedesLastInvoice") };
  }
  if (message && /fecha en el futuro/i.test(message)) {
    return { rejection: t("invoiceIssue.invoiceCannotBeIssuedFuture") };
  }
  if (message && /serie.*no está en la lista/i.test(message)) {
    return { rejection: issueDraftChanged() };
  }
  return {};
}
