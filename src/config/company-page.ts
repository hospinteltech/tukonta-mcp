import {
  t, currentLanguage, pageJson, languageName, languages, resolveLanguage, translate, withLanguage, type MessageKey,
} from "../i18n/index.js";
import { en } from "../i18n/locales/en.js";
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { z } from "zod";
import { CompanyError, getCompany } from "../tukonta/company.js";
import { openLoopbackPage } from "../write/loopback-page.js";
import { companySettings, CompanySettingsError, looksLikeKey, matchingProfiles, saveCompany } from "./company-management.js";
import {
  type CompanyProfile, ConfigError, defaultDocumentLanguage, keyEnvironment, loadConfig, profileWithKey, resolveProfile,
} from "./index.js";
import { KeyStoreError, type KeyStore } from "./key-store.js";

type Original = (CompanyProfile & { name: string }) | undefined;
type SavedCompany = {
  name: string;
  previousName?: string;
  company: Awaited<ReturnType<typeof getCompany>>;
  env: CompanyProfile["env"];
  keyCleanupFailed: boolean;
};
export type CompanyPageResult = { saved: SavedCompany } | { cancelled: true };

const requestLanguage = z.enum(languages).optional();
const languagePreference = z.object({ language: requestLanguage });
const inputSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("check"), key: z.string().trim().max(2048).regex(/^\S*$/u), language: requestLanguage }),
  z.strictObject({ action: z.literal("save"), checkId: z.uuid(), settings: companySettings }),
  z.strictObject({ action: z.literal("cancel"), language: requestLanguage }),
]);

