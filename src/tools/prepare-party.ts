import { quotedRecordText } from "../write/document-language.js";
import { t } from "../i18n/index.js";
import { actionInput, withoutAction } from "./action-input.js";
import { createPartyInput, prepareCreateParty } from "./create-party.js";
import { type OperationPipeline, type Reconciliation, type WriteCall } from "../write/operation.js";
import { businessKey, type PendingOperation } from "../write/pending.js";
import type { StaticToolServer } from "./static-server.js";
import { z } from "zod";
import { normalizeNif } from "../tukonta/read/parties.js";
import { resourceIdSchema, TukontaError } from "../tukonta/client.js";
import { changeParty, describeParty, fingerprintParty, partyDocuments, readParty } from "../write/party-change.js";
import { partyFields, searchExactNif, partyKind } from "../write/party.js";
import { readOnlyAnnotations } from "./context.js";
import { confirmedBy } from "./write-confirmation.js";

const lookup = {
  profile: z.string().min(1), kind: partyKind,
  id: resourceIdSchema.optional(),
  nif: z.string().trim().min(1).optional(),
};
const missing = () => t("prepareParty.contactNotFoundThisTukonta");
const changed = () => t("prepareParty.tukontaContactChangedAfterPreview");
const incomplete = () => t("prepareParty.couldNotCheckAllLinked");
const deletedMayBeHidden = () => t("prepareParty.deletedDocumentsMayBeAbsent");
const tools = {
  update_party: { get action() { return t("prepareParty.saveChanges"); }, get title() { return t("prepareParty.saveThisContact"); } },
  delete_party: { get action() { return t("remove"); }, get title() { return t("prepareParty.deleteThisContact"); } },
} as const;
type Tool = keyof typeof tools;
type Update = Extract<ReturnType<typeof changeParty>, { body: unknown }>;

function blocked(kind: z.infer<typeof partyKind>, found: string[], ending: string) {
  return t("prepareParty.has", {
    value: kind === "customer" ? t("prepareParty.customer") : t("prepareParty.supplier"),
    value2: found.join(t("prepareParty.and")),
    ending,
  });
}

function refusal(tool: Tool, kind: z.infer<typeof partyKind>, error: TukontaError, update?: Update) {
  if (error.status === 404) return missing();
  if (error.status === 409) {
    if (tool === "delete_party") return kind === "customer"
      ? t("prepareParty.tukontaRejectedDeletionCustomerHas")
      : t("prepareParty.tukontaRejectedDeletionSupplierHas");
    if (update?.nifChanged) return t("prepareParty.tukontaRejectedNewNifCheck");
    if (update?.surchargeChanged) return t("prepareParty.tukontaRejectedRecargoDeEquivalencia");
  }
  if (kind === "provider" && error.status === 400 && update?.nifChanged) {
    return t("prepareParty.tukontaRejectedSupplierUpdateCheck");
  }
  return t("prepareParty.tukontaRejectedActionCheckContact");
}

