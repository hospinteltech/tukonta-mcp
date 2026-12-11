import { t } from "../../i18n/index.js";
import { z } from "zod";
import type { RequestContext, TukontaClient } from "../client.js";
import {
  documentFields, getDocumentDetail, lineAmounts, lineArticlesSchema, listArticles, listDocumentPages,
  optionalMoney, type DocumentListOptions,
} from "./documents.js";
import { cents } from "../money.js";
import { optionalText } from "./parties.js";

const expenseFields = {
  ...documentFields,
  expense_number: optionalText,
  issued: z.boolean().nullish(),
  payment_status: optionalText,
};

const providerSummarySchema = z.object({
  id: optionalText,
  cif: optionalText,
  business_name: optionalText,
  trade_name: optionalText,
  name: optionalText,
  surname_1: optionalText,
  surname_2: optionalText,
});
const expenseListFields = z.object({
  ...expenseFields,
  provider: providerSummarySchema.nullable().optional(),
});
const expenseSchedule = z.array(z.object({ amount: documentFields.total_amount, paid: z.boolean() })).min(1)
  .nullish().catch(undefined);

const expenseSourceSchema = expenseListFields.extend({ expense_lines: lineArticlesSchema, transactions: expenseSchedule })
  .transform(({ expense_lines, transactions, ...expense }) => {
    const paymentCents = transactions?.map(({ amount }) => cents(amount));
    const total = cents(expense.total_amount);
    const complete = Number.isSafeInteger(total) && paymentCents?.every(Number.isSafeInteger) &&
      paymentCents.reduce((sum, amount) => sum + BigInt(amount), 0n) === BigInt(total);
    const calculated = complete && transactions ? (transactions.every(({ paid }) => paid) ? "paid" : "pending") : undefined;
    return {
      ...expense, payment_status: expense.payment_status ?? calculated,
      ...listArticles("expense", expense_lines),
    };
  });

const expenseDetailsSchema = z.looseObject({
  ...expenseFields,
  provider: z.looseObject(providerSummarySchema.shape).nullable().optional(),
  expense_lines: z.array(z.looseObject({
    ...lineAmounts, customs_vat: z.boolean().nullish(), dua_number: optionalText, dua_admission_date: optionalText, dua_supplier_expense: optionalText,
  })).nullable().optional(),
  transactions: z.array(z.looseObject({ amount: optionalMoney })).nullable().optional(),
});

export function listExpenses(client: TukontaClient, options: DocumentListOptions, context: RequestContext) {
  return listDocumentPages(client, "expense", options, context, expenseSourceSchema);
}

export function getExpense(client: TukontaClient, id: string, context: RequestContext) {
  return getDocumentDetail(client, "expense", id, context, expenseDetailsSchema, t("recordPayment.expenseNotFoundThisTukonta"));
}
