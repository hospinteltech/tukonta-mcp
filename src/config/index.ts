import { t } from "../i18n/index.js";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { z } from "zod";
import { systemKeyStore, type KeyStore } from "./key-store.js";
import { resolveProfilePath } from "./profile-path.js";

const baseUrls = {
  sandbox: "https://api-sandbox.tukonta.com/v1",
  production: "https://api.tukonta.com/v1",
} as const;

export const companyIdSchema = z.union([z.string().trim().min(1), z.int()]);

export const environmentSchema = z.enum(["sandbox", "production"]);
export const defaultDocumentLanguage = "es";
export const documentLanguageSchema = z.string().regex(/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i);
const companyProfileSchema = z.looseObject({
  env: environmentSchema,
  keyEnv: z.string().min(1).optional(),
  keyRef: z.string().regex(/^tukonta-mcp\/.+/u).optional(),
  expectedCompanyId: companyIdSchema.optional(),
  allowWrite: z.boolean().optional(),
  requireElicitation: z.boolean().optional(),
  documentLanguage: documentLanguageSchema.optional(),
}).refine((profile) => !!(profile.keyEnv || profile.keyRef) && !Object.hasOwn(profile, "apiKey"));
const configSchema = z.looseObject({
  default: z.string().min(1).nullable(),
  language: z.unknown().optional(),
  companies: z.record(z.string().min(1), companyProfileSchema),
}).refine((config) => !Object.hasOwn(config, "apiKey"));

export type Config = z.infer<typeof configSchema>;
export type CompanyProfile = z.infer<typeof companyProfileSchema>;
export type Profile = Readonly<{
  name: string;
  env: z.infer<typeof environmentSchema>;
  baseUrl: string;
  apiKey: string;
  expectedCompanyId: z.infer<typeof companyIdSchema> | undefined;
  allowWrite: boolean;
  requireElicitation: boolean;
  documentLanguage: string;
}>;

export const noCompaniesMessage = () => t(configErrors.no_companies);

const configErrors = {
  no_companies: "index.noCompaniesYetSayConnect",
  wsl_profile_path: "index.windowsCannotReadWslProfile",
  missing_config: "index.tukontaConfigurationFileNotFound",
  unreadable_config: "index.couldNotReadTukontaConfiguration",
  invalid_json: "index.tukontaConfigurationFileContainsInvalid",
  invalid_config: "index.invalidTukontaConfigurationCheckDefault",
  invalid_environment: "index.setTukontaEnvSandboxOr",
  invalid_company_id: "index.tukontaCompanyIdMustContain",
  unknown_profile: "index.tukontaProfileNotFoundCompanies",
  missing_key: "index.selectedProfileHasNoApi",
  key_environment_mismatch: "index.apiKeyPrefixDoesNot",
  missing_company_id: "index.verifyTukontaCompanyBindingSet",
  invalid_deadline: "index.tukontaMcpToolDeadlineMs",
} as const;

export class ConfigError extends Error {
  constructor(readonly code: keyof typeof configErrors) {
    super(t(configErrors[code]));
    this.name = "ConfigError";
  }
}

export function loadEnvironmentConfig(env = process.env): Config | undefined {
  const { TUKONTA_ENV, TUKONTA_COMPANY_ID } = env;
  if (!("TUKONTA_API_KEY" in env) && TUKONTA_ENV === undefined && TUKONTA_COMPANY_ID === undefined) {
    return undefined;
  }

  const environment = environmentSchema.safeParse(TUKONTA_ENV);
  if (!environment.success) throw new ConfigError("invalid_environment");

  const companyId = companyIdSchema.optional().safeParse(TUKONTA_COMPANY_ID);
  if (!companyId.success) throw new ConfigError("invalid_company_id");

  return {
    default: "default",
    companies: {
      default: {
        env: environment.data, keyEnv: "TUKONTA_API_KEY", expectedCompanyId: companyId.data,
        allowWrite: false, requireElicitation: false, documentLanguage: defaultDocumentLanguage,
      },
    },
  };
}

