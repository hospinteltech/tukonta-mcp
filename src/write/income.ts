import { t, formatDecimal, formatDate, formatDocumentNumber } from "../i18n/index.js";
import { inputDate } from "../tukonta/input-date.js";
import { z } from "zod";
import { documentFields, getDocumentDetail } from "../tukonta/read/documents.js";
import { partySummarySchema } from "../tukonta/read/parties.js";
import { articleLabel, knownArticleCode, resolveArticle } from "../tukonta/articles.js";
import { resourceIdSchema, TukontaError, type IncomeBody, type RequestContext, type TukontaClient } from "../tukonta/client.js";
import { quotedRecordText, documentText, translation } from "./document-language.js";
import { decimalVatRate, euros, invoiceInput, invoiceTotals, resolveInvoiceCustomer } from "./invoice-draft.js";
import { invoiceActivity, lineTaxDescription, retentionWarnings, standardSurcharge, surchargeIssue } from "./invoice-fields.js";
import { hash, invoiceRecordId } from "./invoice-update.js";
import { cents } from "./money.js";

const { customerId, customerNif, epigraph, note, total, dueDate } = invoiceInput.shape;
const { concept, unitPrice: amount, vatRate, retentionRate, surchargeRate, incomeType } = invoiceInput.shape.lines.element.shape;
const documentNumber = concept;
const date = inputDate;
const customerSelection = { customerId, customerNif };
const lineFields = {
  concept, conceptTranslation: translation, amount, vatRate,
  retentionRate: retentionRate.unwrap().optional(), surchargeRate: surchargeRate.unwrap().optional(), incomeType,
};
const lineInput = z.strictObject(lineFields);
const lineEdits = z.strictObject({
  ...lineFields, concept: concept.optional(), amount: amount.optional(), vatRate: vatRate.optional(),
  incomeType: incomeType.unwrap().optional(),
}).refine((value) => Object.keys(value).length > 0, { error: () => t("expenseUpdate.specifyWhatChangeLine") });
const lineSelector = z.union([
  z.strictObject({ lineId: resourceIdSchema }),
  z.strictObject({ concept: concept.optional(), amount: amount.optional() })
    .refine((value) => value.concept !== undefined || value.amount !== undefined, { error: () => t("income.providePreviousLineTextOr") }),
]);
const lineChange = z.discriminatedUnion("action", [
  lineInput.extend({ action: z.literal("add") }),
  z.strictObject({ action: z.literal("change"), line: lineSelector, changes: lineEdits }),
  z.strictObject({ action: z.literal("remove"), line: lineSelector }),
]);
const transactionFields = { date, amount, charged: z.boolean().optional() };
const schedule = { dueDate, charged: z.literal(true).optional().describe("Paid in full") };
const createFields = { documentNumber, date, note, noteTranslation: translation, epigraph, ...schedule };
export const incomeInput = z.strictObject({
  profile: z.string().min(1), ...customerSelection, ...createFields, total: total.unwrap(),
  lines: z.array(lineInput).min(1), payments: z.array(z.strictObject(transactionFields)).min(1).optional(),
  allowDuplicate: z.boolean().default(false).describe("Allow a duplicate only if requested"),
});
const numberLookup = z.strictObject({ documentNumber, ...customerSelection });
export const incomeLookup = z.union([numberLookup, z.strictObject({ ...customerSelection, date })]);
export const incomeUpdateInput = z.strictObject({
  profile: z.string().min(1), incomeId: resourceIdSchema.optional(), lookup: incomeLookup.optional(),
  changes: z.strictObject({
    ...createFields, date: date.optional(), documentNumber: documentNumber.optional(), total,
    customer: z.strictObject(customerSelection).optional(),
    lines: z.array(lineChange).min(1).optional(),
    payments: z.array(z.strictObject({ id: resourceIdSchema.optional(), ...transactionFields })).min(1).optional(),
  }).refine((value) => Object.keys(value).length > 0, { error: () => t("prepareExpense.specifyLeastOneChange") }),
});
type Lookup = z.output<typeof incomeLookup>;
type Changes = z.output<typeof incomeUpdateInput>["changes"];
type NewIncome = z.output<typeof incomeInput>;

