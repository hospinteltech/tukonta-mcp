import { t } from "../../i18n/index.js";
import { z } from "zod";
import type { RequestContext, TukontaClient } from "../client.js";
import {
  getDocumentDetail, lineAmounts, lineArticlesSchema, listArticles, listDocumentPages, type DocumentListOptions,
} from "./documents.js";
import { optionalText } from "./parties.js";
import {
  paymentStatus, paymentTransactionsSchema, salesDetailFields, salesDocumentFields,
} from "./sales-documents.js";

const incomeListFields = z.object({ ...salesDocumentFields, document_number: optionalText });
const incomeSourceSchema = incomeListFields.extend({
  transactions: paymentTransactionsSchema, invoice_lines: lineArticlesSchema,
}).transform(({ transactions, invoice_lines, ...income }) => ({
  ...income, payment_status: paymentStatus(transactions, income.total_amount, "income"), ...listArticles("income", invoice_lines),
}));

const incomeDetailsSchema = z.looseObject({
  ...salesDetailFields,
  document_number: optionalText,
  invoice_lines: z.array(z.looseObject(lineAmounts)).nullish(),
});

export function listIncomes(client: TukontaClient, options: DocumentListOptions, context: RequestContext) {
  return listDocumentPages(client, "income", options, context, incomeSourceSchema);
}

export function getIncome(client: TukontaClient, id: string, context: RequestContext) {
  return getDocumentDetail(client, "income", id, context, incomeDetailsSchema, t("incomes.incomeRecordNotFoundThis"));
}
