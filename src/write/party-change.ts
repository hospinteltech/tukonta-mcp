import { quotedRecordText } from "./document-language.js";
import { t, pluralKey, type MessageKey, formatNumber } from "../i18n/index.js";
import { z } from "zod";
import { getCustomer } from "../tukonta/read/customers.js";
import { normalizeNif } from "../tukonta/read/parties.js";
import { getProvider } from "../tukonta/read/providers.js";
import { resourceIdSchema, TukontaError, type RequestContext, type TukontaClient } from "../tukonta/client.js";
import { hash } from "./invoice-update.js";
import { formatPartyValue, parseParty, partyLabels, type PartyBody, type PartyKind } from "./party.js";

type Field = keyof PartyBody;
type Values = Partial<Record<Field, string | boolean>>;
const fields = Object.keys(partyLabels) as Field[];
const identityFields = ["business_name", "name", "surname_1", "surname_2"] as const;

export async function readParty(client: TukontaClient, kind: PartyKind, id: string, request: RequestContext) {
  try {
    const record = kind === "customer" ? await getCustomer(client, id, request) : await getProvider(client, id, request);
    if (record.id !== id) throw new TukontaError("invalid_response");
    const values: Values = {};
    for (const field of fields) {
      if (field === "has_surcharge" && kind === "provider") continue;
      const value = record[field];
      if (typeof value === "string" || typeof value === "boolean") values[field] = value;
    }
    return values;
  } catch (error) {
    if (error instanceof TukontaError && error.status === 404) return undefined;
    throw error;
  }
}

export function fingerprintParty(values: Values): string {
  return hash(JSON.stringify(fields.map((field) => values[field] === "" ? null : values[field] ?? null)));
}

export function describeParty(kind: PartyKind, values: Values): string {
  const name = values.business_type === "individual"
    ? [values.name, values.surname_1, values.surname_2].filter(Boolean).join(" ")
    : values.business_name;
  return `${kind === "customer" ? t("parties.customer") : t("parties.supplier")} ${quotedRecordText(String(name || values.trade_name || t("invoiceIssue.unnamed")))}, NIF ${values.cif ? quotedRecordText(String(values.cif)) : t("companies.unspecified")}.`;
}

export function changeParty(kind: PartyKind, current: Values, changes: Partial<Record<Field, unknown>>) {
  if (kind === "customer" && typeof current.has_surcharge !== "boolean") {
    return { error: t("partyChange.tukontaDidNotReportCurrent") };
  }

  const merged = { ...current, ...changes };
  if (changes.business_type !== undefined && changes.business_type !== current.business_type) {
    for (const field of identityFields) {
      if (!Object.hasOwn(changes, field)) delete merged[field];
    }
  }
  const validated = parseParty(kind, merged);
  if (!validated.party) return { error: validated.error };

  const body: Values = {};
  for (const field of fields) {
    if (field === "has_surcharge" && kind === "provider") continue;
    if ((field === "name" || field === "surname_1" || field === "surname_2") && validated.party.business_type === "company") continue;
    const value = Object.hasOwn(changes, field) ? validated.party[field] : merged[field] ?? validated.party[field];
    if (typeof value === "string" || typeof value === "boolean") body[field] = value;
  }
  const display = (value: string | boolean | undefined) =>
    typeof value === "string" && value !== "" ? quotedRecordText(value) : formatPartyValue(value);
  const different = fields.filter((field) => (current[field] ?? "") !== (body[field] ?? ""));
  if (!different.length) return { error: t("partyChange.contactAlreadyHasTheseDetails") };

  const nifChanged = normalizeNif(String(current.cif ?? "")) !== normalizeNif(String(body.cif ?? ""));
  const surchargeChanged = kind === "customer" && current.has_surcharge !== body.has_surcharge;
  return {
    body, nifChanged, surchargeChanged,
    card: [
      describeParty(kind, current),
      t("partyChange.changesBeforeAfter"),
      ...different.map((field) => `• ${partyLabels[field]} — ${display(current[field])} → ${display(body[field])}`),
      ...(nifChanged ? [t("partyChange.nifWillChangeAlreadyIssued")] : []),
    ].join("\n"),
  };
}

const link = z.object({ id: resourceIdSchema }).nullish();
const salesRow = z.object({ id: resourceIdSchema, customer: link })
  .transform(({ id, customer }) => ({ id, partyId: customer?.id }));
const expenseRow = z.object({ id: resourceIdSchema, provider: link })
  .transform(({ id, provider }) => ({ id, partyId: provider?.id }));
type DocumentKind = "invoice" | "income" | "expense";
function documentCount(count: number, kind: DocumentKind) {
  const keys = {
    one: `partyChange.${kind}Count.one`,
    few: `partyChange.${kind}Count.few`,
    other: `partyChange.${kind}Count.other`,
  } satisfies Record<string, MessageKey>;
  return t(pluralKey(keys, count), { count: formatNumber(count) });
}

export async function partyDocuments(client: TukontaClient, kind: PartyKind, id: string, request: RequestContext) {
  const lists = kind === "customer" ? await Promise.all([
    client.listAll("/invoices/", { customer: id, order: "asc" }, request, salesRow),
    client.listAll("/incomes/", { customer_id: id, order: "asc" }, request, salesRow),
  ]) : [await client.listAll("/expenses/", { provider_id: id, order: "asc" }, request, expenseRow)];
  const found: string[] = [];
  let complete = true;
  for (const [index, list] of lists.entries()) {
    const linked = new Set<string>();
    for (const row of list.items) {
      if (!row.partyId) complete = false;
      if (row.partyId === id) linked.add(row.id);
    }
    if (!list.complete || list.returned !== list.total ||
      new Set(list.items.map((row) => row.id)).size !== list.returned) complete = false;
    if (linked.size) found.push(documentCount(linked.size, kind === "provider" ? "expense" : index === 0 ? "invoice" : "income"));
  }
  return { complete, found };
}
