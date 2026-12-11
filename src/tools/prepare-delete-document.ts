import { quotedRecordText } from "../write/document-language.js";
import { t } from "../i18n/index.js";
import { newCardRateLimit, type OperationPipeline, type Reconciliation, type WriteCall } from "../write/operation.js";
import { businessKey, type PendingOperation } from "../write/pending.js";
import type { StaticToolServer } from "./static-server.js";
import { z } from "zod";
import { getDocumentDetail } from "../tukonta/read/documents.js";
import { TukontaClient, TukontaError, type RequestContext } from "../tukonta/client.js";
import {
  changedDraft, deleteConflict, lockedExpenseDeletion, deleteDraftInput, deleteMissing, describeDeleteDraft,
  parseDeleteDraft,
} from "../write/delete-draft.js";
import { resolveProvider } from "../write/expense.js";
import { searchExpensesForUpdate } from "../write/expense-update.js";
import { euros, resolveInvoiceCustomer } from "../write/invoice-draft.js";
import { incomeChanged, incomeLookup, searchIncomes } from "../write/income.js";
import { hash, searchMatchingInvoices } from "../write/invoice-update.js";
import { readOnlyAnnotations, type CompanyContext } from "./context.js";
import { confirmedBy, writeResult } from "./write-confirmation.js";

type Input = z.output<typeof deleteDraftInput>;
type Candidate = { id: string; date: string; total: number; description?: string };

function readDocument(client: TukontaClient, kind: Input["kind"], id: string, request: RequestContext) {
  return getDocumentDetail(client, kind, id, request, z.unknown(), deleteMissing[kind]);
}

const isMissing = (error: unknown) => error instanceof TukontaError && error.status === 404;

async function readCounterparty(client: TukontaClient, kind: Input["kind"], id: string, request: RequestContext) {
  if (kind !== "expense") return (await resolveInvoiceCustomer({ customerId: id }, client, request)).customer;
  return (await resolveProvider({ providerId: id }, client, request)).provider;
}

async function findCandidates(client: TukontaClient, input: Input, request: RequestContext) {
  const { lookup, kind } = input;
  if (!lookup) return { error: deleteMissing[kind] };
  let candidates: Candidate[] | undefined;
  let partyId: string | undefined;
  if (kind === "income") {
    const criteria = incomeLookup.safeParse(lookup).data;
    if (!criteria) return { error: t("prepareDeleteDocument.provideDocumentNumberOrCustomer") };
    if (!("documentNumber" in criteria) || criteria.customerId || criteria.customerNif) {
      const { customer, error } = await resolveInvoiceCustomer(criteria, client, request);
      if (!customer) return { error };
      partyId = customer.id;
    }
    const search = "documentNumber" in criteria ? { documentNumber: criteria.documentNumber } : { date: criteria.date };
    candidates = await searchIncomes(client, { ...search, customerId: partyId }, request);
  } else if (kind === "invoice" && !("expenseNumber" in lookup) && !("documentNumber" in lookup)) {
    const { customer, error } = await resolveInvoiceCustomer(lookup, client, request);
    if (!customer) return { error };
    partyId = customer.id;
    candidates = await searchMatchingInvoices(client, partyId, lookup, request);
  } else if (kind === "expense" && "expenseNumber" in lookup) {
    const { provider, error } = await resolveProvider(lookup, client, request);
    if (!provider) return { error };
    partyId = provider.id;
    candidates = await searchExpensesForUpdate(client, provider, lookup.expenseNumber, request);
  } else {
    return { error: t("prepareDeleteDocument.invoiceProvideCustomerAndDate") };
  }
  return candidates ? { candidates, partyId } :
    { error: t("prepareDeleteDocument.couldNotCheckAllDocuments") };
}

function matchesLookup(input: Input, draft: NonNullable<ReturnType<typeof parseDeleteDraft>["draft"]>, partyId: string | undefined): boolean {
  if (input.kind === "income" && "document_number" in draft) {
    const lookup = incomeLookup.safeParse(input.lookup).data;
    return !!lookup && (!partyId || draft.customer.id === partyId) &&
      ("documentNumber" in lookup ? draft.document_number === lookup.documentNumber : draft.date === lookup.date);
  }
  if (input.kind === "invoice" && input.lookup && !("expenseNumber" in input.lookup) && !("documentNumber" in input.lookup) && "customer" in draft) {
    const { date } = input.lookup;
    const total = "total" in input.lookup ? input.lookup.total : undefined;
    return draft.customer.id === partyId && (date === undefined || draft.date === date) &&
      (total === undefined || draft.total_amount === total);
  }
  return input.kind === "expense" && !!input.lookup && "expenseNumber" in input.lookup && "provider" in draft &&
    draft.provider.id === partyId && draft.expense_number?.trim() === input.lookup.expenseNumber;
}

type DeleteOutcome = { kind: Input["kind"]; documentId: string; operationId: string;
  issued?: boolean; confirmation: WriteCall["confirmation"]; reconciledByRead?: boolean };

function saved(event: DeleteOutcome, context: CompanyContext) {
  const name = event.kind === "invoice" ? t("documents.invoiceDraft") : event.kind === "income" ? t("prepareDeleteDocument.income") : event.issued ? t("attachExpensePdf.confirmedExpense") : t("attachExpensePdf.expenseDraft");
  const message = event.reconciledByRead ? t("prepareDeleteDocument.deletedVerifiedReadingBack", { name }) : t("prepareDeleteDocument.deleted", { name });
  return writeResult(`${message} ${confirmedBy(event)}`, context, {
    status: "deleted", kind: event.kind, id: event.documentId, operationId: event.operationId,
    confirmation: event.confirmation, reconciledByRead: !!event.reconciledByRead,
  });
}

