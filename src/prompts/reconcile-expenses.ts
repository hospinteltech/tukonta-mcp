import { t } from "../i18n/index.js";
import { inputDate } from "../tukonta/input-date.js";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { looksLikeKey } from "../config/company-management.js";

const reconcileExpensesPrompt = "reconcile_expenses";

const expenseReconciliationInstructions = [
  "To reconcile expenses, take the user's document list from the conversation or an attachment.",
  "If complete is false, continue with nextOffset and the same parameters until stopReason is \"end\". " +
    "After a temporary error, retry from the same point and respect retryAfterSec if provided. If you cannot continue, explain why.",
  "Match documents by supplier document number, supplier NIF, date and total amount. " +
    "Dates must match exactly. Compare amounts to the cent.",
  "If the list lacks details, look up the expense with get_document. " +
    "If there is still too little information to match a row, mark its check incomplete and give the reason.",
  "Show tables for matches, possible duplicates, documents only in the user's list, and documents only in Tukonta. " +
    "Show each expense's status using issued: false means draft, true means confirmed. If issued is still absent after get_document, report an unknown status. Show Tukonta IDs where available. For possible duplicates, list the candidates or show the difference in date or amount when the number and NIF match.",
  "Report a document as missing from Tukonta only after a complete retrieval, including all pages, with no entries in unparsed in any response. " +
    "Otherwise, mark the results as partial, list any matches found and mark the missing-from-Tukonta check incomplete with the reason.",
].join("\n");

export function registerExpenseReconciliationPrompt(server: McpServer): void {
  server.registerPrompt(reconcileExpensesPrompt, {
    title: "Reconcile expenses",
    description: "Reconcile Tukonta expenses with the user's document list.",
    argsSchema: {
      from: inputDate.describe("Period start in yyyy-MM-dd."),
      to: inputDate.describe("Period end in yyyy-MM-dd."),
      profile: z.string().refine((value) => !looksLikeKey.test(value), { error: () => t("prompt.enterProfileName") })
        .optional().describe("Profile name. Defaults to the configured default."),
    },
  }, ({ from, to, profile }) => ({
    messages: [{
      role: "user",
      content: {
        type: "text",
        text: [
          `Reconcile Tukonta expenses with my documents. list_documents parameters: ${JSON.stringify({
            kind: "expense", from, to, profile, all: true, offset: 0,
          })}.`,
          "Report the company and environment from the response. Use the default profile if none is specified.",
          expenseReconciliationInstructions,
        ].join("\n"),
      },
    }],
  }));
}
