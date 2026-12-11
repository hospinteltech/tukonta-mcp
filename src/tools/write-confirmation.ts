import { t } from "../i18n/index.js";
import { acceptedContent, inputRequired, type ClientCapabilities, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { ConfigError } from "../config/index.js";
import { TukontaError } from "../tukonta/client.js";
import { CompanyError } from "../tukonta/company.js";
import { quotedRecordText } from "../write/document-language.js";
import { euros } from "../write/invoice-draft.js";
import { JournalError } from "../write/pending.js";
import { type CompanyCall, type CompanyContext, errorFields, toolResult } from "./context.js";

type ConfirmationMethod = "elicitation" | "chat";
export const tokenLifetime = 5 * 60_000;
export const rejectedStatuses = new Set([400, 401, 403, 404, 409, 413, 422, 429]);
export const stalePreview = () => t("writeConfirmation.thisPreviewCanNoLonger");
export function saveDraftAction(paymentCents?: number): string {
  return paymentCents === undefined ? t("prepareParty.saveChanges")
    : t("writeConfirmation.saveChangesAmountDueBecomes", { value: euros.format(paymentCents / 100) });
}
const confirmationRequired = () => t("writeConfirmation.chatConfirmationDisabledWithoutForm");
export const openConfirmationApp = () => t("writeConfirmation.openChatAppConfirmationDialogs");

export function withContext(text: string, context: CompanyContext): string {
  const company = context.companyName === null ? t("writeConfirmation.companyStillUnverified")
    : t("writeConfirmation.companyNif", { companyName: quotedRecordText(context.companyName), nif: context.nif === null ? null : quotedRecordText(context.nif) });
  const environment = context.env === "production" ? t("writeConfirmation.productionEnvironmentProduction")
    : context.env === "sandbox" ? t("writeConfirmation.sandboxEnvironment") : t("writeConfirmation.environmentStillUnknown");
  return `${company} ${environment}\n${text}`;
}

export function writeResult(text: string, context: CompanyContext, fields: Record<string, unknown> = {}, isError = false) {
  return { ...toolResult(withContext(text, context), { context, ...(isError && { error: { code: fields.status ?? "operation_rejected" } }), ...fields }), ...(isError && { isError }) };
}

export function writeError(error: unknown, context: CompanyContext) {
  if (error instanceof ConfigError && (error.code === "no_companies" || error.code === "missing_config")) {
    return writeResult(error.message, context, { error: errorFields(error) }, true);
  }
  if (error instanceof JournalError) return writeResult(error.message, context,
    { error: { code: "journal" }, ...(error.archive && { status: "unknown" }) }, true);
  if (error instanceof ConfigError || error instanceof CompanyError || error instanceof TukontaError) {
    const texts: Record<string, string> = {
      unknown_profile: t("writeConfirmation.couldNotFindSelectedConnection"),
      missing_company_id: t("writeConfirmation.connectionHasYetBeBound"),
      company_mismatch: t("writeConfirmation.keyBoundAnotherCompanyContact"),
      missing_key: t("writeConfirmation.noTukontaKeySetUp"),
      key_environment_mismatch: t("writeConfirmation.keyBelongsDifferentTukontaEnvironment"),
      unauthorized: t("writeConfirmation.couldNotOpenCompanyTukonta"),
      invalid_request: t("writeConfirmation.checkPreviewDataKeepAccess"),
      deadline: t("writeConfirmation.verificationTimedOutOpenNew"),
      cancelled: t("writeConfirmation.operationCanceled"),
    };
    return writeResult(texts[error.code] ?? t("writeConfirmation.couldNotVerifyTukontaConnection"),
      context, { error: errorFields(error) }, true);
  }
  return writeResult(t("writeConfirmation.couldNotCompleteOperationContact"), context, { error: errorFields(error) }, true);
}

export function confirmedBy({ confirmation }: { confirmation: ConfirmationMethod }): string {
  return confirmation === "elicitation" ? t("writeConfirmation.confirmedDialog") : t("writeConfirmation.confirmedChat");
}


export const writeOptions = { fresh: true, onError: writeError };

export function supportsFormElicitation(capabilities: ClientCapabilities | undefined): boolean {
  const elicitation = capabilities?.elicitation;
  return !!elicitation && (elicitation.form !== undefined || elicitation.url === undefined);
}

export function checkWrite(capabilities: ClientCapabilities | undefined, profile: CompanyCall["profile"], context: CompanyContext,
  requireForm = false,
) {
  const confirmation: ConfirmationMethod = supportsFormElicitation(capabilities) ? "elicitation" : "chat";
  const result = (message: string, fields: Record<string, unknown>, isError = false) =>
    writeResult(message, context, { confirmation, ...fields }, isError);
  return { confirmation, result, error: confirmationError(confirmation, profile, context, requireForm) };
}

export function confirmationError(confirmation: ConfirmationMethod, profile: Pick<CompanyCall["profile"], "allowWrite" | "requireElicitation">,
  context: CompanyContext, requireForm: boolean,
) {
  if (!profile.allowWrite) {
    return writeResult(t("writeConfirmation.thisCompanyHasReadOnly"), context, { error: { code: "read_only" } }, true);
  }
  if ((requireForm || profile.requireElicitation) && confirmation === "chat") {
    return writeResult(requireForm ? openConfirmationApp() : confirmationRequired(),
      context, { error: { code: "form_required" } }, true);
  }
}

const decisionAnswer = z.strictObject({ decision: z.string() });

export function confirmationForm(message: string, title: string, decision = t("createExpense.create")) {
  return inputRequired.elicit({
    message,
    requestedSchema: {
      type: "object", required: ["decision"],
      properties: { decision: { type: "string", title, enum: [decision, t("common.cancel")] } },
    },
  });
}

export function acceptsConfirmation({ mcpReq }: ServerContext, decision = t("createExpense.create")): boolean {
  return acceptedContent(mcpReq.inputResponses, "confirmation", decisionAnswer)?.decision === decision;
}
