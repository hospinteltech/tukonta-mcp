import { z } from "zod";
import { cents, invoiceScheduleHasExpectedSign } from "../money.js";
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

export const paymentTransactionsSchema = z.array(z.object({
  charged: z.boolean().nullish().catch(undefined), amount: optionalMoney.catch(undefined),
})).nullish().catch(undefined);

export function paymentStatus(
  transactions: z.output<typeof paymentTransactionsSchema>, total: number, kind: "invoice" | "income",
): "paid" | "pending" | undefined {
  if (transactions?.some(({ charged }) => charged === false)) return "pending";
  const totalCents = cents(total);
  if (!transactions?.length || (kind === "income" && totalCents < 0) ||
    !invoiceScheduleHasExpectedSign(totalCents, transactions)) return;
  let sum = 0;
  for (const { charged, amount } of transactions) {
    if (!charged || amount == null) return;
    sum += cents(amount);
  }
  if (Number.isSafeInteger(sum) && sum === totalCents) return "paid";
}
