import { t } from "../i18n/index.js";
import { ConfigError } from "../config/index.js";
import { CompanyError } from "../tukonta/company.js";

export class SetupError extends Error {
  readonly rollback: SetupError[] = [];

  constructor(readonly step: string, message: string, readonly paths: string[] = [], cause?: unknown) {
    super(message, { cause });
  }
}

export class ClientCommandError extends Error {
  constructor(readonly status: number | null, readonly signal: NodeJS.Signals | null, cause?: Error) {
    super(undefined, { cause });
  }
}

export function setupError(error: unknown, step: string, message: string, ...paths: string[]) {
  return error instanceof SetupError ? error : new SetupError(step, message, paths, error);
}

export function settingsChanged(...paths: string[]) {
  return new SetupError("compare-settings", t("errors.codexSettingsOrProfilesChanged"), paths);
}

export function conflictingKeys(path: string, first: string, second: string) {
  return new SetupError("compare-company-keys", t("errors.differentKeysSameCompany", { first, second, no: t("no") }), [path]);
}

export function storageError(error: unknown, path: string, step = "save-key") {
  return new SetupError(step, t("errors.couldNotSaveKeysSecure"), [path], error);
}

function companyReason(error: unknown) {
  if (error instanceof ConfigError) {
    if (error.code === "missing_key") return t("errors.keyUnavailable");
    if (error.code === "key_environment_mismatch") return t("errors.keyBelongsDifferentEnvironment");
    if (error.code === "missing_company_id") return t("errors.profileMissingCompanyId");
  }
  if (error instanceof CompanyError) {
    switch (error.code) {
      case "unauthorized": return t("errors.tukontaRejectedKey");
      case "company_mismatch": return t("errors.companyDoesNotMatchSaved");
      case "dns":
      case "network":
      case "tls":
      case "connect_refused": return t("errors.couldNotReachTukonta");
      case "connect_timeout": return t("errors.tukontaConnectionTimedOut");
      case "timeout":
      case "deadline": return t("errors.tukontaResponseTimedOut");
      case "rate_limited": return t("errors.tukontaReachedItsRequestLimit");
      case "unavailable": return t("errors.tukontaTemporarilyUnavailable");
      case "invalid_response": return t("errors.tukontaReturnedInvalidCompanyDetails");
    }
  }
  return t("errors.tukontaDidNotConfirmConnection");
}

export function companyKeyError(name: string, error: unknown, path: string) {
  return new SetupError("verify-company", t("errors.couldNotVerifyKey", { name, error: companyReason(error) }), [path], error);
}

export function variableKeyError(variable: string, error: unknown, path: string) {
  return new SetupError("verify-company", t("errors.couldNotVerifyKeyFromVariable", { variable, error: companyReason(error) }), [path], error);
}

export function reportSetupError(error: SetupError, output: (message: string) => void, verbose?: boolean) {
  output(error.message);
  if (verbose) {
    const cause = error.cause;
    // Error messages and stacks may contain TOML source, process arguments or upstream data.
    const type = cause instanceof Error && /^[A-Z][A-Za-z]{0,40}Error$/u.test(cause.name)
      ? cause.name : cause instanceof Error ? "Error" : "SetupError";
    let detail = cause instanceof CompanyError || cause instanceof ConfigError ? `${type} (${cause.code})` : type;
    if (cause instanceof ClientCommandError) {
      const code = (cause.cause as NodeJS.ErrnoException | undefined)?.code;
      if (code && /^E[A-Z0-9_]{2,20}$/u.test(code)) detail += ` · ${code}`;
      if (cause.status !== null) detail += t("errors.exitCode", { status: cause.status });
      if (cause.signal) detail += ` · ${cause.signal}`;
    }
    output(t("errors.step", { step: error.step, detail, value: error.paths.length ? ` · ${error.paths.join(" · ")}` : "" }));
  }
  for (const rollback of error.rollback) reportSetupError(rollback, output, verbose);
}
