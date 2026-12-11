import { t } from "../i18n/index.js";
import type { Tool } from "@modelcontextprotocol/server";
import { z } from "zod";

type Schema = z.core.JSONSchema.JSONSchema;
type Properties = NonNullable<Schema["properties"]>;

function projectObjects(branches: Schema[]) {
  const actions: string[] = [];
  const fields = new Map<string, Map<string, Schema>>();
  for (const branch of branches) {
    for (const [name, field] of Object.entries(branch.properties ?? {})) {
      if (typeof field !== "object") continue;
      if (name === "action") {
        for (const action of field.enum ?? [field.const]) {
          if (typeof action === "string") actions.push(action);
        }
        continue;
      }
      const variants = fields.get(name) ?? new Map();
      variants.set(JSON.stringify(field), field);
      fields.set(name, variants);
    }
  }

  const properties: Properties = actions.length ? { action: { enum: actions } } : {};
  for (const [name, variants] of fields) {
    const choices = [...variants.values()];
    properties[name] = choices.length === 1 ? choices[0] : { anyOf: choices };
  }
  const required = (branches[0].required ?? []).filter((name) =>
    branches.every((branch) => branch.required?.includes(name)));
  return { properties, required };
}

export function toolInputSchema(input: z.ZodType): Tool["inputSchema"] {
  const schema = z.toJSONSchema(input, {
    io: "input",
    target: "draft-2020-12",
    reused: "inline",
    cycles: "throw",
    override: ({ jsonSchema }) => {
      // Zod enforces the full constraints when the client calls the tool.
      if (jsonSchema.format === "uuid") delete jsonSchema.pattern;
      if (jsonSchema.const !== undefined || jsonSchema.enum) delete jsonSchema.type;
      delete jsonSchema.minLength;
      delete jsonSchema.minimum;
      delete jsonSchema.maximum;
      delete jsonSchema.exclusiveMinimum;
      delete jsonSchema.minItems;
      if (jsonSchema.properties?.action === undefined) delete jsonSchema.additionalProperties;

      // List each field once. The registered Zod schema still checks combinations.
      const alternatives = jsonSchema.oneOf ?? jsonSchema.anyOf;
      if (alternatives?.every((branch) => branch.type === "object" && branch.properties)) {
        const { properties, required } = projectObjects(alternatives);
        delete jsonSchema.oneOf;
        delete jsonSchema.anyOf;
        jsonSchema.type = "object";
        jsonSchema.properties = properties;
        if (required.length) jsonSchema.required = required;
      }
    },
  });
  if (schema.type !== "object") throw new Error(t("inputSchema.toolSchemaMustDescribeObject"));
  return { type: "object", properties: (schema.properties ?? {}) as Tool["inputSchema"]["properties"], required: schema.required ?? [] };
}
