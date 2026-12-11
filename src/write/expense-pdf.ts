import { t, currentLanguage, pageJson } from "../i18n/index.js";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, relative, sep } from "node:path";
import { openLoopbackPage } from "./loopback-page.js";

export const maxPdfBytes = 5 * 1024 * 1024;
const signature = Buffer.from("%PDF-");
const typeError = () => t("expensePdf.choosePdfFile");
const sizeError = () => t("expensePdf.pdfMustBe5Mb");
const signatureError = () => t("expensePdf.fileWasNotRecognizedAs");
const pathError = () => t("expensePdf.pdfMustBeYourHome");

export class ExpensePdfError extends Error {}

export function pdfInfo(name: string, bytes: Buffer) {
  if (!/\.pdf$/i.test(name) || /[/\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) throw new ExpensePdfError(typeError());
  if (bytes.length > maxPdfBytes) throw new ExpensePdfError(sizeError());
  if (!bytes.subarray(0, signature.length).equals(signature)) throw new ExpensePdfError(signatureError());
  return { name, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}
export type PdfInfo = ReturnType<typeof pdfInfo>;
export type ExpensePdf = { info: PdfInfo; bytes: Buffer };

function isWithin(directory: string, path: string): boolean {
  const within = relative(directory, path);
  return within !== "" && within !== ".." && !within.startsWith(".." + sep) && !isAbsolute(within);
}

function hasHiddenSegment(path: string): boolean {
  return path.split(sep === "\\" ? /[\\/]/u : "/").some((segment) => segment.startsWith("."));
}

export async function readExpensePdf(path: string): Promise<ExpensePdf> {
  if ((sep === "\\" && /^[\\/]{2}/u.test(path)) || !isAbsolute(path) || hasHiddenSegment(path)) {
    throw new ExpensePdfError(pathError());
  }
  try {
    const [resolved, ...roots] = await Promise.all([
      realpath(path), ...[homedir(), tmpdir()].map((root) => realpath(root).catch(() => undefined)),
    ]);
    if (hasHiddenSegment(resolved) || !roots.some((root) => root !== undefined && isWithin(root, resolved))) {
      throw new ExpensePdfError(pathError());
    }
    const file = await open(resolved, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = await file.stat();
      if (!stat.isFile()) throw new ExpensePdfError(t("expensePdf.chooseRegularPdfFile"));
      if (stat.size > maxPdfBytes) throw new ExpensePdfError(sizeError());
      const chunks: Buffer[] = [];
      for await (const chunk of file.createReadStream({ start: 0, end: maxPdfBytes, autoClose: false }) as AsyncIterable<Buffer>) {
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      return { bytes, info: pdfInfo(basename(path), bytes) };
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof ExpensePdfError) throw error;
    throw new ExpensePdfError(t("expensePdf.couldNotOpenPdfCheck"));
  }
}

function uploadPage(nonce: string): string {
  return `<!doctype html>
<html lang="${currentLanguage()}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${t("expensePdf.uploadTitle")}</title>
<style nonce="${nonce}">
  :root { color-scheme: light; font-family: system-ui, sans-serif; color: #172433; background: #f2f5f8; }
  body { margin: 0; padding: 2rem 1rem; }
  main { box-sizing: border-box; max-width: 32rem; margin: 2rem auto; padding: clamp(1.25rem, 5vw, 2rem); background: white; border: 1px solid #d5dfe8; border-radius: 1rem; }
  h1 { font-size: 1.5rem; line-height: 1.2; margin: 0 0 .75rem; }
  p { line-height: 1.5; margin: 0 0 1rem; }
  button { padding: .65rem .9rem; font: inherit; font-weight: 650; color: #fff; background: #174b81; border: 0; border-radius: .5rem; cursor: pointer; }
  button:focus-visible { outline: 3px solid #174b81; outline-offset: 3px; }
  button:disabled { opacity: .7; cursor: default; }
  #status { margin: 1rem 0 0; overflow-wrap: anywhere; }
  #status[data-error] { color: #a32224; }
</style></head>
<body><main>
<h1>${t("expensePdf.uploadTitle")}</h1>
<p id="limit">${t("expensePdf.uploadHelp")}</p>
<button id="choose" type="button" aria-describedby="limit">${t("expensePdf.choosePdf")}</button>
<input id="pdf" type="file" accept=".pdf,application/pdf" hidden>
<p id="status" role="status" aria-live="polite"></p>
<script nonce="${nonce}">
  const input = document.getElementById("pdf");
  const choose = document.getElementById("choose");
  const status = document.getElementById("status");
  choose.addEventListener("click", () => input.click());
  input.addEventListener("change", async () => {
    const file = input.files[0];
    if (!file) return;
    status.removeAttribute("data-error");
    choose.disabled = true;
    status.textContent = ${pageJson(t("expensePdf.uploading"))};
    try {
      if (!/\\.pdf$/i.test(file.name) || (file.type && file.type !== "application/pdf")) {
        throw new Error(${pageJson(typeError())});
      }
      if (file.size > ${maxPdfBytes}) throw new Error(${pageJson(sizeError())});
      let response;
      try {
        response = await fetch(location.pathname, {
          method: "POST",
          headers: { "Content-Type": "application/pdf", "X-File-Name": encodeURIComponent(file.name) },
          body: file,
        });
      } catch {
        throw new Error(${pageJson(t("common.linkExpired"))});
      }
      const message = await response.text();
      if (!response.ok) throw new Error(message);
      status.textContent = message;
    } catch (error) {
      status.dataset.error = "";
      status.textContent = error.message;
      input.value = "";
      choose.disabled = false;
      choose.focus();
    }
  });
</script></main></body></html>`;
}

async function readUpload(request: IncomingMessage): Promise<Buffer | undefined> {
  if (Number(request.headers["content-length"]) > maxPdfBytes) return;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxPdfBytes) return;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export function openPdfPage(expiresAt: number, save: (pdf: ExpensePdf) => void) {
  return openLoopbackPage(expiresAt, uploadPage, async (request) => {
    const name = request.headers["x-file-name"];
    if (request.headers["content-type"] !== "application/pdf" || typeof name !== "string") {
      return { status: 415, message: typeError() };
    }
    const bytes = await readUpload(request);
    if (!bytes) {
      request.resume();
      return { status: 413, message: sizeError() };
    }
    if (Date.now() >= expiresAt) return { status: 400, message: t("expensePdf.linkExpiredReturnChat") };
    try {
      const decoded = decodeURIComponent(name);
      save({ bytes, info: pdfInfo(decoded, bytes) });
      return { status: 200, message: t("expensePdf.pdfUploadedReturnChatAnd") };
    } catch (error) {
      return { status: 400, message: error instanceof ExpensePdfError ? error.message : typeError() };
    }
  });
}
