import { t, formatDocumentNumber } from "../i18n/index.js";
import type { ServerContext } from "@modelcontextprotocol/server";
import { actionInput } from "./action-input.js";
import { newCardRateLimit, type OperationPipeline, type Reconciliation, type WriteCall } from "../write/operation.js";
import { businessKey, createdCandidate, creationSnapshot, idsInSnapshot, snapshotIds, type PendingOperation } from "../write/pending.js";
import type { StaticToolServer } from "./static-server.js";
import { z } from "zod";
import { TukontaClient } from "../tukonta/client.js";
import {
  inspectIssuedUpdate, inspectRectificative, inspectUndo, invoiceMissing, issuedSelection, issuedUpdateInput,
  issuedPatchFingerprint, issuedPatchLineIds, matchesRectificative, parseIssued, readCorrectionInvoice,
  readIssuedPatch, rectificativeCandidates, rectificativeRange, rectificativeInput, selectIssuedInvoice,
  updateBlocked,
} from "../write/invoice-corrections.js";
import { createInvoiceResponse, euros } from "../write/invoice-draft.js";
import { readIssuedInvoice } from "../write/invoice-issue.js";
import { hash, invoiceRecordId } from "../write/invoice-update.js";
import { readOnlyAnnotations, type CompanyCall } from "./context.js";
import { quotedRecordText } from "../write/document-language.js";
import { confirmationError, confirmedBy } from "./write-confirmation.js";

type Tool = "undo_invoice" | "create_rectificative_invoice" | "update_issued_invoice";
type Selection = z.output<typeof issuedSelection>;
type Inspector = (
  invoice: NonNullable<ReturnType<typeof parseIssued>["invoice"]>, raw: unknown, client: TukontaClient, call: CompanyCall,
) => ReturnType<typeof inspectUndo> | ReturnType<typeof inspectRectificative> | ReturnType<typeof inspectIssuedUpdate>;
const changed = () => t("invoiceCorrections.invoiceOrOperationConditionsChanged");
async function planCorrection(id: string, inspect: Inspector, client: TukontaClient, call: CompanyCall,
  matches?: NonNullable<Awaited<ReturnType<typeof selectIssuedInvoice>>["matches"]>) {
  const raw = await readCorrectionInvoice(client, id, call.request);
  const { invoice, error } = parseIssued(raw, id);
  if (!invoice) return { error };
  if (matches && !matches(invoice)) return { error: changed() };
  const draft = await inspect(invoice, raw, client, call);
  if (!draft.card) return { error: draft.error, series: "series" in draft ? draft.series : undefined };
  const body = "body" in draft ? draft.body : undefined;
  const fingerprint = hash(JSON.stringify({ invoice, card: draft.card, body,
    ...("paymentIds" in draft && draft.paymentIds && { before: issuedPatchFingerprint(raw, id) }), language: call.profile.documentLanguage }));
  return {
    plan: { card: draft.card, action: draft.action, body, fingerprint }, raw,
    document: "document" in draft ? draft.document : undefined,
    expected: "expected" in draft ? draft.expected : undefined,
    paymentIds: "paymentIds" in draft ? draft.paymentIds : undefined,
    lineIds: "lineIds" in draft ? draft.lineIds : undefined,
  };
}

type CorrectionMatch = NonNullable<ReturnType<typeof matchesRectificative>>;

function correctionLabel(match: CorrectionMatch) {
  return match.issued
    ? t("invoiceCorrections.matchingIssuedCorrection", { number: formatDocumentNumber(quotedRecordText(match.number ?? "")), id: quotedRecordText(match.id) })
    : t("invoiceCorrections.matchingDraftCorrection", { id: quotedRecordText(match.id) });
}

function existingCorrection(call: WriteCall, matches: CorrectionMatch[]) {
  const [match, second] = matches;
  if (!match) return;
  if (second) {
    return call.result(t("invoiceCorrections.chooseMatchingCorrection") +
      "\n" + matches.map(correctionLabel).join("\n"), { status: "choose_document", candidates: matches });
  }
  return call.result(correctionLabel(match), { status: "existing", ...match });
}

function saved(entry: PendingOperation, call: WriteCall, id: string, match?: CorrectionMatch) {
  const status = entry.tool === "create_rectificative_invoice" ? "created" : entry.tool === "undo_invoice" ? "undone" : "updated";
  const text = status === "created" ? match?.issued ? correctionLabel(match) : t("invoiceCorrections.rectificativaDraftWasCreatedYou")
    : status === "undone" ? t("invoiceCorrections.invoiceRevertedDraftAndIts") : t("invoiceCorrections.changesIssuedInvoiceWereSaved");
  return call.result(t("invoiceCorrections.verifiedReadingBack", { text, call: confirmedBy(call) }), {
    status, id, operationId: entry.operationId, reconciledByRead: true,
    issued: match?.issued ?? status === "updated", ...(match?.number && { number: match.number }),
  });
}

