import { mkdtemp, open, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Profile } from "../src/config/index.js";
import { getInvoicePdf } from "../src/tukonta/read/invoice-pdf.js";
import { createDeadline } from "../src/tukonta/client.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open) };
});

const profile: Profile = {
  name: "test-profile", env: "sandbox", baseUrl: "https://api-sandbox.tukonta.com/v1",
  apiKey: "tuk_test_fake_pdf_key", expectedCompanyId: 1,
  allowWrite: false, requireElicitation: false, documentLanguage: "es",
};
const id = "test-invoice";
const pdf = "%PDF-1.7\n%%EOF";
const pdfHeaders = { "Content-Type": "application/pdf" };
const fetchMock = vi.fn<typeof fetch>();
let root: string;
let directory: string;
let path: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "tukonta-invoice-pdf-"));
  directory = join(root, profile.name, profile.env);
  path = join(directory, `invoice-${id}.pdf`);
  vi.stubEnv("TUKONTA_MCP_DOWNLOADS", root);
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  fetchMock.mockReset();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("ready перезаписывает только файл того же счёта", async () => {
  const replacement = "%PDF-1.7\nreplacement\n%%EOF";
  fetchMock.mockResolvedValueOnce(new Response(pdf, { headers: pdfHeaders }))
    .mockResolvedValueOnce(new Response(replacement, { headers: pdfHeaders }));
  await expect(getInvoicePdf(profile, id, createDeadline())).resolves.toEqual({
    state: "ready", path, mime: "application/pdf", sizeBytes: pdf.length,
  });
  const unrelated = join(directory, "invoice-other.pdf");
  await writeFile(unrelated, "untouched");
  await expect(getInvoicePdf(profile, id, createDeadline())).resolves.toMatchObject({ state: "ready", path });
  await expect(readFile(path, "utf8")).resolves.toBe(replacement);
  await expect(readFile(unrelated, "utf8")).resolves.toBe("untouched");
  await expect(readdir(directory)).resolves.toHaveLength(2);
});

test.each([
  [200, { state: "pdf_not_ready" }], [404, { state: "not_found" }],
  [403, { state: "unknown_error", reason: "access_denied", httpStatus: 403 }],
] as const)("PDF 404 и карточка %i дают %s", async (status, result) => {
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ id, date: "2026-01-15", total_amount: 10 }, { status }));
  await expect(getInvoicePdf(profile, id, createDeadline())).resolves.toEqual(result);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(fetchMock).toHaveBeenLastCalledWith(`${profile.baseUrl}/invoices/${id}`, expect.objectContaining({
    headers: { "X-API-KEY": profile.apiKey, Accept: "application/json" }, redirect: "manual",
  }));
  await expect(readdir(root)).resolves.toEqual([]);
});

test.each([
  ["посторонний MIME", "invalid_mime", () => new Response(pdf, { headers: { "Content-Type": "text/plain" } })],
  ["ошибочная сигнатура", "not_pdf", () => new Response("not a PDF", { headers: pdfHeaders })],
  ["заявленный размер больше лимита", "too_large", () => new Response(pdf, {
    headers: { ...pdfHeaders, "Content-Length": String(20 * 1024 * 1024 + 1) },
  })],
  ["поток без Content-Length больше лимита", "too_large", () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from(pdf));
      controller.enqueue(new Uint8Array(20 * 1024 * 1024));
      controller.close();
    },
  }), { headers: pdfHeaders })],
  ["частичный ответ HTTP 206", "unexpected_response", () => new Response(pdf, { headers: pdfHeaders, status: 206 })],
  ["тело с ключом", "unexpected_response", () => new Response(pdf + profile.apiKey, { headers: pdfHeaders })],
  ["редирект с ключом", "unexpected_response", () => new Response(null, { status: 302, headers: {
    Location: `https://example.test/${profile.apiKey}`,
  } })],
] as const)("%s даёт unknown_error и файл отсутствует", async (_label, reason, reply) => {
  const response = reply();
  fetchMock.mockResolvedValueOnce(response);
  const result = await getInvoicePdf(profile, id, createDeadline());
  expect(result).toEqual({ state: "unknown_error", reason, httpStatus: response.status });
  expect(JSON.stringify(result)).not.toContain(profile.apiKey);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  await expect(readdir(root)).resolves.toEqual([]);
});

test.each([
  ["HOSPITALITY INTELLIGENCE TECHNOLOGIES, S.L.", "HOSPITALITY_INTELLIGENCE_TECHNOLOGIES_S.L"],
  ["E2E Компания, S.L.", "E2E_Компания_S.L"],
  ["S.L.", "S.L"], ["CON", "_CON"], ["nul.txt", "_nul.txt"], ["COM1", "_COM1"],
  ["a/b", "a_b"], ["..", "company"], ["   ", "company"],
  ["../demo", "demo"], ["demo\\other", "demo_other"], ["demo..other", "demo..other"], ["demo:stream", "demo_stream"],
  ["demo\n", "demo"], ["demo\u0000", "demo"], ["demo\u007f", "demo"],
  [" .__a__b___ . ", "a_b"],
  [`${"a".repeat(63)}.more`, "a".repeat(63)],
  [`CON.${"a".repeat(70)}`, `_CON.${"a".repeat(59)}`],
])("PDF профиля %j сохраняется в папке %j внутри корня", async (name, folder) => {
  const savedPath = join(root, folder, profile.env, `invoice-${id}.pdf`);
  fetchMock.mockResolvedValueOnce(new Response(pdf, { headers: pdfHeaders }));
  await expect(getInvoicePdf({ ...profile, name }, id, createDeadline())).resolves.toMatchObject({ state: "ready", path: savedPath });
  await expect(readFile(savedPath, "utf8")).resolves.toBe(pdf);
  await expect(readdir(root)).resolves.toEqual([folder]);
});

