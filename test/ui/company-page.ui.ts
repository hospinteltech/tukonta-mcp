import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { openCompanyPage } from "../../src/config/company-page.js";
import type { Config } from "../../src/config/index.js";
import type { KeyStore } from "../../src/config/key-store.js";
import { languageName, languages, translate, type Language, type MessageKey } from "../../src/i18n/index.js";
import { en } from "../../src/i18n/locales/en.js";

const sandboxKey = "tuk_test_synthetic_ui_key";
const demo = { id: 101, business_name: "Compañía de demostración", cif: "B00000101" };
const fixture: Config = { default: null, companies: {}, language: "en" };
const sandbox = { env: "sandbox", expectedCompanyId: demo.id, keyEnv: "T49C_TEST_KEY" } as const;

let browser: Browser;
let page: Page;
let directory: string;
let path: string;
const handles: Awaited<ReturnType<typeof openCompanyPage>>[] = [];
const api = vi.fn<() => Promise<Response>>();

const readConfig = () => readFileSync(path, "utf8");
const field = (id: string) => page.locator("#" + id);
const chooseLanguage = (language: Language) => field("interfaceLanguage").selectOption(language);
const htmlLanguage = () => page.locator("html").getAttribute("lang");
const expectStatus = async (language: Language, key: MessageKey) => {
  await expect.poll(() => field("status").textContent()).toBe(translate(language, key));
};

async function open(original?: Parameters<typeof openCompanyPage>[0]["original"], proposedName?: string) {
  const keys = new Map<string, string>();
  const store: KeyStore = {
    async get(ref) { return keys.get(ref); },
    async set(ref, key) { keys.set(ref, key); },
    async delete(ref) { keys.delete(ref); },
  };
  const handle = await openCompanyPage({ path, store, expiresAt: Date.now() + 60_000, original, proposedName, complete: vi.fn() });
  handles.push(handle);
  await page.goto(handle.url);
  return handle;
}

async function check(key = sandboxKey) {
  await field("key").fill(key);
  await field("check").click();
  await field("preferences").waitFor();
}

beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "t49c-ui-"));
  path = join(directory, "config.json");
  writeFileSync(path, JSON.stringify(fixture));
  vi.stubEnv("TUKONTA_MCP_CONFIG", path);
  vi.stubEnv("TUKONTA_MCP_LANG", undefined);
  api.mockReset().mockImplementation(async () => Response.json(demo));
  vi.stubGlobal("fetch", api);
  page = await browser.newPage();
  page.setDefaultTimeout(5_000);
});

afterEach(async () => {
  for (const handle of handles.splice(0)) handle.close();
  await page?.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(directory, { recursive: true, force: true });
});

test.each(["add", "edit"])("shows the localized privacy notice before key entry in %s mode", async (mode) => {
  await open(mode === "edit" ? { ...sandbox, name: "Office" } : undefined);
  const notice = field("privacy");
  const link = notice.getByRole("link");
  for (const language of languages) {
    await chooseLanguage(language);
    const product = translate(language, "companyPage.productName");
    expect(await page.title()).toBe(product);
    expect(await page.getByRole("heading", { level: 1, name: product }).isVisible()).toBe(true);
    expect(await field("key").inputValue()).toBe("");
    expect(await notice.isVisible()).toBe(true);
    expect(await notice.getByRole("heading", { name: translate(language, "companyPage.dataPrivacy") }).isVisible()).toBe(true);
    for (const key of ["companyPage.privacyLocal", "companyPage.privacyResults",
      "companyPage.privacyProvider", "companyPage.privacyTerms"] as const) {
      expect(await notice.getByText(translate(language, key), { exact: true }).isVisible()).toBe(true);
    }
    expect(await link.isVisible()).toBe(true);
    expect(await link.textContent()).toBe(translate(language, "companyPage.privacyPolicy"));
  }
  expect(await link.getAttribute("href")).toBe("https://github.com/hospinteltech/tukonta-mcp/blob/main/PRIVACY.md");
  expect(await link.getAttribute("target")).toBe("_blank");
  expect(await link.getAttribute("rel")).toBe("noopener noreferrer");
  const controls = await page.locator("#privacy, #key, #check").evaluateAll((nodes) => nodes.map((node) => node.id));
  expect(controls).toEqual(["privacy", "key", "check"]);
  expect(api).not.toHaveBeenCalled();
});

