import { t, formatNumber } from "../i18n/index.js";
import { isOssSeries } from "./invoice-series.js";
import { z } from "zod";
import type { Profile } from "../config/index.js";

const requestTimeout = 15_000;
const retryPause = 250;
const maxRetries = 2;
const pageSize = 100;
const maxTimerDelay = 2 ** 31 - 1;

export const resourceIdSchema = z.string().min(1).refine((id) =>
  id.trim().length > 0 && id !== "." && id !== ".." && !/[/?#\\]/.test(id),
{ error: () => t("client.provideIdAsSinglePath") });

type IncomeLine = {
  id?: string; concept: string; amount: number; vat_rate: number; income_type: string;
  retention_rate?: number; surcharge_rate?: number;
};
type IncomePayment = { id?: string; date: string; amount: number; charged: boolean; company_payment_method?: string | null };
export type IncomeBody = {
  customer: string; document_number: string; date: string; invoice_lines: IncomeLine[];
  note?: string; epigraph?: string; transactions?: IncomePayment[];
};

export type RequestContext = Readonly<{ signal: AbortSignal; deadline: number }>;
type Query = Readonly<Record<string, string | number | boolean | undefined>>;

export function createDeadline(ms = 45_000, parentSignal = new AbortController().signal): RequestContext {
  return { deadline: Date.now() + ms, signal: parentSignal };
}

const messages = {
  get bad_request() { return t("client.tukontaRejectedQueryParameters"); },
  get unauthorized() { return t("client.tukontaRejectedApiKeyCheck"); },
  get forbidden() { return t("client.tukontaDeniedAccessResource"); },
  get not_found() { return t("client.resourceNotFoundThisTukonta"); },
  get conflict() { return t("client.tukontaReportedConflictResource"); },
  get quota_exhausted() { return t("client.monthlyQuotaExhausted"); },
  get rate_limited() { return t("client.tukontaTemporarilyLimitedRequestRate"); },
  get unavailable() { return t("client.tukontaTemporarilyUnavailable"); },
  get http_error() { return t("client.tukontaReturnedHttpError"); },
  get invalid_request() { return t("client.invalidTukontaRequestPathOr"); },
  get invalid_response() { return t("client.tukontaReturnedInvalidData"); },
  get invalid_mime() { return t("client.tukontaReturnedUnexpectedMimeType"); },
  get too_large() { return t("client.tukontaResponseExceedsSizeLimit"); },
  get timeout() { return t("client.tukontaRequestExceeded15Second"); },
  get deadline() { return t("client.tukontaCallDeadlineExpired"); },
  get cancelled() { return t("client.tukontaRequestCanceled"); },
} as const;

type NetworkCode = "dns" | "connect_timeout" | "connect_refused" | "tls" | "network";
type ErrorCode = keyof typeof messages | NetworkCode | "redirect";

type UpstreamError = { upstreamMessage?: string; upstreamDetails?: Readonly<Record<string, string>> };

export class TukontaError extends Error {
  readonly status?: number;
  readonly retryAfterSec?: number;
  readonly reasonCode?: string;
  readonly location?: string;
  readonly maintenance?: true;
  readonly upstreamMessage?: string;
  readonly upstreamDetails?: Readonly<Record<string, string>>;

  constructor(
    readonly code: ErrorCode,
    details: UpstreamError & { status?: number; retryAfterSec?: number; reasonCode?: string; location?: string; maintenance?: true } = {},
    message = code in messages ? messages[code as keyof typeof messages] : t("client.tukontaRequestFailed"),
  ) {
    super(message);
    this.name = "TukontaError";
    Object.assign(this, details);
  }
}

export function timeRemaining({ signal, deadline }: RequestContext): number {
  if (signal.aborted) throw new TukontaError("cancelled");
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new TukontaError("deadline");
  return remaining;
}

async function readBytes(response: Response, mime: string, maxBytes: number): Promise<Buffer> {
  const contentType = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  const length = Number(response.headers.get("content-length"));
  const { body } = response;
  if (!body || response.status !== 200 || contentType !== mime || length > maxBytes) {
    void body?.cancel().catch(() => {});
    const code = response.status !== 200 ? "invalid_response" : contentType !== mime ? "invalid_mime"
      : length > maxBytes ? "too_large" : "invalid_response";
    throw new TukontaError(code, { status: response.status });
  }

  return readLimitedBody(body, maxBytes, response.status);
}

async function readLimitedBody(body: ReadableStream<Uint8Array>, maxBytes: number, status: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > maxBytes) throw new TukontaError("too_large", { status });
      chunks.push(value);
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function waitForRetry(ms: number, context: RequestContext): Promise<void> {
  const { signal } = context;
  timeRemaining(context);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    function cancel() {
      clearTimeout(timer);
      reject(new TukontaError("cancelled"));
    }
    signal.addEventListener("abort", cancel, { once: true });
  });
}

