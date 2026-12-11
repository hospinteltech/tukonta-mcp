import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Profile } from "../src/config/index.js";
import { createDeadline, TukontaClient, TukontaError } from "../src/tukonta/client.js";

const apiKey = "tuk_test_fake_client_key";
const host = "api-sandbox.tukonta.com";
const profile: Profile = {
  name: "sandbox",
  env: "sandbox",
  apiKey,
  baseUrl: "https://" + host + "/v1",
  expectedCompanyId: 1234,
  allowWrite: false,
  requireElicitation: false,
  documentLanguage: "es",
};
const path = "/expenses/";
const fetchMock = vi.fn<typeof fetch>();
let client: TukontaClient;

function pageData(offset: number, total: number) {
  const count = Math.min(100, Math.max(0, total - offset));
  return {
    data: Array.from({ length: count }, (_, index) => offset + index),
    pagination: { offset, total, limit: 100, count, hasMore: offset + count < total },
  };
}

function servePages(total: number) {
  fetchMock.mockImplementation(async (url) => {
    const params = new URL(String(url)).searchParams;
    expect(params.get("limit")).toBe("100");
    return Response.json(pageData(Number(params.get("offset")), total));
  });
}

function expectSafeError(error: unknown, fields: object) {
  expect(error).toBeInstanceOf(TukontaError);
  expect(error).toMatchObject(fields);
  expect(inspect(error, { depth: null })).not.toContain(apiKey);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-02T12:00:00Z"));
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  client = new TukontaClient(profile);
});

