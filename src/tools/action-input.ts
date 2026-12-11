import { t } from "../i18n/index.js";
import type { z } from "zod";
import { hideApiKeys } from "./context.js";

export function withoutAction<Input extends { action: string }>(input: Input): Omit<Input, "action"> {
  const fields = { ...input };
  Reflect.deleteProperty(fields, "action");
  return fields;
}

export function actionInput<Branch extends z.ZodObject>(schema: Branch): Branch {
  const priorError: z.core.$ZodErrorMap | undefined = schema.def.error as z.core.$ZodErrorMap | undefined;
  const error: z.core.$ZodErrorMap = (issue) => {
    if (issue.code === "unrecognized_keys" && issue.input && typeof issue.input === "object" && "action" in issue.input) {
      const keys = issue.keys.map((key) => hideApiKeys(key));
      const fields = keys.length > 1 ? t("actionInput.fieldsAreUnnecessary", { value: keys.join(", ") }) : t("actionInput.fieldUnnecessary", { value: keys[0] });
      return t("actionInput.action", { action: String(issue.input.action), fields });
    }
    return priorError?.(issue);
  };
  return schema.clone({ ...schema.def, error });
}
