import { t, type MessageKey, formatDate, formatNumber, currentLanguage, withLanguage, type Language } from "../i18n/index.js";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Continuation, StaticToolServer } from "../tools/static-server.js";
import { inputRequired, isInputRequiredResult, type CallToolResult, type InputRequiredResult, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { companyContext, type CompanyCall, type createCompanyScope, errorFields, toolResult } from "../tools/context.js";
import {
  acceptsConfirmation, checkWrite, confirmationError, confirmationForm, confirmedBy, rejectedStatuses, stalePreview, tokenLifetime, withContext, writeResult, writeOptions,
} from "../tools/write-confirmation.js";
import { timeRemaining, TukontaClient, TukontaError } from "../tukonta/client.js";
import { ConfigError, getProfileSettings, resolveProfile } from "../config/index.js";
import { CompanyError, verifyCompany } from "../tukonta/company.js";
import { businessKey, PendingJournal, sameBusinessKey, type PendingChanges, type PendingOperation } from "./pending.js";
import { upstreamRejection } from "./rejection.js";
import { quotedRecordText } from "./document-language.js";

type Confirmation = ReturnType<typeof checkWrite>;
export type WriteCall = CompanyCall & Pick<Confirmation, "confirmation" | "result"> & {
  client: TukontaClient;
  readonly sequence: number;
  editKey?: string;
  readonly requestHash?: string;
  journalGeneration?: string;
};
type Reply = ReturnType<WriteCall["result"]>;

type OperationDescription = { label: MessageKey; requireFormInProduction?: boolean };
const tools = {
  create_party: { label: "operation.createContact" },
  update_party: { label: "operation.editContact" },
  delete_party: { label: "operation.deleteContact", requireFormInProduction: true },
  create_expense: { label: "operation.createExpense" },
  attach_expense_pdf: { label: "operation.attachExpensePdf" },
  create_invoice_draft: { label: "operation.createInvoiceDraft" },
  update_invoice_draft: { label: "operation.editInvoiceDraft" },
  update_expense: { label: "operation.editExpense" },
  confirm_expense: { label: "operation.confirmExpense" },
  unconfirm_expense: { label: "operation.revertExpenseDraft", requireFormInProduction: true },
  create_income: { label: "operation.createIncomeRecord" },
  update_income: { label: "operation.editIncomeRecord" },
  delete_draft: { label: "operation.deleteDocument", requireFormInProduction: true },
  issue_invoice: { label: "operation.issueInvoice", requireFormInProduction: true },
  undo_invoice: { label: "operation.undoInvoiceIssuance", requireFormInProduction: true },
  create_rectificative_invoice: { label: "operation.createCorrectiveInvoice" },
  update_issued_invoice: { label: "operation.editIssuedInvoice", requireFormInProduction: true },
  email_invoice: { label: "operation.sendInvoice", requireFormInProduction: true },
  record_payment: { label: "invoicePayment.markPayment", requireFormInProduction: true },
} satisfies Record<string, OperationDescription>;
type Tool = keyof typeof tools;
const requiresFormInProduction = (tool: string) =>
  Object.hasOwn(tools, tool) && (tools[tool as Tool] as OperationDescription).requireFormInProduction === true;

function recoveryHint(tool: string) {
  if (tool !== "issue_invoice" && tool !== "delete_draft") return "";
  return " " + t(tool === "issue_invoice" ? "operation.retryIssue" : "operation.retryDelete") + " " + t("operation.resolveManually");
}

const stateDependentForm = new Set<string>(["update_expense", "update_income", "attach_expense_pdf"]);
const pendingRequiresForm = (entry: PendingOperation) =>
  requiresFormInProduction(entry.tool) || (entry.formRequired ?? stateDependentForm.has(entry.tool));

export type Reconciliation =
  | { state: "done"; reply: Reply }
  | { state: "not_found" | "unknown"; reply?: Reply };

type Readback = { response: unknown };
export type OperationTarget = {
  tool: Tool; key: string; targetId?: string; document?: string;
  reconcile?(call: WriteCall, entry: PendingOperation, readback?: Readback): Promise<Reconciliation>;
};
type RejectionText = string | null | ((error: TukontaError) => string | null);
type WriteOptions<R> = {
  target?: OperationTarget;
  evidence?: Pick<PendingOperation, "before" | "expected" | "evidence">;
  result(response: R, entry: PendingOperation): Reply | undefined | Promise<Reply | undefined>;
  rejections?: Partial<Record<number | "other", RejectionText>>;
  reason?: (error: unknown) => string | undefined;
  refusal?: (message: string, reason: string | undefined, error: TukontaError) => Reply | Promise<Reply>;
  unknown?: (message: string) => Reply;
};
type Execution = {
  operationId: string;
  changes: PendingChanges;
  send<R>(write: () => Promise<R>, options: WriteOptions<R>): Promise<Reply>;
};
type Preview = OperationTarget & {
  payload: unknown;
  replacement?: { key: string; value: string };
  label?: MessageKey;
  card: string;
  title: string;
  action?: string;
  chatAction?: string;
  formPrompt?: string;
  formCard?: string;
  cancelled: string;
  formRequired?: boolean;
  reviewedPending?: string;
  productionBanner?: boolean;
  resultFields?: Record<string, unknown>;
  run(call: WriteCall, execution: Execution): Promise<Reply>;
};
type Stored = {
  preview: Preview;
  profile: string;
  env: WriteCall["profile"]["env"];
  companyId: string;
  confirmation: WriteCall["confirmation"];
  expiresAt: number;
  tokenHash?: Buffer;
  awaitingForm?: boolean;
  language: Language;
  decision: string;
  requestHash?: string;
  journalGeneration?: string;
};

const hash = (value: string) => createHash("sha256").update(value).digest();

function requestFingerprint(intent: Record<string, unknown>) {
  const request = { ...intent };
  delete request.profile;
  const canonical = JSON.stringify(request, (_key, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const fields = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(fields).sort().map((key) => [key, fields[key]]));
  });
  return businessKey("request", canonical);
}
const message = (result: CallToolResult) => result.content?.[0]?.type === "text" ? result.content[0].text : "";
class StaleOperation extends Error {}

