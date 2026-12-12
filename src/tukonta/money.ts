export const cents = (amount: number) => Math.round(amount * 100);

export function invoiceScheduleHasExpectedSign(totalCents: number, rows: { amount?: number | null }[]) {
  return rows.every(({ amount }) => amount != null &&
    (totalCents < 0 ? amount <= 0 : totalCents > 0 ? amount >= 0 : amount === 0));
}