function networkCode(reason: string): NetworkCode {
  if (/^(ENOTFOUND|EAI_AGAIN)$/.test(reason)) return "dns";
  if (/^(UND_ERR_CONNECT_TIMEOUT|ETIMEDOUT)$/.test(reason)) return "connect_timeout";
  if (/^(ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH)$/.test(reason)) return "connect_refused";
  if (/^(CERT_|UNABLE_TO_|ERR_TLS_)|^(DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN)$/.test(reason)) {
    return "tls";
  }
  return "network";
}

function findReasonCode(error: unknown, apiKey: string): string | undefined {
  const pending = [error];
  const seen = new Set<object>();
  let fallback: string | undefined;
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    const { code, cause, errors } = current as { code?: unknown; cause?: unknown; errors?: unknown };
    if (typeof code === "string" && /^[A-Z0-9_]+$/.test(code) && !code.includes(apiKey)) {
      if (networkCode(code) !== "network") return code;
      fallback ??= code;
    }
    if (Array.isArray(errors)) {
      for (let index = errors.length - 1; index >= 0; index--) pending.push(errors[index]);
    }
    pending.push(cause);
  }
  return fallback;
}

function networkError(error: unknown, host: string, apiKey: string, elapsed: number): TukontaError {
  const reasonCode = findReasonCode(error, apiKey);
  const code = networkCode(reasonCode ?? "");
  const reason = reasonCode ? ` (${reasonCode})` : "";
  const seconds = Math.max(1, Math.ceil(elapsed / 1000));
  const diagnostics = {
    dns: t("client.couldNotResolve", { host, reason }),
    connect_timeout: t("client.couldNotConnectSYour", { host, seconds: formatNumber(seconds), reason }),
    connect_refused: t("client.connectionWasRefusedOrReset", { host, reason }),
    tls: t("client.tlsCertificateErrorProxyOr", { host, reason }),
    network: t("client.networkErrorWhileConnecting", { host, reason }),
  };
  return new TukontaError(code, { reasonCode }, diagnostics[code]);
}

const statusCodes: Readonly<Partial<Record<number, ErrorCode>>> = {
  400: "bad_request",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  429: "rate_limited",
  503: "unavailable",
};

function parseRetryAfter(header: string | null, now: number): number | undefined {
  if (!header) return undefined;
  if (/^\d+$/.test(header)) {
    const seconds = Number(header);
    return Number.isSafeInteger(seconds) ? seconds * 1000 : undefined;
  }
  const timestamp = /^[A-Za-z]/.test(header) ? Date.parse(header) : NaN;
  return Number.isNaN(timestamp) ? undefined : Math.max(0, timestamp - now);
}

function retryDelay({ code, status, retryAfterSec }: TukontaError): number | undefined {
  if (code === "rate_limited" || code === "unavailable") {
    return retryAfterSec === undefined ? undefined : Math.round(retryAfterSec * 1000);
  }
  if (code === "connect_timeout" || code === "connect_refused" || code === "network" ||
    (code === "http_error" && status !== undefined && status >= 500 && status <= 599)) {
    return retryPause;
  }
}

export const pageSchema = z.object({
  data: z.array(z.unknown()),
  pagination: z.object({
    total: z.int().nonnegative(),
    offset: z.int().nonnegative(),
    limit: z.int().min(1).max(pageSize),
    count: z.int().nonnegative(),
    hasMore: z.boolean(),
  }),
}).refine(({ data, pagination }) =>
  data.length === pagination.count && data.length <= pagination.limit &&
  (data.length > 0 || !pagination.hasMore),
);

