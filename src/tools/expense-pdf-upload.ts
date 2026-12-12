import { randomUUID } from "node:crypto";
import { TukontaError } from "../tukonta/client.js";
import { openPdfPage, type ExpensePdf } from "../write/expense-pdf.js";
import type { WriteCall } from "../write/operation.js";
import { tokenLifetime } from "./write-confirmation.js";

type Upload<Details> = {
  details: Details;
  profile: string;
  env: WriteCall["profile"]["env"];
  companyId: string;
  expiresAt: number;
  close?: () => void;
  timer?: NodeJS.Timeout;
  pdf?: ExpensePdf;
};

export function checkUploadFile({ client, profile }: WriteCall, { info, bytes }: ExpensePdf): void {
  client.checkWriteData(info.name);
  if (bytes.includes(profile.apiKey)) throw new TukontaError("invalid_request");
}

export function expensePdfUploads<Details>() {
  const uploads = new Map<string, Upload<Details>>();

  function close(id: string): void {
    const upload = uploads.get(id);
    if (!upload) return;
    uploads.delete(id);
    clearTimeout(upload.timer);
    upload.close?.();
  }

  function get(id: string, { profile, company }: WriteCall) {
    const upload = uploads.get(id);
    if (upload && Date.now() < upload.expiresAt && upload.profile === profile.name &&
      upload.env === profile.env && upload.companyId === String(company.id)) return upload;
  }

  async function open(call: WriteCall, details: Details) {
    const { profile, company } = call;
    const uploadFor = randomUUID();
    const expiresAt = Date.now() + tokenLifetime;
    const upload: Upload<Details> = { details, profile: profile.name, env: profile.env, companyId: String(company.id), expiresAt };
    const page = await openPdfPage(expiresAt, (pdf) => {
      checkUploadFile(call, pdf);
      upload.pdf = pdf;
    });
    upload.close = page.close;
    uploads.set(uploadFor, upload);
    upload.timer = setTimeout(() => close(uploadFor), Math.max(0, expiresAt - Date.now())).unref();
    return { uploadFor, uploadUrl: page.url, expiresAt: new Date(expiresAt).toISOString() };
  }

  function invalidate(match: (details: Details, id: string) => boolean): void {
    for (const [id, upload] of uploads) {
      if (match(upload.details, id)) close(id);
    }
  }

  return { close, get, open, invalidate };
}
