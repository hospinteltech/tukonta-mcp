import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolveProfilePath } from "../config/profile-path.js";
import type { MessageKey } from "./locales/en.js";
import { locales } from "./locales/index.js";

export type { MessageKey };

export type Language = keyof typeof locales;
export const languages = Object.keys(locales) as [Language, ...Language[]];
export const languageName = (language: Language) => locales[language]["language.name"];

const active = new AsyncLocalStorage<Language>();
export const withLanguage = <T>(language: Language, run: () => T): T => active.run(language, run);
export const currentLanguage = (): Language => active.getStore() ?? resolveLanguage();

export function supportedLanguage(value: string): Language {
  const language = value.trim().toLowerCase().split(/[-_.@]/, 1)[0];
  return Object.hasOwn(locales, language) ? language as Language : "en";
}

export function resolveLanguage({
  env = process.env,
  path = resolveProfilePath(process.platform, homedir(), env.TUKONTA_MCP_CONFIG).path,
  setup = false,
  systemLocale = Intl.DateTimeFormat().resolvedOptions().locale,
}: { env?: NodeJS.ProcessEnv; path?: string; setup?: boolean; systemLocale?: string } = {}): Language {
  if (env.TUKONTA_MCP_LANG !== undefined) return supportedLanguage(env.TUKONTA_MCP_LANG);
  try {
    const profile = JSON.parse(readFileSync(path, "utf8")) as { language?: unknown } | null;
    if (profile?.language !== undefined) {
      return typeof profile.language === "string" ? supportedLanguage(profile.language) : "en";
    }
  } catch {
    // Config loading reports unreadable or malformed profiles with the available default language.
  }
  const shellLocale = setup ? env.LC_ALL || env.LC_MESSAGES || env.LANG : undefined;
  return supportedLanguage(shellLocale ?? systemLocale);
}

type Params = Readonly<Record<string, string | number | boolean | null | undefined>>;
export function translate(language: Language, key: MessageKey, params: Params = {}): string {
  return locales[language][key].replace(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/gu, (placeholder, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : placeholder);
}

export const t = (key: MessageKey, params?: Params): string => translate(currentLanguage(), key, params);
export const formatDocumentNumber = (number: string | number): string => t("common.number", { number });

export function pluralKey(keys: { other: MessageKey } & Partial<Record<Intl.LDMLPluralRule, MessageKey>>, count: number) {
  return keys[new Intl.PluralRules(currentLanguage()).select(count)] ?? keys.other;
}

const formatLocales: Record<Language, string> = {
  en: "en-GB",
  es: "es-ES",
  eu: "eu-ES",
  ru: "ru",
};

const formatLocale = () => formatLocales[currentLanguage()];

export const formatNumber = (value: number, options?: Intl.NumberFormatOptions) =>
  new Intl.NumberFormat(formatLocale(), options).format(value);

export const formatDecimal = (value: number, style: "decimal" | "percent" = "decimal") =>
  formatNumber(value, { style, maximumSignificantDigits: 15 });

export function formatDate(value: string | Date | number, options: Intl.DateTimeFormatOptions = { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "UTC" }) {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? String(value) : new Intl.DateTimeFormat(formatLocale(), options).format(date);
}

export const pageJson = (value: unknown) => JSON.stringify(value).replaceAll("<", "\\u003c");
