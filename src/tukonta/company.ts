import { quotedRecordText } from "../write/document-language.js";
import { t } from "../i18n/index.js";
import { z } from "zod";
import { companyIdSchema, ConfigError, type Profile } from "../config/index.js";
import { createDeadline, TukontaClient, TukontaError, type RequestContext } from "./client.js";

const companySchema = z.object({
  id: companyIdSchema,
  business_name: z.string(),
  cif: z.string(),
});

const companyDetailsSchema = z.looseObject(companySchema.shape);
export const companySeries = z.array(z.object({ name: z.string().trim().min(1), default: z.boolean().optional() }));
export const companyActivities = z.array(z.object({
  epigraph: z.string().trim().min(1), name: z.string().nullish(), default: z.boolean().optional(),
  vat_regime: z.string().nullish(), registration_date: z.unknown().optional(), deregistration_date: z.unknown().optional(),
}));

export function activityPeriodIssue(activity: { registration_date?: unknown; deregistration_date?: unknown }, date: string) {
  const start = z.iso.date().safeParse(activity.registration_date);
  const end = z.iso.date().nullish().safeParse(activity.deregistration_date);
  if (!start.success || !end.success || (end.data && end.data < start.data)) return;
  if (date < start.data) return { status: "before_activity", limit: start.data } as const;
  if (end.data && date > end.data) return { status: "after_activity", limit: end.data } as const;
}

type Company = Readonly<z.infer<typeof companySchema>>;
type VerifiedCompany = Readonly<{
  company: Readonly<z.infer<typeof companyDetailsSchema>>;
  rateLimits: Readonly<Record<string, string>>;
  fetchedAt: string;
}>;
type CompanyCode = TukontaError["code"] | "company_mismatch";
type CompanyMismatch = { actualCompanyId: Company["id"]; expectedCompanyId: string };

function mismatchMessage({ actualCompanyId, expectedCompanyId }: CompanyMismatch) {
  return t("company.tukontaCompanyDoesNotMatch", { id: quotedRecordText(String(actualCompanyId)), expected: quotedRecordText(expectedCompanyId) });
}

const companyErrors: Partial<Record<CompanyCode, string>> = {
  get http_error() { return t("company.tukontaReturnedErrorWhileFetching"); },
  get timeout() { return t("company.tukontaCompanyRequestExceeded15"); },
  get cancelled() { return t("company.tukontaCompanyRequestCanceled"); },
  get invalid_response() { return t("company.tukontaReturnedInvalidCompanyDetails"); },
};

export class CompanyError extends Error {
  constructor(
    readonly code: CompanyCode,
    readonly status?: number,
    message = companyErrors[code],
    readonly retryAfterSec?: number,
    readonly parameters?: CompanyMismatch,
  ) {
    super(parameters ? mismatchMessage(parameters) : message);
    this.name = "CompanyError";
  }

  describe(): string {
    if (this.parameters) return mismatchMessage(this.parameters);
    return companyErrors[this.code] ?? new TukontaError(
      this.code === "company_mismatch" ? "invalid_response" : this.code,
    ).message;
  }
}

async function requestCompany<T extends Company>(
  profile: Profile, context: RequestContext, schema: z.ZodType<T>,
) {
  const client = new TukontaClient(profile);
  try {
    const company = await client.get("/company/", {}, context, schema);
    return Object.freeze({
      company: Object.freeze(company), rateLimits: client.rateLimits, fetchedAt: new Date().toISOString(),
    });
  } catch (error) {
    if (!(error instanceof TukontaError)) throw error;
    const { code, status, message, retryAfterSec } = error;
    if (status !== undefined && code !== "unauthorized" && code !== "rate_limited" &&
      code !== "unavailable" && code !== "quota_exhausted" && code !== "redirect") {
      throw new CompanyError("http_error", status);
    }
    throw new CompanyError(code, status, companyErrors[code] ?? message, retryAfterSec);
  }
}

export async function getCompany(profile: Profile, options: Partial<RequestContext> = {}): Promise<Company> {
  const { signal, deadline } = createDeadline(undefined, options.signal);
  return (await requestCompany(profile, { signal, deadline: options.deadline ?? deadline }, companySchema)).company;
}

const verifiedCompanies = new Map<string, { profile: Profile; result: VerifiedCompany }>();

export async function verifyCompany(profile: Profile, context = createDeadline(), { fresh = false } = {}): Promise<VerifiedCompany> {
  const { name, apiKey, expectedCompanyId } = profile;
  if (expectedCompanyId === undefined) throw new ConfigError("missing_company_id");

  const cached = verifiedCompanies.get(name);
  if (!fresh && cached?.profile.apiKey === apiKey && cached.profile.baseUrl === profile.baseUrl &&
    String(cached.profile.expectedCompanyId) === String(expectedCompanyId)) {
    if (context.signal.aborted) throw new CompanyError("cancelled");
    if (context.deadline <= Date.now()) {
      throw new CompanyError("deadline", undefined, t("client.tukontaCallDeadlineExpired"));
    }
    return cached.result;
  }

  const result = await requestCompany(profile, context, companyDetailsSchema);
  const { company } = result;
  if (String(company.id) !== String(expectedCompanyId)) {
    verifiedCompanies.delete(name);
    throw new CompanyError("company_mismatch", undefined, undefined, undefined, {
      actualCompanyId: company.id, expectedCompanyId: String(expectedCompanyId).replaceAll(apiKey, "[redacted]"),
    });
  }

  verifiedCompanies.set(name, { profile, result });
  return result;
}
