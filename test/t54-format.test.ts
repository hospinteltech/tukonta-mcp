import { expect, test } from "vitest";
import { formatDate, withLanguage, type Language } from "../src/i18n/index.js";
import { duaBody, duaLabel } from "../src/write/customs-vat.js";
import { editInvoiceSchedule } from "../src/write/invoice-fields.js";
import { expenseBody, expenseInput, expenseTotals } from "../src/write/expense.js";
import { buildExpenseUpdate, parseExpenseDraft } from "../src/write/expense-update.js";

test.each(["en", "es", "eu", "ru"] satisfies Language[])("keeps the DUA date in %s", (language) => {
  withLanguage(language, () => {
    for (const admissionDate of ["2026-03-05", "2026-05-03"]) {
      const body = duaBody({ duaNumber: "26ES004811I0042731", admissionDate });
      expect(body.dua_admission_date).toBe(admissionDate);
      expect(duaLabel(body, 5, 0.21)).toContain(formatDate(admissionDate));
    }
  });
});

test("sends the same exact decimal rate used to calculate the expense cents", () => {
  const input = expenseInput.parse({
    providerId: "provider", expenseNumber: "T54", date: "2026-03-05", total: 5.21,
    lines: [{ concept: "Honorarios", amount: 5, vatRate: 4.1, expenseType: "6230000000", imputation: 4.1 }],
  });
  const [line] = expenseBody(input, "provider").expense_lines;
  expect(line.vat_rate).toBe(0.041);
  expect(line.imputation).toBe(0.041);
  expect(expenseTotals(input)?.totalCents).toBe(521);
});

test("uses identical cents on expense creation and on changing the same tax rates", () => {
  const date = "2026-03-05";
  const input = expenseInput.parse({
    providerId: "provider", expenseNumber: "T54", date, total: 5.21,
    lines: [{ concept: "Honorarios", amount: 5, vatRate: 4.1, expenseType: "6230000000", imputation: 4.1 }],
  });
  const { draft } = parseExpenseDraft({
    id: "expense", issued: false, date, expense_number: "T54", total_amount: 5,
    provider: { id: "provider" },
    expense_lines: [{ id: "line", concept: "Honorarios", amount: 5, vat_rate: 0, expense_type: "6230000000", imputation: 1 }],
    transactions: [{ id: "payment", date, amount: 5, paid: false }],
  }, "expense");
  expect(draft).toBeDefined();
  const updated = buildExpenseUpdate(draft!, {
    lines: [{ action: "change", line: { lineId: "line" }, changes: { vatRate: 4.1, imputation: 4.1 } }],
  }, "es", false);
  expect(updated.afterCents).toBe(expenseTotals(input)?.totalCents);
  expect(updated.body).toMatchObject({ expense_lines: expenseBody(input, "provider").expense_lines });
});

test("an invoice schedule row with no ID still creates a new unpaid payment", () => {
  const payment = { amount: 50, date: "2026-03-05" };
  const changed = editInvoiceSchedule({ payments: [payment] }, 5000,
    [{ ...payment, id: "existing", charged: true, company_payment_method: "Transferencia" }]);
  expect(changed.transactions).toEqual([{ ...payment, charged: false }]);
  expect(changed.warnings).toEqual([expect.stringContaining("existing")]);
});
