import { t, currentLanguage, type Language } from "../i18n/index.js";
import type { CallToolResult, InputRequiredResult } from "@modelcontextprotocol/server";
import { ConfigError, listProfiles, resolveProfile, type Profile } from "../config/index.js";
import { createDeadline, TukontaError, type RequestContext } from "../tukonta/client.js";
import { CompanyError, verifyCompany } from "../tukonta/company.js";

export const readOnlyAnnotations = { readOnlyHint: true, openWorldHint: true };

type VerifiedCompany = Awaited<ReturnType<typeof verifyCompany>>;
export type CompanyContext = {
  profile: string | null;
  env: Profile["env"] | null;
  companyId: VerifiedCompany["company"]["id"] | null;
  companyName: string | null;
  nif: string | null;
};
type ProfileLabel = Pick<Profile, "name" | "env">;
type ProfileBinding = ProfileLabel & { expectedCompanyId?: Profile["expectedCompanyId"] };
type Binding = { status: "verified" } | { status: "not_checked" } | { status: "error"; code: string };
export type CompanyCall = VerifiedCompany & {
  profile: Profile;
  request: RequestContext;
  context: CompanyContext;
};

export function companyContext(profile?: ProfileLabel, company?: VerifiedCompany["company"]): CompanyContext {
  return {
    profile: profile?.name ?? null,
    env: profile?.env ?? null,
    companyId: company?.id ?? null,
    companyName: company?.business_name ?? null,
    nif: company?.cif ?? null,
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof ConfigError || error instanceof CompanyError || error instanceof TukontaError) {
    return error.message;
  }
  return t("context.couldNotCompleteTukontaRequest");
}

export function hideApiKeys(text: string): string {
  return text.replace(/tuk_[a-z0-9_-]+/giu, "[redacted]");
}

export function toolResult(
  text: string, structuredContent: { context: CompanyContext } & Record<string, unknown>,
  hasProduction = structuredContent.context.env === "production",
): CallToolResult {
  const summary = hideApiKeys(hasProduction ? `PRODUCTION — ${text}` : text);
  const fields = { ...structuredContent, summary };
  const json = JSON.stringify(fields);
  const safeJson = hideApiKeys(json);
  return {
    content: [{ type: "text", text: summary }, { type: "text", text: safeJson }],
    structuredContent: safeJson === json ? fields : JSON.parse(safeJson) as typeof fields,
  };
}

export function errorFields(error: unknown) {
  if (error instanceof TukontaError || error instanceof CompanyError) {
    const { code, status, retryAfterSec } = error;
    return {
      code, ...(status !== undefined && { status }), ...(retryAfterSec !== undefined && { retryAfterSec }),
      ...(error instanceof TukontaError && error.reasonCode !== undefined && { reasonCode: error.reasonCode }),
      ...(error instanceof CompanyError && error.parameters && { parameters: error.parameters }),
    };
  }
  return { code: error instanceof ConfigError ? error.code : "internal_error" };
}

export function toolError(error: unknown, context = companyContext()): CallToolResult {
  return { ...toolResult(errorMessage(error), { context, error: errorFields(error) }), isError: true };
}

function toolDeadlineMs(): number {
  const deadlineMs = Number(process.env.TUKONTA_MCP_TOOL_DEADLINE_MS ?? 45_000);
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0) throw new ConfigError("invalid_deadline");
  return deadlineMs;
}

export function createCompanyScope() {
  const checks = new Map<string, { profile: ProfileBinding; context: CompanyContext; failure?: { error: unknown; language: Language } }>();

  function describe(profile: ProfileBinding): { binding: Binding; context: CompanyContext; reason?: string } {
    const check = checks.get(profile.name);
    if (!check || check.profile.env !== profile.env ||
      check.profile.expectedCompanyId?.toString() !== profile.expectedCompanyId?.toString()) {
      return { binding: { status: "not_checked" }, context: companyContext(profile) };
    }
    const { context, failure } = check;
    if (!failure) return { binding: { status: "verified" }, context };
    const { error, language } = failure;
    const { code } = errorFields(error);
    const reason = language === currentLanguage() ? errorMessage(error)
      : error instanceof ConfigError ? new ConfigError(error.code).message
        : error instanceof CompanyError ? error.describe() : t("context.couldNotCompleteTukontaRequest");
    return { binding: { status: "error", code }, context, reason };
  }

  async function withCompany<Result extends CallToolResult | InputRequiredResult>(
    name: string | undefined, signal: AbortSignal,
    run: (call: CompanyCall) => Result | Promise<Result>,
    options: { fresh?: boolean; onError?: (error: unknown, context: CompanyContext) => CallToolResult } = {},
  ): Promise<Result | CallToolResult> {
    let context = companyContext();
    let verified = false;
    let bindingProfile: ProfileBinding | undefined;
    try {
      const { defaultProfile, profiles } = listProfiles();
      bindingProfile = profiles.find((entry) => entry.name === (name ?? defaultProfile));
      context = companyContext(bindingProfile);
      const profile = await resolveProfile(name);
      bindingProfile = profile;
      context = companyContext(profile);
      if (profile.name.includes(profile.apiKey)) {
        context = companyContext();
        throw new TukontaError("invalid_request");
      }
      const request = createDeadline(toolDeadlineMs(), signal);
      const result = await verifyCompany(profile, request, options);
      context = companyContext(profile, result.company);
      verified = true;
      checks.set(profile.name, { profile, context });
      return await run({ profile, request, context, ...result });
    } catch (error) {
      if (context.profile !== null && bindingProfile && !verified && !signal.aborted) {
        checks.set(context.profile, { profile: bindingProfile, context, failure: { error, language: currentLanguage() } });
      }
      return (options.onError ?? toolError)(error, context);
    }
  }

  return { describe, withCompany, forget: (name: string) => checks.delete(name) };
}