export function registerPartyTool(
  server: StaticToolServer, pipeline: OperationPipeline,
): void {
  async function prepare(tool: Tool, input: z.output<z.ZodObject<typeof lookup>>, call: WriteCall, changes?: z.output<z.ZodObject<typeof partyFields>>) {
    const { request, client, result } = call;
    const { kind } = input;
    client.checkWriteData({ ...input, changes });
    const reject = (message: string) => result(message, { status: "rejected", kind }, true);
    const nif = normalizeNif(input.nif ?? "");
    let id = input.id;
    if (Boolean(id) === Boolean(nif) || (input.nif && !nif)) return reject(t("prepareParty.provideEitherIdOrNif"));
    if (!id) {
      const matches = await searchExactNif(client, nif, request, [kind]);
      if (!matches) return reject(t("prepareParty.couldNotCheckEntireContact"));
      if (matches.length > 1) return reject(t("prepareParty.severalContactsMatchThisNif", { value: matches.map(({ id }) => quotedRecordText(id)).join(", ") }));
      id = matches[0]?.id;
    }
    if (!id) return reject(missing());

    const partyId = id;
    const target = {
      tool, key: businessKey("change_party", kind, partyId), targetId: partyId, document: t("prepareParty.contactId", { partyId: quotedRecordText(String(partyId)) }),
      async reconcile(fresh: WriteCall, entry: PendingOperation): Promise<Reconciliation> {
        const party = await readParty(fresh.client, kind, partyId, fresh.request);
        const deleting = entry.tool === "delete_party";
        const fingerprint = party && fingerprintParty(party);
        if (deleting ? !party : fingerprint && fingerprint === entry.expected) {
          const text = deleting ? t("prepareParty.contactDeleted") : t("prepareParty.contactChangesSaved");
          return { state: "done", reply: fresh.result(t("prepareParty.verifiedReadingBackTukonta", { text, fresh: confirmedBy(fresh) }),
            { status: deleting ? "deleted" : "updated", kind, id: partyId, operationId: entry.operationId, reconciledByRead: true }) };
        }
        return { state: party && (deleting || fingerprint === entry.before) ? "not_found" : "unknown" };
      },
    } as const;
    const pending = await pipeline.checkPending(call, target);
    if (pending) return pending;
    const current = await readParty(client, kind, partyId, request);
    if (!current) return reject(missing());
    if (nif && normalizeNif(String(current.cif ?? "")) !== nif) return reject(changed());
    const update = changes && changeParty(kind, current, changes);
    if (update && !update.body) return reject(update.error);
    if (update?.body) client.checkWriteData(update.body);

    const warnings: string[] = [];
    let incompleteDocuments = false;
    if (!update || update.surchargeChanged) {
      const documents = await partyDocuments(client, kind, id, request);
      if (documents.found.length) return reject(blocked(kind, documents.found,
        update ? t("prepareParty.recargoDeEquivalenciaCannotBe") : t("prepareParty.cannotBeDeleted")));
      if (!documents.complete) {
        if (update) return reject(t("prepareParty.tryAgainLaterNewPreview", { incomplete: incomplete() }));
        incompleteDocuments = true;
        warnings.push(t("prepareParty.tukontaChecksLinksDuringDeletion", { incomplete: incomplete() }));
      } else if (!update && kind === "customer") warnings.push(deletedMayBeHidden());
    }

    const preview = { update, incompleteDocuments, card: [
      update?.card ?? t("prepareParty.deletionPermanent", { value: describeParty(kind, current) }), ...warnings,
    ].join("\n") };
    const { action, title } = tools[tool];
    const expected = fingerprintParty(update?.body ?? current);
    const original = fingerprintParty(current);
    return pipeline.preview(call, {
      ...target, payload: update?.body ?? original, card: preview.card, action, title,
      cancelled: t("prepareParty.actionCanceledRequestNewPreview"),
      resultFields: { kind, id: partyId },
      async run(fresh, { send, operationId }) {
        const { client, request } = fresh;
        const report = (fresh: WriteCall, message: string, fields: Record<string, unknown>, error = false) =>
          fresh.result(`${message} ${confirmedBy(call)}`, { kind, id: partyId, operationId, ...fields }, error);
        const reject = (text: string, httpStatus?: number) => report(fresh, text, { status: "rejected", httpStatus }, true);
        if (!update || update.surchargeChanged) {
          const documents = await partyDocuments(client, kind, partyId, request);
          if (documents.found.length) return reject(blocked(kind, documents.found,
            update ? t("prepareParty.recargoDeEquivalenciaCannotBe") : t("prepareParty.cannotBeDeleted")));
          if (!documents.complete && !preview.incompleteDocuments) return reject(t("prepareParty.requestNewPreview", { incomplete: incomplete() }));
        }
        const check = await readParty(client, kind, partyId, request);
        if (!check || fingerprintParty(check) !== original) return reject(changed());
        return send(() => update ? client.putParty(kind, partyId, update.body, request)
          : client.deleteParty(kind, partyId, request), {
          evidence: { before: original, expected },
          rejections: { 404: missing(), 400: (error) => refusal(tool, kind, error, update),
            409: (error) => refusal(tool, kind, error, update), other: t("prepareParty.tukontaRejectedActionCheckContact") },
          refusal: (message, _reason, error) => reject(message, error.status),
          result: () => undefined,
          unknown: (message) => fresh.result(message, { status: "unknown", kind, id: partyId, operationId }, true),
        });
      },
    });
  }

  server.addTool("prepare_party", {
    title: "Prepare a customer or supplier record",
    description: "Create, edit or delete a contact. For an edit, supply only changed fields.",
    annotations: readOnlyAnnotations,
    inputSchema: z.discriminatedUnion("action", [
      actionInput(createPartyInput.extend({ action: z.literal("create") })),
      actionInput(z.strictObject({ action: z.literal("update"), ...lookup, ...partyFields })),
      actionInput(z.strictObject({ action: z.literal("delete"), ...lookup })),
    ]),
  }, (input, extra) => {
    if (input.action === "create") {
      return prepareCreateParty(pipeline, withoutAction(input), extra);
    }
    if (input.action === "update") {
      const { profile, kind, id, nif, ...changes } = withoutAction(input);
      return pipeline.prepare(profile, extra, (call) => prepare("update_party", { profile, kind, id, nif }, call, changes),
        "update_party", { kind, id, nif, changes });
    }
    return pipeline.prepare(input.profile, extra, (call) => prepare("delete_party", input, call), "delete_party", input);
  });
}
