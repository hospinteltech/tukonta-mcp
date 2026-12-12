import { t, formatNumber } from "../i18n/index.js";
import type { ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { normalizeNif } from "../tukonta/read/parties.js";
import { type OperationPipeline, type Reconciliation, type WriteCall } from "../write/operation.js";
import { businessKey, createdCandidate, creationSnapshot, type PendingOperation } from "../write/pending.js";
import { createdPartySchema, parseParty, partyCard, partyFields, partyPaths, searchExactNif, partyKind } from "../write/party.js";
import { readParty } from "../write/party-change.js";
import { confirmedBy } from "./write-confirmation.js";

export const createPartyInput = z.strictObject({
  profile: z.string().min(1), kind: partyKind, ...partyFields, allowDuplicate: z.boolean().default(false).describe("Allow a duplicate only if requested"),
}, { error: () => t("createParty.checkContactFieldsAndRemove") });

type Match = { kind: z.infer<typeof partyKind>; id: string };
const incompleteSearch = () => t("createParty.couldNotCheckAllCustomer");

function identity({ business_type, business_name, name, surname_1, surname_2 }: NonNullable<Awaited<ReturnType<typeof readParty>>>) {
  return business_type === "company" ? businessKey("party", business_type, business_name)
    : businessKey("party", business_type, name, surname_1, surname_2 || null);
}

function describeMatches(matches: Match[], nif: string): string {
  const customers = matches.filter(({ kind }) => kind === "customer").length;
  const providers = matches.length - customers;
  if (customers === 1 && providers === 0) return t("createParty.tukontaAlreadyHasCustomerNif", { nif });
  if (providers === 1 && customers === 0) return t("createParty.tukontaAlreadyHasSupplierNif", { nif });
  return t("createParty.tukontaRecordsNifCustomersSuppliers", {
    nif,
    customers: formatNumber(customers),
    providers: formatNumber(providers),
  });
}

export function prepareCreateParty(
  pipeline: OperationPipeline, { profile, kind, allowDuplicate, ...input }: z.output<typeof createPartyInput>, extra: ServerContext,
) {
  return pipeline.prepare(profile, extra, async (call) => {
    const { client, request, result } = call;
    client.checkWriteData(input);
    const parsed = parseParty(kind, input);
    if (!parsed.party) return result(parsed.error, {}, true);
    const { party } = parsed;
    client.checkWriteData(party);
    const nif = party.cif;
    const target = { tool: "create_party", key: businessKey("create_party", nif), document: t("createParty.contactNif", { nif }) } as const;
    const label = kind === "customer" ? "createParty.createCustomer" : "createParty.createSupplier";
    const created = (fresh: WriteCall, operationId: string, id: string, reconciledByRead = false) => {
      const text = reconciledByRead ? t("createParty.contactNifFoundAndVerified", { nif })
        : kind === "customer" ? t("createParty.customerCreatedTukonta") : t("createParty.supplierCreatedTukonta");
      return fresh.result(`${text} ${confirmedBy(fresh)}`, { status: "created", operationId, id, reconciledByRead });
    };
    const matchId = ({ kind, id }: Match) => JSON.stringify([kind, id]);
    const recover = async (next: WriteCall, entry: PendingOperation): Promise<Reconciliation> => {
      if (!entry.before || !entry.expected || !entry.evidence?.identity) return { state: "unknown" };
      const found = await searchExactNif(next.client, nif, next.request, partyKind.options);
      if (!found) return { state: "unknown" };
      const candidate = createdCandidate(entry, found, matchId);
      if (candidate.state !== "done") return { state: candidate.state };
      const { id, kind } = candidate.item;
      if (entry.expected !== businessKey("party-kind", kind)) return { state: "unknown" };
      const record = await readParty(next.client, kind, id, next.request);
      return typeof record?.cif === "string" && normalizeNif(record.cif) === nif && identity(record) === entry.evidence.identity
        ? { state: "done", reply: created(next, entry.operationId, id, true) } : { state: "unknown" };
    };
    const operation = { ...target, reconcile: recover };
    return pipeline.journal.locked(request, async (changes) => {
      const pending = await pipeline.checkPending(call, operation, changes);
      if (pending) return pending;
      const matches = await searchExactNif(client, nif, request, partyKind.options);
      if (!matches) return result(incompleteSearch(), {}, true);
      if (matches.length && !allowDuplicate) return result(
        t("createParty.checkMatchingContactsIfAnother", { value: describeMatches(matches, nif) }),
        { status: "duplicate", matches });
      const base = partyCard(kind, party);
      const warning = matches.length ? `\n${describeMatches(matches, nif)}` : "";
      pipeline.invalidate(call, (other) => other.key === operation.key && JSON.stringify(other.payload) !== JSON.stringify(party));
      return pipeline.preview(call, {
        ...operation, label, payload: party, title: t("createParty.createThisContact"),
        formPrompt: t("createParty.checkContactAndChooseCreate"),
        card: base + (warning ? t("createParty.youAreAuthorizingAnotherContact", { warning }) : ""),
        formCard: base + (warning ? t("createParty.confirmCreationAnotherContact", { warning }) : ""),
        cancelled: t("createExpense.creationWasNotConfirmedRequest"),
        resultFields: { matches },
        async run(fresh, { send, operationId }) {
          const { client, request, result } = fresh;
          const before = await searchExactNif(client, nif, request, partyKind.options);
          const refuse = (text: string, fields: Record<string, unknown> = {}) => result(`${text} ${confirmedBy(fresh)}`, fields, true);
          if (!before || JSON.stringify(before) !== JSON.stringify(matches)) {
            return refuse(before ? t("createParty.matchesChangedRequestNewPreview") : incompleteSearch(),
              { ...(before && { matches: before }) });
          }
          return send(() => client.postJson(partyPaths[kind], party, request, createdPartySchema), {
            evidence: { before: creationSnapshot(before.map(matchId)), expected: businessKey("party-kind", kind),
              evidence: { identity: identity(party) } },
            rejections: {
              409: t("createParty.tukontaRejectedNifContactMay"),
              other: t("createParty.tukontaRejectedCreationCheckContact"),
            },
            result: ({ id }) => created(fresh, operationId, id),
            async refusal(message, _reason, error) {
              if (error.status !== 409) return refuse(message, { status: "rejected", httpStatus: error.status });
              const found = await searchExactNif(client, nif, request, partyKind.options).catch(() => undefined);
              const duplicates = found?.length ? ` ${describeMatches(found, nif)}` : "";
              return refuse(message + duplicates,
                { status: found?.length ? "duplicate" : "rejected", httpStatus: 409, ...(found?.length && { matches: found }) });
            },
          });
        },
      });
    });
  }, "create_party", input);
}
