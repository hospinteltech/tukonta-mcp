import { t } from "../../i18n/index.js";
import { inputDate } from "../input-date.js";
import { z } from "zod";
import { knownArticleCode } from "../articles.js";
import { resourceIdSchema, TukontaError, type RequestContext, type TukontaClient } from "../client.js";

const dateSchema = z.iso.date();
const orderSchema = z.enum(["asc", "desc"]);
export const documentKindSchema = z.enum(["expense", "invoice", "income"]);
const filterText = z.string().trim().min(1).optional();
const documentFilters = {
  number: filterText.describe("Invoice number with its series"),
  partyId: resourceIdSchema.optional(),
  partyNif: filterText.describe("Expenses only"),
  partyName: filterText,
  status: z.enum(["draft", "issued"]).optional().describe("Invoices and expenses"),
  paymentStatus: z.enum(["pending", "paid"]).optional(),
  minTotal: z.number().optional(),
  maxTotal: z.number().optional(),
  epigraph: filterText.describe("IAE"),
};
const documentListOptionsSchema = z.strictObject({
  ...documentFilters,
  from: inputDate.optional(),
  to: inputDate.optional(),
  order: orderSchema.default("asc"),
  all: z.boolean().default(true).describe("false returns one page"),
  limit: z.int().min(1).max(100).optional(),
  offset: z.int().nonnegative().default(0),
  maxItems: z.int().min(1).max(1000).default(1000),
  total: z.int().nonnegative().optional().describe("Total from the preceding query"),
}).refine(({ from, to }) => (from === undefined) === (to === undefined), { error: () => t("documents.provideBothDatesOrNeither") })
  .refine(({ from, to }) => from === undefined || to === undefined || from <= to,
    { path: ["to"], error: () => t("documents.endDatePrecedesStartDate") })
  .refine(({ minTotal, maxTotal }) => minTotal === undefined || maxTotal === undefined || minTotal <= maxTotal,
    { path: ["maxTotal"], error: () => t("documents.maximumTotalBelowMinimum") });

function listFilterError(kind: z.infer<typeof documentKindSchema>, filters: DocumentListOptions) {
  if (kind !== "expense" && filters.partyNif !== undefined) {
    return { path: ["partyNif"], message: t("documents.nifFilteringAvailableOnlyExpenses") };
  }
  if (kind === "income" && filters.status !== undefined) {
    return { path: ["status"], message: t("documents.draftOrConfirmedStatusAvailable") };
  }
  if (kind === "invoice" && filters.partyId !== undefined && filters.partyName !== undefined) {
    return { path: ["partyName"], message: t("documents.invoicesSupplyEitherCustomerId") };
  }
}

export const documentListInputSchema = documentListOptionsSchema.safeExtend({
  kind: documentKindSchema,
  profile: z.string().optional(),
}).superRefine((input, ctx) => {
  const error = listFilterError(input.kind, input);
  if (error) ctx.addIssue({ code: "custom", ...error });
});

const decimal = z.union([
  z.number(),
  z.string().trim().regex(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/).transform(Number),
]).pipe(z.number());
const moneyFormat = new Intl.NumberFormat("en-US", { useGrouping: false, maximumFractionDigits: 2 });
const money = decimal.overwrite((value) => Number(moneyFormat.format(value)));
export const optionalMoney = money.nullable().optional();

export const documentFields = {
  id: resourceIdSchema,
  date: dateSchema,
  total_tax_base: optionalMoney,
  total_vat_quota: optionalMoney,
  total_surcharge_quota: optionalMoney,
  total_retention_quota: optionalMoney,
  total_amount: money,
};

export const lineAmounts = {
  amount: optionalMoney,
  vat_quota: optionalMoney,
  retention_quota: optionalMoney,
  surcharge_quota: optionalMoney,
  total_amount: optionalMoney,
};

export const lineArticlesSchema = z.array(z.object({
  expense_type: z.unknown().optional(),
  income_type: z.unknown().optional(),
}).catch({})).optional().catch(undefined);

export function listArticles(kind: "expense" | "income", lines: z.output<typeof lineArticlesSchema>) {
  const key = kind === "expense" ? "expense_type" : "income_type";
  const codes = (lines ?? []).map((line) => {
    const value = line[key];
    const raw = typeof value === "string" || typeof value === "number" ? String(value) : "";
    return knownArticleCode(kind, value) ?? (/^\d+$/u.test(raw) ? raw : undefined);
  });
  const articles = [...new Set(codes.filter((code) => code !== undefined))];
  return articles.length ? { articles } : {};
}

const documentPaths = { expense: "/expenses/", invoice: "/invoices/", income: "/incomes/" } as const;

export type DocumentListOptions = z.input<typeof documentListOptionsSchema>;

export async function listDocumentPages<Item>(
  client: TukontaClient, kind: z.infer<typeof documentKindSchema>, options: DocumentListOptions,
  context: RequestContext, itemSchema: z.ZodType<Item>,
) {
  const parsed = documentListOptionsSchema.safeParse(options);
  if (!parsed.success) throw new TukontaError("invalid_request");

  const { from, to, order, offset, limit, maxItems, all, total, ...filters } = parsed.data;
  const error = listFilterError(kind, parsed.data);
  if (error) throw new TukontaError("invalid_request", {}, error.message);

  const { number, partyId, partyNif, partyName, status, paymentStatus, minTotal, maxTotal, epigraph } = filters;
  const party = kind === "expense" ? { provider_id: partyId, provider_cif: partyNif, provider: partyName }
    : kind === "invoice" ? { customer: partyId ?? partyName }
      : { customer_id: partyId, customer: partyName };
  const { query, ...result } = await client.listAll(
    documentPaths[kind], {
      minDate: from, maxDate: to, order, filter: number, ...party,
      issued: status === undefined ? undefined : status === "issued",
      payment_status: paymentStatus, min: minTotal, max: maxTotal, epigraph,
    },
    { ...context, offset, pageLimit: limit, maxItems, singlePage: !all, total }, itemSchema,
  );
  return { ...result, query: {
    profile: query.profile, kind, ...(from !== undefined && { from, to }), order, all, maxItems,
    ...(limit !== undefined && { limit }), ...filters, ...(result.total !== null && { total: result.total }),
  } };
}

export async function getDocumentDetail<Detail>(
  client: TukontaClient, kind: z.infer<typeof documentKindSchema>, id: string, context: RequestContext,
  schema: z.ZodType<Detail>, notFound: string,
) {
  if (!resourceIdSchema.safeParse(id).success) throw new TukontaError("invalid_request");

  try {
    return await client.get(`${documentPaths[kind]}${encodeURIComponent(id)}`, {}, context, schema);
  } catch (error) {
    if (error instanceof TukontaError && error.status === 404) {
      throw new TukontaError("not_found", { status: 404 }, notFound);
    }
    throw error;
  }
}
