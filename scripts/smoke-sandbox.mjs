import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, parseEnv } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema, ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { anonymizeFixture } from "./anonymize-fixture.mjs";

const serverPath = fileURLToPath(new URL("../dist/server.js", import.meta.url));
const requiredTools = ["list_companies", "get_company", "find_party", "get_party",
  "list_documents", "get_document", "get_invoice_pdf"];
const empty = "empty";
const failed = "error";
const ok = "ok";
const rows = [];

class SmokeError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function options() {
  try {
    const { values } = parseArgs({ options: {
      profile: { type: "string", default: "main-sandbox" },
      "env-file": { type: "string" },
      "save-fixtures": { type: "string" },
    } });
    return values;
  } catch {
    throw new SmokeError("usage", "npm run smoke:sandbox -- [--profile <name>] [--env-file <path>] [--save-fixtures <directory>]");
  }
}

async function codexEnvironment() {
  const { parse } = await import("smol-toml").catch((error) => {
    if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
    throw new SmokeError("missing_toml", "Run npm ci without --omit=dev to install smol-toml.");
  });
  try {
    const data = await readFile(join(homedir(), ".codex", "config.toml"), "utf8");
    return parse(data).mcp_servers?.tukonta?.env ?? {};
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw new SmokeError("codex_config", "Could not read the local Codex config.toml.");
  }
}

async function fileEnvironment(path) {
  if (path === undefined) return {};
  try {
    return parseEnv(await readFile(path, "utf8"));
  } catch {
    throw new SmokeError("env_file", "Could not read the environment file passed to --env-file.");
  }
}

function safeServerText(text, key) {
  return text.replaceAll(key, "[redacted]")
    .replace(/(?:Actual ID|Фактический ID|ID real|Benetako IDa):[\s\S]*$/, "")
    .replace(/https?:\/\/[^\s]+/gi, "[URL redacted]")
    .replace(/(^|[\s(])(?:[A-Za-z]:[\\/]|\\\\|\/|~\/)[^\r\n,)]+/g, "$1[path redacted]")
    .replace(/\s+/g, " ").trim();
}

async function step(name, run) {
  const started = performance.now();
  let result;
  try {
    result = await run();
  } catch (error) {
    result = error instanceof SmokeError
      ? { status: failed, error: `${error.code} ${error.message}` }
      : { status: failed, error: "mcp_error The request to the MCP server failed." };
  }
  rows.push({
    Tool: name,
    Result: result.status ?? ok,
    complete: result.complete ?? "—",
    Records: result.count ?? "—",
    ms: Math.round(performance.now() - started),
    Error: result.error ?? "",
  });
  return result;
}

