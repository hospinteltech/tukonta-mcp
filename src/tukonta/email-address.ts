import { z } from "zod";

export const emailAddress = z.string().regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u).trim().max(254).pipe(z.email());

export function comparableEmail(address: string): string {
  const domainStart = address.lastIndexOf("@") + 1;
  return address.slice(0, domainStart) + address.slice(domainStart).toLowerCase();
}
