const fields = new Set(`
  summary epigraph vat_regime income_type context profile env companyId companyName nif company business_name cif rateLimits fetchedAt
  items returned total nextOffset complete stopReason query kind filter from to order unparsed reason error
  document id date total_tax_base total_vat_quota total_surcharge_quota total_retention_quota total_amount
  provider customer trade_name name surname_1 surname_2 email town nifMatch business_type address
  postal_code region country_code contact_person phone web fax personal_comment
  expense_number invoice_number document_number serie issued payment_status ticketbai_status
  expense_lines invoice_lines transactions amount vat_quota retention_quota surcharge_quota unit_price
  rectificative_invoice state path mime sizeBytes retryAfterSec
  activity activities series attachment attachments charged concept customs_vat description draft_expenses
  dua_admission_date dua_number dua_supplier_expense expense_type file_name has_surcharge issued_expenses
  locked locked_expenses note paid quantity retention_rate surcharge_rate total_expenses vat_rate
  ratelimit-limit ratelimit-remaining ratelimit-reset ratelimit-policy
`.trim().split(/\s+/));

const enums = {
  env: ["sandbox"],
  kind: ["provider", "customer", "expense", "invoice", "income"],
  order: ["asc", "desc"],
  nifMatch: ["exact", "none"],
  payment_status: ["paid", "pending"],
  stopReason: ["end", "max_items", "size", "list_changed", "duplicate_ids", "count_mismatch", "deadline", "rate_limited", "error"],
  state: ["ready", "ticketbai_pending", "pdf_not_ready", "not_found", "unknown_error"],
  reason: ["deadline", "rate_limited", "invalid_mime", "too_large", "not_pdf", "write_failed", "network", "other"],
  mime: ["application/pdf"],
};

function fakeString(value, key) {
  if (Object.hasOwn(enums, key) && enums[key].includes(value)) return value;
  if (key === "path") return "/fixture/invoice-fixture-id.pdf";
  if (key === "nif" || key === "cif") return "B00000000";
  if (key === "email" || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return "fixture@example.invalid";
  if (key === "address") return "Calle de Ejemplo 1";
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return "2000-01-01";
  if (/^\d{4}-\d{2}-\d{2}T/.test(value)) return "2000-01-01T00:00:00.000Z";
  if (/^[+-]?\d+$/.test(value)) return "12345";
  if (/^[+-]?(?:\d*\.\d+|\d+\.)$/.test(value)) return "12.34";
  if (key === "id" || key === "companyId") return "fixture-id";
  return "fixture";
}

export function anonymizeFixture(value) {
  function visit(entry, key, depth) {
    if (typeof entry === "string") return fakeString(entry, key);
    if (typeof entry === "number") {
      if (depth === 1 && ["returned", "total", "nextOffset", "retryAfterSec"].includes(key)) return entry;
      return Number.isInteger(entry) ? 12345 : 12.34;
    }
    if (Array.isArray(entry)) return entry.map((item) => visit(item, key, depth + 1));
    if (entry === null || typeof entry !== "object") return entry;

    let unknown = 0;
    return Object.fromEntries(Object.entries(entry).map(([field, item]) => [
      fields.has(field) ? field : `field_${++unknown}`,
      visit(item, field, depth + 1),
    ]));
  }
  return visit(value, "", 0);
}
