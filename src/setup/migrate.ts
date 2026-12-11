import { t } from "../i18n/index.js";
import { unlinkSync } from "node:fs";
import { companyName, matchingProfiles } from "../config/company-management.js";
import {
  ConfigError, defaultDocumentLanguage, keyEnvironment, parseProfileConfig, profileWithKey, type CompanyProfile, type Config,
} from "../config/index.js";
import { newKeyRef, type KeyStore, writePrivateFile } from "../config/key-store.js";
import { lockProfileFile, writeProfileFile } from "../config/profile-file.js";
import { createDeadline } from "../tukonta/client.js";
import { CompanyError, getCompany, verifyCompany } from "../tukonta/company.js";
import { editCodex } from "./codex-config.js";
import { conflictingKeys, companyKeyError, settingsChanged, setupError, SetupError, storageError, variableKeyError } from "./errors.js";
import { readText } from "./files.js";

export function legacyKeys(env: Record<string, string>, profiles: string | undefined) {
  const candidates = Object.entries(env).filter(([name]) => /^TUKONTA_KEY_[A-Za-z0-9_]+$/u.test(name) || name === "TUKONTA_API_KEY");
  if (!candidates.length) return;
  const config: Config = profiles === undefined ? { default: null, companies: {} } : parseProfileConfig(profiles);
  const variables = candidates.map(([variable, key]) => ({
    variable, key, bound: Object.entries(config.companies).filter(([, profile]) => profile.keyEnv === variable),
  })).filter(({ key, bound }) => bound.length || /^tuk_(?:test_.+|(?!test_).+)/u.test(key));
  if (variables.length) return { config, variables, env };
}

type LegacyKeys = NonNullable<ReturnType<typeof legacyKeys>>;

function uniqueName(companies: Config["companies"], base: string) {
  let name = base;
  for (let suffix = 2; Object.hasOwn(companies, name) || !companyName.safeParse(name).success; suffix++) {
    // Preserve space for the suffix even at the profile name length limit.
    name = base.slice(0, 149 - String(suffix).length) + "-" + suffix;
  }
  return name;
}

async function prepareMigration(path: string, { config, variables }: LegacyKeys, store: KeyStore, source: Config | undefined,
  lookup: typeof getCompany, verify: typeof verifyCompany) {
  const next = { ...config, companies: { ...config.companies } };
  const writes = new Map<string, { key: string; ref: string; newEntry: boolean }>();
  const touched = new Set<string>();
  const companyKeys = new Map<string, { variable: string; key: string }>();
  const context = createDeadline();
  let sourceDefault: string | undefined;
  let firstProduction: string | undefined;

  function checkCompanyKey(env: CompanyProfile["env"], companyId: string | number, variable: string, key: string) {
    const company = `${env}:${companyId}`;
    const earlier = companyKeys.get(company);
    if (earlier && earlier.key !== key) throw conflictingKeys(path, earlier.variable, variable);
    companyKeys.set(company, earlier ?? { variable, key });
  }

  async function hasMatchingStoredKey(name: string, profile: CompanyProfile, variable: string, key: string) {
    if (!profile.keyRef) return false;
    let stored: string | undefined;
    try {
      stored = await store.get(profile.keyRef);
    } catch (error) {
      throw new SetupError("read-key", t("migrate.couldNotReadSavedCompany"), [path], error);
    }
    if (!stored) return false;
    if (stored === key) return true;
    try {
      await verify(profileWithKey({ ...profile, name }, stored), context, { fresh: true });
    } catch (error) {
      if ((error instanceof ConfigError && error.code === "key_environment_mismatch") ||
        (error instanceof CompanyError && (error.status === 403 || ["unauthorized", "company_mismatch", "forbidden"].includes(error.code)))) {
        return false;
      }
      throw error;
    }
    const connection = name.includes(key) || name.includes(stored) ? t("hidden") : name;
    throw conflictingKeys(path, variable, t("errors.savedConnectionKey", { name: connection }));
  }

  function save(name: string, profile: CompanyProfile, key: string) {
    const ref = profile.keyRef ?? newKeyRef();
    if (Object.entries(next.companies).some(([other, p]) => other !== name && ref === p.keyRef)) {
      throw new SetupError("compare-key-refs", t("migrate.severalProfilesReferSameEntry"), [path]);
    }
    const updated = { ...profile, keyRef: ref };
    delete updated.keyEnv;
    next.companies[name] = updated;
    writes.set(name, { ref, key, newEntry: !Object.hasOwn(config.companies, name) || config.companies[name].keyRef === undefined });
  }

  for (const { variable, key, bound } of variables) {
    if (bound.length) {
      for (const [name, profile] of bound) {
        try {
          const { company } = await verify(profileWithKey({ ...profile, name }, key), context, { fresh: true });
          checkCompanyKey(profile.env, company.id, variable, key);
          await hasMatchingStoredKey(name, profile, variable, key);
        } catch (error) {
          if (error instanceof SetupError) throw error;
          throw companyKeyError(name, error, path);
        }
        save(name, next.companies[name], key);
        touched.add(name);
      }
      continue;
    }

    try {
      const env = keyEnvironment(key);
      const company = await lookup(profileWithKey({ name: variable, env }, key), context);
      checkCompanyKey(env, company.id, variable, key);
      const matches = matchingProfiles(next, env, company.id);
      const sources = source ? matchingProfiles(source, env, company.id).filter(([name]) => companyName.safeParse(name).success) : [];
      const original = sources.find(([name]) => name === source?.default) ?? sources[0];
      let name = matches[0]?.[0];
      let working = false;
      for (const [candidate, profile] of matches) {
        if (writes.has(candidate) || await hasMatchingStoredKey(candidate, profile, variable, key)) {
          name = candidate;
          working = true;
          break;
        }
      }
      if (!name) {
        const suffix = variable === "TUKONTA_API_KEY" ? "main" : variable.slice("TUKONTA_KEY_".length).toLowerCase();
        const base = original?.[0] ?? (companyName.safeParse(suffix).success ? suffix : "main");
        name = uniqueName(next.companies, base);
        // Only these settings cross from WSL. Both credentials and references are local to Windows.
        const settings = original?.[1];
        save(name, { env, expectedCompanyId: company.id, allowWrite: settings?.allowWrite ?? false,
          documentLanguage: settings?.documentLanguage ?? defaultDocumentLanguage,
          ...(settings?.requireElicitation !== undefined && { requireElicitation: settings.requireElicitation }) }, key);
      } else if (!working) {
        save(name, next.companies[name], key);
      }
      if (original && original[0] === source?.default) sourceDefault = name;
      if (env === "production") firstProduction ??= name;
      touched.add(name);
    } catch (error) {
      if (error instanceof SetupError) throw error;
      throw variableKeyError(variable, error, path);
    }
  }
  next.default ??= sourceDefault ?? firstProduction ?? [...touched][0];
  return { next, writes, touched };
}