test("switches from English to Spanish immediately without saving or reloading", async () => {
  await open();
  const before = readConfig();
  const heading = field("heading");
  expect(await htmlLanguage()).toBe("en");
  expect(await heading.textContent()).toBe(translate("en", "companyPage.connectCompany"));

  let navigations = 0;
  page.on("framenavigated", () => { navigations += 1; });
  await field("key").fill(sandboxKey);
  await chooseLanguage("es");

  expect(await htmlLanguage()).toBe("es");
  expect(await heading.textContent()).toBe(translate("es", "companyPage.connectCompany"));
  expect(await page.title()).toBe(translate("es", "companyPage.productName"));
  expect(await page.getByLabel(translate("es", "companyPage.interfaceLanguage")).inputValue()).toBe("es");
  expect(await page.getByLabel(translate("es", "companyPage.accessKey")).inputValue()).toBe(sandboxKey);
  for (const key of ["companyPage.check", "common.cancel"] as const) {
    expect(await page.getByRole("button", { name: translate("es", key), exact: true }).isVisible()).toBe(true);
  }
  expect(navigations).toBe(0);
  expect(readConfig()).toBe(before);
});

test("translates every marked element for each language and leaves no English labels in Spanish", async () => {
  await open();
  await check();
  for (const language of languages) {
    await chooseLanguage(language);
    expect(await htmlLanguage()).toBe(language);
    const labels = await page.locator("[data-t]").evaluateAll((elements) => elements.map((element) => ({
      key: (element as HTMLElement).dataset.t as MessageKey,
      text: element.textContent,
    })));
    expect(labels.length).toBeGreaterThan(0);
    for (const { key, text } of labels) {
      expect(text, key).toBe(translate(language, key));
    }
  }

  await chooseLanguage("es");
  const entries = Object.entries(en).filter(([key]) => key.startsWith("companyPage."));
  const spanish = new Set(entries.map(([key]) => translate("es", key as MessageKey)));
  const englishOnly = new Set(entries.map(([, value]) => value).filter((value) => !spanish.has(value)));
  const visibleLabels = await page.locator("main").evaluate((main) => {
    const labels = [];
    const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (node.parentElement?.checkVisibility() && !node.parentElement.closest("#interfaceLanguage option")) {
        labels.push(node.textContent?.trim());
      }
    }
    // The closed native select does not expose all its options as visible text.
    for (const option of main.querySelectorAll("select:not(#interfaceLanguage) option")) {
      labels.push(option.textContent?.trim());
    }
    return labels;
  });
  expect(visibleLabels.filter((label) => label && englishOnly.has(label))).toEqual([]);
});

