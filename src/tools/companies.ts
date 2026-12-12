import { quotedRecordText } from "../write/document-language.js";
import { t } from "../i18n/index.js";
import type { StaticToolServer } from "./static-server.js";
import { z } from "zod";
import { listProfiles, noCompaniesMessage } from "../config/index.js";
import { companyActivities, companySeries } from "../tukonta/company.js";
import { companyContext, type createCompanyScope, readOnlyAnnotations, toolError, toolResult } from "./context.js";

const vatRegimes = () => new Map([
  ["general", t("companies.generalScheme")], ["simplified", t("companies.simplifiedScheme")], ["surcharge", t("common.equivalenceSurcharge")],
  ["agriculture", t("companies.agriculturalScheme")], ["exempt", t("companies.vatExempt")],
]);

export function registerCompanyTools(server: StaticToolServer, { describe, withCompany }: ReturnType<typeof createCompanyScope>): void {
  server.addTool("list_companies", {
    title: "List connected companies",
    description: "Companies, environments, document language and write access.",
    annotations: { ...readOnlyAnnotations, openWorldHint: false },
    inputSchema: z.strictObject({}),
  }, () => {
    try {
      const { defaultProfile, profiles } = listProfiles();
      const selected = profiles.find((profile) => profile.name === defaultProfile);
      const context = selected === undefined ? companyContext() : describe(selected).context;
      const company = context.companyName === null ? t("companies.companyStillUnverified") : quotedRecordText(context.companyName);
      const hasProduction = profiles.some((profile) => profile.env === "production");
      const settings = profiles.map(({ name, env, allowWrite, documentLanguage }) =>
        t("companies.environmentLanguage", {
          name,
          value: env === "sandbox" ? t("common.sandbox") : t("common.production"),
          value2: allowWrite ? t("companies.writesEnabled") : t("companies.readOnly"),
          documentLanguage,
        })).join(", ");
      const summary = selected === undefined ? noCompaniesMessage() : t("companies.tukontaProfilesDefault", {
        value: profiles.length,
        defaultProfile,
        env: context.env,
        company,
        settings,
      });
      const reasons: string[] = [];
      const connected = profiles.map(({ expectedCompanyId, ...profile }) => {
        const { binding, reason } = describe({ ...profile, expectedCompanyId });
        if (reason) reasons.push(`${profile.name} — ${reason}`);
        return { ...profile, binding };
      });
      const heading = hasProduction ? t("companies.listIncludesProductionProfiles", { summary }) : summary;
      return toolResult([heading, ...reasons].join("\n"), { context, defaultProfile, profiles: connected }, hasProduction);
    } catch (error) {
      return toolError(error);
    }
  });

  server.addTool("get_company", {
    title: "Show company details",
    description: "Company details, invoice series and activities.",
    annotations: readOnlyAnnotations,
    inputSchema: z.strictObject({
      profile: z.string().optional(),
    }),
  }, ({ profile }, { mcpReq: { signal } }) => withCompany(profile, signal, ({ context, company, rateLimits, fetchedAt }) => {
    const series = companySeries.safeParse(company.series).data ?? [];
    const seriesText = series.map(({ name, default: primary }) =>
      primary ? t("companies.default", { name: quotedRecordText(name) }) : quotedRecordText(name));
    const activities = companyActivities.safeParse(company.activities).data ?? [];
    const details = activities.map(({ name, epigraph, vat_regime, default: primary }) =>
      t("companies.vatScheme", {
        value: name?.trim() ? quotedRecordText(name.trim()) : t("companies.unnamed"),
        epigraph: quotedRecordText(epigraph),
        value2: primary ? t("companies.primaryActivity") : "",
        value3: vatRegimes().get(vat_regime ?? "") ?? (vat_regime ? quotedRecordText(vat_regime) : t("companies.unspecified")),
      }));
    const summary = t("companies.companyIdNif", {
      business_name: quotedRecordText(company.business_name),
      env: context.env,
      id: quotedRecordText(String(company.id)),
      cif: quotedRecordText(company.cif),
    });
    return toolResult([summary, ...(seriesText.length ? [t("companies.invoiceSeries", { value: seriesText.join(", ") })] : []), ...details].join("\n"), {
      context, company, rateLimits, fetchedAt,
    });
  }, { fresh: true }));
}
