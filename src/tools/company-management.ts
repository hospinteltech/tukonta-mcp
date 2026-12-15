import { languages, t, translate } from "../i18n/index.js";
import { randomBytes, randomUUID } from "node:crypto";
import { acceptedContent, inputRequired, inputResponse, type CallToolResult, type ServerContext } from "@modelcontextprotocol/server";
import type { Continuation, StaticToolServer } from "./static-server.js";
import { z } from "zod";
import { companyName, CompanySettingsError, removeCompany, setDefaultCompany } from "../config/company-management.js";
import { quotedRecordText } from "../write/document-language.js";
import { type CompanyPageResult, openCompanyPage } from "../config/company-page.js";
import { ConfigError, getProfileSettings, loadConfig, profileConfigPath, type CompanyProfile } from "../config/index.js";
import { KeyStoreError, systemKeyStore, type KeyStore } from "../config/key-store.js";
import { companyContext, type CompanyContext, type createCompanyScope, toolError, toolResult } from "./context.js";
import { supportsFormElicitation, withContext } from "./write-confirmation.js";

const pageLifetime = 10 * 60_000;
const confirmationLifetime = 5 * 60_000;
const removalYes = languages.map((language) => translate(language, "yes"));
const removalNo = languages.map((language) => translate(language, "no"));
const removalCode = new RegExp(`^(?:${[...removalYes, ...removalNo].join("|")}) [0-9A-F]{6}$`, "u");
const removalAnswer = z.strictObject({ decision: z.string(), nextDefault: z.string().optional() });
const invalidRemoval = "companyManagement.incorrectCodeRequestRemovalAgain";
const localChange = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
type Original = CompanyProfile & { name: string };
type PageSession = {
  kind: "add" | "update";
  context: CompanyContext;
  expiresAt: number;
  url: string;
  finished: Promise<CallToolResult>;
  cancel(): CallToolResult;
  result?: CallToolResult;
  urlDeliveryFailed?: boolean;
};
type Removal = {
  path: string; profile: Original; nextDefault: string | null; context: CompanyContext; expiresAt: number; decision?: string;
};

function errorResult(error: unknown, context: CompanyContext) {
  if (error instanceof CompanySettingsError || error instanceof KeyStoreError) {
    return { ...toolResult(withContext(error.message, context), {
      context, error: { code: error instanceof KeyStoreError ? "key_store" : "company_settings" },
    }), isError: true };
  }
  if (error instanceof ConfigError) {
    if (error.code === "no_companies" || error.code === "missing_config") return toolError(error, context);
    const message = error.code === "unknown_profile"
      ? t("companyManagement.connectionNotFoundCheckCompany")
      : t("companyManagement.couldNotReadTukontaConnection");
    return { ...toolResult(withContext(message, context), { context, error: { code: error.code } }), isError: true };
  }
  return toolError(error, context);
}

function environmentName(env: Original["env"]) {
  return env === "sandbox" ? t("common.sandbox") : t("common.production");
}