export function profileConfigPath(platform = process.platform, home = homedir(), value = process.env.TUKONTA_MCP_CONFIG): string {
  const { path, wslPath } = resolveProfilePath(platform, home, value);
  if (wslPath !== undefined) throw new ConfigError("wsl_profile_path");
  return path;
}

export function loadConfig(path = profileConfigPath(), initialize = false): Config {
  let contents: string;
  try {
    contents = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      if (process.env.TUKONTA_MCP_CONFIG === undefined) {
        return loadEnvironmentConfig() ?? { default: null, companies: {} };
      }
      if (initialize) return { default: null, companies: {} };
      throw new ConfigError("missing_config");
    }
    throw new ConfigError("unreadable_config");
  }

  return parseProfileConfig(contents);
}

export function parseProfileConfig(contents: string): Config {
  let input: unknown;
  try {
    input = JSON.parse(contents);
  } catch {
    throw new ConfigError("invalid_json");
  }

  const parsed = configSchema.safeParse(input);
  if (!parsed.success) throw new ConfigError("invalid_config");
  const { companies, default: defaultProfile } = parsed.data;
  if (defaultProfile === null ? Object.keys(companies).length > 0 : !Object.hasOwn(companies, defaultProfile)) {
    throw new ConfigError("unknown_profile");
  }
  return parsed.data;
}

export function listProfiles() {
  const config = loadConfig();
  return {
    defaultProfile: config.default,
    profiles: Object.entries(config.companies).map(([name, { env, expectedCompanyId, allowWrite, documentLanguage }]) => ({
      name, env, expectedCompanyId, allowWrite: allowWrite ?? false, documentLanguage: documentLanguage ?? defaultDocumentLanguage,
      hasExpectedCompanyId: expectedCompanyId !== undefined,
    })),
  };
}

export function getProfileSettings(name: string | undefined, config = loadConfig()) {
  const profileName = name ?? config.default;
  if (config.default === null) throw new ConfigError("no_companies");
  if (profileName === null || !Object.hasOwn(config.companies, profileName)) throw new ConfigError("unknown_profile");
  return { ...config.companies[profileName], name: profileName };
}

export function keyEnvironment(apiKey: string): Profile["env"] {
  if (apiKey.startsWith("tuk_test_") && apiKey.length > "tuk_test_".length) return "sandbox";
  if (apiKey.startsWith("tuk_") && !apiKey.startsWith("tuk_test_") && apiKey.length > "tuk_".length) return "production";
  throw new ConfigError("key_environment_mismatch");
}

export function profileWithKey({ name, env, expectedCompanyId, allowWrite, requireElicitation, documentLanguage }:
  CompanyProfile & { name: string }, apiKey: string): Profile {
  if (keyEnvironment(apiKey) !== env) throw new ConfigError("key_environment_mismatch");
  return Object.freeze({ name, env, baseUrl: baseUrls[env], apiKey, expectedCompanyId, allowWrite: allowWrite ?? false,
    requireElicitation: requireElicitation ?? false, documentLanguage: documentLanguage ?? defaultDocumentLanguage });
}

export async function resolveProfile(name?: string, { allowUnbound = false, store }: { allowUnbound?: boolean; store?: KeyStore } = {}): Promise<Profile> {
  const path = profileConfigPath();
  const settings = getProfileSettings(name, loadConfig(path));
  const { keyEnv, keyRef, expectedCompanyId } = settings;
  const apiKey = (keyEnv === undefined ? undefined : process.env[keyEnv]) ??
    (keyRef === undefined ? undefined : await (store ?? systemKeyStore(path)).get(keyRef));
  if (!apiKey) throw new ConfigError("missing_key");
  const profile = profileWithKey(settings, apiKey);
  if (!allowUnbound && expectedCompanyId === undefined) throw new ConfigError("missing_company_id");
  return profile;
}