const party = partySummarySchema.extend({ id: invoiceRecordId });
const incomeListing = z.object({
  id: invoiceRecordId, date, document_number: documentNumber, customer: party.pick({ id: true }),
  total_amount: documentFields.total_amount,
});
const apiRate = z.number().min(0).max(1);
const recordMoney = documentFields.total_amount.pipe(amount);
const lineRecord = z.object({
  id: invoiceRecordId, concept: z.string().min(1), amount: recordMoney, vat_rate: apiRate, retention_rate: apiRate.nullish(),
  surcharge_rate: apiRate.nullish(), income_type: z.unknown().transform((value, ctx) => {
    const code = knownArticleCode("income", value);
    if (code) return code;
    ctx.addIssue({ code: "custom", message: t("income.incomeCategoryNotFoundTukonta") });
    return z.NEVER;
  }),
});
const paymentRecord = z.object({
  id: invoiceRecordId, date, amount: recordMoney, charged: z.boolean(), company_payment_method: z.string().nullish(),
});
const unique = (rows: { id: string }[]) => new Set(rows.map(({ id }) => id)).size === rows.length;
export const incomeRecord = incomeListing.extend({
  customer: party, total_amount: recordMoney, note: z.string().nullish(), epigraph: z.string().nullish(),
  locked: z.boolean().nullish(), is_locked: z.boolean().nullish(),
  invoice_lines: z.array(lineRecord).min(1).refine(unique),
  transactions: z.array(paymentRecord).refine(unique),
});
export type Income = z.output<typeof incomeRecord>;
type Line = IncomeBody["invoice_lines"][number];
type Payment = NonNullable<IncomeBody["transactions"]>[number];
type Customer = { id: string; name: string; nif?: string; hasSurcharge?: boolean };

export const incomeMissing = () => t("incomes.incomeRecordNotFoundThis");
export const incomeChanged = () => t("income.incomeRecordChangedTukontaPrepare");
const incomeLocked = () => t("income.thisIncomeRecordLockedOnly");
export const incomeIncomplete = () => t("income.tukontaReturnedIncompleteIncomeDetails");
const incomeIsLocked = (income: Income) => Boolean(income.locked || income.is_locked);

export function readIncome(client: TukontaClient, id: string, request: RequestContext) {
  return getDocumentDetail(client, "income", id, request, z.unknown(), incomeMissing()).catch((error: unknown) => {
    if (error instanceof TukontaError && error.status === 404) return undefined;
    throw error;
  });
}

export async function searchIncomes(client: TukontaClient, lookup: { documentNumber?: string; customerId?: string; date?: string }, request: RequestContext) {
  const { documentNumber, customerId, date } = lookup;
  const page = await client.listAll("/incomes/", {
    filter: documentNumber, customer_id: customerId, minDate: date, maxDate: date, order: "asc",
  }, { ...request, maxItems: Number.MAX_SAFE_INTEGER }, incomeListing);
  if (!page.complete) return;
  return page.items.filter((row) => (!customerId || row.customer.id === customerId) &&
    (!documentNumber || row.document_number === documentNumber) && (!date || row.date === date))
    .map(({ id, date, total_amount, document_number }) => ({ id, date, total: total_amount, number: document_number, description: document_number }));
}

export async function selectIncome(
  id: string | undefined, lookup: Lookup | undefined, client: TukontaClient, request: RequestContext,
) {
  if (id && !lookup) return { id };
  if (!lookup || id) return { error: t("income.provideIdDocumentNumberOr") };
  let customerId: string | undefined;
  if (!("documentNumber" in lookup) || lookup.customerId || lookup.customerNif) {
    const { customer, error } = await resolveInvoiceCustomer(lookup, client, request);
    if (!customer) return { error };
    customerId = customer.id;
  }
  const criteria = "documentNumber" in lookup ? { customerId, documentNumber: lookup.documentNumber } : { customerId, date: lookup.date };
  const candidates = await searchIncomes(client, criteria, request);
  if (!candidates) return { error: t("income.couldNotCheckAllIncome") };
  if (!candidates.length) return { error: incomeMissing() };
  if (candidates.length > 1) return { candidates };
  return { id: candidates[0].id, matches: (income: Income) =>
    (!customerId || income.customer.id === customerId) &&
    ("documentNumber" in lookup ? income.document_number === lookup.documentNumber : income.date === lookup.date) };
}

function taxes({ retention_rate, surcharge_rate }: Pick<Line, "retention_rate" | "surcharge_rate">) {
  return { ...(retention_rate && { retention_rate }), ...(surcharge_rate && { surcharge_rate }) };
}