async function smoke(profile, key, fixturesDir, temp, codexEnv, fileEnv, signal) {
  const configPath = join(temp, "config.json");
  const keyEnv = "TUKONTA_KEY_MAIN_SANDBOX";
  // Snapshot the verified Sandbox profile so a concurrent config edit cannot change the child's environment.
  await writeFile(configPath, JSON.stringify({
    default: profile.name,
    companies: { [profile.name]: { env: profile.env, keyEnv, expectedCompanyId: profile.expectedCompanyId } },
  }), { mode: 0o600 });

  const networkEnv = {};
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY",
    "http_proxy", "https_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA"]) {
    const value = codexEnv[name] ?? process.env[name] ?? fileEnv[name];
    if (typeof value === "string") networkEnv[name] = value;
  }
  const transport = new StdioClientTransport({
    command: process.execPath, args: [serverPath], stderr: "ignore",
    env: { ...networkEnv, TUKONTA_MCP_CONFIG: configPath, TUKONTA_MCP_DOWNLOADS: temp, TUKONTA_MCP_LANG: "en", [keyEnv]: key },
  });
  const client = new Client({ name: "tukonta-sandbox-smoke", version: "1.0.0" });
  const validators = new Map();
  const request = { timeout: 60_000, signal };

  async function tool(name, args, summarize) {
    const kind = args.kind;
    return step(kind ? `${name} (${kind})` : name, async () => {
      // The SDK validates structuredContent in callTool even for tool errors. Validate only success responses.
      const result = await client.request({
        method: "tools/call", params: { name, arguments: { ...args, profile: profile.name } },
      }, CallToolResultSchema, request);
      const data = result.structuredContent;
      const message = () => safeServerText(result.content.filter((part) => part.type === "text")
        .map((part) => part.text).join(" "), key);
      const validate = validators.get(name);
      if (!result.isError && validate && (!data || !validate(data).valid)) {
        throw new SmokeError("invalid_output", "The MCP response does not match outputSchema.");
      }
      if (fixturesDir && data) {
        try {
          const filename = kind ? `${name}-${kind}.json` : `${name}.json`;
          await writeFile(join(fixturesDir, filename), JSON.stringify(anonymizeFixture(data), null, 2) + "\n",
            { mode: 0o600, flag: "wx" });
        } catch {
          throw new SmokeError("fixture_write_failed", "Could not save an anonymized fixture. Use a new directory.");
        }
      }
      if (result.isError) throw new SmokeError("tool_error", message());
      if (data?.context?.env !== "sandbox" || data.context.profile !== profile.name) {
        throw new SmokeError("invalid_context", "The MCP response context has a missing or unexpected profile or environment.");
      }
      return summarize(data, message);
    });
  }

  const list = (data) => {
    const { complete, items, stopReason, unparsed = [] } = data;
    const metadata = { count: items.length, complete, items };
    const code = unparsed.length ? "unparsed" : stopReason;
    if (unparsed.length || data.error || !["end", "max_items", "size"].includes(stopReason)) {
      return { ...metadata, status: failed, error: [code, data.error && safeServerText(data.error, key)].filter(Boolean).join(" ") };
    }
    return { ...metadata, status: items.length ? ok : empty };
  };
  const skipped = (name) => step(name, () => ({ status: empty, count: 0 }));

  try {
    const init = await step("initialize", async () => {
      await client.connect(transport, { timeout: 10_000, signal });
      if (client.getServerVersion()?.name !== "tukonta-mcp") {
        throw new SmokeError("invalid_server", "Expected the tukonta-mcp server.");
      }
      return {};
    });
    if (init.status === failed) return;
    const tools = await step("tools/list", async () => {
      const validator = new AjvJsonSchemaValidator();
      const { tools } = await client.request({ method: "tools/list" }, ListToolsResultSchema, request);
      for (const name of requiredTools) {
        if (!tools.some((entry) => entry.name === name)) {
          throw new SmokeError("missing_tool", `The MCP server did not advertise ${name}.`);
        }
      }
      for (const { name, outputSchema } of tools) {
        if (!outputSchema) continue;
        try {
          validators.set(name, validator.getValidator(outputSchema));
        } catch {
          throw new SmokeError("invalid_schema", `Could not compile outputSchema for ${name}.`);
        }
      }
      return { count: tools.length };
    });
    await step("prompts/list", async () => {
      const { prompts } = await client.listPrompts(undefined, request);
      if (!prompts.some(({ name }) => name === "reconcile_expenses")) {
        throw new SmokeError("missing_prompt", "The MCP server did not advertise reconcile_expenses.");
      }
      return { count: prompts.length };
    });
    if (tools.status === failed) return;

    await tool("get_company", {}, () => ({ count: 1 }));
    for (const kind of ["provider", "customer"]) {
      await tool("find_party", { kind, offset: 0 }, list);
    }

    const to = new Date();
    const from = new Date(to);
    from.setUTCDate(from.getUTCDate() - 30);
    const date = (value) => value.toISOString().slice(0, 10);
    let invoiceId;
    let noInvoices = false;
    for (const kind of ["expense", "invoice", "income"]) {
      const result = await tool("list_documents", { kind, from: date(from), to: date(to) }, list);
      const id = result.items?.[0]?.id;
      if (id !== undefined) {
        await tool("get_document", { kind, id }, () => ({ count: 1 }));
        if (kind === "invoice") invoiceId = id;
      } else if (result.status === empty) {
        if (kind === "invoice") noInvoices = true;
        await skipped(`get_document (${kind})`);
      }
    }

    if (invoiceId !== undefined) {
      await tool("get_invoice_pdf", { id: invoiceId }, async (data, message) => {
        if (data.state !== "ready") throw new SmokeError(data.reason ?? data.state, message());
        const expected = join(temp, profile.name, "sandbox", `invoice-${invoiceId}.pdf`);
        if (data.path !== expected) throw new SmokeError("invalid_pdf_path", "The MCP server returned an unexpected PDF path.");
        const saved = await stat(expected).catch(() => undefined);
        if (!saved?.isFile() || saved.size !== data.sizeBytes) {
          throw new SmokeError("invalid_pdf_file", "The PDF is missing or its size differs from the MCP response.");
        }
        return { count: 1 };
      });
    } else if (noInvoices) {
      await skipped("get_invoice_pdf");
    }
  } finally {
    await client.close();
  }
}

