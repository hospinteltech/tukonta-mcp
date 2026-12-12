import { quotedRecordText } from "./document-language.js";
import { t, formatDate, formatDocumentNumber } from "../i18n/index.js";
import { inputDate } from "../tukonta/input-date.js";
import { z } from "zod";
import { documentFields, optionalMoney } from "../tukonta/read/documents.js";
import { partySummarySchema } from "../tukonta/read/parties.js";
import { articleLabel, knownArticleCode } from "../tukonta/articles.js";
import { resourceIdSchema } from "../tukonta/client.js";
import { expenseInput } from "./expense.js";
import { euros, invoiceInput } from "./invoice-draft.js";
import { incomeLookup, incomeMissing } from "./income.js";
import { hash } from "./invoice-update.js";
const draftKind = z.enum(["invoice", "expense", "income"]);

const { customerId, customerNif, total } = invoiceInput.shape;
const { providerId, providerNif, expenseNumber } = expenseInput.shape;
const date = inputDate;

export const deleteDraftInput = z.strictObject({
  profile: z.string().min(1), kind: draftKind, id: resourceIdSchema.optional(),
  lookup: z.union([
    z.strictObject({ customerId, customerNif, date: date.optional(), total })
      .refine((value) => value.date !== undefined || value.total !== undefined, { error: () => t("deleteDraft.provideInvoiceDateOrTotal") }),
    incomeLookup,
    z.strictObject({ providerId, providerNif, expenseNumber }),
  ]).optional(),
});

type Kind = z.infer<typeof draftKind>;
const id = z.union([resourceIdSchema, z.int().positive().transform(String)]);
const party = partySummarySchema.extend({ id });
const line = z.object({
  concept: z.string().nullish(), amount: optionalMoney, total_amount: optionalMoney,
  income_type: z.unknown().optional(), expense_type: z.unknown().optional(),
});
const status = z.object({ id, issued: z.boolean().optional(), locked: z.boolean().nullish(), is_locked: z.boolean().nullish() });
const cardFields = z.object({ date, total_amount: documentFields.total_amount });
const invoiceDraft = cardFields.extend({
  description: z.string().nullish(), customer: party, invoice_lines: z.array(line),
});
const income = cardFields.extend({ document_number: z.string().min(1), customer: party, invoice_lines: z.array(line) });
const expenseDraft = cardFields.extend({
  expense_number: z.string().nullish(), provider: party, expense_lines: z.array(line),
  attachments: z.unknown().optional(),
});

export const changedDraft = () => t("deleteDraft.draftChangedPrepareDeletionAgain");
export const deleteConflict = () => t("deleteDraft.tukontaRefusedDeleteDocumentMay");
export const lockedExpenseDeletion = () => t("deleteDraft.thisExpenseLockedAndCannot");
export const deleteMissing = {
  get invoice() { return t("documents.invoiceNotFoundThisTukonta"); },
  get expense() { return t("recordPayment.expenseNotFoundThisTukonta"); },
  get income() { return incomeMissing(); },
};
const incomplete = () => t("deleteDraft.tukontaReturnedIncompleteDocumentDetails");
const refused = {
  get invoice() { return t("deleteDraft.thisIssuedInvoiceCannotBe"); },
};

// GET can reorder JSON fields without changing the document. Array order and all readable values are significant.
function fingerprint(value: unknown): string {
  return hash(JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : item));
}

export function parseDeleteDraft(value: unknown, documentId: string, kind: Kind) {
  const state = status.safeParse(value);
  if (!state.success || state.data.id !== documentId || (kind !== "income" && state.data.issued === undefined)) return { error: incomplete() };
  if (kind === "invoice" && state.data.issued) return { error: refused.invoice };
  if (state.data.locked || state.data.is_locked) return { error: kind === "expense" ? lockedExpenseDeletion() : deleteConflict() };
  const draft = (kind === "invoice" ? invoiceDraft : kind === "income" ? income : expenseDraft).safeParse(value);
  return draft.success ? { draft: draft.data, fingerprint: fingerprint(value), issued: kind !== "income" && state.data.issued === true } : { error: incomplete() };
}

