import { expect, test } from "vitest";
import { anonymizeFixture } from "../scripts/anonymize-fixture.mjs";

test("обезличивание заменяет данные, сохраняя известные поля, вложенность и типы", () => {
  const source = {
    context: { env: "sandbox", companyId: 983141, companyName: "Real Company", nif: "A76549210" },
    document: {
      id: "real-record-id",
      date: "2026-12-03",
      invoice_number: 7951,
      total_amount: 257.03,
      provider: { business_name: "Real Provider", email: "private@example.com", address: "Real Address" },
      transactions: [{ amount: "528.37", charged: false }, { amount: null, charged: true }],
      attachments: { "User Name": { path: "C:\\Users\\Real Name\\invoice.pdf", note: "tuk_test_do_not_keep" } },
    },
  };
  expect(anonymizeFixture(source)).toEqual({
    context: { env: "sandbox", companyId: 12345, companyName: "fixture", nif: "B00000000" },
    document: {
      id: "fixture-id",
      date: "2000-01-01",
      invoice_number: 12345,
      total_amount: 12.34,
      provider: { business_name: "fixture", email: "fixture@example.invalid", address: "Calle de Ejemplo 1" },
      transactions: [{ amount: "12.34", charged: false }, { amount: null, charged: true }],
      attachments: { field_1: { path: "/fixture/invoice-fixture-id.pdf", note: "fixture" } },
    },
  });
  expect(source.document.id).toBe("real-record-id");
});

test.each(["size", "list_changed", "duplicate_ids", "count_mismatch"])("preserves %s and anonymizes summary and activity fields", (stopReason) => {
  expect(anonymizeFixture({ stopReason, summary: "Private", epigraph: "101", vat_regime: "general", income_type: "service" }))
    .toEqual({ stopReason, summary: "fixture", epigraph: "12345", vat_regime: "fixture", income_type: "fixture" });
});