const undoneState = z.object({
  id: invoiceRecordId, issued: z.literal(false),
  invoice_number: z.union([z.literal(0), z.literal("0"), z.literal("")]).nullish(),
});

async function reconcile(call: WriteCall, entry: PendingOperation, attempt?: { response: unknown }, date?: string): Promise<Reconciliation> {
  const { client, request, result } = call;
  const { targetId: id, operationId, evidence } = entry;
  if (!id) return { state: "unknown" };
  if (entry.tool === "create_rectificative_invoice") {
    const { expected: contentHash } = entry;
    const range = evidence?.range;
    if (!contentHash || typeof range !== "string") return { state: "unknown" };
    const response = createInvoiceResponse.safeParse(attempt?.response).data;
    const matches = await rectificativeCandidates(client, id, { date, contentHash, range }, request);
    if (!matches) return { state: "unknown" };
    const found = createdCandidate(entry, matches, ({ id }) => id);
    if (found.state !== "done") return { state: found.state };
    if (response?.id && response.id !== found.item.id) return { state: "unknown" };
    return { state: "done", reply: saved(entry, call, found.item.id, found.item) };
  }

  const current = await readCorrectionInvoice(client, id, request);
  if (entry.tool === "undo_invoice") {
    if (undoneState.safeParse(current).data?.id === id) return { state: "done", reply: saved(entry, call, id) };
    const issued = readIssuedInvoice(current, id);
    return { state: issued && businessKey("number", issued.number) === entry.before ? "not_found" : "unknown" };
  }
  if (!Array.isArray(evidence?.lineIds) || !entry.expected) return { state: "unknown" };
  const ids = idsInSnapshot(issuedPatchLineIds(current), evidence.lineIds);
  const applied = readIssuedPatch(current, id, evidence, ids, Array.isArray(evidence.paymentIds) ? evidence.paymentIds : undefined);
  if (applied?.complete) return { state: "done", reply: saved(entry, call, id) };
  const state = entry.before && issuedPatchFingerprint(current, id) === entry.before ? "not_found" : "unknown";
  if (attempt && applied) {
    const message = applied.partial
      ? t("invoiceCorrections.tukontaSavedOnlySomeChanges") : updateBlocked();
    return { state, reply: result(message, { status: "rejected", id, operationId }, true) };
  }
  return { state };
}

