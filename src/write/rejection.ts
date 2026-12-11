import { t } from "../i18n/index.js";
import { TukontaError } from "../tukonta/client.js";

const fieldLabels = () => new Map([
  ["date", t("rejection.date")], ["expense_date", t("rejection.date")], ["expense_number", t("rejection.expenseNumber")],
  ["provider", t("rejection.supplier")], ["customer", t("rejection.customer")], ["epigraph", t("rejection.activity")],
  ["description", t("rejection.description")], ["note", t("rejection.note")], ["footer", t("rejection.invoiceFooter")], ["concept", t("rejection.description")],
  ["vat_rate", t("rejection.vatRate")], ["retention_rate", t("rejection.irpfWithholdingRate")],
  ["surcharge_rate", t("rejection.recargoRate")], ["transactions", t("rejection.paymentSchedule")],
  ["expense_type", t("articles.expenseCategory")], ["income_type", t("articles.incomeCategory")], ["imputation", t("rejection.accountingAllocation")],
  ["amount", t("rejection.amount")], ["unit_price", t("rejection.unitPrice")], ["quantity", t("rejection.quantity")],
  ["dua_number", t("rejection.duaNumber")], ["dua_admission_date", t("rejection.duaAcceptanceDate")], ["dua_supplier_expense", t("rejection.relatedDuaExpense")],
]);

function fieldLabel(path: string): string {
  const labels = fieldLabels();
  const line = /^(?:expense_lines|invoice_lines)\.(\d{1,9})\.(.+)$/.exec(path);
  if (!line) return labels.get(path) ?? path;
  const label = labels.get(line[2]);
  return label === undefined ? path : t("rejection.line", { value: Number(line[1]) + 1, label });
}

export function upstreamRejection(error: unknown, token?: string, format?: (error: unknown) => string | undefined): string | undefined {
  const detail = format ? format(error) : rejectionDetails(error);
  return token ? detail?.replaceAll(token, "[redacted]") : detail;
}

function rejectionDetails(error: unknown): string | undefined {
  if (!(error instanceof TukontaError) || (error.status === undefined || ![400, 401, 409, 429].includes(error.status))) return;
  const parts = [
    error.upstreamMessage,
    ...Object.entries(error.upstreamDetails ?? {}).map(([field, problem]) => `${fieldLabel(field)}: ${problem}`),
  ].filter((part): part is string => !!part);
  if (parts.length) return parts.map((part) => /[.!?…]$/u.test(part) ? part : `${part}.`).join(" ");
}