export function fullIncomeBody(income: Income): IncomeBody {
  return {
    customer: income.customer.id, document_number: income.document_number, date: income.date,
    ...(income.note != null && { note: income.note }), ...(income.epigraph && { epigraph: income.epigraph }),
    invoice_lines: income.invoice_lines.map(({ id, concept, amount, vat_rate, income_type, retention_rate, surcharge_rate }) =>
      ({ id, concept, amount, vat_rate, income_type, ...taxes({ retention_rate: retention_rate ?? undefined, surcharge_rate: surcharge_rate ?? undefined }) })),
  };
}

function line(change: Partial<z.output<typeof lineInput>>, prior?: Line) {
  const { concept, amount, vatRate, incomeType, retentionRate, surchargeRate } = change;
  const article = incomeType === undefined ? { code: prior?.income_type } : resolveArticle("income", incomeType);
  if ("error" in article) return { error: article.error };
  if (!article.code) return { error: t("income.selectIncomeCategory") };
  return { value: {
    ...(prior?.id && { id: prior.id }),
    concept: concept ?? prior!.concept, amount: amount ?? prior!.amount, income_type: article.code,
    vat_rate: vatRate === undefined ? prior!.vat_rate : decimalVatRate(vatRate),
    ...taxes({
      retention_rate: retentionRate === undefined ? prior?.retention_rate : decimalVatRate(retentionRate),
      surcharge_rate: surchargeRate === undefined ? prior?.surcharge_rate : decimalVatRate(surchargeRate),
    }),
  } satisfies Line };
}

function applyLines(changes: NonNullable<Changes["lines"]>, original: Line[]) {
  const lines = [...original];
  const translations = new Map<Line, string | undefined>();
  const edited = new Set<Line>();
  for (const change of changes) {
    if (change.action === "add") {
      const converted = line(change);
      if (!converted.value) return { error: converted.error };
      lines.push(converted.value);
      translations.set(converted.value, change.conceptTranslation);
      continue;
    }
    const selector = change.line;
    const matches = original.filter((item) => "lineId" in selector ? item.id === selector.lineId :
      (selector.concept === undefined || item.concept === selector.concept) &&
      (selector.amount === undefined || item.amount === selector.amount));
    if (matches.length !== 1) return { error: t("income.lineCouldNotBeIdentified") };
    const [before] = matches;
    if (edited.has(before)) return { error: t("income.provideOneActionPerIncome") };
    edited.add(before);
    const index = lines.indexOf(before);
    if (change.action === "remove") {
      lines.splice(index, 1);
    } else {
      const converted = line(change.changes, before);
      if (!converted.value) return { error: converted.error };
      lines[index] = converted.value;
      translations.set(converted.value, change.changes.conceptTranslation);
    }
  }
  return lines.length ? { lines, translations } : { error: t("income.keepLeastOneLineIncome") };
}

function paymentRows(input: Pick<Changes, "payments" | "dueDate" | "charged">, date: string, totalCents: number, previous?: Income) {
  const sources = [input.payments, input.dueDate, input.charged].filter(Boolean).length;
  if (sources > 1) return { error: t("income.chooseOneOptionPaidFull") };
  const existing = previous?.transactions ?? [];
  const total = totalCents / 100;
  let rows: Payment[] | undefined;
  if (input.payments) {
    rows = [];
    const explicit = input.payments.flatMap(({ id }) => id ? [id] : []);
    const taken = new Set(explicit);
    if (taken.size !== explicit.length || explicit.some((id) => !existing.some((row) => row.id === id))) {
      return { error: t("income.checkPaymentIdsIncomeSchedule") };
    }
    for (const { id, ...payment } of input.payments) {
      const matches = id ? existing.filter((row) => row.id === id) : existing.filter((row) =>
        !taken.has(row.id) && row.date === payment.date && cents(row.amount) === cents(payment.amount));
      if (matches.length > 1) return { error: t("income.matchingPaymentsChooseId", {
        ids: matches.map(({ id }) => quotedRecordText(id)).join(", "),
      }) };
      const [current] = matches;
      if (current) taken.add(current.id);
      rows.push({
        ...payment, ...(current && { id: current.id, company_payment_method: current.company_payment_method ?? undefined }),
        charged: payment.charged ?? current?.charged ?? false,
      });
    }
  } else if (input.dueDate || input.charged) {
    if (existing.some((row) => row.charged)) {
      return { error: t("income.paymentMarkedAsPaidSupply") };
    }
    const current = existing.length === 1 ? existing[0] : undefined;
    rows = [{
      ...(current && { id: current.id, company_payment_method: current.company_payment_method ?? undefined }),
      amount: total, date: input.dueDate ?? date, charged: Boolean(input.charged),
    }];
  } else if (previous && cents(previous.total_amount) !== totalCents) {
    if (existing.length !== 1 || existing[0].charged) {
      return { error: t("income.totalChangedSupplyNewSchedule") };
    }
    const { id, date, company_payment_method } = existing[0];
    rows = [{ id, date, company_payment_method: company_payment_method ?? undefined, amount: total, charged: false }];
  }
  if (rows && (rows.some(({ amount }) => amount < 0) ||
    rows.reduce((sum, item) => sum + BigInt(cents(item.amount)), 0n) !== BigInt(totalCents))) {
    return { error: t("income.paymentsMustAddUpIncome", { value: euros.format(total) }) };
  }
  return { rows, display: rows ?? (previous ? existing : [{ amount: total, date, charged: false }]) };
}

