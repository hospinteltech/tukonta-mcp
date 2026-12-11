import { t, formatDate, formatDocumentNumber } from "../i18n/index.js";
import { z } from "zod";
import type { Profile } from "../config/index.js";
import { getCustomer } from "../tukonta/read/customers.js";
import { documentFields } from "../tukonta/read/documents.js";
import { readInvoicePdf } from "../tukonta/read/invoice-pdf.js";
import { getInvoice } from "../tukonta/read/invoices.js";
import { resourceIdSchema, TukontaError, type RequestContext, type TukontaClient } from "../tukonta/client.js";
import { emailAddress } from "../tukonta/email-address.js";
import { quotedRecordText, documentText, keepOriginalText, translation } from "./document-language.js";
import { euros, resolveInvoiceCustomer } from "./invoice-draft.js";
import { readIssuedInvoice } from "./invoice-issue.js";
import { hash, invoiceCustomerLookup, invoiceRecordId, searchMatchingInvoices } from "./invoice-update.js";

const numberLookup = z.strictObject({
  serie: z.string().trim().min(1), number: z.union([z.string().trim().min(1), z.int().positive()]),
});
export const emailInvoiceInput = z.strictObject({
  profile: z.string().min(1),
  invoiceId: resourceIdSchema.optional(),
  lookup: z.union([numberLookup, invoiceCustomerLookup]).optional(),
  to: z.string().optional().describe("Defaults to the customer's address"),
  subject: z.string().regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u).trim().min(1).optional(),
  body: z.string().refine((value) => Boolean(value.trim())).optional(),
  subjectTranslation: translation,
  bodyTranslation: translation,
  keepOriginalText,
  allowResend: z.boolean().optional().describe("Resend only if explicitly requested"),
  confirmPreviousUnknown: z.boolean().optional().describe("Verified that no email was sent"),
});
export const emailResponse = z.object({ to: emailAddress, message: z.string().refine(value => Boolean(value.trim())) });
type Input = z.output<typeof emailInvoiceInput>;
type EmailFields = Pick<Input, "to" | "subject" | "body" | "subjectTranslation" | "bodyTranslation" | "keepOriginalText">;
type Candidate = { id: string; date: string; total: number; description?: string };

export const emailInputChanged = () => t("invoiceEmail.invoicePdfOrRecipientChanged");
export const emailUnknown = () => t("invoiceEmail.couldNotVerifySendingCheck");
export const emailPending = () => t("invoiceEmail.invoiceAwaitingHaciendaConfirmationSend");
const notFound = () => t("invoiceEmail.noMatchingInvoiceFound");
const missingPdf = () => t("invoiceEmail.invoicePdfUnavailableCheckInvoice");
export const draftPdfPending = () => t("invoiceEmail.draftPdfStillBeingPrepared");

const numberedInvoice = z.object({
  id: invoiceRecordId, date: documentFields.date, total_amount: documentFields.total_amount, description: z.string().nullish(),
  issued: z.boolean(), serie: z.string().nullish(), invoice_number: z.union([z.string(), z.number()]).nullish(),
});

function matchesNumber(invoice: { serie?: string | null; invoice_number?: string | number | null },
  lookup: z.output<typeof numberLookup>,
): boolean {
  return invoice.serie?.trim() === lookup.serie && String(invoice.invoice_number ?? "").trim() === String(lookup.number);
}

export async function selectInvoiceForEmail(input: Input, client: TukontaClient, request: RequestContext) {
  const { lookup, invoiceId } = input;
  if (Boolean(invoiceId) === Boolean(lookup)) return { error: t("invoiceEmail.provideInvoiceIdSerieAnd") };
  if (invoiceId) return { id: invoiceId };
  if (!lookup) return { error: notFound() };

  let candidates: Candidate[] | undefined;
  let invoiceMatches: (invoice: Awaited<ReturnType<typeof getInvoice>>) => boolean;
  if ("serie" in lookup) {
    const filter = `${lookup.number}/${lookup.serie}`;
    const page = await client.listAll("/invoices/", { filter, issued: true, order: "asc" },
      { ...request, maxItems: Number.MAX_SAFE_INTEGER }, numberedInvoice);
    if (page.complete) {
      candidates = page.items.filter((row) => row.issued && matchesNumber(row, lookup))
        .map(({ id, date, total_amount, description }) => ({ id, date, total: total_amount, description: description ?? undefined }));
    }
    invoiceMatches = (invoice) => invoice.issued === true && matchesNumber(invoice, lookup);
  } else {
    const { customer, error } = await resolveInvoiceCustomer(lookup, client, request);
    if (!customer) return { error };
    candidates = await searchMatchingInvoices(client, customer.id, lookup, request);
    invoiceMatches = (invoice) => invoice.customer?.id === customer.id &&
      (lookup.date === undefined || invoice.date === lookup.date) &&
      (lookup.total === undefined || invoice.total_amount === lookup.total);
  }

  if (!candidates) return { error: t("invoiceCorrections.couldNotCheckAllInvoices") };
  if (!candidates.length) return { error: notFound() };
  if (candidates.length > 1) return { candidates };
  return { id: candidates[0].id, invoiceMatches };
}