function notice(reply: Reply, text: string): Reply {
  const fields = { context: companyContext(), ...(reply.structuredContent ?? {}) };
  return { ...reply, ...toolResult(`${message(reply)}\n${text}`, fields, false) };
}

const reconciliationDelay = 2 * 60_000;
export const newCardRateLimit = () => t("operation.tukontaTemporarilyLimitedRequestRate");
const defaultRejections: Record<number | "other", string> = {
  get 400() { return t("operation.tukontaRejectedActionCheckData"); },
  get 401() { return t("operation.keyReadOnlyCreateRead"); },
  get 404() { return t("client.resourceNotFoundThisTukonta"); },
  get 409() { return t("operation.tukontaRejectedActionCheckData"); },
  get 429() { return t("operation.rateLimitRequestNewPreview"); },
  get other() { return t("operation.tukontaRejectedActionCheckData"); },
};

function rejection(error: unknown, rejections: WriteOptions<unknown>["rejections"]): string | null {
  if (!(error instanceof TukontaError) || !error.status || !rejectedStatuses.has(error.status)) return null;
  if (error.code === "quota_exhausted") return error.message;
  const { status } = error;
  const configured = rejections && (Object.hasOwn(rejections, status) ? rejections[status]
    : status === 401 || status === 429 ? undefined : rejections.other);
  const text = configured === undefined ? defaultRejections[status] ?? defaultRejections.other : configured;
  return typeof text === "function" ? text(error) : text;
}

async function reconcile(target: OperationTarget, call: WriteCall, entry: PendingOperation, readback?: Readback): Promise<Reconciliation> {
  try {
    return await target.reconcile?.(call, entry, readback) ?? { state: "unknown" };
  } catch {
    // Network failures and incomplete reads cannot prove that a write did not happen.
    return { state: "unknown" };
  }
}

