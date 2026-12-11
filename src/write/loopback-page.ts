import { t, currentLanguage, withLanguage } from "../i18n/index.js";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

const host = "127.0.0.1";
type Submission = { status: 200 | 400 | 413 | 415; message: string; continue?: boolean; json?: boolean };

export async function openLoopbackPage(
  expiresAt: number,
  page: (nonce: string) => string,
  submit: (request: IncomingMessage) => Promise<Submission>,
) {
  const language = currentLanguage();
  const path = `/${randomBytes(32).toString("base64url")}`;
  const nonce = randomBytes(16).toString("base64");
  let used = false;
  let receiving = false;
  const reply = (response: ServerResponse, status: number, content: string, format: "text" | "html" | "json" = "text") => {
    response.writeHead(status, {
      "Content-Type": `${format === "json" ? "application/json" : `text/${format === "html" ? "html" : "plain"}`}; charset=utf-8`,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
      // On Windows closing with an unread upload can reset the socket before the client sees the 413.
      ...(status !== 413 && { Connection: "close" }),
    });
    response.end(content);
  };
  const server = createServer({ headersTimeout: 10_000, requestTimeout: 15_000 }, (request, response) => withLanguage(language, async () => {
    if (request.headers.host !== new URL(origin).host || request.url !== path) {
      return reply(response, 404, t("loopbackPage.pageNotFound"));
    }
    if (used || Date.now() >= expiresAt) return reply(response, 410, t("common.linkExpired"));
    if (request.method === "GET") return reply(response, 200, page(nonce), "html");
    if (request.method !== "POST") return reply(response, 405, t("companyPage.thisActionUnavailable"));
    if (request.headers.origin !== origin) return reply(response, 403, t("loopbackPage.uploadsAnotherPageAreForbidden"));
    if (receiving) return reply(response, 409, t("loopbackPage.waitUploadFinish"));
    receiving = true;
    try {
      const result = await submit(request);
      if (result.status === 200 && !result.continue) used = true;
      return reply(response, result.status, result.message, result.json ? "json" : "text");
    } catch {
      return reply(response, 400, t("loopbackPage.couldNotReadDataTry"));
    } finally {
      receiving = false;
    }
  }));
  const stop = () => {
    server.close();
    server.closeAllConnections();
  };
  const origin = await new Promise<string>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      server.off("error", reject);
      resolve(`http://${host}:${(server.address() as AddressInfo).port}`);
    });
  });
  server.unref();
  const expiry = setTimeout(stop, Math.max(0, expiresAt - Date.now())).unref();
  return {
    url: origin + path,
    close() {
      clearTimeout(expiry);
      stop();
    },
  };
}