function pdfWarning(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    if (!value.length) return;
    const metadata = z.object({ file_name: z.string().nullish(), mime_type: z.string().nullish() });
    const files = value.map((file) => metadata.safeParse(file));
    if (files.some((file) => file.success &&
      (file.data.mime_type?.toLowerCase() === "application/pdf" || /\.pdf$/iu.test(file.data.file_name ?? "")))) {
      return t("deleteDraft.attachedPdfWillBeDeleted");
    }
  }
  return t("deleteDraft.anyPdfAttachedExpenseWill");
}

export function describeDeleteDraft(
  draft: z.output<typeof invoiceDraft> | z.output<typeof income> | z.output<typeof expenseDraft>, partyDetails?: { name: string; nif?: string }, issued = false,
) {
  const isSale = "customer" in draft;
  const isIncome = "document_number" in draft;
  const counterparty = isSale ? draft.customer : draft.provider;
  const name = quotedRecordText(counterparty.business_name?.trim() ||
    [counterparty.name, counterparty.surname_1, counterparty.surname_2].filter(Boolean).join(" ").trim() ||
    counterparty.trade_name?.trim() || partyDetails?.name?.trim() || t("companies.unnamed"));
  const rawNif = counterparty.cif?.trim() || partyDetails?.nif?.trim();
  const nif = rawNif ? quotedRecordText(rawNif) : t("companies.unspecified");
  const rawNumber = isIncome ? draft.document_number.trim() : isSale ? "" : draft.expense_number?.trim();
  const number = rawNumber ? quotedRecordText(rawNumber) : "";
  const total = euros.format(draft.total_amount);
  const items = isSale ? draft.invoice_lines : draft.expense_lines;
  const articleKind = isSale ? "income" : "expense";
  const lines = items.slice(0, 5).map((item) => {
    const article = knownArticleCode(articleKind, isSale ? item.income_type : item.expense_type);
    const concept = item.concept?.trim() || t("prepareInvoice.noDescription");
    const shortConcept = concept.length > 120 ? concept.slice(0, 119) + "…" : concept;
    const amount = item.total_amount ?? item.amount;
    return [
      `• ${quotedRecordText(shortConcept)}`,
      amount == null ? undefined : euros.format(amount),
      article ? articleLabel(articleKind, article) : undefined,
    ].filter(Boolean).join(" · ");
  });
  if (isIncome) {
    return {
      action: t("deleteDraft.deleteIncome", { number: formatDocumentNumber(number) }),
      card: [t("deleteDraft.deleteIncomePermanently", { number: formatDocumentNumber(number) }), t("deleteDraft.customerNif", { name, nif }),
        t("deleteDraft.dateTotal", { date: formatDate(draft.date), total }), ...lines].join("\n"),
    };
  }
  const action = isSale ? t("deleteDraft.deleteInvoiceDraft", { name, total })
    : t("deleteDraft.deleteExpense", {
      value: issued ? t("deleteDraft.confirmed") : "",
      value2: number ? formatDocumentNumber(number) : t("attachExpensePdf.noNumber"),
      name,
    });
  const card = [
    isSale ? t("deleteDraft.documentDeleteInvoiceDraft") : issued ? t("deleteDraft.documentDeleteConfirmedExpense") : t("deleteDraft.documentDeleteExpenseDraft"),
    `${isSale ? t("parties.customer") : t("parties.supplier")} — ${name}, NIF ${nif}.`,
    isSale ? draft.description && quotedRecordText(draft.description) : t("deleteDraft.expenseNumber", { value: number || t("companies.unspecified") }),
    t("deleteDraft.dateTotal", { date: formatDate(draft.date), total }),
    ...(lines.length ? lines : [t("deleteDraft.noLines")]),
    items.length > lines.length ? t("deleteDraft.additionalLines", { value: items.length - lines.length }) : undefined,
    isSale ? undefined : pdfWarning(draft.attachments),
    issued ? t("deleteDraft.expenseDeletionPermanent") : t("deleteDraft.draftDeletionPermanent"),
  ].filter(Boolean).join("\n");
  return { action, card };
}
