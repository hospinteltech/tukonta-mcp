import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StaticToolServer } from "../src/tools/static-server.js";
import { CallToolResultSchema, ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { registerPartyTool } from "../src/tools/prepare-party.js";
import { createCompanyScope } from "../src/tools/context.js";
import { OperationPipeline } from "../src/write/operation.js";
import { PendingJournal } from "../src/write/pending.js";
import customerFixture from "./fixtures/parties/live-t30-customer.json" with { type: "json" };
import providerFixture from "./fixtures/parties/live-t30-provider.json" with { type: "json" };

const profile = "sandbox";
const customer = customerFixture.create.body;
const provider = providerFixture.create.body;
type PartyKind = "customer" | "provider";
type List = Array<Record<string, unknown>>;
const paths = { customer: "customers", provider: "providers" };
const fetchMock = vi.fn<typeof fetch>();
let dir: string;
let client: Client;
let server: StaticToolServer;
let parties: Partial<Record<PartyKind, Record<string, unknown>>>;
let documents: Record<string, List>;
let failedList: string | undefined;
let refusal: number | undefined;
let lostAfterWrite: boolean;

function page(data: List, params: URLSearchParams) {
  const offset = Number(params.get("offset"));
  const limit = Number(params.get("limit"));
  const selected = data.slice(offset, offset + limit);
  return Response.json({
    data: selected, pagination: { offset, limit, count: selected.length, total: data.length, hasMore: offset + selected.length < data.length },
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tukonta-change-party-"));
  const config = join(dir, "config.json");
  writeFileSync(config, JSON.stringify({
    default: profile, companies: { sandbox: { env: "sandbox", keyEnv: "TEST_T30_KEY", expectedCompanyId: 101, allowWrite: true } },
  }));
  vi.stubEnv("TUKONTA_MCP_CONFIG", config);
  vi.stubEnv("TEST_T30_KEY", "tuk_test_fake_t30_key");
  parties = { customer: { ...customer }, provider: { ...provider, total_expenses: 2 } };
  documents = { invoices: [], incomes: [], expenses: [] };
  failedList = undefined;
  refusal = undefined;
  lostAfterWrite = false;
  fetchMock.mockReset().mockImplementation(async (url, options) => {
    const { pathname, searchParams } = new URL(String(url));
    const [, , collection, id] = pathname.split("/");
    if (collection === "company") return Response.json({ id: 101, business_name: "Sandbox SL", cif: "B00000101" });
    if (collection in documents) {
      if (failedList === collection) return new Response(null, { status: 400 });
      return page(documents[collection], searchParams);
    }
    const kind = collection === "customers" ? "customer" : "provider";
    const party = parties[kind];
    if (!id) return page(party ? [party] : [], searchParams);
    if (party?.id !== id) return new Response(null, { status: 404 });
    if (options?.method === "GET") return Response.json(party);
    if (refusal) return Response.json({ message: "Tukonta rejected the operation" }, { status: refusal });
    if (options?.method === "DELETE") {
      delete parties[kind];
      if (lostAfterWrite) throw new TypeError("fetch failed");
      return Response.json({ message: "Deleted" });
    }
    const body = JSON.parse(String(options?.body));
    if ("id" in body || "total_expenses" in body || (kind === "provider" && "has_surcharge" in body)) {
      return new Response(null, { status: 400 });
    }
    parties[kind] = { id, ...body };
    if (lostAfterWrite) throw new TypeError("fetch failed");
    return Response.json(parties[kind]);
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(async () => {
  await client.close();
  await server.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

async function connect(confirmation?: "accept" | "decline") {
  server = new StaticToolServer({ name: "test", version: "1.0.0" });
  registerPartyTool(server, new OperationPipeline(server, createCompanyScope(), new PendingJournal(dir)));
  client = new Client({ name: "test", version: "1.0.0" }, confirmation ? { capabilities: { elicitation: { form: {} } } } : {});
  if (confirmation) client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
    expect(params.message).toMatch(/было → стало|Удаление нельзя отменить/);
    return confirmation === "accept" ? { action: "accept", content: { decision: "Сохранить изменения" } } : { action: "decline" };
  });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(right);
  await client.connect(left);
}

async function prepare(kind: PartyKind, changes?: Record<string, unknown>, lookup: Record<string, unknown> = { id: kind }) {
  return CallToolResultSchema.parse(await client.callTool({ name: "prepare_party", arguments: {
    action: changes ? "update" : "delete", profile, kind, ...lookup, ...changes,
  } }, CallToolResultSchema));
}

async function confirm(_tool: "update_party" | "delete_party", preview: Record<string, unknown> | undefined) {
  return CallToolResultSchema.parse(await client.callTool({
    name: "confirm_operation", arguments: { profile, operationId: preview?.operationId, token: preview?.token },
  }, CallToolResultSchema));
}

function writes() {
  return fetchMock.mock.calls.filter(([, options]) => options?.method !== "GET");
}

test("правка email по NIF отправляет полную карточку и сверяет запись чтением", async () => {
  await connect("accept");
  const review = await prepare("customer", { email: "after@example.com" }, { nif: customer.cif });
  expect(review.content[0]).toMatchObject({ text: expect.stringContaining("«before@example.com» → «after@example.com»") });
  const response = await confirm("update_party", review.structuredContent);
  expect(response.structuredContent).toMatchObject({ status: "updated", reconciledByRead: true });
  expect(writes()).toHaveLength(1);
  const { id, ...original } = customer;
  expect(String(writes()[0][0])).toContain(`/${paths.customer}/${id}`);
  expect(JSON.parse(String(writes()[0][1]?.body))).toEqual({ ...original, email: "after@example.com" });
  const journal = readFileSync(join(dir, "pending.json"), "utf8");
  expect(JSON.parse(journal)).toEqual([]);
  expect(journal).not.toContain("after@example.com");
  expect(journal).not.toContain(String(review.structuredContent?.token));
});

test("ставшая неактуальной карточка требует нового предпросмотра", async () => {
  await connect();
  const review = await prepare("customer", { email: "after@example.com" });
  parties.customer!.personal_comment = "Внешнее изменение";
  const response = await confirm("update_party", review.structuredContent);
  expect(response.content[0]).toMatchObject({ text: expect.stringContaining("Запросите новый предпросмотр") });
  expect(writes()).toHaveLength(0);
});

test("NIF с неверной контрольной цифрой отклоняется до записи, корректный дубликат объясняет 409", async () => {
  await connect();
  const invalid = await prepare("customer", { cif: "B12345678" });
  expect(invalid.content[0]).toMatchObject({ text: expect.stringContaining("контрольная цифра") });
  expect(writes()).toHaveLength(0);
  const review = await prepare("customer", { cif: "B12345674" });
  expect(review.content[0]).toMatchObject({ text: expect.stringContaining("Уже выпущенные счета останутся со старым NIF") });
  refusal = 409;
  const result = await confirm("update_party", review.structuredContent);
  expect(result.structuredContent).toMatchObject({ status: "rejected", httpStatus: 409 });
  expect(result.content[0]).toMatchObject({ text: expect.stringContaining("другой карточки с этим NIF") });
});

test.each([
  [{ email: "wrong-email" }, "электронная почта"],
  [{ country_code: "ESP" }, "код страны из двух букв"],
  [{ region: "Lisboa" }, "провинцию Испании"],
])("предпросмотр отклоняет некорректные данные карточки %j", async (changes, detail) => {
  await connect();
  const review = await prepare("customer", changes);
  expect(review.content[0]).toMatchObject({ text: expect.stringContaining(detail) });
  expect(writes()).toHaveLength(0);
});

test.each(["invoices", "incomes"])("связанные %s блокируют recargo при подготовке", async (collection) => {
  await connect();
  documents[collection] = [{ id: "document", customer: { id: customer.id }, issued: false }];
  const review = await prepare("customer", { has_surcharge: true });
  expect(review.structuredContent).toMatchObject({ status: "rejected" });
  expect(review.content[0]).toMatchObject({ text: expect.stringContaining("изменить recargo de equivalencia нельзя") });
  expect(writes()).toHaveLength(0);
});

test("recargo меняется без связанных документов и повторно проверяется после предпросмотра", async () => {
  await connect();
  const review = await prepare("customer", { has_surcharge: true });
  documents.invoices = [{ id: "document", customer: { id: customer.id } }];
  expect((await confirm("update_party", review.structuredContent)).structuredContent).toMatchObject({ status: "rejected" });
  expect(writes()).toHaveLength(0);
  documents.invoices = [];
  const next = await prepare("customer", { has_surcharge: true });
  expect((await confirm("update_party", next.structuredContent)).structuredContent).toMatchObject({ status: "updated" });
  expect(parties.customer?.has_surcharge).toBe(true);
});

test("отказ в форме оставляет карточку без изменений", async () => {
  await connect("decline");
  const review = await prepare("provider", { email: "after@example.com" });
  expect((await confirm("update_party", review.structuredContent)).structuredContent).toMatchObject({ status: "cancelled" });
  expect(writes()).toHaveLength(0);
});

test("правка поставщика отправляет только доступные для записи поля", async () => {
  await connect();
  const review = await prepare("provider", { address: "Calle de Pruebas 2", email: "" });
  expect((await confirm("update_party", review.structuredContent)).structuredContent?.status).toBe("updated");
  const { id, ...original } = provider;
  expect(String(writes()[0][0])).toContain(`/providers/${id}`);
  expect(JSON.parse(String(writes()[0][1]?.body))).toEqual({ ...original, address: "Calle de Pruebas 2", email: "" });
});

test.each([
  { kind: "customer", list: "invoices", field: "customer", expected: "3 счёта" },
  { kind: "provider", list: "expenses", field: "provider", expected: "3 расхода" },
] as const)("удаление $kind отклоняется с числом связанных документов", async ({ kind, list, field, expected }) => {
  await connect();
  documents[list] = Array.from({ length: 3 }, (_, i) => ({ id: `document-${i}`, [field]: { id: kind }, issued: false }));
  const review = await prepare(kind);
  expect(review.content[0]).toMatchObject({ text: expect.stringContaining(`есть ${expected} — удалить нельзя`) });
  expect(writes()).toHaveLength(0);
});

test.each(["customer", "provider"] as const)("удаление %s в чате отправляет DELETE без тела и сверяет 404", async (kind) => {
  await connect();
  const review = await prepare(kind);
  expect(review.content[0]).toMatchObject({ text: expect.stringContaining("Удаление нельзя отменить") });
  expect(review.structuredContent).toMatchObject({ confirmation: "chat", shortCode: expect.any(String) });
  expect((await confirm("delete_party", review.structuredContent)).structuredContent).toMatchObject({ status: "deleted" });
  expect(writes()).toHaveLength(1);
  expect(writes()[0][1]).toMatchObject({ method: "DELETE", redirect: "manual" });
  expect(writes()[0][1]).not.toHaveProperty("body");
});

test("неполный поиск предупреждает об ограничении, затем 409 объясняет отказ", async () => {
  await connect();
  failedList = "incomes";
  const review = await prepare("customer");
  expect(review.content[0]).toMatchObject({ text: expect.stringContaining("Не удалось полностью проверить список") });
  refusal = 409;
  const result = await confirm("delete_party", review.structuredContent);
  expect(result.structuredContent).toMatchObject({ status: "rejected", httpStatus: 409 });
  expect(result.content[0]).toMatchObject({ text: expect.stringContaining("связанные счета или доходы") });
  expect(writes()).toHaveLength(1);
});

test("при потере ответа записанное изменение сверяется без второго PUT", async () => {
  await connect();
  lostAfterWrite = true;
  const review = await prepare("provider", { email: "after@example.com" });
  expect((await confirm("update_party", review.structuredContent)).structuredContent).toMatchObject({ status: "updated", reconciledByRead: true });
  expect((await confirm("update_party", review.structuredContent)).isError).toBe(true);
  expect(writes()).toHaveLength(1);
});