function companyPage(nonce: string, original: Original, proposedName?: string): string {
  // Include errors that can arrive after the initial page render.
  const keys = new Set<MessageKey>([
    ...(Object.keys(en) as MessageKey[]).filter((key) => key.startsWith("companyPage.") || key.startsWith("companyManagement.")),
    "keyStore.couldNotOpenKeyStore",
  ]);
  const pageKey = (key: MessageKey) => {
    keys.add(key);
    return key;
  };
  const localized = (tag: string, key: MessageKey, attributes = "") =>
    `<${tag}${attributes} data-t="${pageKey(key)}">${t(key)}</${tag}>`;
  const heading = original ? "companyPage.companySettings" : "companyPage.connectCompany";
  const help = original ? "companyPage.enterNewKeyOrLeave" : "companyPage.enterYourTukontaKeyAnd";
  const languageOptions = languages.map((language) =>
    `<option value="${language}" lang="${language}"${language === currentLanguage() ? " selected" : ""}>${languageName(language)}</option>`).join("");
  const initial = pageJson({
    adding: !original,
    name: original && !looksLikeKey.test(original.name) ? original.name : proposedName ?? "",
    allowWrite: original?.allowWrite ?? false,
    requireElicitation: original?.requireElicitation ?? false,
    language: original?.documentLanguage ?? defaultDocumentLanguage,
  });

  return `<!doctype html>
<html lang="${currentLanguage()}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
${localized("title", "companyPage.productName")}
<style nonce="${nonce}">
  :root { color-scheme: light; font-family: system-ui, sans-serif; color: #172433; background: #f2f5f8; }
  body { margin: 0; padding: 2rem 1rem; }
  main { box-sizing: border-box; max-width: 40rem; margin: 2rem auto; padding: clamp(1.25rem, 5vw, 2rem); background: white; border: 1px solid #d5dfe8; border-radius: 1rem; }
  h1 { font-size: 1.5rem; line-height: 1.2; margin: 0 0 .75rem; }
  h2 { font-size: 1.2rem; margin: 0 0 .6rem; }
  #privacy { margin-bottom: 1.25rem; padding: 1rem; border-radius: .5rem; background: #edf3f9; font-size: .9375rem; }
  #privacy h2 { font-size: 1rem; }
  #privacy p { margin-bottom: .6rem; }
  #privacy a { color: #174b81; }
  p { line-height: 1.5; margin: 0 0 1rem; }
  button { padding: .65rem .9rem; font: inherit; font-weight: 650; color: #fff; background: #174b81; border: 0; border-radius: .5rem; cursor: pointer; }
  :focus-visible { outline: 3px solid #174b81; outline-offset: 3px; }
  button:disabled { opacity: .7; cursor: default; }
  label { display: block; margin: 0 0 .9rem; font-weight: 600; }
  input:not([type=checkbox]), select { display: block; font: inherit; font-weight: 400; box-sizing: border-box; width: 100%; margin-top: .35rem; padding: .55rem; border: 1px solid #7d8c9d; border-radius: .4rem; }
  input[type=checkbox] { accent-color: #174b81; }
  .actions { display: flex; flex-wrap: wrap; gap: .75rem; align-items: center; }
  .secondary { color: #174b81; background: #edf3f9; }
  #company { border: 1px solid #d5dfe8; border-radius: .5rem; background: #f2f5f8; padding: .85rem; margin-top: 1rem; overflow-wrap: anywhere; }
  #status { margin: 1rem 0 0; overflow-wrap: anywhere; }
  #status[data-error] { color: #a32224; }
  fieldset { border: 0; padding: 0; margin: 0; min-width: 0; }
  [hidden] { display: none; }
  @media (max-width: 480px) { body { padding: 1rem; } main { margin: 0 auto; } }
</style></head>
<body><main>
${localized("h1", "companyPage.productName")}
<label id="interfaceLanguageLabel">${localized("span", "companyPage.interfaceLanguage")} <select id="interfaceLanguage">${languageOptions}</select></label>
<section id="privacy" aria-labelledby="privacyHeading">
  ${localized("h2", "companyPage.dataPrivacy", ' id="privacyHeading"')}
  ${localized("p", "companyPage.privacyLocal")}
  ${localized("p", "companyPage.privacyResults")}
  ${localized("p", "companyPage.privacyProvider")}
  ${localized("p", "companyPage.privacyTerms")}
  ${localized("a", "companyPage.privacyPolicy", ' href="https://github.com/hospinteltech/tukonta-mcp/blob/main/PRIVACY.md" target="_blank" rel="noopener noreferrer"')}
</section>
${localized("h2", heading, ' id="heading"')}
${localized("p", help, ' id="help"')}
<form id="connection" autocomplete="off">
  <label>${localized("span", "companyPage.accessKey")} <input id="key" type="password" maxlength="2048" autocomplete="new-password" spellcheck="false" ${original ? "" : "required"}></label>
  <div class="actions">
    ${localized("button", "companyPage.check", ' id="check" type="submit"')}
    ${localized("button", "common.cancel", ' id="cancel" class="secondary" type="button"')}
  </div>
</form>
<p id="company" tabindex="-1" hidden><span id="companyIdentity"></span><span id="companyEnvironment"></span></p>
<form id="preferences" hidden>
  <label id="duplicateBlock" hidden>${localized("span", "companyPage.duplicate")}
    <select id="duplicate">
      ${localized("option", "companyPage.chooseAction", ' value=""')}
      ${localized("option", "companyPage.replace", ' value="replace"')}
      ${localized("option", "companyPage.addAnother", ' value="new"')}
    </select>
  </label>
  <label id="replaceBlock" hidden>${localized("span", "companyPage.chooseReplacement")}
    <select id="replaceProfile"></select>
  </label>
  <fieldset id="settings">
    <label>${localized("span", "companyPage.chatName")} <input id="name" maxlength="150" required></label>
    <label><input id="allowWrite" type="checkbox"> ${localized("span", "companyPage.allowWrite")}</label>
    <label><input id="requireElicitation" type="checkbox" aria-describedby="elicitationHelp"> ${localized("span", "companyPage.requireElicitation")}</label>
    ${localized("p", "companyPage.elicitationHelp", ' id="elicitationHelp"')}
    ${localized("p", "companyPage.productionElicitation", ' id="production" hidden')}
    <label>${localized("span", "companyPage.documentLanguage")} <select id="language">
      ${localized("option", "companyPage.spanish", ' value="es"')}
      ${localized("option", "companyPage.english", ' value="en"')}
      ${localized("option", "companyPage.russian", ' value="ru"')}
      ${localized("option", "companyPage.catalan", ' value="ca"')}
      ${localized("option", "companyPage.basque", ' value="eu"')}
      ${localized("option", "companyPage.galician", ' value="gl"')}
      ${localized("option", "companyPage.french", ' value="fr"')}
      ${localized("option", "companyPage.german", ' value="de"')}
      ${localized("option", "companyPage.italian", ' value="it"')}
      ${localized("option", "companyPage.portuguese", ' value="pt"')}
      ${localized("option", "companyPage.ukrainian", ' value="uk"')}
    </select></label>
    <label><input id="makeDefault" type="checkbox"> ${localized("span", "companyPage.makeDefault")}</label>
  </fieldset>
  ${localized("button", "companyPage.save", ' id="save" type="submit"')}
</form>
<p id="status" role="status" aria-live="polite"></p>
<script nonce="${nonce}">
  const initial = ${initial};
  const get = id => document.getElementById(id);
  const connection = get("connection");
  const preferences = get("preferences");
  const company = get("company");
  const key = get("key");
  const check = get("check");
  const save = get("save");
  const cancel = get("cancel");
  const duplicate = get("duplicate");
  const replaceProfile = get("replaceProfile");
  const name = get("name");
  const status = get("status");
  const language = get("language");
  const interfaceLanguage = get("interfaceLanguage");
  const companyEnvironment = get("companyEnvironment");
  get("allowWrite").checked = initial.allowWrite;
  get("requireElicitation").checked = initial.requireElicitation;
  let customLanguage;
  if (![...language.options].some(option => option.value === initial.language)) {
    customLanguage = new Option(initial.language, initial.language);
    language.add(customLanguage);
  }
  language.value = initial.language;
  name.value = initial.name;
  let hasMatches = false;
  let checkId;
  let lastCompany;
  function applyLanguage(language) {
    document.documentElement.lang = language;
    for (const element of document.querySelectorAll("[data-t]")) {
      element.textContent = messages[language][element.dataset.t];
    }
    if (customLanguage) {
      const display = new Intl.DisplayNames([language], { type: "language" });
      let label;
      try { label = display.of(customLanguage.value); }
      catch { /* The configuration can contain codes that Intl does not recognize. */ }
      customLanguage.textContent = label || customLanguage.value;
    }
  }
  function setText(element, key) {
    element.dataset.t = key;
    element.textContent = messages[interfaceLanguage.value][key];
  }
  function show(message) {
    delete status.dataset.t;
    status.removeAttribute("data-error");
    status.textContent = message;
  }
  function showTranslated(key, error = false) {
    status.toggleAttribute("data-error", error);
    setText(status, key);
  }
  function showError(error) {
    const key = error instanceof Error && Object.hasOwn(messages[interfaceLanguage.value], error.message)
      ? error.message : ${pageJson(pageKey("companyPage.couldNotCompleteActionCheck"))};
    showTranslated(key, true);
  }
  async function submit(payload) {
    const response = await fetch(location.pathname, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
    }).catch(() => { throw new Error(${pageJson(pageKey("common.linkExpired"))}); });
    if (!response.ok) {
      if (response.status === 404 || response.status === 410) {
        throw new Error(${pageJson(pageKey("common.linkExpired"))});
      }
      const payload = await response.json().catch(() => null);
      throw new Error(payload?.error);
    }
    return response.json();
  }
  function busy(value) {
    check.disabled = cancel.disabled = key.disabled = interfaceLanguage.disabled = value;
    save.disabled = value || (hasMatches && !duplicate.value);
  }
  function chooseDuplicate() {
    const replace = hasMatches && duplicate.value === "replace";
    get("replaceBlock").hidden = !replace;
    get("settings").hidden = get("settings").disabled = replace || (hasMatches && !duplicate.value);
    save.disabled = hasMatches && !duplicate.value;
  }
  function finish(message) {
    key.value = "";
    get("help").hidden = get("interfaceLanguageLabel").hidden = connection.hidden = preferences.hidden = true;
    show(message);
  }
  key.addEventListener("input", () => {
    checkId = undefined;
    preferences.hidden = company.hidden = true;
  });
  duplicate.addEventListener("change", chooseDuplicate);
  connection.addEventListener("submit", async event => {
    event.preventDefault();
    checkId = undefined;
    preferences.hidden = company.hidden = true;
    busy(true);
    showTranslated(${pageJson(pageKey("companyPage.checking"))});
    try {
      const result = await submit({ action: "check", key: key.value, language: interfaceLanguage.value });
      checkId = result.checkId;
      key.value = "";
      key.required = false;
      get("companyIdentity").textContent = result.name + " · NIF " + result.nif + " · ";
      setText(companyEnvironment, result.env === "sandbox"
        ? ${pageJson(pageKey("companyPage.sandbox"))} : ${pageJson(pageKey("companyPage.production"))});
      company.hidden = false;
      const identity = result.env + ":" + String(result.companyId);
      if (lastCompany !== undefined && lastCompany !== identity) {
        if (initial.adding) name.value = result.name;
        get("allowWrite").checked = initial.allowWrite;
        get("requireElicitation").checked = initial.requireElicitation;
        get("makeDefault").checked = false;
      } else if (!name.value) name.value = result.name;
      lastCompany = identity;
      get("production").hidden = result.env !== "production";
      hasMatches = result.matches.length > 0;
      get("duplicateBlock").hidden = !hasMatches;
      duplicate.value = "";
      replaceProfile.replaceChildren(...result.matches.map(profile => new Option(profile, profile)));
      chooseDuplicate();
      preferences.hidden = false;
      show("");
      company.focus();
    } catch (error) {
      key.value = "";
      showError(error);
    } finally { busy(false); }
  });
  preferences.addEventListener("submit", async event => {
    event.preventDefault();
    busy(true);
    showTranslated(${pageJson(pageKey("companyPage.saving"))});
    try {
      const result = await submit({ action: "save", checkId, settings: {
        name: duplicate.value === "replace" ? replaceProfile.value : name.value, documentLanguage: language.value, allowWrite: get("allowWrite").checked,
        requireElicitation: get("requireElicitation").checked, makeDefault: get("makeDefault").checked,
        language: interfaceLanguage.value, duplicate: duplicate.value || undefined, replaceProfile: replaceProfile.value || undefined,
      } });
      finish(result.message);
    } catch (error) {
      showError(error);
      busy(false);
    }
  });
  cancel.addEventListener("click", async () => {
    busy(true);
    try { finish((await submit({ action: "cancel", language: interfaceLanguage.value })).message); }
    catch (error) { showError(error); busy(false); }
  });
  const messages = ${pageJson(Object.fromEntries(languages.map((language) => [
    language, Object.fromEntries([...keys].map((key) => [key, translate(language, key)])),
  ])))};
  applyLanguage(interfaceLanguage.value);
  interfaceLanguage.addEventListener("change", () => applyLanguage(interfaceLanguage.value));
</script></main></body></html>`;
}