type ListOptions = RequestContext & { maxItems?: number; offset?: number; pageLimit?: number; singlePage?: boolean; total?: number };
type StopReason = "end" | "max_items" | "deadline" | "rate_limited" | "error" | "list_changed" | "duplicate_ids" | "count_mismatch";

export function listCompletion(
  rows: readonly unknown[], offset: number, total: number | null, stopReason: StopReason, unparsed = 0,
) {
  const ids = rows.map((row) => typeof row === "string" || typeof row === "number"
    ? row : (row as { id?: string | number } | null)?.id);
  if ((stopReason === "end" || stopReason === "max_items") &&
    (ids.some((id) => id === undefined || id === null) || new Set(ids.map(String)).size !== ids.length)) {
    stopReason = "duplicate_ids";
  } else if (stopReason === "end" && offset + rows.length + unparsed !== total) {
    stopReason = "count_mismatch";
  }
  return { complete: stopReason === "end" && offset === 0 && unparsed === 0, stopReason };
}
type ListResult<Item = unknown> = {
  items: Item[];
  unparsed: { id?: string; reason: "unsafe_record" | "invalid_record"; offset: number }[];
  complete: boolean;
  returned: number;
  total: number | null;
  nextOffset: number | null;
  stopReason: StopReason;
  query: { profile: string; path: string; params: Query };
  error?: TukontaError;
  retryAfterSec?: number;
};

export class TukontaClient {
  readonly #profile: Profile;
  readonly #rateLimits = new Map<string, string>();

  constructor(profile: Profile) {
    this.#profile = profile;
  }

  get rateLimits(): Readonly<Record<string, string>> {
    return Object.freeze(Object.fromEntries(this.#rateLimits));
  }

  #containsKey(value: string): boolean {
    const { apiKey } = this.#profile;
    return value.includes(apiKey) || value.replace(/%([a-f\d]{2})/gi, (_, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)),
    ).includes(apiKey);
  }

