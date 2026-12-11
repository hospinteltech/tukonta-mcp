import { quotedRecordText } from "../write/document-language.js";
import { t, formatNumber } from "../i18n/index.js";
import type { StaticToolServer } from "./static-server.js";
import { z } from "zod";
import { getCustomer, listCustomers } from "../tukonta/read/customers.js";
import { partySearchSchema } from "../tukonta/read/parties.js";
import { getProvider, listProviders } from "../tukonta/read/providers.js";
import { resourceIdSchema, TukontaClient } from "../tukonta/client.js";
import { type createCompanyScope, readOnlyAnnotations, toolResult } from "./context.js";
import { listIntegritySummary, listToolResult, sizeLimitSummary } from "./list-result.js";

const kindSchema = z.enum(["provider", "customer"]);
const parties = {
  provider: { list: listProviders, get: getProvider, get singular() { return t("parties.supplier"); }, get genitivePlural() { return t("parties.suppliers"); } },
  customer: { list: listCustomers, get: getCustomer, get singular() { return t("parties.customer"); }, get genitivePlural() { return t("parties.customers"); } },
};
const profileSchema = z.string().optional();

export function registerPartyTools(server: StaticToolServer, { withCompany }: ReturnType<typeof createCompanyScope>): void {
  server.addTool("find_party", {
    title: "Find a customer or supplier",
    description: "Search by name or NIF. Exact NIF matches are marked nifMatch: exact.",
    annotations: readOnlyAnnotations,
    inputSchema: z.strictObject({ kind: kindSchema, ...partySearchSchema.shape, profile: profileSchema,
      withSurcharge: z.boolean().optional().describe("Equivalence surcharge for customers") }).refine(
      ({ kind, sortBy }) => kind === "provider" || sortBy === undefined, { error: () => t("parties.sortbyAvailableOnlySuppliers") },
    ),
  }, ({ kind, profile: name, withSurcharge, ...options }, { mcpReq: { signal } }) => withCompany(name, signal, async ({ profile, request, context }) => {
    const party = parties[kind];
    const found = await party.list(new TukontaClient(profile), { ...options, withSurcharge: kind === "customer" && withSurcharge }, request);
    return listToolResult({
      ...found, context, query: { profile: profile.name, kind, ...found.query, ...(withSurcharge !== undefined && { withSurcharge }) },
    }, options.offset ?? 0, (page) => {
      const exact = page.items.some((item) => item.nifMatch === "exact");
      return [
        t("parties.matchingThisPage", { genitivePlural: party.genitivePlural, total: page.total, returned: formatNumber(page.returned) }),
        ...(options.order || options.sortBy
          ? [t("parties.sort", { value: options.sortBy ?? t("parties.tukontaDefaultField"), value2: options.order ?? "desc" })] : []),
        exact ? t("parties.thisPageContainsExactNif") : t("parties.thisPageHasNoMarked"),
        listIntegritySummary(page.stopReason) ?? (page.stopReason === "size" ? sizeLimitSummary(page.nextOffset!)
          : page.nextOffset === null ? t("parties.thereNoNextPage") : t("parties.nextPageStartsOffset", { nextOffset: page.nextOffset })),
        ...(kind === "customer" && withSurcharge && page.items.some((item) => !("has_surcharge" in item) || item.has_surcharge == null)
          ? [t("parties.tukontaDidNotReportRecargo")] : []),
      ].join(" ");
    });
  }));

  server.addTool("get_party", {
    title: "Get a customer or supplier record",
    description: "Customer or supplier details by ID.",
    annotations: readOnlyAnnotations,
    inputSchema: z.strictObject({ kind: kindSchema, id: resourceIdSchema, profile: profileSchema }),
  }, ({ kind, profile: name, id }, { mcpReq: { signal } }) => withCompany(name, signal, async ({ profile, request, context }) => {
    const party = parties[kind];
    const details = await party.get(new TukontaClient(profile), id, request);
    const fullName = [details.name, details.surname_1, details.surname_2]
      .map((part) => part?.trim()).filter(Boolean).join(" ");
    const label = details.trade_name?.trim() || details.business_name?.trim() || fullName || details.id;
    const nif = details.cif?.trim();
    const recargo = kind === "customer" && typeof details.has_surcharge === "boolean"
      ? t("parties.recargoDeEquivalencia", { value: details.has_surcharge ? t("yes") : t("no") }) : "";
    const comment = details.personal_comment ? t("parties.internalComment", { personal_comment: quotedRecordText(details.personal_comment) }) : "";
    return toolResult(`${party.singular} ${quotedRecordText(label)}${nif ? `, NIF ${quotedRecordText(nif)}` : ""}.${recargo}${comment}`, { context, [kind]: details });
  }));
}
