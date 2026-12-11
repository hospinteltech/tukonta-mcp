import { t, languages, type MessageKey } from "../i18n/index.js";
import { z } from "zod";
import {
  type CompanyProfile, type Config, documentLanguageSchema, getProfileSettings, loadConfig,
} from "./index.js";
import { newKeyRef, type KeyStore } from "./key-store.js";
import { lockProfileFile, writeProfileFile } from "./profile-file.js";

export const looksLikeKey = /tuk_[a-z0-9_-]+/iu;
export const companyName = z.string().trim().min(1).max(150).refine((value) =>
  !looksLikeKey.test(value) && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) &&
  !["__proto__", "constructor", "prototype"].includes(value),
);

export const companySettings = z.strictObject({
  name: companyName,
  allowWrite: z.boolean(),
  requireElicitation: z.boolean().optional(),
  documentLanguage: documentLanguageSchema,
  language: z.enum(languages).optional(),
  makeDefault: z.boolean(),
  duplicate: z.enum(["new", "replace"]).optional(),
  replaceProfile: companyName.optional(),
});

export class CompanySettingsError extends Error {
  constructor(readonly key: MessageKey) {
    super(t(key));
  }
}

export function matchingProfiles(config: Config, env: CompanyProfile["env"], companyId: string | number) {
  return Object.entries(config.companies).filter(([, profile]) =>
    profile.env === env && String(profile.expectedCompanyId) === String(companyId));
}

function unchanged(profile: CompanyProfile, previous: CompanyProfile) {
  return JSON.stringify(profile) === JSON.stringify(previous);
}

async function commit(
  path: string, store: KeyStore, next: Config, assertOwner: () => void,
  install?: { ref: string; key: string }, drop?: string,
) {
  assertOwner();
  try {
    if (install) await store.set(install.ref, install.key);
    writeProfileFile(path, next, assertOwner);
  } catch (error) {
    if (install) {
      try {
        assertOwner();
        await store.delete(install.ref);
      } catch {
        // The unpublished entry can be left unused. Preserve the original failure.
      }
    }
    throw error;
  }

  if (drop && !Object.values(next.companies).some(({ keyRef }) => keyRef === drop)) {
    try {
      assertOwner();
      await store.delete(drop);
    } catch {
      return true;
    }
  }
  return false;
}

type Settings = z.infer<typeof companySettings>;
type Connection = {
  env: CompanyProfile["env"];
  companyId: string | number;
  key: string;
  replaceKey: boolean;
  matches: ReturnType<typeof matchingProfiles>;
};

export async function saveCompany(
  path: string, store: KeyStore, verified: Connection, settings: Settings,
  original: (CompanyProfile & { name: string }) | undefined, signal: AbortSignal,
) {
  return lockProfileFile(path, async (assertOwner) => {
    signal.throwIfAborted();
    const config = loadConfig(path, true);
    const matches = original ? [] : matchingProfiles(config, verified.env, verified.companyId);
    if (!original && JSON.stringify(verified.matches) !== JSON.stringify(matches)) {
      throw new CompanySettingsError("companyManagement.listConnectionsChangedClickCheck");
    }
    if (matches.length && !settings.duplicate) {
      throw new CompanySettingsError("companyManagement.chooseWhetherUpdateExistingConnection");
    }
    const replace = matches.length > 0 && settings.duplicate === "replace";
    const source = original ?? (replace && matches.some(([name]) => name === settings.replaceProfile)
      ? getProfileSettings(settings.replaceProfile, config) : undefined);
    if (replace && !source) throw new CompanySettingsError("companyManagement.chooseConnectionWhoseKeyYou");
    if (original && !unchanged(getProfileSettings(original.name, config), original)) {
      throw new CompanySettingsError("companyManagement.settingsChangedOpenCompanySettings");
    }
    const name = replace ? source!.name : settings.name;
    if (name !== source?.name && Object.hasOwn(config.companies, name)) {
      throw new CompanySettingsError("companyManagement.thisNameAlreadyUseEnter");
    }
    const nextProfile: CompanyProfile = { ...source, env: verified.env, expectedCompanyId: verified.companyId };
    // name belongs to the lookup result, not the file. Preserve an unrelated field with that name.
    delete nextProfile.name;
    if (source && Object.hasOwn(config.companies[source.name], "name")) {
      nextProfile.name = config.companies[source.name].name;
    }
    delete nextProfile.testRecipient;
    if (!replace) {
      if (!verified.replaceKey && ((settings.allowWrite && !source?.allowWrite) ||
        (settings.requireElicitation === false && source?.requireElicitation))) {
        throw new CompanySettingsError("companyPage.enterKeyToChangeWriteSettings");
      }
      nextProfile.allowWrite = settings.allowWrite;
      if (settings.requireElicitation !== undefined) nextProfile.requireElicitation = settings.requireElicitation;
      nextProfile.documentLanguage = settings.documentLanguage;
    }
    const install = !original || verified.replaceKey ? { ref: newKeyRef(), key: verified.key } : undefined;
    if (install) {
      nextProfile.keyRef = install.ref;
      delete nextProfile.keyEnv;
    }
    const companies = { ...config.companies };
    if (source) delete companies[source.name];
    companies[name] = nextProfile;
    const defaultProfile = config.default === null || (source && config.default === source.name) ||
      (!replace && settings.makeDefault) ? name : config.default;
    const drop = install ? source?.keyRef : undefined;
    signal.throwIfAborted();
    const keyCleanupFailed = await commit(path, store, {
      ...config, default: defaultProfile, companies, ...(settings.language && { language: settings.language }),
    }, assertOwner, install, drop);
    return { name, previousName: source?.name, keyCleanupFailed };
  });
}

export async function removeCompany(
  path: string, store: KeyStore, previous: CompanyProfile & { name: string }, nextDefault: string | null, signal: AbortSignal,
) {
  return lockProfileFile(path, async (assertOwner) => {
    signal.throwIfAborted();
    const config = loadConfig(path);
    const current = getProfileSettings(previous.name, config);
    const companies = { ...config.companies };
    delete companies[previous.name];
    const isDefault = config.default === previous.name;
    if (!unchanged(current, previous) || (isDefault
      ? nextDefault === null ? Object.keys(companies).length > 0 : !Object.hasOwn(companies, nextDefault)
      : nextDefault !== null)) {
      throw new CompanySettingsError("companyManagement.listConnectionsChangedRequestRemoval");
    }
    return commit(path, store, { ...config, default: isDefault ? nextDefault : config.default, companies },
      assertOwner, undefined, current.keyRef);
  });
}

export async function setDefaultCompany(path: string, name: string, signal: AbortSignal) {
  return lockProfileFile(path, async (assertOwner) => {
    signal.throwIfAborted();
    const config = loadConfig(path);
    const profile = getProfileSettings(name, config);
    if (config.default !== name) writeProfileFile(path, { ...config, default: name }, assertOwner);
    return profile;
  });
}