export function registerCompanyManagementTools(
  server: StaticToolServer, scope: ReturnType<typeof createCompanyScope>, keyStore: (path: string) => KeyStore = systemKeyStore,
) {
  const pages = new Map<string, PageSession>();
  const removals = new Map<string, Removal>();

  function rememberRemoval(id: string, removal: Removal) {
    if (removals.size >= 32) throw new CompanySettingsError("companyManagement.waitPreviousConfirmationsExpire");
    removals.set(id, removal);
    setTimeout(() => {
      if (removals.get(id) === removal) removals.delete(id);
    }, confirmationLifetime).unref();
  }

  function takeRemoval(id: string, path: string, profile: string, nextDefault?: string) {
    const removal = removals.get(id);
    if (!removal || removal.path !== path || removal.profile.name !== profile ||
        (nextDefault !== undefined && removal.nextDefault !== nextDefault) ||
        Date.now() >= removal.expiresAt) {
      throw new CompanySettingsError(invalidRemoval);
    }
    removals.delete(id);
    return removal;
  }

  function resultForPage(session: PageSession, result: CompanyPageResult): CallToolResult {
    if ("cancelled" in result) return toolResult(withContext(t("companyManagement.changesCanceled"), session.context), { context: session.context });
    const { saved } = result;
    if (saved.previousName) scope.forget(saved.previousName);
    scope.forget(saved.name);
    const context = companyContext({ name: saved.name, env: saved.env }, saved.company);
    const action = saved.previousName ? t("companyManagement.updated") : t("companyManagement.added");
    const warning = saved.keyCleanupFailed
      ? "\n" + t("keyStore.couldNotRemoveOldEntry") : "";
    return toolResult(t("companyManagement.company", { name: saved.name, action, env: environmentName(saved.env) }) +
      t("companyManagement.tukontaVerifiedNif", { business_name: quotedRecordText(saved.company.business_name), cif: quotedRecordText(saved.company.cif) }) +
      warning, { context });
  }

  function pageLink(requestId: string, session: PageSession): CallToolResult {
    return toolResult(withContext(
      t("companyManagement.openLocalTukontaPageThis", { url: session.url }) +
      t("companyManagement.checkConnectionAndSaveSettings") +
      (session.kind === "add" ? " " + t("companyManagement.privacyNotice") : ""), session.context,
    ), { context: session.context, requestId, url: session.url });
  }

  async function edit(
    kind: PageSession["kind"], extra: ServerContext, input: { profile?: string; name?: string; requestId?: string },
  ) {
    let context = companyContext();
    try {
      const continuation = extra.mcpReq.requestState<Continuation>();
      const id = continuation?.id ?? input.requestId;
      if (id !== undefined) {
        const session = pages.get(id);
        if (!session || session.kind !== kind || session.expiresAt <= Date.now() ||
          (continuation && (continuation.operation !== kind || (input.requestId !== undefined && input.requestId !== id)))) {
          throw new CompanySettingsError("companyManagement.thisLinkHasExpiredOpen");
        }
        if (session.result) return session.result;
        if (!continuation) {
          return toolResult(withContext(t("companyManagement.pageStillOpenFinishSetup"), session.context),
            { context: session.context, requestId: id });
        }
        if (session.urlDeliveryFailed) return pageLink(id, session);
        const answer = inputResponse(extra.mcpReq.inputResponses, "company");
        if (answer.kind !== "elicit" || answer.action !== "accept") return session.cancel();
        if (server.modern) return pageLink(id, session);

        // A 2025 client can accept opening the URL before the browser finishes.
        const { signal } = extra.mcpReq;
        const abort = () => { session.cancel(); };
        signal.addEventListener("abort", abort, { once: true });
        try {
          if (signal.aborted) abort();
          return await session.finished;
        } finally {
          signal.removeEventListener("abort", abort);
        }
      }

      const path = profileConfigPath();
      const original = kind === "update" ? getProfileSettings(input.profile, loadConfig(path)) : undefined;
      if (original) context = scope.describe(original).context;
      else loadConfig(path, true);
      if (pages.size >= 32) throw new CompanySettingsError("companyManagement.tooManyOpenPagesClose");
      const requestId = randomUUID();
      const expiresAt = Date.now() + pageLifetime;
      let finish!: (result: CallToolResult) => void;
      const finished = new Promise<CallToolResult>((resolve) => { finish = resolve; });
      const page = await openCompanyPage({
        path, store: keyStore(path), expiresAt, original, proposedName: input.name,
        complete(result) {
          session.result = resultForPage(session, result);
          session.expiresAt = Math.max(expiresAt, Date.now() + confirmationLifetime);
          finish(session.result);
        },
      });
      const session: PageSession = {
        kind, context, expiresAt, finished, url: page.url,
        cancel() {
          clearTimeout(expiry);
          page.close();
          pages.delete(requestId);
          const result = toolResult(withContext(t("companyManagement.setupCanceled"), context), { context });
          finish(result);
          return result;
        },
      };
      pages.set(requestId, session);
      const expiry = setTimeout(() => {
        page.close();
        // Keep the result readable after a save made just before expiry.
        if (session.result) {
          setTimeout(() => pages.delete(requestId), Math.max(0, session.expiresAt - Date.now())).unref();
        } else {
          pages.delete(requestId);
          finish(toolResult(withContext(t("companyManagement.linkExpired"), context), { context }));
        }
      }, pageLifetime).unref();

      // Codex CLI 0.174.0 accepts only HTTPS in its native URL prompt. CLI and App share this client ID.
      const hasUrl = !!server.clientCapabilities(extra)?.elicitation?.url &&
        server.server.getNegotiatedProtocolVersion() !== "2025-06-18" &&
        server.clientInfo(extra)?.name !== "codex-mcp-client";
      if (!hasUrl) return pageLink(requestId, session);
      const requestState = await server.continuation.mint({ operation: kind, id: requestId });
      server.limitLegacyInput(extra, expiresAt, () => { session.urlDeliveryFailed = true; });
      return inputRequired({
        inputRequests: { company: inputRequired.elicitUrl({
          url: page.url,
          message: original ? t("companyManagement.openTukontaCompanySettingsPage")
            : t("companyManagement.openTukontaCompanyConnectionPage") + " " + t("companyManagement.privacyNotice"),
        }) },
        requestState,
      });
    } catch (error) {
      return errorResult(error, context);
    }
  }

  const requestId = z.uuid().optional();
  server.addTool("add_company", {
    title: "Connect a company",
    description: "Enter the key on the page. Retrieve the result by requestId after saving.",
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: z.strictObject({ name: companyName.optional(), requestId }),
  }, (input, extra) => edit("add", extra, input));

  server.addTool("update_company", {
    title: "Edit a company connection",
    description: "Edit the connection on the local page. Retrieve the result by requestId.",
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: z.strictObject({ profile: companyName.optional(), requestId }),
  }, (input, extra) => edit("update", extra, input));

  server.addTool("set_default_company", {
    title: "Choose the default company",
    description: "Select the company for requests that omit a profile.",
    annotations: { ...localChange, idempotentHint: true },
    inputSchema: z.strictObject({ profile: companyName }),
  }, async ({ profile }, { mcpReq: { signal } }) => {
    try {
      const current = await setDefaultCompany(profileConfigPath(), profile, signal);
      const { context } = scope.describe(current);
      return toolResult(withContext(t("companyManagement.companyNowDefault", {
        profile,
        env: environmentName(current.env),
      }), context), { context });
    } catch (error) {
      return errorResult(error, companyContext());
    }
  });

  async function finishRemoval(removal: Removal, signal: AbortSignal) {
    const { path, profile, nextDefault, context } = removal;
    if (Date.now() >= removal.expiresAt) throw new CompanySettingsError("companyManagement.confirmationExpiredRequestRemovalAgain");
    const keyCleanupFailed = await removeCompany(path, keyStore(path), profile, nextDefault, signal);
    scope.forget(profile.name);
    const change = nextDefault ? t("companyManagement.nowDefaultCompany", { nextDefault }) : "";
    return toolResult(withContext(t("companyManagement.connectionRemovedTukontaDataUnaffected", {
      name: profile.name,
      change,
    }) + (keyCleanupFailed ? "\n" + t("keyStore.couldNotRemoveOldEntry") : ""), context), { context });
  }

  server.addTool("remove_company", {
    title: "Remove a company connection",
    description: "Remove the connection and key. Pass the user's confirmation verbatim with the displayed code.",
    annotations: { ...localChange, destructiveHint: true, idempotentHint: false },
    inputSchema: z.strictObject({
      profile: companyName,
      nextDefault: companyName.optional().describe("New default company"),
      confirmation: z.string().regex(removalCode).optional(),
    }),
  }, async ({ profile, nextDefault, confirmation }, extra) => {
    let context = companyContext();
    try {
      const path = profileConfigPath();
      const config = loadConfig(path);
      const current = getProfileSettings(profile, config);
      context = scope.describe(current).context;
      const availableReplacements = () => config.default === profile
        ? Object.keys(config.companies).filter((name) => name !== profile)
        : [];
      const continuation = extra.mcpReq.requestState<Continuation>();
      if (continuation) {
        if (continuation.operation !== "remove" || confirmation) throw new CompanySettingsError(invalidRemoval);
        const removal = takeRemoval(continuation.id, path, profile, nextDefault);
        const content = acceptedContent(extra.mcpReq.inputResponses, "removal", removalAnswer);
        if (!content || content.decision !== removal.decision) return toolResult(withContext(t("companyManagement.removalCanceled"), context), { context });
        const selected = removal.nextDefault ?? content.nextDefault ?? null;
        const replacements = availableReplacements();
        if (selected === null ? replacements.length > 0 : !replacements.includes(selected)) {
          throw new CompanySettingsError("companyManagement.chooseNewDefaultCompanyRemaining");
        }
        return await finishRemoval({ ...removal, nextDefault: selected }, extra.mcpReq.signal);
      }
      if (confirmation) {
        const [answer, code] = confirmation.split(" ");
        const removal = takeRemoval(code, path, profile, nextDefault);
        if (removalNo.includes(answer)) return toolResult(withContext(t("companyManagement.removalCanceled"), context), { context });
        return await finishRemoval(removal, extra.mcpReq.signal);
      }

      const replacements = availableReplacements();
      if (nextDefault !== undefined && !replacements.includes(nextDefault)) {
        throw new CompanySettingsError("companyManagement.chooseNewDefaultCompanyRemaining");
      }
      const message = t("companyManagement.removeConnection", { profile, env: environmentName(current.env) }) +
        t("companyManagement.tukontaDataUnaffected");
      const expiresAt = Date.now() + confirmationLifetime;
      const removal = { path, profile: current, nextDefault: nextDefault ?? null, context, expiresAt };
      if (supportsFormElicitation(server.clientCapabilities(extra))) {
        const id = randomUUID();
        const decision = t("remove");
        rememberRemoval(id, { ...removal, decision });
        const chooseDefault = replacements.length > 0 && nextDefault === undefined;
        const requestState = await server.continuation.mint({ operation: "remove", id });
        server.limitLegacyInput(extra, expiresAt);
        return inputRequired({
          inputRequests: { removal: inputRequired.elicit({
            message: message + (nextDefault ? t("companyManagement.willBecomeDefaultCompany", { nextDefault }) : ""),
            requestedSchema: {
              type: "object",
              properties: {
                decision: { type: "string", title: t("companyManagement.removeConnectionDialog"), enum: [decision, t("common.cancel")] },
                ...(chooseDefault && { nextDefault: { type: "string" as const, title: t("companyManagement.newDefaultCompany"), enum: replacements } }),
              },
              required: chooseDefault ? ["decision", "nextDefault"] : ["decision"],
            },
          }) },
          requestState,
        });
      }

      if (replacements.length && nextDefault === undefined) {
        return toolResult(withContext(t("companyManagement.chooseWhichRemainingCompanyShould"),
          context), { context, choices: replacements });
      }
      let code: string;
      do { code = randomBytes(3).toString("hex").toUpperCase(); } while (removals.has(code));
      rememberRemoval(code, removal);
      const change = nextDefault ? t("companyManagement.willBecomeDefaultCompany", { nextDefault }) : "";
      return toolResult(withContext(t("companyManagement.replyYesOrNo", { message, change, code, code2: code }), context),
        { context, code });
    } catch (error) {
      return errorResult(error, context);
    }
  });
}
