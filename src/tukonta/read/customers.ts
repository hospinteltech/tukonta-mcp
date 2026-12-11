import { t } from "../../i18n/index.js";
import { z } from "zod";
import type { RequestContext, TukontaClient } from "../client.js";
import { getPartyDetail, listParties, partyDetailFields, type partySearchSchema } from "./parties.js";

const customerDetailsSchema = z.looseObject({ ...partyDetailFields, has_surcharge: z.boolean().nullish() });

export async function listCustomers(client: TukontaClient, options: z.infer<typeof partySearchSchema> & { withSurcharge?: boolean }, context: RequestContext) {
  const { withSurcharge, ...search } = options;
  const page = await listParties(client, "/customers/", search, context);
  if (!withSurcharge) return page;
  const items = [];
  // The customer list omits recargo. Read only the customers on the requested page.
  for (let offset = 0; offset < page.items.length; offset += 5) {
    const batch = await Promise.allSettled(page.items.slice(offset, offset + 5)
      .map(({ id }) => getCustomer(client, id, context)));
    items.push(...batch.map((detail, index) => {
      const item = page.items[offset + index];
      return detail.status === "fulfilled" && detail.value.id === item.id
        ? { ...item, has_surcharge: detail.value.has_surcharge ?? null } : item;
    }));
  }
  return { ...page, items };
}

export function getCustomer(client: TukontaClient, id: string, context: RequestContext) {
  return getPartyDetail(client, "/customers/", id, context, customerDetailsSchema, t("customers.customerNotFoundThisTukonta"));
}
