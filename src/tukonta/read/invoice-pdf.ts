import { t } from "../../i18n/index.js";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Profile } from "../../config/index.js";
import { timeRemaining, TukontaClient, TukontaError, type RequestContext } from "../client.js";
import { getInvoice } from "./invoices.js";

const pdfMime = "application/pdf";
const pdfSignature = Buffer.from("%PDF-");
const maxPdfBytes = 20 * 1024 * 1024;
const pathSegment = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const reservedDirectory = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)/i;

function isSafeSegment(value: string): boolean {
  return pathSegment.test(value) && !value.includes("..") && !value.endsWith(".");
}

function profileDirectoryName(name: string): string {
  const cleaned = name.replace(/[^\p{L}\p{Nd}_.-]/gu, "_").replace(/_+/gu, "_").replace(/^[._]+/u, "");
  // Limit the UTF-16 length and strip trailing punctuation and a split surrogate pair.
  const trailing = /[._\p{Cs}]+$/u;
  const segment = cleaned.slice(0, 64).replace(trailing, "") || "company";
  return reservedDirectory.test(segment) ? `_${segment.slice(0, 63).replace(trailing, "")}` : segment;
}

function downloadsRoot(): string {
  const configured = process.env.TUKONTA_MCP_DOWNLOADS;
  if (!configured) return resolve(homedir(), "Downloads", "tukonta");
  if (configured === "~") return resolve(homedir());
  return resolve(configured.startsWith("~/") ? join(homedir(), configured.slice(2)) : configured);
}

async function savePdf(root: string, segments: readonly string[], id: string, bytes: Buffer, request: RequestContext) {
  timeRemaining(request);
  await mkdir(root, { recursive: true, mode: 0o700 });
  let directory = root;
  for (const segment of segments) {
    directory = join(directory, segment);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(directory)).isDirectory()) throw new Error(t("invoicePdf.invalidPdfFolder"));
  }
  const path = join(directory, `invoice-${id}.pdf`);
  const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (existing && !existing.isFile()) throw new Error(t("invoicePdf.invalidPdfPath"));

  timeRemaining(request);
  const temp = join(directory, `.invoice-${randomUUID()}.tmp`);
  const file = await open(temp, "wx", 0o600);
  try {
    try {
      await file.writeFile(bytes, { signal: request.signal });
    } finally {
      await file.close();
    }
    timeRemaining(request);
    await rename(temp, path);
    return path;
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

export const pdfErrorMessages = {
  get quota_exhausted() { return t("client.monthlyQuotaExhausted"); },
  get deadline() { return t("invoicePdf.pdfDownloadOrSaveDeadline"); },
  get rate_limited() { return t("client.tukontaTemporarilyLimitedRequestRate"); },
  get invalid_mime() { return t("invoicePdf.tukontaReturnedMimeTypeOther"); },
  get too_large() { return t("invoicePdf.pdfExceeds20MibLimit"); },
  get not_pdf() { return t("invoicePdf.tukontaResponseDoesNotContain"); },
  get write_failed() { return t("invoicePdf.couldNotSavePdfLocal"); },
  get network() { return t("invoicePdf.tukontaNetworkRequestFailed"); },
  get invalid_id() { return t("invoicePdf.invalidInvoiceIdUseId"); },
  get access_denied() { return t("invoicePdf.apiKeyCannotAccessThis"); },
  get upstream_error() { return t("invoicePdf.tukontaTemporarilyUnresponsiveTryAgain"); },
  get unexpected_response() { return t("invoicePdf.tukontaReturnedUnexpectedResponseTry"); },
} as const;
type PdfErrorReason = keyof typeof pdfErrorMessages;
type PdfNotSaved =
  | { state: "ticketbai_pending" | "pdf_not_ready" | "not_found" }
  | { state: "unknown_error"; reason: PdfErrorReason; httpStatus?: number; retryAfterSec?: number };
type PdfSaved = { state: "ready"; path: string; mime: typeof pdfMime; sizeBytes: number };

function pdfError(reason: PdfErrorReason, { status: httpStatus, retryAfterSec }: Pick<TukontaError, "status" | "retryAfterSec"> = {}): PdfNotSaved {
  return {
    state: "unknown_error", reason,
    ...(httpStatus !== undefined && { httpStatus }),
    ...(retryAfterSec !== undefined && { retryAfterSec }),
  };
}

function requestFailure(error: unknown, request: RequestContext): PdfNotSaved {
  if (request.signal.aborted) throw new TukontaError("cancelled");
  if (!(error instanceof TukontaError)) return pdfError("unexpected_response");
  const { code, status } = error;
  if (status === 401 || status === 403) return pdfError("access_denied", error);
  if (status !== undefined && status >= 500 && status <= 599) return pdfError("upstream_error", error);
  switch (code) {
    case "timeout":
    case "deadline":
      return pdfError("deadline", error);
    case "quota_exhausted":
    case "rate_limited":
    case "invalid_mime":
    case "too_large":
      return pdfError(code, error);
    case "dns":
    case "connect_timeout":
    case "connect_refused":
    case "tls":
    case "network":
      return pdfError("network", error);
    default:
      return pdfError("unexpected_response", error);
  }
}

async function downloadFailure(
  error: unknown, client: TukontaClient, id: string, request: RequestContext,
): Promise<PdfNotSaved> {
  if (request.signal.aborted) throw new TukontaError("cancelled");
  if (error instanceof TukontaError) {
    if (error.status === 409) return { state: "ticketbai_pending" };
    if (error.status === 404) {
      try {
        const invoice = await getInvoice(client, id, request);
        return invoice.id === id ? { state: "pdf_not_ready" } : pdfError("unexpected_response", error);
      } catch (lookupError) {
        if (lookupError instanceof TukontaError && lookupError.status === 404) {
          return { state: "not_found" };
        }
        return requestFailure(lookupError, request);
      }
    }
  }
  return requestFailure(error, request);
}

export async function getInvoicePdf(profile: Profile, id: string, request: RequestContext): Promise<PdfSaved | PdfNotSaved> {
  const { apiKey } = profile;
  if (!isSafeSegment(id) || id.includes(apiKey)) return pdfError("invalid_id");
  const root = downloadsRoot();
  const directory = profileDirectoryName(profile.name);
  if (profile.name.includes(apiKey) || directory.includes(apiKey) || root.includes(apiKey)) {
    return pdfError("write_failed");
  }
  const pdf = await readInvoicePdf(new TukontaClient(profile), id, request);
  if (pdf.state !== "ready") return pdf;
  const { bytes } = pdf;
  try {
    const path = await savePdf(root, [directory, profile.env], id, bytes, request);
    return { state: "ready", path, mime: pdfMime, sizeBytes: bytes.length };
  } catch (error) {
    if (request.signal.aborted) throw new TukontaError("cancelled");
    return pdfError(error instanceof TukontaError && error.code === "deadline" ? "deadline" : "write_failed");
  }
}

export async function readInvoicePdf(client: TukontaClient, id: string, request: RequestContext):
  Promise<{ state: "ready"; bytes: Buffer } | PdfNotSaved> {
  let bytes: Buffer;
  try {
    bytes = await client.getBytes(`/invoices/${encodeURIComponent(id)}/pdf`, request, pdfMime, maxPdfBytes);
  } catch (error) {
    return downloadFailure(error, client, id, request);
  }
  if (!bytes.subarray(0, pdfSignature.length).equals(pdfSignature)) return pdfError("not_pdf", { status: 200 });
  return { state: "ready", bytes };
}