export function buildIncome(
  input: NewIncome | Changes, customer: Customer, activities: unknown, previous?: Income,
) {
  const original = previous && fullIncomeBody(previous);
  const number = input.documentNumber ?? original?.document_number;
  const date = input.date ?? original?.date;
  if (!number || !date) return { error: t("income.provideDocumentNumberAndIncome") };
  const locked = previous && incomeIsLocked(previous);
  if (locked && ("allowDuplicate" in input || input.lines || input.customer || input.date || input.documentNumber ||
    input.note !== undefined || input.epigraph || !(input.dueDate || input.payments || input.charged))) return { error: incomeLocked() };

  const edits: NonNullable<Changes["lines"]> = "allowDuplicate" in input
    ? input.lines.map((value) => ({ ...value, action: "add" })) : input.lines ?? [];
  const items = applyLines(edits, original?.invoice_lines ?? []);
  if (!items.lines) return { error: items.error };
  const lines = items.lines;
  const totals = (items: Line[]) => invoiceTotals({
    invoice_lines: items.map((row) => ({ ...row, quantity: 1, unit_price: row.amount })),
  });
  const values = totals(lines);
  if (!values || (previous && original && cents(previous.total_amount) !== totals(original.invoice_lines)?.totalCents)) {
    return { error: t("income.couldNotVerifyIncomeTotal") };
  }
  if (input.total !== undefined && cents(input.total) !== values.totalCents) {
    return { error: t("income.linesAddUpAndDocument", { value: euros.format(values.totalCents / 100), total: euros.format(input.total) }) };
  }
  const surchargeError = surchargeIssue(lines, customer.hasSurcharge);
  if (!locked && surchargeError) return { error: surchargeError };
  const activity = invoiceActivity(activities, date, input.epigraph, original?.epigraph,
    !previous || Boolean(input.date || input.epigraph), t("income.incomeGenitive"));
  if (activity.error) return { error: activity.error };
  const pay = paymentRows(input, date, values.totalCents, previous);
  if (!pay.display) return { error: pay.error };
  const note = input.note ?? original?.note;
  const epigraph = activity.epigraph ?? original?.epigraph;
  const body: IncomeBody = {
    customer: customer.id, document_number: number, date, invoice_lines: lines,
    ...(note !== undefined && { note }), ...(epigraph && { epigraph }),
    ...(pay.rows && { transactions: pay.rows }),
  };
  const percent = (value: number) => formatDecimal(value, "percent");
  const warnings = locked ? [incomeLocked()] : [
    ...retentionWarnings(lines, t("income.whenRecordingIncome")),
    ...(customer.hasSurcharge ? lines.flatMap(({ vat_rate, surcharge_rate }, index) => {
      const standard = standardSurcharge.get(vat_rate);
      return standard && !surcharge_rate ? [t("income.lineRecargoDeEquivalenciaEnabled", {
        value: index + 1,
        value2: percent(standard),
      })] : [];
    }) : []),
  ];
  const formatPayment = ({ date, amount, charged }: Payment) => `${date} · ${euros.format(amount)} · ${charged ? t("expenseUpdate.paid") : t("expenseUpdate.awaitingPayment")}`;
  const formatLine = (row: Line) => {
    const quotas = invoiceTotals({ invoice_lines: [{ ...row, quantity: 1, unit_price: row.amount }] })?.lines[0];
    return t("income.vat", {
      value: documentText(row.concept, items.translations.get(row)),
      amount: euros.format(row.amount),
      vat_rate: percent(row.vat_rate),
      value2: quotas ? lineTaxDescription(row, quotas) : "",
      income_type: articleLabel("income", row.income_type),
    });
  };
  const card = [
    t("income.incomeDatedCustomer", {
      number: formatDocumentNumber(quotedRecordText(number)),
      date: formatDate(date),
      name: quotedRecordText(customer.name),
      value: customer.nif ? `, NIF ${quotedRecordText(customer.nif)}` : "",
    }),
    ...(activity.label ? [t("income.activity", { label: activity.label })] : []),
    ...(note !== undefined ? [t("income.note", { value: documentText(note, input.noteTranslation) || t("income.empty") })] : []),
    ...lines.map(formatLine),
    t("income.total", { value: euros.format(values.totalCents / 100) }),
    ...(previous && pay.rows ? [t("income.previousSchedule", { value: previous.transactions.map(formatPayment).join(", ") || t("income.empty") })] : []),
    t("income.paymentSchedule"),
    ...pay.display.map(formatPayment),
    ...(previous && pay.rows ? previous.transactions.filter((payment) => payment.charged &&
      !pay.rows?.some((row) => row.id === payment.id)).map((payment) => t("income.removedPaidPayment", {
      payment: formatPayment(payment), id: quotedRecordText(payment.id),
    })) : []),
    ...warnings, ...(!previous ? [t("income.incomePostedImmediatelyTukontaHas")] : []),
  ];
  if (previous && original && (cents(previous.total_amount) !== values.totalCents ||
    incomeContentFingerprint(original, previous.total_amount) !== incomeContentFingerprint(body, values.totalCents / 100))) {
    card.splice(1, 0,
      t("income.beforeDatedCustomerTotal", {
        document_number: formatDocumentNumber(quotedRecordText(previous.document_number)),
        date: formatDate(previous.date),
        customer: quotedRecordText(incomePartyName(previous.customer)),
        total_amount: euros.format(previous.total_amount),
      }),
      ...(previous.note != null && previous.note !== body.note ? [t("income.previousNote", { note: quotedRecordText(previous.note) })] : []),
      ...(edits.length ? [t("income.previousLines"), ...original.invoice_lines.map(formatLine), t("income.updatedLines")] : []),
    );
  }
  // Tukonta omits the activity from new income records when there is only one.
  return { body, card: card.join("\n"), totalCents: values.totalCents, effectiveEpigraph: activity.label ? activity.effectiveEpigraph : epigraph,
    action: previous
      ? t("income.saveChangesIncome", {
        number: formatDocumentNumber(quotedRecordText(number)),
        value: cents(previous.total_amount) !== values.totalCents ? t("income.totalInParentheses", { value: euros.format(values.totalCents / 100) }) : "",
      })
      : t("income.recordIncome", { number: formatDocumentNumber(quotedRecordText(number)), value: euros.format(values.totalCents / 100) }) };
}