async function readInput(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > 8_192) return undefined;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    return undefined;
  }
}

function pageError(error: unknown): MessageKey {
  if (error instanceof CompanySettingsError) return error.key;
  if (error instanceof KeyStoreError) return "keyStore.couldNotOpenKeyStore";
  if (error instanceof ConfigError && error.code === "key_environment_mismatch") {
    return "companyPage.keyBelongsDifferentEnvironmentOr";
  }
  if (error instanceof CompanyError && error.code === "unauthorized") return "companyPage.tukontaRejectedKeyCheckAnd";
  return "companyPage.couldNotCompleteActionCheck";
}

export async function openCompanyPage({
  path, store, expiresAt, original, proposedName, complete,
}: {
  path: string; store: KeyStore; expiresAt: number; original?: Original; proposedName?: string;
  complete: (result: CompanyPageResult) => void;
}) {
  const signal = AbortSignal.timeout(Math.max(1, expiresAt - Date.now()));
  let verified: {
    checkId: string; company: SavedCompany["company"]; env: CompanyProfile["env"]; key: string; replaceKey: boolean;
    matches: ReturnType<typeof matchingProfiles>;
  } | undefined;
  const json = (data: unknown, keepOpen = false) =>
    ({ status: 200 as const, message: JSON.stringify(data), continue: keepOpen, json: true });
  const invalid = (error: MessageKey, status: 400 | 415 = 400) =>
    ({ status, message: JSON.stringify({ error }), json: true });
  const pageLanguage = resolveLanguage({ path });
  const page = await withLanguage(pageLanguage, () => openLoopbackPage(expiresAt, (nonce) => companyPage(nonce, original, proposedName), async (request) => {
    if (request.headers["content-type"] !== "application/json") {
      return invalid("companyPage.thisActionUnavailable", 415);
    }
    const payload = await readInput(request);
    const languageSource = payload && typeof payload === "object" && "action" in payload &&
      payload.action === "save" && "settings" in payload ? payload.settings : payload;
    const language = languagePreference.safeParse(languageSource).data?.language;
    return withLanguage(language ?? pageLanguage, async () => {
      if (payload && typeof payload === "object" && "action" in payload && payload.action === "check") verified = undefined;
      const input = inputSchema.safeParse(payload);
      if (!input.success) return invalid("companyPage.checkInformationYouEntered");
      try {
        if (Date.now() >= expiresAt) throw new CompanySettingsError("common.linkExpired");
        if (input.data.action === "cancel") {
          verified = undefined;
          withLanguage(pageLanguage, () => complete({ cancelled: true }));
          return json({ message: t("companyPage.changesCanceledReturnChat") });
        }
        if (input.data.action === "check") {
          const replaceKey = input.data.key !== "";
          const key = input.data.key ||
            (original && (await resolveProfile(original.name, { store, allowUnbound: true })).apiKey);
          if (!key) return invalid("companyPage.enterYourTukontaKey");
          const env = keyEnvironment(key);
          if (original && original.env !== env) throw new ConfigError("key_environment_mismatch");
          const company = await getCompany(profileWithKey({ name: original?.name ?? "", env }, key), { signal, deadline: expiresAt });
          if (original?.expectedCompanyId !== undefined && String(original.expectedCompanyId) !== String(company.id)) {
            return invalid("companyPage.keyBelongsDifferentTukontaCompany");
          }
          const matches = original ? [] : matchingProfiles(loadConfig(path, true), env, company.id);
          if ([company.id, company.business_name, company.cif, ...matches.map(([name]) => name)]
            .some((value) => String(value).includes(key) || looksLikeKey.test(String(value)))) {
            return invalid("companyPage.tukontaReturnedCompanyDetailsThat");
          }
          const checkId = randomUUID();
          verified = { checkId, company, env, key, replaceKey, matches };
          return json({ checkId, companyId: company.id, name: company.business_name, nif: company.cif, env, matches: matches.map(([name]) => name) }, true);
        }
        if (verified?.checkId !== input.data.checkId) return invalid("companyPage.clickCheckFirst");
        if (Object.values(input.data.settings).some((value) =>
          typeof value === "string" && (value.includes(verified!.key) || looksLikeKey.test(value)))) {
          return invalid("companyPage.enterAccessKeyOnlyKey");
        }
        const { company, env } = verified;
        const saved = await saveCompany(path, store, { ...verified, companyId: company.id }, input.data.settings, original, signal);
        verified = undefined;
        withLanguage(resolveLanguage({ path }), () => complete({ saved: { ...saved, company, env } }));
        return json({ message: t("companyPage.connectionSavedReturnChat") });
      } catch (error) {
        return invalid(pageError(error));
      }
    });
  }));
  return { url: page.url, close() { verified = undefined; page.close(); } };
}