export function scrubCodexKeys(before: string, codex: string, legacy: LegacyKeys) {
  const env = { ...legacy.env };
  for (const { variable } of legacy.variables) {
    delete env[variable];
    if (variable === "TUKONTA_API_KEY") {
      delete env.TUKONTA_ENV;
      delete env.TUKONTA_COMPANY_ID;
    }
  }
  try {
    return editCodex(before, { env });
  } catch (error) {
    throw new SetupError("scrub-legacy-keys", t("migrate.couldNotRemoveOldKeys"), [codex], error);
  }
}

export async function migrateCodexKeys(
  path: string, codex: string, before: string, profilesBefore: string | undefined, legacy: LegacyKeys, store: KeyStore,
  register: (migration: { before: string; scrubbed: string }) => void,
  source?: Config, lookup = getCompany, verify = verifyCompany,
) {
  const unchanged = () => {
    if (readText(codex) !== before || readText(path) !== profilesBefore) throw settingsChanged(codex, path);
  };
  return lockProfileFile(path, async (assertOwner) => {
    unchanged();
    const scrubbed = scrubCodexKeys(before, codex, legacy);
    const { next, touched, writes } = await prepareMigration(path, legacy, store, source, lookup, verify);
    const previousKeys = new Map<string, string | undefined>();
    let saved: string | undefined;
    try {
      unchanged();
      for (const { ref, key, newEntry } of writes.values()) {
        try {
          previousKeys.set(ref, newEntry ? undefined : await store.get(ref));
          assertOwner();
          await store.set(ref, key, { newEntry });
        } catch (error) {
          throw storageError(error, path);
        }
        try {
          if (await store.get(ref) !== key) throw new Error();
        } catch (error) {
          throw storageError(error, path, "read-saved-key");
        }
      }
      unchanged();
      if (writes.size || next.default !== legacy.config.default) {
        writeProfileFile(path, next, assertOwner);
        saved = JSON.stringify(next, null, 2) + "\n";
      }
      register({ before, scrubbed });
    } catch (error) {
      const failure = setupError(error, "migrate-keys", t("migrate.couldNotSaveCompanyProfiles"), path);
      if (saved !== undefined) {
        try {
          assertOwner();
          if (readText(path) !== saved) throw settingsChanged(path);
          if (profilesBefore === undefined) unlinkSync(path);
          else writePrivateFile(path, profilesBefore);
        } catch (restoreError) {
          failure.rollback.push(new SetupError("restore-profiles",
            t("migrate.couldNotRestoreCompanyProfiles"), [path], restoreError));
          throw failure;
        }
      }
      for (const [ref, key] of previousKeys) {
        try {
          assertOwner();
          if (key === undefined) await store.delete(ref);
          else if (await store.get(ref) !== key) await store.set(ref, key);
        } catch (restoreError) {
          failure.rollback.push(new SetupError("restore-key", t("migrate.couldNotRestorePreviousKey"),
            [path], restoreError));
        }
      }
      throw failure;
    }
    return [...touched].map((name) => ({ name, env: next.companies[name].env, allowWrite: next.companies[name].allowWrite }));
  });
}