export class OperationPipeline {
  #sequence = 0;
  readonly #editVersions = new Map<string, number>();
  readonly #previews = new Map<string, Stored>();

  constructor(
    private readonly server: StaticToolServer,
    private readonly scope: ReturnType<typeof createCompanyScope>,
    readonly journal = new PendingJournal(),
  ) {
    server.addTool("confirm_operation", {
      title: "Confirm an operation",
      description: "Pass profile, operationId and token from one preview. After checking an unknown result, pass profile and resolvePending instead.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      outputSchema: z.looseObject({ tukontaMessage: z.string().optional() }),
      inputSchema: z.strictObject({
        profile: z.string().min(1), operationId: z.uuid().optional(), token: z.string().min(1).optional(),
        resolvePending: z.uuid().optional(),
      }).superRefine(({ operationId, token, resolvePending }, ctx) => {
        if (resolvePending ? operationId || token : !operationId || !token) {
          ctx.addIssue({ code: "custom", message: t("operation.passOperationidAndTokenPreview") });
        }
      }),
    }, (input, extra) => {
      const receivedAt = Date.now();
      const continuation = extra.mcpReq.requestState<Continuation>();
      const stored = input.operationId ? this.#previews.get(input.operationId) : undefined;
      if (input.operationId && !stored) {
        let profile;
        try {
          profile = getProfileSettings(input.profile);
        } catch (error) {
          if (!(error instanceof ConfigError)) throw error;
        }
        return writeResult(stalePreview(), companyContext(profile), {}, true);
      }
      const operation = stored?.preview.formRequired ? "always" : stored?.preview.tool;
      return this.prepare(input.profile, extra, async (call): Promise<Reply | InputRequiredResult> => {
        if (input.resolvePending) {
          const { resolvePending } = input;
          const entry = await journal.locked(call.request, (changes) => changes.entries.find((row) =>
            row.operationId === resolvePending && this.#belongs(row, call)));
          if (!entry || entry.state !== "unknown") return call.result(t("operation.pendingOperationNotFound"), {}, true);
          if (entry.tool === "email_invoice") {
            return call.result(t("operation.checkTukontaWhetherEmailWent"), { status: "unknown", operationId: entry.operationId }, true);
          }
          const label = Object.hasOwn(tools, entry.tool) ? t(tools[entry.tool as Tool].label) : entry.tool;
          const card = t("operation.tukontaCheckConfirmThatYou", {
            label, value: entry.targetId ? ` (ID ${quotedRecordText(entry.targetId)})` : "",
          });
          const checked = checkWrite(server.clientCapabilities(extra), call.profile, call.context,
            call.profile.env === "production" && pendingRequiresForm(entry));
          if (checked.error) return checked.error;
          const action = t("operation.confirmVerification");
          if (call.confirmation === "chat") {
            if (continuation) return call.result(stalePreview(), {}, true);
            return this.preview(call, {
              tool: entry.tool as Tool, key: entry.businessKey.split(":")[0], payload: entry, card, action,
              title: t("operation.didYouCheckResult"), cancelled: t("operation.verificationCanceled"), reviewedPending: resolvePending,
              run: async (fresh, { changes }) => this.#clear(fresh, changes, entry),
            });
          }
          if (!continuation) {
            const deadline = Date.now() + tokenLifetime;
            const requestState = await server.continuation.mint({ operation: "resolve", id: resolvePending, deadline, decision: action });
            server.limitLegacyInput(extra, deadline);
            return inputRequired({
              inputRequests: { confirmation: confirmationForm(withContext(card, call.context), t("operation.didYouCheckResult"), action) },
              requestState,
            });
          }
          if (continuation.operation !== "resolve" || continuation.id !== resolvePending) return call.result(stalePreview(), {}, true);
          if (continuation.deadline <= receivedAt || !acceptsConfirmation(extra, continuation.decision)) {
            return call.result(t("operation.verificationCanceled"), { status: "cancelled" });
          }
          const { request } = call;
          return journal.locked(request, async (changes) => {
            const current = changes.entries.find((row) => row.operationId === resolvePending && this.#belongs(row, call));
            if (!current || current.state !== "unknown") return call.result(t("operation.pendingOperationWasAlreadyClosed"), {}, true);
            const fresh = await this.#freshCall(call, request, extra, pendingRequiresForm(current));
            return "error" in fresh ? fresh.error : this.#clear(fresh, changes, current);
          });
        }

        const { operationId, token } = input;
        if (!operationId || !token) return call.result(stalePreview(), {}, true);
        call.client.checkWriteData(token);
        const pending = this.#previews.get(operationId);
        const stale = () => call.result(stalePreview(), {}, true);
        if (!pending?.tokenHash || (!continuation && pending.expiresAt <= Date.now()) || pending.profile !== call.profile.name ||
          pending.env !== call.profile.env || pending.companyId !== String(call.company.id) ||
          pending.confirmation !== call.confirmation || pending.journalGeneration !== call.journalGeneration ||
          !timingSafeEqual(pending.tokenHash, hash(token))) return stale();
        const { preview, expiresAt } = pending;
        if (call.confirmation === "elicitation" && !continuation) {
          if (pending.awaitingForm) return stale();
          pending.awaitingForm = true;
          const form = withLanguage(pending.language, () => {
            const card = (preview.productionBanner && call.profile.env === "production" ? "PRODUCTION — " : "") +
              withContext(preview.formCard ?? preview.card, call.context);
            return confirmationForm(card, preview.title, pending.decision);
          });
          const deadline = expiresAt;
          const requestState = await server.continuation.mint({ operation: "write", id: operationId, deadline });
          server.limitLegacyInput(extra, deadline);
          return inputRequired({
            inputRequests: { confirmation: form },
            requestState,
          });
        }
        if (continuation && (call.confirmation !== "elicitation" || !pending.awaitingForm ||
          continuation.operation !== "write" || continuation.id !== operationId)) return stale();

        // Claim the token synchronously. A corrected preview can still invalidate the operation.
        pending.tokenHash = undefined;
        try {
          if (continuation?.operation === "write" && (continuation.deadline <= receivedAt || !acceptsConfirmation(extra, pending.decision))) {
            return call.result(preview.cancelled, { status: "cancelled" }, preview.tool === "issue_invoice" && call.profile.env === "production");
          }
          if (expiresAt <= Date.now()) return stale();
          const request = { ...call.request, deadline: Math.min(call.request.deadline, expiresAt) };
          return await journal.locked(request, async (changes) => {
            if (pending.journalGeneration !== journal.generation()) return stale();
            const reviewed = changes.entries.find((row) => row.operationId === preview.reviewedPending && this.#belongs(row, call));
            const formRequired = preview.formRequired || (reviewed && pendingRequiresForm(reviewed));
            const fresh = await this.#freshCall(call, request, extra, formRequired);
            if ("error" in fresh) return fresh.error;
            const confirmed = { ...fresh, requestHash: pending.requestHash };
            const prior = await this.#checkPending(confirmed, changes, preview, preview.reviewedPending);
            if (prior) return prior;
            return this.#execute(confirmed, changes, preview, operationId, token, () => {
              if (Date.now() >= expiresAt || this.#previews.get(operationId) !== pending) throw new StaleOperation();
            });
          });
        } finally {
          this.#previews.delete(operationId);
        }
      }, operation);
    });
  }

  async prepare<Result extends Reply | InputRequiredResult>(
    profile: string, extra: ServerContext, run: (call: WriteCall) => Promise<Result> | Result,
    operation?: Tool | "always", intent?: Record<string, unknown>,
  ): Promise<Reply | Result> {
    const sequence = ++this.#sequence;
    const capabilities = this.server.clientCapabilities(extra);
    const reply = await this.scope.withCompany(profile, extra.mcpReq.signal, (call) => {
      // For document-dependent rules, inspect the document before choosing the refusal text.
      // Resolve the edit target and invalidate its previous card before requiring a form.
      const editing = intent && (operation === "update_issued_invoice" || operation === "update_invoice_draft" ||
        operation === "update_income" || operation === "update_expense" ||
        operation === "attach_expense_pdf" || operation === "record_payment" ||
        operation === "confirm_expense" || operation === "unconfirm_expense");
      const settings = editing || (call.profile.env === "production" && operation && stateDependentForm.has(operation))
        ? { ...call.profile, requireElicitation: false } : call.profile;
      const { confirmation, result, error } = checkWrite(capabilities, settings, call.context,
        operation === "always" || (!editing && call.profile.env === "production" && operation !== undefined && requiresFormInProduction(operation)));
      return error ?? run({ ...call, sequence, confirmation, result, client: new TukontaClient(call.profile),
        requestHash: intent && requestFingerprint(intent), journalGeneration: this.journal.generation(),
      });
    }, writeOptions);
    if (isInputRequiredResult(reply)) return reply;
    const warning = this.journal.takeWarning();
    return warning ? notice(reply, warning) : reply;
  }

  async #freshCall(call: WriteCall, request: WriteCall["request"], extra: ServerContext, formRequired = false): Promise<WriteCall | { error: Reply }> {
    const profile = await resolveProfile(call.profile.name);
    if (profile.env !== call.profile.env || String(profile.expectedCompanyId) !== String(call.company.id)) {
      return { error: call.result(stalePreview(), {}, true) } as const;
    }
    const { error } = checkWrite(this.server.clientCapabilities(extra), profile, call.context,
      profile.env === "production" && formRequired);
    if (error) return { error } as const;
    const verified = await verifyCompany(profile, request, { fresh: true }).catch((error: unknown) => {
      if (error instanceof CompanyError && error.code === "company_mismatch") this.scope.forget(profile.name);
      throw error;
    });
    const context = companyContext(profile, verified.company);
    const { confirmation, result } = checkWrite(this.server.clientCapabilities(extra), profile, context);
    return { ...call, ...verified, profile, context, confirmation, result, request, client: new TukontaClient(profile) };
  }

  invalidate(call: WriteCall, target: OperationTarget | ((preview: Preview) => boolean), filter?: (preview: Preview) => boolean): void {
    if (typeof target !== "function") {
      const key = JSON.stringify([call.profile.name, call.profile.env, String(call.company.id), target.key, target.targetId]);
      call.editKey = key;
      if ((this.#editVersions.get(key) ?? 0) > call.sequence) return;
      this.#editVersions.set(key, call.sequence);
    }
    const match = typeof target === "function" ? target : (other: Preview) =>
      other.key === target.key && other.targetId === target.targetId && (!filter || filter(other));
    for (const [id, stored] of this.#previews) {
      if (stored.profile === call.profile.name && stored.env === call.profile.env &&
        stored.companyId === String(call.company.id) && match(stored.preview)) {
        stored.tokenHash = undefined;
        this.#previews.delete(id);
      }
    }
  }

  staleEdit(call: WriteCall) {
    if (call.editKey && this.#editVersions.get(call.editKey) !== call.sequence) return call.result(stalePreview(), {}, true);
  }

  preview(call: WriteCall, preview: Preview): Reply {
    const stale = this.staleEdit(call);
    if (stale) return stale;
    const formRequired = (call.profile.env === "production" && requiresFormInProduction(preview.tool)) || preview.formRequired === true;
    const error = confirmationError(call.confirmation, call.profile, call.context, call.profile.env === "production" && formRequired);
    if (error) return error;
    if (call.journalGeneration !== this.journal.generation()) return call.result(stalePreview(), {}, true);
    const operationId = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + tokenLifetime);
    const action = preview.action ?? t("createExpense.create");
    const stored: Stored = {
      preview: { ...preview, formRequired }, language: currentLanguage(), decision: action,
      expiresAt: expiresAt.getTime(), tokenHash: hash(token), requestHash: call.requestHash,
      journalGeneration: call.journalGeneration,
      profile: call.profile.name, env: call.profile.env, companyId: String(call.company.id), confirmation: call.confirmation,
    };
    this.#previews.set(operationId, stored);
    setTimeout(() => this.#previews.delete(operationId), tokenLifetime).unref();
    const shortCode = call.confirmation === "chat" ? operationId.slice(0, 6).toUpperCase() : undefined;
    const prompt = shortCode ? t("operation.agreeReplyCodeCodeExpires", {
      value: preview.chatAction ?? action,
      shortCode,
      value2: formatDate(expiresAt, { hour: "2-digit", minute: "2-digit" }),
    })
      : preview.formPrompt ?? t("operation.confirmChooseDialog", { action });
    return call.result(`${preview.card}\n${prompt}`, {
      ...preview.resultFields, status: "preview", operation: preview.tool,
      operationId, token, ...(shortCode && { shortCode }), expiresAt: expiresAt.toISOString(),
    });
  }

  #belongs(entry: PendingOperation, call: WriteCall) {
    return entry.env === call.profile.env && entry.companyId === String(call.company.id);
  }

  #clear(call: WriteCall, changes: PendingChanges, entry: PendingOperation): Reply {
    const current = changes.entries.find((row) => row.operationId === entry.operationId && row.tool === entry.tool && this.#belongs(row, call));
    if (!current || current.state !== "unknown") return call.result(t("operation.pendingOperationWasAlreadyClosed"), {}, true);
    changes.remove(current);
    return call.result(t("operation.verificationRecordedRequestNewPreview"), { status: "resolved" });
  }

  checkPending(call: WriteCall, target: OperationTarget, locked?: PendingChanges, except?: string) {
    return locked ? this.#checkPending(call, locked, target, except)
      : this.journal.locked(call.request, (changes) => this.#checkPending(call, changes, target, except));
  }

  async #checkPending(call: WriteCall, changes: PendingChanges, target: OperationTarget, except?: string): Promise<Reply | undefined> {
    for (const entry of changes.entries) {
      if (!this.#belongs(entry, call) || entry.operationId === except) continue;
      const sameKey = sameBusinessKey(entry, target.key);
      if (!sameKey && (!target.targetId || entry.targetId !== target.targetId)) continue;
      const recovered = sameKey ? await reconcile(target, call, entry) : { state: "unknown" } as const;
      const waiting = recovered.state === "not_found" && Date.now() - Date.parse(entry.time) < reconciliationDelay;
      if (waiting || recovered.state === "unknown") {
        if (entry.state === "sent") changes.save({ ...entry, state: "unknown" });
        const label = Object.hasOwn(tools, entry.tool) ? t(tools[entry.tool as Tool].label) : entry.tool;
        const document = target.document ?? (entry.targetId ? t("operation.documentId", { targetId: quotedRecordText(String(entry.targetId)) }) : t("operation.thisDocument"));
        const advice = entry.tool === "email_invoice" ? t("invoiceEmail.couldNotVerifySendingCheck")
          : waiting ? t("operation.tukontaMayStillBeProcessing")
            : t("operation.couldNotVerifyWhetherCompleted", { label, document });
        return call.result(advice + recoveryHint(entry.tool), { status: "unknown", operationId: entry.operationId, id: entry.targetId }, true);
      }
      changes.remove(entry);
      if (recovered.state === "done") {
        const sameRequest = entry.tool === target.tool && entry.requestHash !== undefined && entry.requestHash === call.requestHash;
        const summary = message(recovered.reply).replaceAll(confirmedBy(call), "").trimEnd();
        const fields = { ...(recovered.reply.structuredContent ?? {}) } as Record<string, unknown>;
        delete fields.confirmation;
        const text = sameRequest ? summary : summary + "\n" + t("operation.previousCompletedRepeatNew");
        return toolResult(text, { ...fields, context: call.context, recovered: true,
          ...(sameRequest ? {} : { newOperationPerformed: false }),
        }, false);
      }
    }
  }

  async #execute(call: WriteCall, changes: PendingChanges, preview: Preview, operationId: string, token: string, assertPreview: () => void) {
    let sending = false;
    const label = preview.label ?? tools[preview.tool].label;
    const send: Execution["send"] = async (write, options) => {
      if (!sending) assertPreview();
      timeRemaining(call.request);
      const target = options.target ?? preview;
      const entry: PendingOperation = {
        operationId, tool: target.tool, businessKey: target.key, profile: call.profile.name, ...options.evidence,
        companyId: String(call.company.id), env: call.profile.env, targetId: target.targetId,
        state: "sent", time: new Date().toISOString(), requestHash: call.requestHash,
        formRequired: preview.formRequired === true || (call.profile.env === "production" && requiresFormInProduction(target.tool)),
      };
      changes.save(entry);
      sending = true;
      let failure: unknown;
      let reply: Reply | undefined;
      let readbackUnknown: Reply | undefined;
      let readback: Readback | undefined;
      try {
        const response = await write();
        readback = { response };
        reply = await options.result(response, entry);
      } catch (error) {
        failure = error;
      }
      const operation = t(target.tool === preview.tool ? label : tools[target.tool].label);
      const reason = upstreamRejection(failure, token, options.reason);
      if (failure instanceof TukontaError) {
        const retryAfterSec = failure.status === 429 || failure.maintenance ? failure.retryAfterSec : undefined;
        const maintenance = failure.maintenance && retryAfterSec !== undefined
          ? t("operation.maintenanceRetry", {
            delay: formatNumber(Math.ceil(retryAfterSec / 60), { style: "unit", unit: "minute", unitDisplay: "long" }),
          }) : undefined;
        const text = maintenance ?? rejection(failure, options.rejections);
        if (text) {
          const details = reason ? `${reason} ${text}` : text;
          const refusalMessage = t("operation.operationFailed", { operation, details });
          reply = options.refusal ? await options.refusal(refusalMessage, reason, failure)
            : call.result(refusalMessage, { status: "rejected", id: target.targetId, error: errorFields(failure) }, true);
          if (retryAfterSec !== undefined || options.refusal) {
            const retry = retryAfterSec === undefined ? undefined
              : maintenance ?? t("operation.rateLimitRetry", { seconds: formatNumber(retryAfterSec) });
            const summary = message(reply);
            reply = { ...reply, ...toolResult(retry && !summary.includes(retry) ? `${summary} ${retry}` : summary, {
              context: call.context, ...reply.structuredContent as Record<string, unknown>,
              error: errorFields(failure), ...(retryAfterSec !== undefined && { retryAfterSec }),
            }, false) };
          }
        }
      }
      if (!reply) {
        const recovered = await reconcile(target, call, entry, readback);
        if (recovered.state === "done") reply = recovered.reply;
        else readbackUnknown = recovered.reply;
      }
      try {
        if (reply) changes.remove(entry);
        else changes.save({ ...entry, state: "unknown" });
      } catch {
        return notice(reply ?? unknown(), t("operation.journalErrorOccurredCheckResult"));
      }
      return reply ?? unknown();

      function unknown() {
        const document = target.document ?? (target.targetId ? t("operation.documentId", { targetId: quotedRecordText(String(target.targetId)) }) : t("operation.document"));
        const message = t("operation.resultUnknownCheckTukonta", {
          operation,
          document,
          value: reason ? reason + " " : "",
          call: confirmedBy(call),
        }) + recoveryHint(target.tool);
        return options.unknown?.(message) ?? readbackUnknown ?? call.result(
          message, { status: "unknown", operationId, id: target.targetId }, true);
      }
    };
    let reply: Reply;
    try {
      reply = await preview.run(call, { operationId, changes, send });
    } catch (error) {
      if (error instanceof StaleOperation) return call.result(stalePreview(), {}, true);
      throw error;
    }
    const fields = { context: call.context, ...(reply.structuredContent ?? {}), operation: preview.tool };
    return { ...reply, ...toolResult(message(reply), fields, false) };
  }
}