test("checks and saves in Spanish, then opens the next page in Spanish", async () => {
  await open();
  const before = readConfig();
  await chooseLanguage("es");
  api.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await field("key").fill(sandboxKey);
  await field("check").click();
  await expectStatus("es", "companyPage.tukontaRejectedKeyCheckAnd");
  for (const language of ["eu", "ru", "en", "es"] as const) {
    await chooseLanguage(language);
    await expectStatus(language, "companyPage.tukontaRejectedKeyCheckAnd");
  }
  expect(api).toHaveBeenCalledTimes(1);
  await check();
  expect(await field("company").textContent()).toContain(translate("es", "companyPage.sandbox"));
  expect(await field("name").inputValue()).toBe(demo.business_name);
  await field("name").fill("  ");
  await field("save").click();
  await expectStatus("es", "companyPage.checkInformationYouEntered");
  await field("name").fill("Oficina");
  await field("language").selectOption("fr");
  await field("allowWrite").check();
  await field("requireElicitation").check();
  await field("makeDefault").check();
  expect(readConfig()).toBe(before);

  await chooseLanguage("eu");
  expect(await field("company").textContent()).toContain(translate("eu", "companyPage.sandbox"));
  await chooseLanguage("es");
  await field("save").click();
  await expectStatus("es", "companyPage.connectionSavedReturnChat");
  expect(JSON.parse(readConfig())).toMatchObject({
    language: "es", default: "Oficina",
    companies: { Oficina: { documentLanguage: "fr", allowWrite: true, requireElicitation: true } },
  });
  await open();
  expect(await htmlLanguage()).toBe("es");
  expect(await field("heading").textContent()).toBe(translate("es", "companyPage.connectCompany"));
  expect(await field("interfaceLanguage").inputValue()).toBe("es");
  expect(await field("interfaceLanguage").locator("option:checked").textContent()).toBe(languageName("es"));
});

test("cancels in Russian and leaves the English config intact", async () => {
  await open();
  const before = readConfig();
  await chooseLanguage("ru");
  await field("cancel").click();
  await expectStatus("ru", "companyPage.changesCanceledReturnChat");
  expect(readConfig()).toBe(before);
});

test("keeps the production check and form state while renaming a custom document language", async () => {
  const production = { ...sandbox, env: "production", documentLanguage: "nl" } as const;
  writeFileSync(path, JSON.stringify({ ...fixture, default: "Office", companies: { Office: production } }));
  await open({ ...production, name: "Office" });
  await check("tuk_synthetic_ui_production");
  await field("name").fill("Oficina");
  for (const id of ["allowWrite", "requireElicitation", "makeDefault"]) await field(id).check();
  const docLanguage = field("language");
  await docLanguage.selectOption("fr");

  await chooseLanguage("es");

  expect(await field("heading").textContent()).toBe(translate("es", "companyPage.companySettings"));
  expect(await field("help").textContent()).toBe(translate("es", "companyPage.enterNewKeyOrLeave"));
  expect(await field("company").textContent()).toContain(translate("es", "companyPage.production"));
  expect(await field("production").textContent()).toBe(translate("es", "companyPage.productionElicitation"));
  expect(await field("production").isVisible()).toBe(true);
  expect(await field("name").inputValue()).toBe("Oficina");
  for (const id of ["allowWrite", "requireElicitation", "makeDefault"]) expect(await field(id).isChecked()).toBe(true);
  expect(await docLanguage.inputValue()).toBe("fr");
  expect(await docLanguage.locator('option[value="nl"]').textContent())
    .toBe(new Intl.DisplayNames(["es"], { type: "language" }).of("nl"));
});

test("keeps the selected duplicate action and profile when changing languages", async () => {
  writeFileSync(path, JSON.stringify({ ...fixture, default: "Office", companies: { Office: sandbox, Other: sandbox } }));
  await open();
  await field("key").fill(sandboxKey);
  await field("check").click();
  await chooseLanguage("ru");
  await field("duplicate").selectOption("new");
  expect(await field("duplicate").locator("option:checked").textContent()).toBe("Добавить ещё одно подключение");
  await field("duplicate").selectOption("replace");
  await field("replaceProfile").selectOption("Other");
  await chooseLanguage("eu");
  expect(await field("duplicate").inputValue()).toBe("replace");
  expect(await field("duplicate").locator("option:checked").textContent()).toBe(translate("eu", "companyPage.replace"));
  expect(await field("replaceProfile").inputValue()).toBe("Other");
  expect(await field("company").textContent()).toContain(translate("eu", "companyPage.sandbox"));
});

