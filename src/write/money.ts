import { cents } from "../tukonta/money.js";
import { t, formatDate, formatNumber } from "../i18n/index.js";
export { cents };
export const euros = { format: (value: number) => formatNumber(value, { style: "currency", currency: "EUR" }) };

export function paymentPlan<Row extends { id: string; date: string; amount: number } & ({ paid: boolean } | { charged: boolean })>(
  { transactions, total_amount }: { transactions: Row[]; total_amount: number }, newTotal: number,
) {
  if (!transactions.length || transactions.reduce((sum, row) => sum + cents(row.amount), 0) === newTotal) return { transactions };
  const [before] = transactions;
  const expense = "paid" in before;
  if (transactions.length !== 1 || (expense ? before.paid : before.charged) || newTotal <= 0 ||
    before.amount <= 0 || newTotal === cents(total_amount)) {
    return { error: t(expense ? "expenseUpdate.paymentScheduleDoesNotMatch" : "invoiceUpdate.paymentScheduleDoesNotMatch") };
  }
  const amount = newTotal / 100;
  return {
    transactions: [{ ...before, amount }],
    adjustment: { id: before.id, date: before.date, amount, ...(expense ? { paid: false } : { charged: false }) },
    text: t(expense ? "expenseUpdate.paymentDated" : "invoiceUpdate.paymentDatedDateAndMethod", {
      date: formatDate(before.date), amount: euros.format(before.amount), amount2: euros.format(amount),
    }),
  };
}

// Multiply integer cents by a decimal and round half a cent away from zero.
export function multiplyCents(amount: number, multiplier: number, decimalShift = 0): number {
  const [mantissa, exponent = "0"] = String(multiplier).split("e");
  const [integer, fractional = ""] = mantissa.split(".");
  const scale = fractional.length + decimalShift - Number(exponent);
  const product = BigInt(Math.abs(amount)) * BigInt(integer + fractional);
  if (scale <= 0) return Number(product * 10n ** BigInt(-scale)) * Math.sign(amount);
  const divisor = 10n ** BigInt(scale);
  return Number((product + divisor / 2n) / divisor) * Math.sign(amount);
}

export function retentionHint({ baseCents, lines, differenceCents }: {
  baseCents: number; lines: { baseCents: number }[]; differenceCents: number;
}): string {
  if (!Number.isSafeInteger(differenceCents)) return "";
  const bases = [...lines.map((line) => line.baseCents), baseCents];
  for (const rate of [15, 7, 19, 1]) {
    for (const base of bases) {
      const quota = multiplyCents(base, rate, 2);
      if (Math.abs(differenceCents + quota) <= 1) {
        return t("money.documentAppearsWithholdIrpfEnter", { rate: formatNumber(rate), value: euros.format(quota / 100) });
      }
    }
  }
  return "";
}