async function reconcile(event: DeleteOutcome, { client, request, context }: WriteCall): Promise<Reconciliation> {
  try {
    const current = await readDocument(client, event.kind, event.documentId, request);
    const id = z.object({ id: z.union([z.string(), z.int()]) }).safeParse(current).data?.id;
    return { state: id !== undefined && String(id) === event.documentId ? "not_found" : "unknown" };
  } catch (error) {
    return isMissing(error) ? { state: "done", reply: saved({ ...event, reconciledByRead: true }, context) } : { state: "unknown" };
  }
}

export function registerDeleteDocument(
  server: StaticToolServer, pipeline: OperationPipeline,
): void {
  server.addTool("prepare_delete_document", {
    title: "Prepare document deletion",
    description: "Delete an invoice draft, expense or income record.",
    annotations: readOnlyAnnotations,
    inputSchema: deleteDraftInput,
  }, (input, extra) => pipeline.prepare(input.profile, extra, async (call) => {
    const { request, result, client } = call;
    const { kind, id, lookup } = input;
    const reject = (message: string) => result(message, { status: "rejected", kind }, true);
    client.checkWriteData(input);
    if (Boolean(id) === Boolean(lookup)) return reject(t("prepareDeleteDocument.provideDocumentIdOrDetails"));
    let documentId = id;
    let partyId;
    if (lookup) {
      const search = await findCandidates(client, input, request);
      if (!search.candidates) return reject(search.error);
      if (!search.candidates.length) return reject(deleteMissing[kind]);
      if (search.candidates.length > 1) {
        const choices = search.candidates.map(({ id, date, description, total }, index) =>
          `${index + 1}. ${date}${description ? ` · ${quotedRecordText(description)}` : ""} · ${euros.format(total)} (ID ${quotedRecordText(id)})`).join("\n");
        return result(t("prepareDeleteDocument.severalDocumentsMatchChooseCorrect", { choices }),
          { status: "choose_document", kind, candidates: search.candidates });
      }
      documentId = search.candidates[0].id;
      partyId = search.partyId;
    }
    if (!documentId) return reject(deleteMissing[kind]);

    const target = {
      document: `${kind === "invoice" ? t("prepareDeleteDocument.invoice") : kind === "expense" ? t("prepareDeleteDocument.expense") : t("prepareDeleteDocument.incomeLowercase")} ID ${quotedRecordText(documentId)}`,
      tool: "delete_draft", key: businessKey("delete_draft", kind, documentId), targetId: documentId,
      reconcile: async (fresh: WriteCall, entry: PendingOperation) => reconcile({
        kind, documentId, operationId: entry.operationId, confirmation: fresh.confirmation,
        issued: entry.expected === businessKey("issued", true),
      }, fresh),
    } as const;
    const pending = await pipeline.checkPending(call, target);
    if (pending) return pending;
    const current = await readDocument(client, kind, documentId, request).catch((readError: unknown) => {
      if (!isMissing(readError)) throw readError;
    });
    if (current === undefined) return reject(deleteMissing[kind]);
    const parsed = parseDeleteDraft(current, documentId, kind);
    if (!parsed.draft) return reject(parsed.error);
    if (lookup && !matchesLookup(input, parsed.draft, partyId)) return reject(kind === "income" ? incomeChanged() : changedDraft());
    const party = "customer" in parsed.draft ? parsed.draft.customer : parsed.draft.provider;
    const needsParty = !party.cif?.trim() || !(party.business_name || party.name || party.trade_name);
    const details = needsParty ? await readCounterparty(client, kind, party.id, request) : undefined;
    const preview = {
      ...describeDeleteDraft(parsed.draft, details, parsed.issued),
      party: needsParty ? { id: party.id, fingerprint: hash(JSON.stringify(details ?? null)) } : undefined,
    };
    const { issued } = parsed;
    return pipeline.preview(call, {
      ...target, productionBanner: true, payload: parsed.fingerprint, card: preview.card, action: preview.action,
      title: kind === "income" ? t("prepareDeleteDocument.deleteThisIncomeRecord") : issued ? t("prepareDeleteDocument.deleteThisConfirmedExpense") : t("prepareDeleteDocument.deleteThisDraft"),
      cancelled: t("prepareDeleteDocument.deletionCanceledRequestNewPreview"),
      resultFields: { kind, id: documentId },
      async run(fresh, { send, operationId }) {
        const { client, request, result, context } = fresh;
        const reject = (message: string) => result(message, { status: "rejected", kind, id: documentId }, true);
        if (preview.party) {
          const { id, fingerprint } = preview.party;
          const details = await readCounterparty(client, kind, id, request);
          if (hash(JSON.stringify(details ?? null)) !== fingerprint) return reject(kind === "income" ? incomeChanged() : changedDraft());
        }
        const updated = await readDocument(client, kind, documentId, request).catch((error: unknown) => {
          if (!isMissing(error)) throw error;
        });
        if (parseDeleteDraft(updated, documentId, kind).fingerprint !== parsed.fingerprint) {
          return reject(kind === "income" ? incomeChanged() : changedDraft());
        }
        const event = { kind, documentId, operationId, issued, confirmation: fresh.confirmation };
        return send(() => client.deleteDraft(kind, documentId, request), {
          evidence: { expected: issued ? businessKey("issued", true) : undefined },
          rejections: { 404: null, 409: kind === "expense" ? lockedExpenseDeletion() : deleteConflict(),
            429: newCardRateLimit(),
            other: t("prepareDeleteDocument.tukontaRejectedDeletionCheckDocument") },
          refusal: (message) => reject(message),
          result: () => saved(event, context),
          unknown: (message) => result(message, { status: "unknown", kind, id: documentId, operationId }, true),
        });
      },
    });
  }, "delete_draft", input));
}
