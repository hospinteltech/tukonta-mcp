import { appendFileSync } from "node:fs";

const now = Date.now;
const offset = Number(process.env.E2E_CLOCK_OFFSET_MS ?? 0);
if (offset) Date.now = () => now() + offset;

const fault = JSON.parse(process.env.E2E_FAULT ?? "null");
const log = process.env.E2E_REQUEST_LOG;
const fetch = globalThis.fetch;
let triggered = false;
const priorReads = new Map();

globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  const path = url.pathname;
  if (url.origin !== "https://api-sandbox.tukonta.com" || !path.startsWith("/v1/")) {
    throw new Error("E2E: запрос за пределами Tukonta Sandbox.");
  }
  const versionlessPath = path.slice("/v1".length);
  const targetRead = fault?.mode === "after" && method === "GET" && versionlessPath === fault.path;
  // Until restart the server sees the exact GET it had before the lost reply.
  // Independent assertions and the restarted server read Tukonta normally.
  if (targetRead && triggered) {
    const prior = priorReads.get(url.href);
    if (!prior) throw new Error("E2E: отсутствует ответ GET до записи.");
    return prior.clone();
  }
  const inject = fault && !triggered && method === fault.method &&
    (fault.mode === "after" ? versionlessPath === fault.path : versionlessPath.startsWith(fault.path));
  if (inject && fault.mode === "before") {
    triggered = true;
    throw new TypeError("fetch failed");
  }

  let category = method === "GET" || method === "HEAD" ? "request" : "write";
  if (method === "PUT" && /^\/v1\/invoices\/[^/]+$/.test(path) && /"issued"\s*:\s*true/.test(init?.body)) {
    category = "issue";
  } else if (method === "POST") {
    if (/^\/v1\/invoices\/[^/]+\/email$/.test(path)) category = "email";
    else if (["/v1/invoices/", "/v1/expenses/", "/v1/incomes/"].includes(path)) category = path.split("/")[2];
  }
  appendFileSync(log, category + "\n");
  const response = await fetch(input, init);
  const remaining = response.headers.get("ratelimit-remaining");
  const reset = response.headers.get("ratelimit-reset");
  if (/^\d+$/.test(remaining ?? "") && /^\d{1,3}$/.test(reset ?? "")) {
    appendFileSync(log, `quota=${remaining}:${now() + Number(reset) * 1000}\n`);
  }
  const expense = /^\/v1\/expenses\/([^/]+)\/attachment$/.exec(path);
  if (method === "POST" && response.ok && expense) {
    const attachment = await response.clone().json().catch(() => undefined);
    if (attachment?.id != null) appendFileSync(log, `attachment=${decodeURIComponent(expense[1])}:${attachment.id}\n`);
  }
  if (targetRead && response.ok) {
    void priorReads.get(url.href)?.body?.cancel().catch(() => undefined);
    priorReads.set(url.href, response.clone());
  }
  if (inject && response.ok) {
    triggered = true;
    void response.body?.cancel().catch(() => undefined);
    throw new TypeError("fetch failed");
  }
  return response;
};