export function registerInvoiceCorrections(
  server: StaticToolServer, pipeline: OperationPipeline,
) {
  function prepare(tool: Tool, input: Selection, extra: ServerContext, inspect: Inspector) {
    return pipeline.prepare(input.profile, extra, async (call) => {
      const { request, result, client } = call;
      client.checkWriteData(input);
      const selection = await selectIssuedInvoice(input, client, request);
      if (selection.error) return result(selection.error, { status: "rejected" }, true);
      const candidates = selection.candidates ?? [];
      if (candidates.length > 1) {
        const choices = candidates.map(({ id, date, total, description }) =>
          `• ${date} · ${euros.format(total)}${description ? ` · ${quotedRecordText(description)}` : ""} (ID ${quotedRecordText(id)})`).join("\n");
        return result(t("emailInvoice.severalInvoicesMatchChooseCorrect", { choices }), { status: "choose_document", candidates });
      }
      const invoiceId = selection.id ?? candidates[0]?.id;
      if (!invoiceId) return result(invoiceMissing(), { status: "rejected" }, true);
      const target = { tool, key: businessKey("invoice_corrections", invoiceId), targetId: invoiceId,
        document: t("invoiceCorrections.invoiceId", { invoiceId: quotedRecordText(String(invoiceId)) }), reconcile };
      if (tool === "update_issued_invoice") {
        pipeline.invalidate(call, (other) => other.tool === tool && other.targetId === target.targetId && other.key === target.key);
        const refusal = confirmationError(call.confirmation, call.profile, call.context, call.profile.env === "production");
        if (refusal) return refusal;
      }
      const pending = await pipeline.checkPending(call, target);
      if (pending) return pending;
      const { plan, document, expected, lineIds, paymentIds, error: issue, series } = await planCorrection(invoiceId, inspect, client, call, selection.matches);
      if (!plan) return result(issue ?? changed(), { status: "rejected", series }, true);
      client.checkWriteData(plan.body ?? {});
      const correction = document && { ...document, range: rectificativeRange(document.date, document.totalCents) };
      if (tool === "create_rectificative_invoice" && correction) {
        const matches = await rectificativeCandidates(client, invoiceId, correction, request);
        if (!matches) return result(t("invoiceCorrections.couldNotCheckExistingCorrections"), { status: "rejected" }, true);
        const existing = existingCorrection(call, matches);
        if (existing) return existing;
      }
      return pipeline.preview(call, {
        ...target, payload: plan.body ?? plan.fingerprint, card: plan.card, action: plan.action, title: t("invoiceCorrections.confirmAction"),
        cancelled: t("invoiceCorrections.actionCanceledPrepareNewPreview"),
        resultFields: { id: invoiceId },
        async run(fresh, { send, operationId }) {
          const { client, request, result } = fresh;
          const reject = (text: string) => result(text, { status: "rejected", id: invoiceId, operationId }, true);
          const current = await planCorrection(invoiceId, inspect, client, fresh);
          if (!current.plan || current.plan.fingerprint !== plan.fingerprint) return reject(current.error ?? changed());
          const data = current.plan.body ?? {};
          client.checkWriteData(data);
          let evidence: Pick<PendingOperation, "before" | "expected" | "evidence">;
          if (tool === "create_rectificative_invoice" && correction) {
            const matches = await rectificativeCandidates(client, invoiceId, correction, request);
            if (!matches) return reject(t("invoiceCorrections.couldNotCheckExistingCorrections"));
            const existing = existingCorrection(fresh, matches);
            if (existing) return existing;
            evidence = { before: creationSnapshot([]), expected: correction.contentHash, evidence: { range: correction.range } };
          } else if (tool === "update_issued_invoice" && expected && lineIds) {
            evidence = { before: issuedPatchFingerprint(current.raw, invoiceId), expected: businessKey("invoice-patch", expected),
              evidence: { ...expected, lineIds: snapshotIds(lineIds), ...(paymentIds && { paymentIds: snapshotIds(paymentIds) }) } };
          } else if (tool === "undo_invoice") {
            const issued = readIssuedInvoice(current.raw, invoiceId);
            if (!issued) return reject(changed());
            evidence = { before: businessKey("number", issued.number) };
          } else return reject(changed());

          return send(() => tool === "undo_invoice" ? client.undoInvoice(invoiceId, request)
            : tool === "update_issued_invoice" ? client.putIssuedInvoice(invoiceId, data, request)
              : client.postJson("/invoices/", data, request, z.unknown()), {
            evidence,
            target: { ...target, reconcile: (call, entry, attempt) => reconcile(call, entry, attempt, document?.date) },
            rejections: {
              404: invoiceMissing(),
              409: tool === "undo_invoice"
                ? t("invoiceCorrections.tukontaRefusedUndoIssuanceCheck")
                : tool === "update_issued_invoice" ? updateBlocked() : t("invoiceCorrections.tukontaRejectedOperationCheckInvoice"),
              429: newCardRateLimit(),
              other: t("invoiceCorrections.tukontaRejectedOperationCheckInvoice"),
            },
            refusal: (message) => reject(message),
            result: () => undefined,
          });
        },
      });
    }, tool, input);
  }

  server.addTool("prepare_invoice_correction", {
    title: "Prepare an invoice correction",
    description: "Undo issuance, create a corrective invoice draft or edit an issued invoice. In Production, undo and edit require a dialog.",
    annotations: readOnlyAnnotations,
    inputSchema: z.discriminatedUnion("action", [
      actionInput(issuedSelection.extend({ action: z.literal("undo") })),
      actionInput(rectificativeInput.extend({ action: z.literal("rectificative") })),
      actionInput(issuedUpdateInput.extend({ action: z.literal("update_issued") })),
    ]),
  }, (input, extra) => {
    switch (input.action) {
      case "undo":
        return prepare("undo_invoice", input, extra, (invoice, _raw, client, call) => inspectUndo(invoice, client, call.request));
      case "rectificative":
        return prepare("create_rectificative_invoice", input, extra, (invoice, raw, client, call) =>
          inspectRectificative(invoice, raw, input, call.company.series, call.profile.documentLanguage, client, call.request, call.company.activities));
      case "update_issued":
        return prepare("update_issued_invoice", input, extra, (invoice, raw, client, call) =>
          inspectIssuedUpdate(invoice, raw, input, call.profile.documentLanguage, client, call.request, call.company.activities));
    }
  });
}