afterEach(() => {
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    expect(console[method]).not.toHaveBeenCalled();
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("пагинация", () => {
  test.each([0, 100])("завершает выборку со смещения %i", async (offset) => {
    servePages(201);
    const params = { minDate: "2026-12-01", order: "asc" };
    const result = await client.listAll(path, params, { ...createDeadline(), offset });
    expect(result).toEqual({
      items: pageData(offset, 201).data.concat(offset === 0 ? pageData(100, 201).data : [], [200]),
      unparsed: [],
      returned: 201 - offset, total: 201, nextOffset: null, stopReason: "end", complete: offset === 0,
      query: { profile: "sandbox", path, params },
    });
    const firstUrl = profile.baseUrl + path + "?minDate=2026-12-01&order=asc&limit=100&offset=" + offset;
    expect(fetchMock).toHaveBeenNthCalledWith(1, firstUrl, {
      method: "GET", headers: { "X-API-KEY": apiKey, Accept: "application/json" },
      redirect: "manual", signal: expect.any(AbortSignal),
    });
  });

  test("по умолчанию останавливается после 1000 из 1001 элементов и дочитывает с nextOffset", async () => {
    servePages(1001);
    const result = await client.listAll(path, {}, createDeadline());
    expect(result).toMatchObject({
      returned: 1000, total: 1001, nextOffset: 1000, stopReason: "max_items", complete: false,
    });
    expect(result.items.at(-1)).toBe(999);
    expect(fetchMock).toHaveBeenCalledTimes(10);
    await expect(client.listAll(result.query.path, result.query.params, { ...createDeadline(), offset: 1000 }))
      .resolves.toMatchObject({ items: [1000], nextOffset: null, stopReason: "end", complete: false });
  });

  test("вычисляет nextOffset по возвращённым элементам при остановке внутри страницы", async () => {
    servePages(150);
    const result = await client.listAll(path, {}, { ...createDeadline(), maxItems: 125 });
    expect(result).toMatchObject({ returned: 125, total: 150, nextOffset: 125, stopReason: "max_items" });
    expect(result.items.at(-1)).toBe(124);
  });

  test("сохраняет две страницы после исчерпания повторов HTTP 500", async () => {
    fetchMock.mockResolvedValueOnce(Response.json(pageData(0, 350)));
    fetchMock.mockResolvedValueOnce(Response.json(pageData(100, 350)));
    fetchMock.mockImplementation(async () => new Response(apiKey, { status: 500 }));
    const result = client.listAll(path, {}, createDeadline());
    await vi.advanceTimersByTimeAsync(500);
    const partial = await result;
    expect(partial).toMatchObject({
      returned: 200, total: 350, nextOffset: 200, stopReason: "error", complete: false,
      error: { code: "http_error", status: 500, message: "Tukonta вернула ошибку HTTP." },
    });
    expect(partial.items).toEqual(pageData(0, 350).data.concat(pageData(100, 350).data));
    expect(inspect(partial)).not.toContain(apiKey);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  test("при длинном Retry-After сохраняет страницу и не делает ранний повтор", async () => {
    fetchMock.mockResolvedValueOnce(Response.json(pageData(0, 150)));
    fetchMock.mockResolvedValueOnce(new Response(apiKey, { status: 429, headers: { "Retry-After": "60" } }));
    const result = await client.listAll(path, {}, createDeadline());
    expect(result).toMatchObject({
      items: pageData(0, 150).data, returned: 100, total: 150, nextOffset: 100,
      stopReason: "rate_limited", retryAfterSec: 60, complete: false,
    });
    expect(inspect(result)).not.toContain(apiKey);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("останавливается, если срок истёк между страницами", async () => {
    const context = createDeadline(1000);
    vi.spyOn(client, "get").mockImplementationOnce(async (_path, _query, _context, schema) => {
      vi.setSystemTime(context.deadline);
      return schema.parse(pageData(0, 150));
    });
    await expect(client.listAll(path, {}, context)).resolves.toMatchObject({
      items: pageData(0, 150).data, returned: 100, total: 150, nextOffset: 100,
      stopReason: "deadline", complete: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("ошибки и повторы", () => {
  test.each([
    [400, "bad_request"], [401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [409, "conflict"],
    [418, "http_error"], [429, "rate_limited"], [503, "unavailable"],
  ])("возвращает HTTP %i без повтора и без тела ответа", async (status, code) => {
    const response = new Response(apiKey, { status });
    const json = vi.spyOn(response, "json");
    fetchMock.mockResolvedValue(response);
    const error = await client.get(path, {}, createDeadline()).catch((error: unknown) => error);
    expectSafeError(error, { status, code });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(json).not.toHaveBeenCalled();
  });

  test.each([429, 503])("ждёт Retry-After и повторяет запрос после HTTP %i", async (status) => {
    const retryAfter = status === 429 ? "2" : new Date(Date.now() + 2000).toUTCString();
    fetchMock.mockResolvedValueOnce(new Response(null, {
      status, headers: { "Retry-After": retryAfter, "RateLimit-Remaining": "0" },
    }));
    fetchMock.mockResolvedValueOnce(Response.json({ ok: true }, {
      headers: { "RateLimit-Remaining": "12", "RateLimit-Limit": "300", "RateLimit-Reset": apiKey },
    }));
    const result = client.get(path, {}, createDeadline());
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(client.rateLimits).toEqual({ "ratelimit-remaining": "0" });
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(client.rateLimits).toEqual({ "ratelimit-remaining": "12", "ratelimit-limit": "300" });
  });

  test.each([
    [429, "rate_limited"],
    [503, "unavailable"],
  ])("возвращает Retry-After при HTTP %i, если в срок он не помещается", async (status, code) => {
    fetchMock.mockResolvedValue(new Response(apiKey, { status, headers: { "Retry-After": "1" } }));
    const error = await client.get(path, {}, createDeadline(1000)).catch((error: unknown) => error);
    expectSafeError(error, { status, code, retryAfterSec: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["ENOTFOUND", "dns", 1], ["EAI_AGAIN", "dns", 1],
    ["UND_ERR_CONNECT_TIMEOUT", "connect_timeout", 3], ["ETIMEDOUT", "connect_timeout", 3],
    ["ECONNREFUSED", "connect_refused", 3], ["ECONNRESET", "connect_refused", 3],
    ["EHOSTUNREACH", "connect_refused", 3], ["ENETUNREACH", "connect_refused", 3],
    ["CERT_HAS_EXPIRED", "tls", 1], ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "tls", 1],
    ["DEPTH_ZERO_SELF_SIGNED_CERT", "tls", 1], ["SELF_SIGNED_CERT_IN_CHAIN", "tls", 1],
    ["ERR_TLS_CERT_ALTNAME_INVALID", "tls", 1], ["UND_ERR_SOCKET", "network", 3],
  ])("классифицирует %s как %s и ограничивает повторы", async (reasonCode, code, attempts) => {
    const cause = new AggregateError([
      new Error(apiKey, { cause: Object.assign(new Error(apiKey), { code: reasonCode }) }),
    ], apiKey);
    fetchMock.mockRejectedValue(new TypeError(apiKey, { cause }));
    const result = client.get(path, { search: "private-filter" }, createDeadline()).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(500);
    const error = await result;
    expectSafeError(error, { code, reasonCode, message: expect.stringContaining(host) });
    expect(inspect(error, { depth: null })).not.toContain("private-filter");
    expect(fetchMock).toHaveBeenCalledTimes(attempts);
  });

  test.each([
    ["https://user:pass@other.example/target?key=" + apiKey + "#" + apiKey, "https://other.example/target"],
    ["https://other.example/%74" + apiKey.slice(1), undefined],
  ])("отклоняет редирект и выводит только безопасную часть Location", async (header, location) => {
    fetchMock.mockResolvedValue(new Response(null, { status: 302, headers: { Location: header } }));
    const error = await client.get(path, {}, createDeadline()).catch((error: unknown) => error);
    expectSafeError(error, { code: "redirect", status: 302, location, message: expect.stringContaining(host) });
    expect(inspect(error)).not.toContain("?key=");
    expect(inspect(error)).not.toContain("user:pass");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]?.redirect).toBe("manual");
  });

  test("отклоняет ключи в параметрах и значениях ответов", async () => {
    fetchMock.mockResolvedValueOnce(Response.json([{ nested: { [apiKey]: true } }]));
    const echoed = await client.get(path, {}, createDeadline()).catch((error: unknown) => error);
    expectSafeError(echoed, { code: "invalid_response" });
    const invalid = await client.listAll(path, { search: apiKey }, createDeadline()).catch((error: unknown) => error);
    expectSafeError(invalid, { code: "invalid_request" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("отмена и сроки", () => {
  test.each(["deadline", "timeout", "cancelled"])("прерывает текущий fetch с ошибкой %s", async (code) => {
    const parent = new AbortController();
    const context = createDeadline(code === "deadline" ? 800 : undefined, parent.signal);
    if (code !== "deadline") expect(context.deadline - Date.now()).toBe(45_000);

    let requestSignal: AbortSignal | undefined;
    fetchMock.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      requestSignal = init?.signal ?? undefined;
      requestSignal?.addEventListener("abort", () => reject(new Error(apiKey)), { once: true });
    }));
    const pending = client.get(path, {}, context).catch((error: unknown) => error);
    if (code === "cancelled") parent.abort(new Error(apiKey));
    else await vi.advanceTimersByTimeAsync(code === "deadline" ? 800 : 15_000);
    expectSafeError(await pending, { code });
    expect(requestSignal?.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("отменяет ожидание Retry-After", async () => {
    const parent = new AbortController();
    fetchMock.mockResolvedValue(new Response(null, { status: 429, headers: { "Retry-After": "5" } }));
    const context = createDeadline(undefined, parent.signal);
    const pending = client.get(path, {}, context).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(100);
    expect(vi.getTimerCount()).toBe(1);

    parent.abort(new Error(apiKey));
    expectSafeError(await pending, { code: "cancelled" });
    expect(vi.getTimerCount()).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