function incomePartyName(party: Income["customer"]) {
  return party.business_name || [party.name, party.surname_1, party.surname_2].filter(Boolean).join(" ") ||
    party.trade_name || t("companies.unnamed");
}

function incomeContentFingerprint(body: IncomeBody, total: number) {
  return hash(JSON.stringify([
    body.customer, body.document_number, body.date, body.note || "", body.epigraph || "", cents(total),
    body.invoice_lines.map(({ id, concept, amount, vat_rate, retention_rate, surcharge_rate, income_type }) =>
      [id, concept, cents(amount), vat_rate, retention_rate ?? 0, surcharge_rate ?? 0, income_type]),
  ]));
}

export function incomeScheduleFingerprint(rows: Payment[], ids?: string[]) {
  return hash(JSON.stringify(rows.map(({ id, date, amount, charged }) =>
    JSON.stringify([ids && id && !ids.includes(id) ? undefined : id, date, cents(amount), charged])).sort()));
}

export function incomeSnapshotFingerprint(income: Income) {
  return hash(JSON.stringify([
    income.id, incomeIsLocked(income), income.customer, incomeContentFingerprint(fullIncomeBody(income), income.total_amount),
    incomeScheduleFingerprint(income.transactions), income.transactions
      .map(({ id, company_payment_method }) => [id, company_payment_method ?? null]).sort(),
  ]));
}

export function expectedIncomeFingerprint(body: IncomeBody, total: number, lineIds?: string[]) {
  return incomeContentFingerprint({
    ...body, invoice_lines: body.invoice_lines.map((row) => row.id && lineIds && !lineIds.includes(row.id) ? { ...row, id: undefined } : row),
  }, total);
}
