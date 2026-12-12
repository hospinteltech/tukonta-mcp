import { quotedRecordText } from "./document-language.js";
import { t, formatDate } from "../i18n/index.js";
import { z } from "zod";
import { activityPeriodIssue } from "../tukonta/company.js";

const activitiesSchema = z.array(z.object({
  epigraph: z.string().trim().min(1).optional(), default: z.boolean().optional(),
  registration_date: z.unknown().optional(), deregistration_date: z.unknown().optional(),
}));

export function expenseActivityIssue(activities: unknown, date: string, requested?: string) {
  const entries = activitiesSchema.safeParse(activities).data ?? [];
  const only = entries.length === 1 ? entries[0] : undefined;
  const activity = requested ? entries.find((entry) => entry.epigraph === requested)
    : only ?? entries.find((entry) => entry.default);
  if (requested && !activity) return { error: t("invoiceFields.activityWasNotFoundCompany", { requested: quotedRecordText(requested) }) };
  if (!activity) return {};
  const epigraph = only ? undefined : requested;
  const effectiveEpigraph = activity.epigraph;
  const issue = activityPeriodIssue(activity, date);
  if (!issue) return { epigraph, effectiveEpigraph };
  const documentDate = formatDate(date);
  const limit = formatDate(issue.limit);
  if (issue.status === "before_activity") {
    return { epigraph, effectiveEpigraph, issue: {
      status: issue.status, activityStartDate: issue.limit,
      message: t("expenseActivity.documentDateCompanySActivity", { documentDate, formattedStart: limit }),
      question: t("expenseActivity.skipThisDocumentOrCreate", { formattedStart: limit }),
    } } as const;
  }
  return { epigraph, effectiveEpigraph, issue: {
    status: issue.status, activityEndDate: issue.limit,
    message: t("expenseActivity.documentDateAfterActivity", { documentDate, data: limit }),
    question: t("expenseActivity.skipThisDocument"),
  } } as const;
}