test.each(["../demo", "demo/other", "demo\\other", "demo..other", "demo\n", "demo\u0000", "demo\u007f", "demo.", "demo:stream"])(
  "путь и запрос отклоняются при некорректном ID %j", async (segment) => {
    await expect(getInvoicePdf(profile, segment, createDeadline())).resolves.toEqual({ state: "unknown_error", reason: "invalid_id" });
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(readdir(root)).resolves.toEqual([]);
  },
);

test("не использует папку профиля, указывающую за пределы корня", async () => {
  const other = await mkdtemp(join(root, "unrelated-"));
  await symlink(other, join(root, profile.name), "junction");
  fetchMock.mockResolvedValueOnce(new Response(pdf, { headers: pdfHeaders }));
  await expect(getInvoicePdf(profile, id, createDeadline())).resolves.toEqual({ state: "unknown_error", reason: "write_failed" });
  await expect(readdir(other)).resolves.toEqual([]);
});

test("ключ не попадает в путь из имени профиля или настроенного корня", async () => {
  for (const name of [profile.apiKey, profile.apiKey.replaceAll("_", " ")]) {
    await expect(getInvoicePdf({ ...profile, name }, id, createDeadline()))
      .resolves.toEqual({ state: "unknown_error", reason: "write_failed" });
  }
  vi.stubEnv("TUKONTA_MCP_DOWNLOADS", join(root, profile.apiKey));
  await expect(getInvoicePdf(profile, id, createDeadline())).resolves.toEqual({ state: "unknown_error", reason: "write_failed" });
  expect(fetchMock).not.toHaveBeenCalled();
  await expect(readdir(root)).resolves.toEqual([]);
});

test.each([false, true])("обрыв после частичной записи сохраняет состояние итогового файла (%s)", async (exists) => {
  if (exists) {
    fetchMock.mockResolvedValueOnce(new Response(pdf, { headers: pdfHeaders }));
    await expect(getInvoicePdf(profile, id, createDeadline())).resolves.toMatchObject({ state: "ready" });
  }
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(open).mockImplementationOnce(async (...args) => {
    const file = await fs.open(...args);
    vi.spyOn(file, "writeFile").mockImplementationOnce(async () => {
      await file.write("%PDF-1.7\npartial");
      throw new Error(`write failed: ${profile.apiKey}`);
    });
    return file;
  });
  fetchMock.mockResolvedValueOnce(new Response(pdf, { headers: pdfHeaders }));
  await expect(getInvoicePdf(profile, id, createDeadline())).resolves.toEqual({ state: "unknown_error", reason: "write_failed" });
  if (exists) {
    await expect(readFile(path, "utf8")).resolves.toBe(pdf);
    await expect(readdir(directory)).resolves.toEqual([`invoice-${id}.pdf`]);
  } else {
    await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readdir(directory)).resolves.toEqual([]);
  }
});

test("истёкший срок даёт deadline без запроса", async () => {
  await expect(getInvoicePdf(profile, id, createDeadline(-1)))
    .resolves.toEqual({ state: "unknown_error", reason: "deadline" });
  expect(fetchMock).not.toHaveBeenCalled();
});

test.each([false, true])("HTTP 429 сохраняет причину и Retry-After (запрос карточки: %s)", async (lookup) => {
  if (lookup) fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "120" } }));
  await expect(getInvoicePdf(profile, id, createDeadline()))
    .resolves.toEqual({ state: "unknown_error", reason: "rate_limited", httpStatus: 429, retryAfterSec: 120 });
  expect(fetchMock).toHaveBeenCalledTimes(lookup ? 2 : 1);
});

test.each([[401, "access_denied"], [403, "access_denied"], [418, "unexpected_response"], [502, "upstream_error"]] as const)(
  "HTTP %i сообщает причину %s и сохраняет статус", async (httpStatus, reason) => {
    fetchMock.mockImplementation(async () => new Response(null, { status: httpStatus }));
    await expect(getInvoicePdf(profile, id, createDeadline()))
      .resolves.toEqual({ state: "unknown_error", reason, httpStatus });
    await expect(readdir(root)).resolves.toEqual([]);
  },
);

test("HTTP 503 сохраняет Retry-After при причине upstream_error", async () => {
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 503, headers: { "Retry-After": "120" } }));
  await expect(getInvoicePdf(profile, id, createDeadline()))
    .resolves.toEqual({ state: "unknown_error", reason: "upstream_error", httpStatus: 503, retryAfterSec: 120 });
});

test("сбой DNS даёт network без текста ошибки fetch", async () => {
  fetchMock.mockRejectedValueOnce(Object.assign(new Error(profile.apiKey), { code: "ENOTFOUND" }));
  await expect(getInvoicePdf(profile, id, createDeadline()))
    .resolves.toEqual({ state: "unknown_error", reason: "network" });
});
