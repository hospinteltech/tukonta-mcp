import { translate } from "../../src/i18n/index.js";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { expect } from "vitest";
import { ConfigError, getProfileSettings, resolveProfile } from "../../src/config/index.js";
import { sandboxApi } from "./sandbox-api.js";

const serverPath = fileURLToPath(new URL("../../dist/server.js", import.meta.url));
const preload = new URL("./preload.mjs", import.meta.url);
const profileName = "E2E Компания, S.L.";
const networkVariables = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY",
  "http_proxy", "https_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA"];

type Fault = { method: "POST" | "PUT"; path: string; mode: "before" | "after" };
type ServerOptions = { elicitation?: "accept" | "decline"; fault?: Fault; clockOffsetMs?: number };
type Company = {
  id: string | number;
  series: { name: string; default?: boolean }[];
  activities: { epigraph: string; registration_date: string; deregistration_date?: string | null; default?: boolean }[];
};

async function credentials() {
  let key = process.env.TUKONTA_E2E_SANDBOX;
  let expectedCompanyId: string | number | undefined;
  if (process.env.GITHUB_ACTIONS !== "true" && !key) {
    let settings: ReturnType<typeof getProfileSettings> | undefined;
    try {
      settings = getProfileSettings("sandbox");
    } catch (error) {
      if (!(error instanceof ConfigError) || !["missing_config", "no_companies", "unknown_profile"].includes(error.code)) throw error;
    }
    if (settings?.env === "sandbox") {
      try {
        const profile = await resolveProfile("sandbox", { allowUnbound: true });
        key = profile.apiKey;
        expectedCompanyId = profile.expectedCompanyId;
      } catch (error) {
        if (!(error instanceof ConfigError) || error.code !== "missing_key") throw error;
      }
    }
  }
  if (!key) throw new Error("Задайте TUKONTA_E2E_SANDBOX или настройте ключ локального профиля sandbox.");
  if (!/^tuk_test_.+$/.test(key)) throw new Error("Для E2E нужен тестовый ключ с префиксом tuk_test_.");
  return { key, expectedCompanyId };
}