async function main() {
  const { profile: name, "env-file": envPath, "save-fixtures": fixturesDir } = options();
  const codexEnv = await codexEnvironment();
  const fileEnv = await fileEnvironment(envPath);
  const config = await import("../dist/config/index.js").catch(() => {
    throw new SmokeError("missing_build", "Run npm run build first.");
  });
  const configPath = fileEnv.TUKONTA_MCP_CONFIG ?? codexEnv.TUKONTA_MCP_CONFIG;
  if (typeof configPath === "string") process.env.TUKONTA_MCP_CONFIG ??= configPath;
  process.env.TUKONTA_MCP_LANG = "en";
  let profile;
  try {
    profile = config.getProfileSettings(name);
  } catch (error) {
    if (error instanceof config.ConfigError) throw new SmokeError(error.code, error.message);
    throw error;
  }
  if (profile.env !== "sandbox") throw new SmokeError("sandbox_only", "The check requires a Sandbox profile.");
  const { keyEnv } = profile;
  const key = Object.hasOwn(codexEnv, keyEnv) ? codexEnv[keyEnv] : process.env[keyEnv] ?? fileEnv[keyEnv];
  if (typeof key !== "string" || !key.startsWith("tuk_test_")) {
    throw new SmokeError("sandbox_key", "The variable in keyEnv must hold a Sandbox key with the tuk_test_ prefix. Check the process environment, --env-file, or Codex configuration.");
  }
  if (profile.expectedCompanyId === undefined) {
    throw new SmokeError("missing_company_id", "Set expectedCompanyId for the Sandbox profile.");
  }
  if (profile.name.includes(key) || String(profile.expectedCompanyId).includes(key)) {
    throw new SmokeError("invalid_config", "Check the Sandbox profile name and expectedCompanyId.");
  }
  if (fixturesDir) {
    try {
      await mkdir(fixturesDir, { recursive: true, mode: 0o700 });
    } catch {
      throw new SmokeError("fixture_write_failed", "Could not create the anonymized fixture directory.");
    }
  }

  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  const temp = await mkdtemp(resolve(tmpdir(), "tukonta-smoke-"));
  try {
    await smoke(profile, key, fixturesDir, temp, codexEnv, fileEnv, controller.signal);
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    await rm(temp, { recursive: true, force: true });
  }
}

await main().catch((error) => step("smoke:sandbox", () => {
  throw error instanceof SmokeError ? error : new SmokeError("local_error", "Local setup or cleanup failed.");
}));
console.table(rows);
process.exitCode = Number(rows.some((row) => row.Result === failed));
