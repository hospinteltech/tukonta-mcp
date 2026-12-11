import { appendFileSync } from "node:fs";

const company = { id: 101, business_name: "Sandbox Fixture", cif: "B00000101", activities: [] };
const customer = { id: "fixture-customer", business_name: "Cliente Fixture", cif: "X1234567L" };
const emptyList = { data: [], pagination: { offset: 0, limit: 1, total: 0, count: 0, hasMore: false } };

globalThis.fetch = async (input, options) => {
  const url = new URL(String(input));
  if (url.hostname !== "api-sandbox.tukonta.com") throw new Error("Сетевой запрос вне фикстуры stdio.");
  switch (`${options?.method} ${url.pathname}`) {
    case "GET /v1/company/": return Response.json(company);
    case "GET /v1/customers/fixture-customer": return Response.json(customer);
    case "GET /v1/invoices/": return Response.json(emptyList);
    case "POST /v1/invoices/":
      appendFileSync(process.env.TUKONTA_STDIO_WRITE_LOG, "invoice\n");
      return Response.json({ id: "fixture-draft", issued: false });
    default: throw new Error("Запрос отсутствует в фикстуре stdio.");
  }
};