export async function createRun() {
  const started = performance.now();
  const { key, expectedCompanyId } = await credentials();
  await access(serverPath).catch(() => { throw new Error("Сначала выполните npm run build."); });
  const tempRoot = tmpdir();
  const dir = await mkdtemp(join(tempRoot, "tukonta-e2e-"));
  const home = join(dir, "home");
  const downloads = join(dir, "downloads");
  const config = join(dir, "config.json");
  const requestLog = join(dir, "requests");
  const journal = join(home, ".local", "state", "tukonta-mcp");
  const api = sandboxApi(key, requestLog);
  let company: Company;
  try {
    await writeFile(requestLog, "", { mode: 0o600 });
    company = await api.get<Company>("/company/");
    if (company.id == null || (expectedCompanyId !== undefined && String(company.id) !== String(expectedCompanyId))) {
      throw new Error("Ответ Sandbox не совпал с привязкой профиля sandbox.");
    }
    await mkdir(home);
    await mkdir(downloads);
    await writeFile(config, JSON.stringify({
      default: profileName,
      companies: { [profileName]: { env: "sandbox", keyEnv: "E2E_API_KEY", expectedCompanyId: company.id, allowWrite: true } },
    }), { mode: 0o600 });
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }

  async function startServer({ elicitation, fault, clockOffsetMs }: ServerOptions = {}) {
    const env: Record<string, string> = {};
    for (const name of networkVariables) {
      if (process.env[name] !== undefined) env[name] = process.env[name];
    }
    const transport = new StdioClientTransport({
      command: process.execPath, args: [serverPath], cwd: dir, stderr: "ignore",
      env: {
        ...env, HOME: home, USERPROFILE: home, TMPDIR: tempRoot, TEMP: tempRoot,
        TUKONTA_MCP_CONFIG: config, TUKONTA_MCP_LANG: "en", TUKONTA_MCP_DOWNLOADS: downloads, E2E_API_KEY: key,
        NODE_OPTIONS: `--import=${preload.href}`, E2E_REQUEST_LOG: requestLog,
        ...(fault && { E2E_FAULT: JSON.stringify(fault) }),
        ...(clockOffsetMs && { E2E_CLOCK_OFFSET_MS: String(clockOffsetMs) }),
      },
    });
    const client = new Client({ name: "tukonta-sandbox-e2e", version: "1.0.0" },
      { capabilities: elicitation ? { elicitation: { form: {} } } : {}, versionNegotiation: { mode: "auto" } });
    if (elicitation) {
      client.setRequestHandler("elicitation/create", async ({ params }) => {
        if (params.mode === "url") throw new Error("Ожидалась форма подтверждения.");
        const field = params.requestedSchema.properties.decision;
        const decision = field && "enum" in field ? field.enum[0] : undefined;
        if (typeof decision !== "string" || !decision || decision === translate("en", "common.cancel")) {
          throw new Error("В форме отсутствует действие для подтверждения.");
        }
        return elicitation === "decline" ? { action: "decline" } : { action: "accept", content: { decision } };
      });
    }
    try {
      await client.connect(transport, { timeout: 10_000 });
      expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
      return client;
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
    const response = await client.callTool({ name, arguments: { ...args, profile: profileName } }, { timeout: 50_000 });
    const data = (response.structuredContent as Record<string, unknown> | undefined) ?? {};
    const content = response.content[0];
    const raw = content?.type === "text" ? content.text : "";
    const safeText = typeof data.sentTo === "string" && data.sentTo ? raw.replaceAll(data.sentTo, "[адрес скрыт]") : raw;
    const text = safeText.split("\n").slice(1).join("\n").replaceAll(key, "[ключ скрыт]")
      .replace(/\btuk_(?:test_)?[\w-]+/gi, "[ключ скрыт]");
    const context = data.context as { env?: string; profile?: string } | undefined;
    expect(context?.env === "sandbox" && context.profile === profileName, `${name}: ${text}`).toBe(true);
    expect(data.summary === raw, `${name}: summary отличается от текста ответа`).toBe(true);
    return { data, text, isError: response.isError === true, name };
  }

  async function waitForQuota() {
    // Leave room for a multi-step scenario or cleanup before entering the next API window.
    const last = (await readFile(requestLog, "utf8")).trim().split("\n").reverse().find((line) => line.startsWith("quota="));
    if (!last) return;
    const [remaining, resetAt] = last.slice("quota=".length).split(":").map(Number);
    const delay = Math.min(300_000, resetAt - Date.now() + 1000);
    if (remaining < 60 && delay > 0) {
      console.info(`Sandbox: до сброса квоты ${Math.ceil(delay / 1000)} с, доступно ${remaining} запросов.`);
      await setTimeout(delay);
    }
  }

  async function requestCounts() {
    const lines = (await readFile(requestLog, "utf8")).trim().split("\n").filter((line) => line && !line.includes("="));
    return { requests: lines.length, writes: lines.filter((line) => line !== "request").length,
      issues: lines.filter((line) => line === "issue").length,
      emails: lines.filter((line) => line === "email").length,
      invoices: lines.filter((line) => line === "invoices").length,
      expenses: lines.filter((line) => line === "expenses").length,
      incomes: lines.filter((line) => line === "incomes").length };
  }

  return { dir, home, journal, downloads, api, company, startServer, call, requestCounts, waitForQuota,
    async attachmentAccepted(expenseId: string, attachmentId: string) {
      return (await readFile(requestLog, "utf8")).split("\n").includes(`attachment=${expenseId}:${attachmentId}`);
    },
    async close() {
      try {
        const counts = await requestCounts();
        console.info(`Sandbox. ${Math.round(performance.now() - started)} мс. ` +
          `Запросы к API: ${counts.requests}, создания счетов: ${counts.invoices}, расходов: ${counts.expenses}, ` +
          `доходов: ${counts.incomes}, выпуски: ${counts.issues}, отправки писем: ${counts.emails}.`);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

export type Run = Awaited<ReturnType<typeof createRun>>;
export type Reply = Awaited<ReturnType<Run["call"]>>;

export function expectStatus(reply: Reply, status: string, isError = false) {
  expect(reply.data.status, `${reply.name}: ${reply.text}`).toBe(status);
  expect(reply.isError, reply.name).toBe(isError);
  return reply.data;
}

export async function confirm(run: Run, client: Client, preview: Reply) {
  const { operationId, token } = expectStatus(preview, "preview");
  expect(typeof operationId === "string" && typeof token === "string", preview.name).toBe(true);
  return run.call(client, "confirm_operation", { operationId, token });
}
