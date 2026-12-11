import { t } from "../i18n/index.js";
import { z } from "zod";

export const inputDate = z.string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, { error: () => t("inputDate.useYyyyMmDdDate") })
  .refine((value) => new Date(value).toJSON()?.slice(0, 10) === value, { error: () => t("inputDate.enterValidCalendarDate") });