function emailLanguageIssue(language: string, fields: EmailFields) {
  const expected = language.split("-")[0].toLowerCase();
  if (fields.keepOriginalText || (expected !== "es" && expected !== "en")) return;
  if (![fields.subject, fields.body].some((text) => text && /\p{Script=Cyrillic}/u.test(text))) return;
  const name = expected === "es" ? t("documentLanguage.spanishLanguage") : t("documentLanguage.englishLanguage");
  return t("invoiceEmail.emailSubjectOrBodyContains", { name });
}

function customerName(customer: {
  business_name?: string | null; name?: string | null; surname_1?: string | null; surname_2?: string | null; trade_name?: string | null;
}) {
  return customer.business_name?.trim() || [customer.name, customer.surname_1, customer.surname_2].filter(Boolean).join(" ").trim()
    || customer.trade_name?.trim();
}

function emailFingerprint(invoice: Awaited<ReturnType<typeof getInvoice>>, envelope: { to: string; subject?: string; body?: string },
  recipientName: string, documentLanguage: string,
) {
  return hash(JSON.stringify({ invoice, envelope, recipientName, documentLanguage }, (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value));
}

export async function inspectInvoiceForEmail(
  client: TukontaClient, invoiceId: string, profile: Profile, fields: EmailFields, request: RequestContext,
  invoiceMatches?: (invoice: Awaited<ReturnType<typeof getInvoice>>) => boolean,
) {
  const invoice = await getInvoice(client, invoiceId, request).catch((error: unknown) => {
    if (error instanceof TukontaError && error.status === 404) return undefined;
    throw error;
  });
  if (!invoice) return { error: t("documents.invoiceNotFoundThisTukonta") };
  if (invoice.id !== invoiceId || (invoiceMatches && !invoiceMatches(invoice))) return { error: emailInputChanged() };
  const draft = invoice.issued === false;
  if (invoice.ticketbai_status?.trim().toLowerCase() === "pending") return { error: emailPending() };
  const issued = readIssuedInvoice(invoice, invoiceId);
  if ((!draft && !issued) || !invoice.customer?.id) return { error: t("invoiceEmail.tukontaReturnedIncompleteInvoiceDetails") };

  const embeddedName = customerName(invoice.customer);
  const needCustomer = fields.to === undefined || !embeddedName;
  const customer = needCustomer ? await getCustomer(client, invoice.customer.id, request).catch((error: unknown) => {
    if (error instanceof TukontaError && error.status === 404) return undefined;
    throw error;
  }) : undefined;
  if (needCustomer && !customer) return { error: t("invoiceEmail.customerRecordNotFoundTukonta") };
  if (customer && customer.id !== invoice.customer.id) return { error: emailInputChanged() };
  const rawRecipient = fields.to ?? customer?.email;
  if (fields.to === undefined && !rawRecipient?.trim()) return { error: t("invoiceEmail.customerHasNoEmailAddress") };
  const address = emailAddress.safeParse(rawRecipient);
  if (!address.success) return { error: t("invoiceEmail.enterOneValidEmailAddress") };
  const to = address.data;
  const languageIssue = emailLanguageIssue(profile.documentLanguage, fields);
  if (languageIssue) return { error: languageIssue };

  const pdf = await readInvoicePdf(client, invoiceId, request);
  if (pdf.state === "ticketbai_pending") return { error: emailPending() };
  if (pdf.state !== "ready") return { error: draft && pdf.state === "pdf_not_ready" ? draftPdfPending() : missingPdf() };

  const { subject, body, subjectTranslation, bodyTranslation } = fields;
  const envelope = { to, ...(subject !== undefined && { subject }), ...(body !== undefined && { body }) };
  const name = embeddedName || (customer && customerName(customer)) || t("companies.unnamed");
  const number = issued?.number;
  const text = subject === undefined && body === undefined ? t("invoiceEmail.tukontaSDefaultSubjectAnd") : [
    subject === undefined ? t("invoiceEmail.subjectTukontaSDefaultSubject") : t("invoiceEmail.subject", { value: documentText(subject, subjectTranslation) }),
    body === undefined ? t("invoiceEmail.bodyTukontaSDefaultText") : t("invoiceEmail.body", { value: documentText(body, bodyTranslation) }),
  ].join("\n");
  const sandbox = profile.env === "sandbox";
  const card = [
    ...(number ? [t("invoiceEmail.invoiceTotal", {
      number: formatDocumentNumber(quotedRecordText(number)), name: quotedRecordText(name), total_amount: euros.format(invoice.total_amount),
    })] : [sandbox ? t("invoiceEmail.thisUnnumberedDraftDraftPdf") : t("invoiceEmail.thisUnnumberedDraftCustomerWill"),
      t("invoiceEmail.total", { date: formatDate(invoice.date), name: quotedRecordText(name), total_amount: euros.format(invoice.total_amount) })]),
    t("invoiceEmail.recipient", { to: quotedRecordText(to) }),
    ...(sandbox ? [t("invoiceEmail.sandboxTukontaSendsEmailYour")] : []),
    text, ...(!draft ? [t("invoiceEmail.invoicePdfWillBeAttached")] : []),
    t("invoiceEmail.sentEmailCannotBeRecalled"),
  ].join("\n");
  return { snapshot: { fingerprint: emailFingerprint(invoice, envelope, name, profile.documentLanguage), envelope, card, number, draft } };
}