test("retranslates the client-side status when the server is no longer reachable", async () => {
  const handle = await open();
  await chooseLanguage("es");
  handle.close();
  await field("cancel").click();
  await expectStatus("es", "common.linkExpired");
  await chooseLanguage("eu");
  await expectStatus("eu", "common.linkExpired");
});

test("rejects a stale check ID after checking a second key", async () => {
  await open();
  const verification = async (key: string) => {
    const checked = page.waitForResponse((response) =>
      response.request().method() === "POST" && response.request().postDataJSON().action === "check");
    await check(key);
    return (await (await checked).json()).checkId as string;
  };
  const old = await verification(sandboxKey);
  const recent = await verification(sandboxKey + "_second");
  expect(recent).not.toBe(old);
  const status = await page.evaluate(async (checkId) => {
    const result = await fetch(location.pathname, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "save", checkId, settings: {
        name: "Outdated", allowWrite: false, makeDefault: false, documentLanguage: "es",
      } }),
    });
    return result.status;
  }, old);
  expect(status).toBe(400);
  expect(JSON.parse(readConfig())).toEqual(fixture);

  await field("name").fill("Current");
  await field("save").click();
  await expectStatus("en", "companyPage.connectionSavedReturnChat");
  expect(JSON.parse(readConfig()).companies).toHaveProperty("Current");
});

test("checking an empty key during a new connection clears the previous check", async () => {
  await open();
  await check(sandboxKey);
  const verified = page.waitForResponse((response) =>
    response.request().method() === "POST" && response.request().postDataJSON().action === "check");
  await check(sandboxKey + "_second");
  const { checkId } = await (await verified).json();
  await field("check").click();
  await expectStatus("en", "companyPage.enterYourTukontaKey");
  expect(await field("preferences").isVisible()).toBe(false);
  const status = await page.evaluate(async (checkId) => {
    const result = await fetch(location.pathname, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "save", checkId, settings: {
        name: "Outdated", allowWrite: false, makeDefault: false, documentLanguage: "es",
      } }),
    });
    return result.status;
  }, checkId);
  expect(status).toBe(400);
  expect(JSON.parse(readConfig())).toEqual(fixture);
});

test.each([
  { change: "company", id: 102, key: sandboxKey + "_other", reset: true },
  { change: "environment", id: demo.id, key: "tuk_synthetic_ui_production", reset: true },
  { change: "same key", id: String(demo.id), key: sandboxKey, reset: false },
])("scopes new connection settings to the last verified company ($change)", async ({ id, key, reset }) => {
  await open(undefined, "Proposed");
  await check();
  expect(await field("name").inputValue()).toBe("Proposed");
  await field("name").fill("Custom");
  const flags = ["allowWrite", "requireElicitation", "makeDefault"];
  for (const flag of flags) await field(flag).check();
  api.mockResolvedValueOnce(Response.json({ ...demo, id, business_name: "Verified" }));
  await check(key);
  expect(await field("name").inputValue()).toBe(reset ? "Verified" : "Custom");
  for (const flag of flags) expect(await field(flag).isChecked()).toBe(!reset);
});

test("SEC-1: resets permissions when editing an unbound profile and verifying a different company", async () => {
  const original = { env: "sandbox", keyEnv: sandbox.keyEnv } as const;
  writeFileSync(path, JSON.stringify({ ...fixture, default: "Office", companies: { Office: original } }));
  await open({ ...original, name: "Office" });
  await check();
  const flags = ["allowWrite", "requireElicitation", "makeDefault"];
  for (const flag of flags) await field(flag).check();
  api.mockResolvedValueOnce(Response.json({ ...demo, id: 102 }));
  await check(sandboxKey + "_other");
  expect(await field("name").inputValue()).toBe("Office");
  for (const flag of flags) expect(await field(flag).isChecked()).toBe(false);
  await field("save").click();
  await expectStatus("en", "companyPage.connectionSavedReturnChat");
  expect(JSON.parse(readConfig()).companies.Office).toMatchObject({ expectedCompanyId: 102, allowWrite: false });
});