  #containsKeyInData(data: unknown): boolean {
    const pending = [data];
    while (pending.length > 0) {
      const value = pending.pop();
      if (typeof value === "string" || typeof value === "number") {
        if (this.#containsKey(String(value))) return true;
      } else if (value && typeof value === "object") {
        for (const [name, field] of Object.entries(value)) {
          if (this.#containsKey(name)) return true;
          pending.push(field);
        }
      }
    }
    return false;
  }

  checkWriteData(data: unknown): void {
    if (this.#containsKeyInData(data)) throw new TukontaError("invalid_request");
  }

  #url(path: string, query: Query): URL {
    const base = new URL(this.#profile.baseUrl);
    const url = new URL(base.href + path);
    if (!path.startsWith("/") || /[?#]/.test(path) || url.origin !== base.origin ||
      !url.pathname.startsWith(base.pathname + "/") || this.#containsKey(path) || this.#containsKeyInData(query)) {
      throw new TukontaError("invalid_request");
    }
    for (const [name, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    return url;
  }

  #redirectError(response: Response, url: URL): TukontaError {
    const header = response.headers.get("location");
    let location: string | undefined;
    if (header) {
      try {
        const target = new URL(header, url);
        if (target.protocol === "https:" || target.protocol === "http:") {
          const address = target.origin + target.pathname;
          if (!this.#containsKey(address)) location = address;
        }
      } catch {
        // Omit a malformed Location header.
      }
    }
    return new TukontaError("redirect", { status: response.status, location },
      t("client.redirectHttp", {
        host: url.host,
        status: response.status,
        value: location ? t("client.message", { location }) : "",
      }));
  }

  #safeErrorText(value: string, limit: number): string | undefined {
    const safe = value.replaceAll(this.#profile.apiKey, "[redacted]")
      .replace(/\btuk_(?:test_)?[\w-]+/gi, "[redacted]")
      .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();
    if (safe && !this.#containsKey(safe)) return safe.slice(0, limit);
  }

  async #upstreamError(response: Response): Promise<UpstreamError | undefined> {
    if (!response.body) return;
    try {
      const body = await readLimitedBody(response.body, 8_192, response.status);
      const text = body.toString("utf8");
      if (response.status === 429 && response.headers.get("content-type")?.startsWith("text/plain")) {
        return { upstreamMessage: this.#safeErrorText(text, 500) };
      }
      const error = z.object({ message: z.unknown().optional(), details: z.unknown().optional() })
        .safeParse(JSON.parse(text));
      if (!error.success) return;
      const { message, details } = error.data;
      const upstreamMessage = typeof message === "string" ? this.#safeErrorText(message, 500) : undefined;
      const fields: [string, string][] = [];
      if (details && typeof details === "object" && !Array.isArray(details)) {
        for (const [field, problem] of Object.entries(details)) {
          if (typeof problem !== "string") continue;
          const label = this.#safeErrorText(field, 128);
          const text = this.#safeErrorText(problem, 300);
          if (label && text) fields.push([label, text]);
          if (fields.length === 10) break;
        }
      }
      return { upstreamMessage, ...(fields.length && { upstreamDetails: Object.fromEntries(fields) }) };
    } catch {
      // A rejection status is authoritative even when the response body is unavailable or malformed.
    }
  }

  async #request<T>(
    url: URL, context: RequestContext, accept: string, read: (response: Response) => Promise<T>,
    body?: string | FormData, method = body === undefined ? "GET" : "POST", acceptConflict = false,
  ): Promise<T> {
    const budget = timeRemaining(context);
    const timerError = budget <= requestTimeout ? "deadline" : "timeout";
    const started = Date.now();
    const timeout = new AbortController();
    const signal = AbortSignal.any([context.signal, timeout.signal]);
    const timer = setTimeout(() => timeout.abort(), Math.ceil(Math.min(budget, requestTimeout)));
    try {
      const response = await fetch(url.href, {
        method,
        headers: { "X-API-KEY": this.#profile.apiKey, Accept: accept,
          ...(typeof body === "string" && { "Content-Type": "application/json" }) },
        ...(body !== undefined && { body }),
        redirect: "manual",
        signal,
      });
      for (const [name, value] of response.headers) {
        if (name.startsWith("ratelimit-") && !this.#containsKey(name) && !this.#containsKey(value)) {
          this.#rateLimits.set(name, value);
        }
      }
      if (!response.ok && !(acceptConflict && response.status === 409)) {
        const retryAfter = response.headers.get("retry-after");
        const readError = response.status === 429 || (method !== "GET" && ([400, 401, 409].includes(response.status) ||
          (response.status === 503 && retryAfter !== null)));
        const upstream = readError ? await this.#upstreamError(response) : undefined;
        if (!readError) void response.body?.cancel().catch(() => {});
        if (response.status >= 300 && response.status < 400) throw this.#redirectError(response, url);

        const quota = response.status === 429 && /\b(?:mensual(?:es)?|monthly|(?:este|por) mes|per month)\b/iu
          .test([upstream?.upstreamMessage, ...Object.values(upstream?.upstreamDetails ?? {})].join(" "));
        const code = quota ? "quota_exhausted" : statusCodes[response.status] ?? "http_error";
        const delay = code === "rate_limited" || code === "unavailable"
          ? parseRetryAfter(retryAfter, Date.now())
          : undefined;
        const retryAfterSec = delay === undefined ? undefined : delay / 1000;
        const maintenance = response.status === 503 && retryAfterSec !== undefined &&
          /mantenimiento/iu.test(upstream?.upstreamMessage ?? "");
        throw new TukontaError(code, { status: response.status, retryAfterSec, ...upstream,
          ...(maintenance && { maintenance: true }),
        });
      }

      const result = await read(response);
      timeRemaining(context);
      if (timeout.signal.aborted) throw new TukontaError(timerError);
      return result;
    } catch (error) {
      if (method !== "GET" && error instanceof TukontaError && (error.maintenance || (error.status !== undefined && [400, 401, 409, 429].includes(error.status)))) throw error;
      timeRemaining(context);
      if (timeout.signal.aborted) throw new TukontaError(timerError);
      if (error instanceof TukontaError) throw error;
      if (error instanceof SyntaxError) throw new TukontaError("invalid_response");
      throw networkError(error, url.host, this.#profile.apiKey, Date.now() - started);
    } finally {
      clearTimeout(timer);
    }
  }

  async get(path: string, query: Query, context: RequestContext): Promise<unknown>;
  async get<T>(path: string, query: Query, context: RequestContext, schema: z.ZodType<T>): Promise<T>;
  async get(path: string, query: Query, context: RequestContext, schema: z.ZodType = z.unknown()): Promise<unknown> {
    return this.#get(path, query, context, "application/json", async (response) => {
      const parsed = schema.safeParse(await response.json());
      if (!parsed.success || this.#containsKeyInData(parsed.data)) throw new TukontaError("invalid_response");
      return parsed.data;
    });
  }

  async getBytes(path: string, context: RequestContext, mime: string, maxBytes: number): Promise<Buffer> {
    return this.#get(path, {}, context, mime, async (response) => {
      const bytes = await readBytes(response, mime, maxBytes);
      if (bytes.includes(this.#profile.apiKey)) throw new TukontaError("invalid_response", { status: response.status });
      return bytes;
    });
  }

  async postJson<T>(path: string, data: object, context: RequestContext, schema: z.ZodType<T>): Promise<T> {
    return this.#writeJson("POST", path, data, context, schema);
  }

  async putInvoiceDraft<T>(
    id: string, data: { issued: false; serie?: string; rectificative_invoice?: string }, context: RequestContext, schema: z.ZodType<T>,
  ): Promise<T> {
    if (!resourceIdSchema.safeParse(id).success || data.issued !== false ||
        ("serie" in data && (!resourceIdSchema.safeParse(data.rectificative_invoice).success || !isOssSeries(data.serie)))) {
      throw new TukontaError("invalid_request");
    }
    return this.#writeJson("PUT", `/invoices/${encodeURIComponent(id)}`, data, context, schema);
  }

  async putInvoicePayments(
    id: string, transactions: { id?: string; amount: number; date: string; charged: boolean }[], context: RequestContext,
  ): Promise<unknown> {
    if (!resourceIdSchema.safeParse(id).success) throw new TukontaError("invalid_request");
    return this.#writeJson("PUT", `/invoices/${encodeURIComponent(id)}`, { transactions }, context, z.unknown());
  }

  async undoInvoice(id: string, context: RequestContext): Promise<unknown> {
    if (!this.#profile.allowWrite) throw new TukontaError("forbidden");
    if (!resourceIdSchema.safeParse(id).success) throw new TukontaError("invalid_request");
    return this.#write("PUT", `/invoices/${encodeURIComponent(id)}/undo`, undefined, context, z.unknown());
  }

  async putIssuedInvoice(
    id: string, data: object, context: RequestContext,
  ): Promise<unknown> {
    if (!resourceIdSchema.safeParse(id).success || Object.keys(data).some((key) =>
      !["note", "footer", "description", "epigraph", "invoice_lines", "transactions", "customer"].includes(key))) throw new TukontaError("invalid_request");
    return this.#writeJson("PUT", `/invoices/${encodeURIComponent(id)}`, data, context, z.unknown());
  }

  async issueInvoice(id: string, data: { issued: true; serie: string }, context: RequestContext) {
    if (!resourceIdSchema.safeParse(id).success || data.issued !== true || !data.serie.trim()) {
      throw new TukontaError("invalid_request");
    }
    const body = this.#encodeWriteJson(data, context);
    const url = this.#url(`/invoices/${encodeURIComponent(id)}`, {});
    return this.#request(url, context, "application/json", async (response) => {
      const payload: unknown = await response.json().catch(() => undefined);
      return { status: response.status, payload: this.#containsKeyInData(payload) ? undefined : payload };
    }, body, "PUT", true);
  }

  async putExpense(
    id: string, data: { issued: boolean; attachments?: never } | { note: string; attachments?: never } |
      { transactions: { id?: string; amount: number; date: string; paid: boolean }[]; attachments?: never }, context: RequestContext,
  ): Promise<unknown> {
    if (!resourceIdSchema.safeParse(id).success || "attachments" in data) throw new TukontaError("invalid_request");
    return this.#writeJson("PUT", `/expenses/${encodeURIComponent(id)}`, data, context, z.unknown());
  }

  async postIncome(data: IncomeBody, context: RequestContext): Promise<unknown> {
    return this.#writeJson("POST", "/incomes/", data, context, z.unknown());
  }

  async putIncome(id: string, data: IncomeBody, context: RequestContext): Promise<unknown> {
    if (!resourceIdSchema.safeParse(id).success) throw new TukontaError("invalid_request");
    return this.#writeJson("PUT", `/incomes/${encodeURIComponent(id)}`, data, context, z.unknown());
  }

  async putParty(kind: "customer" | "provider", id: string, data: object, context: RequestContext): Promise<unknown> {
    return this.#writeJson("PUT", this.#partyPath(kind, id), data, context, z.unknown());
  }

  async deleteParty(kind: "customer" | "provider", id: string, context: RequestContext): Promise<void> {
    if (!this.#profile.allowWrite) throw new TukontaError("forbidden");
    await this.#write("DELETE", this.#partyPath(kind, id), undefined, context, z.object({ message: z.string() }));
  }

  #partyPath(kind: "customer" | "provider", id: string): string {
    if (!resourceIdSchema.safeParse(id).success || (kind !== "customer" && kind !== "provider")) {
      throw new TukontaError("invalid_request");
    }
    return `/${kind === "customer" ? "customers" : "providers"}/${encodeURIComponent(id)}`;
  }

  async deleteDraft(kind: "invoice" | "expense" | "income", id: string, context: RequestContext): Promise<void> {
    if (!resourceIdSchema.safeParse(id).success || (kind !== "invoice" && kind !== "expense" && kind !== "income")) {
      throw new TukontaError("invalid_request");
    }
    if (!this.#profile.allowWrite) throw new TukontaError("forbidden");
    const collection = { invoice: "invoices", expense: "expenses", income: "incomes" }[kind];
    await this.#write("DELETE", `/${collection}/${encodeURIComponent(id)}`, undefined, context,
      z.object({ message: z.string() }));
  }

  async #writeJson<T>(
    method: "POST" | "PUT", path: string, data: object, context: RequestContext, schema: z.ZodType<T>,
  ): Promise<T> {
    return this.#write(method, path, this.#encodeWriteJson(data, context), context, schema);
  }

  #encodeWriteJson(data: object, context: RequestContext): string {
    timeRemaining(context);
    if (!this.#profile.allowWrite) throw new TukontaError("forbidden");
    this.checkWriteData(data);
    const body = JSON.stringify(data);
    if (body === undefined || this.#containsKey(body)) throw new TukontaError("invalid_request");
    return body;
  }

  async postPdf<T>(path: string, name: string, bytes: Buffer, context: RequestContext, schema: z.ZodType<T>): Promise<T> {
    timeRemaining(context);
    if (!this.#profile.allowWrite) throw new TukontaError("forbidden");
    this.checkWriteData(name);
    if (bytes.includes(this.#profile.apiKey)) throw new TukontaError("invalid_request");
    const form = new FormData();
    form.set("file", new Blob([new Uint8Array(bytes)], { type: "application/pdf" }), name);
    return this.#write("POST", path, form, context, schema);
  }

  async #write<T>(
    method: "POST" | "PUT" | "DELETE", path: string, body: string | FormData | undefined,
    context: RequestContext, schema: z.ZodType<T>,
  ): Promise<T> {
    return this.#request(this.#url(path, {}), context, "application/json", async (response) => {
      const json: unknown = await response.json();
      const parsed = schema.safeParse(json);
      if (!parsed.success || this.#containsKeyInData(json)) throw new TukontaError("invalid_response");
      return parsed.data;
    }, body, method);
  }

  async #get<T>(
    path: string, query: Query, context: RequestContext, accept: string, read: (response: Response) => Promise<T>,
  ): Promise<T> {
    timeRemaining(context);
    const url = this.#url(path, query);
    for (let retry = 0; ; retry++) {
      try {
        return await this.#request(url, context, accept, read);
      } catch (error) {
        if (!(error instanceof TukontaError)) throw error;
        const delay = retryDelay(error);
        if (retry >= maxRetries || delay === undefined || delay > maxTimerDelay ||
          delay >= timeRemaining(context)) throw error;
        await waitForRetry(delay, context);
      }
    }
  }

  async listAll(path: string, query: Query, options: ListOptions): Promise<ListResult>;
  async listAll<Item>(
    path: string, query: Query, options: ListOptions, itemSchema: z.ZodType<Item>,
  ): Promise<ListResult<Item>>;
  async listAll(path: string, query: Query, options: ListOptions, itemSchema?: z.ZodType): Promise<ListResult> {
    const { maxItems = 1000, offset = 0, pageLimit = pageSize, singlePage = false } = options;
    if (!Number.isSafeInteger(maxItems) || maxItems < 0 || !Number.isSafeInteger(offset) || offset < 0 ||
      !Number.isSafeInteger(pageLimit) || pageLimit < 1 || pageLimit > pageSize ||
      this.#containsKey(this.#profile.name)) {
      throw new TukontaError("invalid_request");
    }
    const params = { ...query };
    delete params.limit;
    delete params.offset;
    this.#url(path, params);

    const listPageSchema = pageSchema.transform(({ data, pagination }) => ({
      pagination,
      entries: data.map((record) => {
        if (!itemSchema) return { item: record };
        const parsed = itemSchema.safeParse(record);
        if (parsed.success && !this.#containsKeyInData(record)) return { item: parsed.data };

        const id = resourceIdSchema.safeParse((record as { id?: unknown } | null)?.id);
        return { rejected: {
          ...(id.success && !this.#containsKey(id.data) && { id: id.data }),
          reason: parsed.success ? "unsafe_record" as const : "invalid_record" as const,
        } };
      }),
    }));
    const limit = singlePage ? Math.min(pageLimit, maxItems) : pageLimit;
    const items: unknown[] = [];
    const unparsed: ListResult["unparsed"] = [];
    let total: number | null = offset > 0 ? options.total ?? null : null;
    let nextOffset: number | null = offset;
    let stopReason: StopReason = "max_items";
    let failure: TukontaError | undefined;

    try {
      timeRemaining(options);
      while (nextOffset !== null && items.length + unparsed.length < maxItems) {
        const { entries, pagination }: z.infer<typeof listPageSchema> =
          await this.get(path, { ...params, limit, offset: nextOffset }, options, listPageSchema);
        const accepted = Math.min(entries.length, maxItems - items.length - unparsed.length);
        if (pagination.offset !== nextOffset || entries.length > limit || !Number.isSafeInteger(nextOffset + accepted)) {
          throw new TukontaError("invalid_response");
        }
        if (total !== null && total !== pagination.total) {
          stopReason = "list_changed";
          total = pagination.total;
          nextOffset = null;
          break;
        }
        total = pagination.total;
        for (const [index, entry] of entries.slice(0, accepted).entries()) {
          if (entry.rejected) unparsed.push({ ...entry.rejected, offset: nextOffset + index });
          else items.push(entry.item);
        }
        if (!pagination.hasMore && accepted === entries.length) {
          stopReason = "end";
          nextOffset = null;
        } else {
          nextOffset += accepted;
        }
        if (singlePage) break;
      }
    } catch (error) {
      if (!(error instanceof TukontaError)) throw error;
      failure = error;
      if (error.code === "deadline") stopReason = "deadline";
      else if (error.code === "rate_limited" || error.retryAfterSec !== undefined) stopReason = "rate_limited";
      else stopReason = "error";
    }

    return {
      items,
      unparsed,
      ...listCompletion(items, offset, total, stopReason, unparsed.length),
      returned: items.length,
      total,
      nextOffset,
      query: { profile: this.#profile.name, path, params },
      ...(failure && { error: failure }),
      ...(failure?.retryAfterSec !== undefined && { retryAfterSec: failure.retryAfterSec }),
    };
  }
}
