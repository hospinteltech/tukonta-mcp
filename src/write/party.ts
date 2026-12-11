import { t } from "../i18n/index.js";
import { z } from "zod";
import { normalizeNif } from "../tukonta/read/parties.js";
import { emailAddress } from "../tukonta/email-address.js";
import { resourceIdSchema, type RequestContext, type TukontaClient } from "../tukonta/client.js";
export const partyKind = z.enum(["customer", "provider"]);
import { isSpanishProvince, spanishNifKind, spanishProvince, validSpanishNif } from "./spain.js";

export type PartyKind = z.infer<typeof partyKind>;
export const partyPaths = { customer: "/customers/", provider: "/providers/" } as const;

const text = z.string().trim().min(1).refine((value) => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value));
const optionalText = text.or(z.literal("")).optional();
const partyInput = z.object({
  business_type: z.enum(["company", "individual"]),
  cif: text.transform(normalizeNif).pipe(z.string().min(1)),
  trade_name: text.optional(),
  address: text,
  postal_code: text,
  town: text,
  region: text.optional(),
  country_code: text.toUpperCase().pipe(z.string().regex(/^[A-Z]{2}$/)).optional(),
  business_name: optionalText,
  name: text.optional(),
  surname_1: text.optional(),
  surname_2: optionalText,
  contact_person: optionalText,
  phone: optionalText,
  email: emailAddress.or(z.literal("")).optional(),
  web: optionalText,
  fax: optionalText,
  personal_comment: z.string().optional(),
  has_surcharge: z.boolean().optional(),
});

export type PartyBody = z.infer<typeof partyInput> & { trade_name: string; country_code: string; region: string };

export const partyLabels: Record<keyof PartyBody, string> = {
  get business_type() { return t("party.contactType"); }, cif: "NIF", get trade_name() { return t("party.displayName"); },
  get address() { return t("party.streetAndHouseNumber"); }, get postal_code() { return t("party.postalCode"); }, get town() { return t("party.city"); },
  get region() { return t("party.region"); }, get country_code() { return t("party.twoLetterCountryCode"); }, get business_name() { return t("party.legalName"); },
  get name() { return t("party.givenName"); }, get surname_1() { return t("party.firstSurname"); }, get surname_2() { return t("party.secondSurname"); },
  get contact_person() { return t("party.contactPerson"); }, get phone() { return t("party.phone"); }, get email() { return t("party.email"); }, get web() { return t("party.website"); }, get fax() { return t("party.fax"); },
  get personal_comment() { return t("party.internalComment"); }, get has_surcharge() { return t("common.equivalenceSurcharge"); },
};

const textFields = Object.fromEntries(Object.keys(partyLabels).filter((field) => field !== "has_surcharge")
  .map((field) => [field, z.string().optional()])) as Record<Exclude<keyof PartyBody, "has_surcharge">, z.ZodOptional<z.ZodString>>;
export const partyFields = {
  ...textFields,
  business_type: z.string().optional().describe("company or individual"),
  personal_comment: z.string().optional().describe("Internal contact note. Returned to your chat app by find_party and get_party."),
  has_surcharge: z.boolean().optional().describe("Equivalence surcharge"),
};

export function parseParty(kind: PartyKind, input: unknown) {
  const parsed = partyInput.safeParse(input);
  if (!parsed.success) {
    return { error: t("party.enterOrCorrectTheseDetails") +
      parsed.error.issues.map(({ path }) => partyLabels[String(path[0]) as keyof PartyBody]).join(", ") + "." };
  }
  const party = parsed.data;
  if (kind === "provider" && party.has_surcharge !== undefined) {
    return { error: t("party.recargoDeEquivalenciaOnlyAvailable") };
  }
  if (party.business_type === "company" && !party.business_name) {
    return { error: t("party.enterOrganizationSLegalName") };
  }
  if (party.business_type === "individual" && (!party.name || !party.surname_1)) {
    return { error: t("party.enterGivenNameAndFirst") };
  }
  const nifKind = spanishNifKind(party.cif);
  if (nifKind && !validSpanishNif(party.cif, nifKind)) {
    return { error: t("party.nifHasInvalidCheckDigit", { cif: party.cif }) };
  }
  const country_code = party.country_code ?? (nifKind ? "ES" : undefined);
  if (!country_code) return { error: t("party.enterCountryContactAddress") };
  const region = party.region ?? (country_code === "ES" ? spanishProvince(party.postal_code) : undefined);
  if (!region) return { error: t("party.enterRegionContactAddressOr") };
  if (country_code === "ES" && !isSpanishProvince(region)) return { error: t("party.enterValidSpanishProvince") };
  if (kind === "provider" && party.business_type === "individual" && country_code === "ES" &&
    nifKind === "dni" && !party.surname_2) {
    return { error: t("party.enterSupplierSSecondSurname") };
  }
  const trade_name = party.trade_name ?? (party.business_type === "company" ? party.business_name!
    : [party.name, party.surname_1, party.surname_2].filter(Boolean).join(" "));
  return { party: { ...party, trade_name, country_code, region } satisfies PartyBody };
}

export function partyCard(kind: PartyKind, party: PartyBody): string {
  const role = kind === "customer" ? t("prepareParty.customer") : t("prepareParty.supplier");
  const type = party.business_type === "company" ? t("party.organization") : t("party.individual");
  const details = Object.entries(party).flatMap(([key, value]) => key === "business_type" || value === undefined || value === ""
    ? [] : [`• ${partyLabels[key as keyof PartyBody]} — ${formatPartyValue(value)}`]);
  return [t("party.create", { role, type }), ...details].join("\n");
}

export function formatPartyValue(value: string | boolean | null | undefined): string {
  if (typeof value === "boolean") return value ? t("yes") : t("no");
  return value || t("party.unspecified");
}

const partyId = z.union([resourceIdSchema, z.int()]).transform(String);
export const createdPartySchema = z.object({ id: partyId });
const partySearchItem = z.object({ id: partyId, cif: z.string().nullable() });

export async function searchExactNif(client: TukontaClient, nif: string, request: RequestContext, kinds: PartyKind[]) {
  const matches = [];
  for (const kind of kinds) {
    const result = await client.listAll(partyPaths[kind], { order: "asc" }, { ...request, maxItems: Number.MAX_SAFE_INTEGER }, partySearchItem);
    if (!result.complete || result.returned !== result.total ||
      new Set(result.items.map(({ id }) => id)).size !== result.returned) return undefined;
    for (const { id, cif } of result.items) {
      if (normalizeNif(cif ?? "") === nif) matches.push({ kind, id });
    }
  }
  return matches.sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
}
