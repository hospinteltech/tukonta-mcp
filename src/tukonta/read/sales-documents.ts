import { z } from "zod";
import { documentFields, optionalMoney } from "./documents.js";
import { partySummarySchema } from "./parties.js";

const customerSummary = partySummarySchema.omit({ email: true, town: true }).partial();

export const salesDocumentFields = {
  ...documentFields,
  customer: customerSummary.nullish(),
};

export const salesDetailFields = {
  ...documentFields,
  customer: z.looseObject(customerSummary.shape).nullish(),
  transactions: z.array(z.looseObject({ amount: optionalMoney })).nullish(),
};

export const paymentTransactionsSchema = z.array(z.object({ charged: z.boolean().nullish() })).nullish().catch(undefined);

export function paymentStatus(transactions: z.output<typeof paymentTransactionsSchema>): "paid" | "pending" | undefined {
  if (!transactions?.length || transactions.some(({ charged }) => typeof charged !== "boolean")) return undefined;
  return transactions.every(({ charged }) => charged) ? "paid" : "pending";
}
