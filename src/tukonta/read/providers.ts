import { t } from "../../i18n/index.js";
import { z } from "zod";
import type { RequestContext, TukontaClient } from "../client.js";
import { getPartyDetail, listParties, partyDetailFields, type partySearchSchema } from "./parties.js";

const providerDetailsSchema = z.looseObject(partyDetailFields);

export function listProviders(client: TukontaClient, options: z.infer<typeof partySearchSchema>, context: RequestContext) {
  return listParties(client, "/providers/", options, context);
}

export function getProvider(client: TukontaClient, id: string, context: RequestContext) {
  return getPartyDetail(client, "/providers/", id, context, providerDetailsSchema, t("providers.supplierNotFoundThisTukonta"));
}
