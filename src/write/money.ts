import { t, formatNumber } from "../i18n/index.js";
export { cents } from "../tukonta/money.js";
export const euros = { format: (value: number) => formatNumber(value, { style: "currency", currency: "EUR" }) };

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
