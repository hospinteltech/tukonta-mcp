import { z } from "zod";
import { listCompletion, pageSchema, resourceIdSchema, TukontaError, type RequestContext, type TukontaClient } from "../client.js";

export const optionalText = z.string().nullable().optional();

export const partySummarySchema = z.object({
  id: resourceIdSchema,
  cif: optionalText,
  business_name: optionalText,
  trade_name: optionalText,
  name: optionalText,
  surname_1: optionalText,
  surname_2: optionalText,
  email: optionalText,
  town: optionalText,
  personal_comment: optionalText,
});

const partyPageSchema = pageSchema.safeExtend({ data: z.array(partySummarySchema) });
const optionalCount = z.int().nonnegative().optional().catch(undefined);
const providerPageSchema = partyPageSchema.safeExtend({ data: z.array(partySummarySchema.extend({
  total_expenses: optionalCount,
  draft_expenses: optionalCount,
  issued_expenses: optionalCount,
  locked_expenses: optionalCount,
})) });

const partySortSchema = z.object({
  order: z.enum(["asc", "desc"]).optional(),
  sortBy: z.enum(["createdAt", "updatedAt", "business_name", "trade_name", "cif", "town", "region"])
    .optional().describe("Suppliers only"),
});

export const partySearchSchema = partySortSchema.extend({
  query: z.string().optional(),
  total: z.int().nonnegative().optional().describe("Total from the preceding query"),
  offset: z.int().nonnegative().optional(),
  limit: z.int().min(1).max(100).optional(),
});

type PartyListItem = z.output<typeof partySummarySchema> & { nifMatch?: "exact" | "none" };

export function normalizeNif(value: string): string {
  return value.toUpperCase().replace(/[\s.-]/g, "").replace(/^ES/, "").replace(/^X0(?=\d{7}[A-Z]$)/, "X");
}

// Recognize DNI, NIE, and the other NIF formats for individuals and organizations.
const nifPattern = /^(?:\d{8}[A-Z]|[KLMXYZ]\d{7}[A-Z]|[ABCDEFGHJNPQRSUVW]\d{7}[0-9A-J])$/;

export async function listParties(
  client: TukontaClient, path: "/customers/" | "/providers/", options: z.infer<typeof partySearchSchema>, context: RequestContext,
) {
  const parsed = partySearchSchema.safeParse(options);
  if (!parsed.success || (path === "/customers/" && parsed.data.sortBy !== undefined)) throw new TukontaError("invalid_request");

  const { query: filter, offset = 0, limit = 20, order = "desc", sortBy, total } = parsed.data;
  const { data, pagination } = await client.get(path, { filter, offset, limit, order, sortBy }, context,
    path === "/providers/" ? providerPageSchema : partyPageSchema);
  const endOffset = offset + data.length;
  if (pagination.offset !== offset || data.length > limit || !Number.isSafeInteger(endOffset)) {
    throw new TukontaError("invalid_response");
  }

  const changed = offset > 0 && total !== undefined && total !== pagination.total;
  const normalized = normalizeNif(filter ?? "");
  const items: PartyListItem[] = changed ? [] : nifPattern.test(normalized) ? data.map((item) => ({
    ...item, nifMatch: normalizeNif(item.cif ?? "") === normalized ? "exact" : "none",
  })) : data;

  return {
    items,
    returned: items.length,
    total: pagination.total,
    nextOffset: !changed && pagination.hasMore ? endOffset : null,
    ...listCompletion(items, offset, pagination.total, changed ? "list_changed" : pagination.hasMore ? "max_items" : "end"),
    query: { ...(filter !== undefined && { query: filter }), order, limit, ...(sortBy && { sortBy }), total: pagination.total },
  } as const;
}

export const partyDetailFields = {
  ...partySummarySchema.shape,
  business_type: optionalText,
  address: optionalText,
  postal_code: optionalText,
  region: optionalText,
  country_code: optionalText,
  contact_person: optionalText,
  phone: optionalText,
  web: optionalText,
  fax: optionalText,
};

export async function getPartyDetail<Detail>(
  client: TukontaClient, path: "/customers/" | "/providers/", id: string, context: RequestContext,
  schema: z.ZodType<Detail>, notFound: string,
) {
  if (!resourceIdSchema.safeParse(id).success) throw new TukontaError("invalid_request");

  try {
    return await client.get(`${path}${encodeURIComponent(id)}`, {}, context, schema);
  } catch (error) {
    if (error instanceof TukontaError && error.status === 404) {
      throw new TukontaError("not_found", { status: 404 }, notFound);
    }
    throw error;
  }
}
