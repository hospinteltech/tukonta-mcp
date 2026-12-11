# Tukonta API coverage matrix

API v1 documentation, site version **1.7.3 of 24 November 2026**. Checked on **10 December 2026** against the Tukonta reference and the MCP implementation. Paths are relative to `/v1`. [Documentation versions](https://developers.tukonta.com/referencia/versiones/)

The matrix covers all **30 HTTP method and path pairs** in the reference. It gives the status of each operation, documented write field and filter. The read operations describe where MCP returns a reduced response. “Yes” means available through MCP, including fields inferred from other inputs. “Partial” means the supported workflow has limitations. “No” means MCP does not yet support the API feature.

**Result.** All operations and fields are covered (Yes). See [Features absent from the API](#features-absent-from-the-api).

Document and party lists return summaries. Use `get_document` or `get_party` for full-response fields such as lines, payment schedules and detailed addresses. `query`, `complete`, `returned`, `total`, `nextOffset` and `stopReason` describe the MCP result set. Use `nextOffset` with the original filters.

A tool pair such as `prepare_… → …` means a preview followed by a separate confirmation. Input names in the tables apply to the preparation step. `profile` selects the company and environment. Pass the `operationId` and `token` from preparation to the write step.

## Empresa

[Empresa resource](https://developers.tukonta.com/recursos/empresa/)

| Method and path | Status | MCP and data |
| --- | --- | --- |
| `GET /company/` | Yes | `get_company.profile` when selecting a profile explicitly. The response includes the company record in `company`. |
| `series[].name` | Yes | `get_company` returns the series name and displays it in the text. |
| `series[].default` | Yes | `get_company` shows the default flag for each series marked by Tukonta. |
| `activities[].name`, `activities[].epigraph`, `activities[].default`, `activities[].vat_regime` | Yes | `get_company` returns these fields and displays them in the text. |
| `activities[].activity_type`, `activities[].registration_date`, `activities[].deregistration_date` | Yes | `get_company` returns these fields in the record. The dates are also used to check the business activity period before a write. |

## Clientes and Proveedores

[Clientes resource](https://developers.tukonta.com/recursos/clientes/) · [Proveedores resource](https://developers.tukonta.com/recursos/proveedores/)

| Method and path | Status | MCP and input |
| --- | --- | --- |
| `GET /customers/` | Yes | `find_party` with `kind: customer` and optional `order`. |
| `GET /providers/` | Yes | `find_party` with `kind: provider` and optional `order`, `sortBy`. Includes `total_expenses`, `draft_expenses`, `issued_expenses` and `locked_expenses` when supplied. |
| `GET /customers/:id` | Yes | `get_party` with `kind: customer` and `id`. |
| `GET /providers/:id` | Yes | `get_party` with `kind: provider` and `id`. |
| `POST /customers/` | Yes | `prepare_party` with `action: create` and `kind: customer` → `confirm_operation`. |
| `POST /providers/` | Yes | `prepare_party` with `action: create` and `kind: provider` → `confirm_operation`. |
| `PUT /customers/:id` | Yes | `prepare_party` with `action: update`, `kind: customer` and either `id` or `nif` → `confirm_operation`. |
| `PUT /providers/:id` | Yes | `prepare_party` with `action: update`, `kind: provider` and either `id` or `nif` → `confirm_operation`. |
| `DELETE /customers/:id` | Yes | `prepare_party` with `action: delete`, `kind: customer` and either `id` or `nif` → `confirm_operation`. Empty request body. |
| `DELETE /providers/:id` | Yes | `prepare_party` with `action: delete`, `kind: provider` and either `id` or `nif` → `confirm_operation`. Empty request body. |

| List parameter | Status | find_party input |
| --- | --- | --- |
| `filter` | Yes | `query` sends the name, NIF, address or contact search to Tukonta. For a complete set, follow `nextOffset` to `stopReason: end`, keeping the company, kind, query and sort order. |
| `offset`, `limit` | Yes | `offset`, `limit`. |
| `order` | Yes | `asc` or `desc` for customers and suppliers. [Pagination](https://developers.tukonta.com/empezar/primeros-pasos/#paginaci%C3%B3n-y-filtros-de-las-listas) |
| `sortBy` (suppliers) | Yes | `createdAt`, `updatedAt`, `business_name`, `trade_name`, `cif`, `town`, `region`. |

For POST, pass the record fields to `prepare_party` with `action: create`. For PUT, pass the changed fields at the top level of `prepare_party` with `action: update`. MCP reads the record and sends the full set of available fields in the PUT request.

| POST/PUT field | Status | Preparation input |
| --- | --- | --- |
| `business_type` | Yes | `business_type` on create and update. |
| `cif` | Yes | `cif` on create and update. |
| `trade_name` | Yes | `trade_name` on create and update. |
| `business_name` | Yes | `business_name` on create and update. |
| `name` | Yes | `name` on create and update. |
| `surname_1` | Yes | `surname_1` on create and update. |
| `surname_2` | Yes | `surname_2` on create and update. |
| `address` | Yes | `address` on create and update. |
| `postal_code` | Yes | `postal_code` on create and update. |
| `town` | Yes | `town` on create and update. |
| `country_code` | Yes | `country_code` on create and update. |
| `region` | Yes | `region` on create and update. |
| `contact_person` | Yes | `contact_person` on create and update. |
| `phone` | Yes | `phone` on create and update. |
| `email` | Yes | `email` on create and update. |
| `web` | Yes | `web` on create and update. |
| `fax` | Yes | `fax` on create and update. |
| `personal_comment` | Yes | `personal_comment` on create and update. |
| `has_surcharge` (customers) | Yes | `has_surcharge` on create and update. Read with `find_party.withSurcharge` or `get_party`. |

## Filters for Ingresos, Facturas and Gastos

The date range for `list_documents` is optional. Pass `from` and `to` together or omit both. MCP rejects a single date, which Tukonta would use to select that day only. `maxItems` caps the result set. The `reconcile_expenses` prompt requires both dates. `query` preserves the filters for resuming the list. When there is only one business activity, Tukonta skips filtering by activity code. [Pagination rules](https://developers.tukonta.com/empezar/primeros-pasos/#paginaci%C3%B3n-y-filtros-de-las-listas)

| API parameter | Lists | Status | list_documents input |
| --- | --- | --- | --- |
| `filter` | All | Yes | `number`. Full invoice number with the series, part of an expense number, or full income document number. |
| `customer` | Invoices | Yes | `partyId` or `partyName`. Both use the same API parameter. |
| `customer_id` | Income | Yes | `partyId` |
| `customer` | Income | Yes | `partyName` |
| `provider_id` | Expenses | Yes | `partyId` |
| `provider_cif` | Expenses | Yes | `partyNif` |
| `provider` | Expenses | Yes | `partyName` |
| `issued` | Invoices and expenses | Yes | `status: draft` sets `false`. `status: issued` sets `true`. |
| `payment_status` | All | Yes | `paymentStatus` accepts `pending` and `paid`. |
| `min` | All | Yes | `minTotal` |
| `max` | All | Yes | `maxTotal` |
| `minDate` | All | Yes | `from` |
| `maxDate` | All | Yes | `to` |
| `epigraph` | All | Yes | `epigraph` |
| `order`, `offset`, `limit` | All | Yes | `order`, `offset`, `limit` |

## Ingresos

[Ingresos resource](https://developers.tukonta.com/recursos/ingresos/)

| Method and path | Status | MCP and input |
| --- | --- | --- |
| `GET /incomes/` | Yes | `list_documents` with `kind: income` and filters from the shared filter table. |
| `GET /incomes/:id` | Yes | `get_document` with `kind: income` and `id`. |
| `POST /incomes/` | Yes | `prepare_income` with `action: create` → `confirm_operation` |
| `PUT /incomes/:id` | Yes | `prepare_income` with `action: update` → `confirm_operation`, using `incomeId` and `lookup` to find the record. Use `prepare_payment → confirm_operation` with `kind: income` for payments. |
| `DELETE /incomes/:id` | Yes | `prepare_delete_document → confirm_operation` with `kind: income` and `id` or `lookup`. Empty request body. |

| POST/PUT field | Status | Preparation input for create / update |
| --- | --- | --- |
| `customer` | Yes | `customerId`, `customerNif` / `changes.customer.customerId`, `changes.customer.customerNif`. |
| `document_number` | Yes | `documentNumber` / `changes.documentNumber`. |
| `date` | Yes | `date` / `changes.date`. |
| `note` | Yes | `note` / `changes.note`. |
| `epigraph` | Yes | `epigraph` / `changes.epigraph`. |
| `invoice_lines` | Yes | `lines` / `changes.lines` with `add`, `change`, `remove`. |
| `invoice_lines[].concept` | Yes | `lines[].concept` / `changes.lines[].concept` to add or `changes.lines[].changes.concept` to change. |
| `invoice_lines[].amount` | Yes | `lines[].amount` / `changes.lines[].amount` to add or `changes.lines[].changes.amount` to change. |
| `invoice_lines[].vat_rate` | Yes | `lines[].vatRate` / `changes.lines[].vatRate` to add or `changes.lines[].changes.vatRate` to change. |
| `invoice_lines[].income_type` | Yes | `lines[].incomeType` / `changes.lines[].incomeType` to add or `changes.lines[].changes.incomeType` to change. |
| `invoice_lines[].retention_rate` | Yes | `lines[].retentionRate` / `changes.lines[].retentionRate` to add or `changes.lines[].changes.retentionRate` to change. |
| `invoice_lines[].surcharge_rate` | Yes | `lines[].surchargeRate` / `changes.lines[].surchargeRate` to add or `changes.lines[].changes.surchargeRate` to change. |
| `invoice_lines[].id` | Yes | `changes.lines[].line.lineId` selects an existing line. The record provides the IDs of saved lines. |
| `transactions` | Yes | `payments`, `dueDate`, `charged` / `changes.payments`, `changes.dueDate`, `changes.charged`. See [Vencimientos](#vencimientos). |

## Facturas

[Facturas resource](https://developers.tukonta.com/recursos/facturas/)

| Method and path | Status | MCP and input |
| --- | --- | --- |
| `GET /invoices/` | Yes | `list_documents` with `kind: invoice` and filters from the shared filter table. |
| `GET /invoices/:id` | Yes | `get_document` with `kind: invoice` and `id`. The record includes TicketBAI details and the link to the original invoice when available. The list and detail summary use the original invoice series from `serie` or `invoice_serie`. |
| `GET /invoices/:id/pdf` | Yes | `get_invoice_pdf` with `id` saves the PDF locally and returns a link. |
| `POST /invoices/:id/email` | Yes | `prepare_email_invoice → confirm_operation` for a draft or issued invoice. Look up by `invoiceId`, by series and issued invoice number, or by customer and date or total. The draft preview shows the date, customer and amount. In Sandbox, Tukonta sends email to the account address. Production requires a confirmation window. |
| `POST /invoices/` | Yes | `prepare_invoice` with `action: create` → `confirm_operation`, or `prepare_invoice_correction` with `action: rectificative` → `confirm_operation`. Under the owner's decision of 7 December 2026, issuance uses a separate confirmation (`prepare_issue_invoice → confirm_operation`). Direct POST with `issued: true` is intentionally unused. |
| `PUT /invoices/:id` | Yes | `prepare_invoice` with `action: update` → `confirm_operation`, `prepare_issue_invoice → confirm_operation`, `prepare_invoice_correction` with `action: update_issued` → `confirm_operation` and `prepare_payment → confirm_operation`. For locked invoices, the note and payment schedule are available. Draft corrections can change the original invoice. A corrective invoice cannot be dated earlier than its original. Issuance checks the draft line total against the document and its schedule, and checks the issued document against the expected total, series and schedule. |
| `DELETE /invoices/:id` | Yes | `prepare_delete_document → confirm_operation` with `kind: invoice` and `id` or `lookup`. The API deletes eligible drafts only. Empty request body. |
| `PUT /invoices/:id/undo` | Yes | `prepare_invoice_correction` with `action: undo` → `confirm_operation`, using `invoiceId` or `lookup`. Empty request body. |

| Email field | Status | Input and response |
| --- | --- | --- |
| `to` | Yes | `to` or the address on the customer record. MCP sends one validated address. |
| `subject`, `body` | Yes | Optional inputs with the same names. When omitted, Tukonta uses its template. |
| `to` in the response | Yes | The server checks the address in the Tukonta response against the preview and shows it in the result. |
| `message` in the response | Yes | After sending, `confirm_operation` returns the original text in `tukontaMessage` alongside the localized summary. |

| POST/PUT field | Status | Preparation input |
| --- | --- | --- |
| `customer` | Yes | `customerId`, `customerNif` on create, and `changes.customer.customerId`, `changes.customer.customerNif` when editing a draft or unlocked issued invoice. A rectificativa uses the original invoice's customer. |
| `description` | Yes | `description` when creating a draft, and `changes.description` when editing a draft or issued invoice, subject to locks. |
| `footer` | Yes | `footer` when creating a draft, and `changes.footer` when editing a draft or issued invoice, subject to locks. |
| `note` | Yes | `note` when creating a draft, and `changes.note` when editing a draft or issued invoice, subject to locks. |
| `date` | Yes | `date` on create and `changes.date` when editing a draft. A rectificativa has a `date` that defaults to today. MCP checks the original invoice date and the activity period. The API rejects dates submitted when editing an issued invoice. |
| `issued` | Yes | `false` when creating a draft, `true` through `prepare_issue_invoice → confirm_operation`. Under the owner's decision of 7 December 2026, issuance uses a separate confirmation (`prepare_issue_invoice → confirm_operation`). Direct POST with `issued: true` is intentionally unused. |
| `serie` | Yes | `prepare_issue_invoice.serie` or `prepare_invoice_correction.serie` with `action: rectificative` for IVA-OSS. Use `changes.serie` when choosing an IVA-OSS original on a corrective draft. For ordinary drafts, the API saves the series at issuance. |
| `rectificative_invoice` | Yes | `prepare_invoice_correction.invoiceId` with `action: rectificative` or `lookup` identifies the original issued invoice. Use `prepare_invoice` with `action: update` and `changes.rectificativeInvoiceId` to change the original on a corrective draft. |
| `epigraph` | Yes | `epigraph` on create and `changes.epigraph` when editing a draft or unlocked issued invoice. The choice is available when there are several business activities. Issuing and creating a rectificativa use the saved activity code. |
| `invoice_lines` | Yes | `lines` on create, `changes.lines` with `add`, `change`, `remove` on update. For a rectificativa, use `lines` or `fullCancellation`. |
| `invoice_lines[].quantity` | Yes | `lines[].quantity` on create or for a rectificativa, `changes.lines[].quantity` to add, `changes.lines[].changes.quantity` to change. |
| `invoice_lines[].concept` | Yes | `lines[].concept` on create or for a rectificativa, `changes.lines[].concept` to add, `changes.lines[].changes.concept` to change. |
| `invoice_lines[].unit_price` | Yes | `lines[].unitPrice` on create or for a rectificativa, `changes.lines[].unitPrice` to add, `changes.lines[].changes.unitPrice` to change. |
| `invoice_lines[].vat_rate` | Yes | `lines[].vatRate` on create or for a rectificativa, `changes.lines[].vatRate` to add, `changes.lines[].changes.vatRate` to change. |
| `invoice_lines[].income_type` | Yes | `lines[].incomeType` on create or for a rectificativa, `changes.lines[].incomeType` to add, `changes.lines[].changes.incomeType` to change. |
| `invoice_lines[].retention_rate` | Yes | `lines[].retentionRate` on create or for a rectificativa, `changes.lines[].retentionRate` to add, `changes.lines[].changes.retentionRate` to change. |
| `invoice_lines[].surcharge_rate` | Yes | `lines[].surchargeRate` on create or for a rectificativa, `changes.lines[].surchargeRate` to add, `changes.lines[].changes.surchargeRate` to change. |
| `invoice_lines[].id` | Yes | `changes.lines[].line.lineId` selects an existing line. The record provides the IDs of saved lines. |
| `transactions` | Yes | `payments` and `dueDate` on create, `changes.payments` and `changes.dueDate` on update. Use `prepare_payment → confirm_operation` for payments. See [Vencimientos](#vencimientos) for existing payment IDs. |

## Gastos

[Gastos resource](https://developers.tukonta.com/recursos/gastos/) · [Imports with DUA](https://developers.tukonta.com/recursos/gastos/#importaciones-con-dua)

| Method and path | Status | MCP and input |
| --- | --- | --- |
| `GET /expenses/` | Yes | `list_documents` with `kind: expense` and filters from the shared filter table. If Tukonta omits `payment_status`, MCP derives it only from a nonempty schedule with a paid flag on every row and amounts adding up to the expense total. |
| `GET /expenses/:id` | Yes | `get_document` with `kind: expense` and `id`. The record shows the import tax base and VAT when included in the response. |
| `POST /expenses/` | Yes | `prepare_expense` with `action: create` → `confirm_operation` |
| `PUT /expenses/:id` | Yes | `prepare_expense` with `action: update` → `confirm_operation`, using `expenseId` or `lookup`. For confirmation, use `prepare_expense` with `action: confirm` → `confirm_operation`. For payments, use `prepare_payment → confirm_operation` with `kind: expense`. The API documents note and schedule changes on locked expenses. MCP sends a schedule-only PUT for a locked expense. This request could not be verified in Sandbox because no locked test expense was available. |
| `POST /expenses/:id/attachment` | Yes | `prepare_attach_expense_pdf → confirm_operation`, using `expenseId` or `lookup`. The multipart field `file` comes from `pdfPath` or from `attachPdf` and `uploadFor`. MCP returns `attachmentId`, `pdfStatus`, `fileName`, `fileSize` and `mimeType`. When creating an expense, the same inputs attach the PDF in a separate request and return the same metadata. |
| `DELETE /expenses/:id` | Yes | `prepare_delete_document → confirm_operation` with `kind: expense` and `id` or `lookup`. Applies to unlocked drafts and confirmed expenses. Empty request body. |

| POST/PUT field | Status | Preparation input |
| --- | --- | --- |
| `provider` | Yes | `providerId`, `providerNif` on create, and `changes.provider.providerId`, `changes.provider.providerNif` on update. |
| `issued` | Yes | `prepare_expense.confirm` on create. `prepare_expense` with `action: confirm` → `confirm_operation` confirms a draft. `prepare_expense` with `action: unconfirm`, followed by `confirm_operation`, returns an unlocked confirmed expense to draft. |
| `date`, `expense_date` | Yes | `date` on create and `changes.date` on update. MCP sends the canonical field `date` to the API. |
| `expense_number` | Yes | `expenseNumber` on create and `changes.expenseNumber` on update. |
| `note` | Yes | `note` on create and `changes.note` on update. |
| `is_purchased_in_foreign_provider_country` | Yes | `foreignPurchase` on create and `changes.foreignPurchase` on update. |
| `epigraph` | Yes | `prepare_expense.epigraph` on create and `changes.epigraph` when editing a draft or confirmed unlocked expense, if the company has multiple business activities. |
| `expense_lines` | Yes | `lines` on create and `changes.lines` with `add`, `change`, `remove` on update. |
| `expense_lines[].concept` | Yes | `lines[].concept` on create, `changes.lines[].concept` to add or `changes.lines[].changes.concept` to change. |
| `expense_lines[].amount` | Yes | `lines[].amount` on create, `changes.lines[].amount` to add or `changes.lines[].changes.amount` to change. |
| `expense_lines[].expense_type` | Yes | `lines[].expenseType` on create, `changes.lines[].expenseType` to add or `changes.lines[].changes.expenseType` to change. |
| `expense_lines[].imputation` | Yes | `lines[].imputation` on create, `changes.lines[].imputation` to add or `changes.lines[].changes.imputation` to change. |
| `expense_lines[].vat_rate` | Yes | `lines[].vatRate` on create, `changes.lines[].vatRate` to add or `changes.lines[].changes.vatRate` to change. |
| `expense_lines[].retention_rate` | Yes | `lines[].retentionRate` on create, `changes.lines[].retentionRate` to add or `changes.lines[].changes.retentionRate` to change. |
| `expense_lines[].surcharge_rate` | Yes | `lines[].surchargeRate` on create, `changes.lines[].surchargeRate` to add or `changes.lines[].changes.surchargeRate` to change. |
| `expense_lines[].customs_vat` | Yes | `lines[].customsVat` on create, `changes.lines[].customsVat` to add or `changes.lines[].changes.customsVat` to change. |
| `expense_lines[].dua_number` | Yes | `lines[].customsVat.duaNumber` on create, `changes.lines[].customsVat.duaNumber` to add or `changes.lines[].changes.customsVat.duaNumber` to change. |
| `expense_lines[].dua_admission_date` | Yes | `lines[].customsVat.admissionDate` on create, `changes.lines[].customsVat.admissionDate` to add or `changes.lines[].changes.customsVat.admissionDate` to change. |
| `expense_lines[].dua_supplier_expense` | Yes | `lines[].customsVat.supplierExpenseId` on create, `changes.lines[].customsVat.supplierExpenseId` to add or `changes.lines[].changes.customsVat.supplierExpenseId` to change. |
| `expense_lines[].id` | Yes | `changes.lines[].line.lineId` selects an existing line. The record provides the IDs of saved lines. |
| `expense_lines[].investment` | Yes | Derived from the expense category. The API requires `true` for group 2 and `false` or omission for groups 5 and 6. These exhaust the permitted values. |
| `transactions` | Yes | `payments`, `dueDate`, `paid` and `paidDate` on create. On update, `changes.payments` replaces the whole schedule, and `changes.dueDate` sets one payment covering the total. `prepare_payment → confirm_operation` marks or unmarks a payment, including for expenses with DUA. |

The API rejects `attachments` in JSON. MCP sends the file through `POST /expenses/:id/attachment`. The operation result includes `attachmentId`, `fileName`, `fileSize` and `mimeType`.

## Vencimientos

The document request body carries payments in `transactions`. [Vencimientos resource](https://developers.tukonta.com/recursos/vencimientos/)

| Field | Status | Input and rules |
| --- | --- | --- |
| `transactions[].date` | Yes | `payments[].date` or `dueDate` on create. For a fully paid expense, also `paidDate`. To edit the schedule for invoices, expenses or income, use `changes.payments[].date` or `changes.dueDate`. For recording a payment, use `prepare_payment.date`. |
| `transactions[].due_date` (expenses) | Yes | API alias. MCP sends `date` and reads both variants. |
| `transactions[].amount` | Yes | `payments[].amount` on create. `changes.payments[].amount` when editing an invoice, expense or income schedule. `prepare_payment.amount` or `prepare_payment.full` when recording a payment. MCP calculates the amount for a single payment that covers the total. On issued rectificativas, refund amounts keep the negative sign. Sandbox verified a partial refund followed by the full remaining refund. |
| `transactions[].charged` (invoices and income) | Yes | `payments[].charged` on create and `changes.payments[].charged` for a new schedule. For income, `charged` and `changes.charged` can also mark the full amount paid. Use `prepare_payment` to mark an existing payment and `unmark: true` to unmark it. |
| `transactions[].paid` (expenses) | Yes | `prepare_expense.payments[].paid` and `prepare_expense.paid` on create. For an existing expense, use `prepare_payment.amount`, `prepare_payment.full`, `prepare_payment.unmark` and `confirm_operation`. |
| `transactions[].id` | Yes | `prepare_payment.transactionId` and `prepare_income.changes.payments[].id` with `action: update`. For income, an entry without an ID keeps the ID, method and paid flag of a unique match by date and amount. Multiple matches require a payment ID. The preview identifies removed paid entries. In an expense schedule, `changes.payments[].id` preserves the payment and its paid status. For draft and issued invoices, `changes.payments[].id` keeps an existing payment and its method. For invoices, entries without an ID create payments. Omitted entries are removed. The preview identifies affected paid entries. |
| `transactions[].company_payment_method` | Yes | API response field read by `get_document`. The reference documents no separate input for changing payment method. `confirm_operation` checks that the method is preserved when a payment is marked. |

## Rate limits and maintenance

A rate-limited write with HTTP 429 reports the `Retry-After` delay in `retryAfterSec` when available. When the monthly quota is exhausted (`quota_exhausted`), the response omits `retryAfterSec` and gives no advice to retry the write. MCP treats a write response as a maintenance refusal when HTTP 503 includes a valid `Retry-After` header and a JSON `message` containing “mantenimiento.” Other 5xx responses require reconciliation. MCP never retries the write automatically. [API rate limits and maintenance](https://developers.tukonta.com/empezar/limites/)

## Listados

[Tukonta reference lists](https://developers.tukonta.com/referencia/listados/) · [ISO 3166](https://www.iso.org/iso-3166-country-codes.html) · [INE codes](https://www.ine.es/daco/daco42/codmun/cod_provincia.htm)

| Reference list | Status | Use |
| --- | --- | --- |
| Countries | Yes | `prepare_party.country_code` with `action: create` and `action: update`. The local schema uppercases and accepts all two-letter codes. MCP checks the format and passes the value to Tukonta. |
| Provinces | Yes | `prepare_party.region` with `action: create` and `action: update`. For Spain, a postal code can infer one of 52 names, including Ceuta and Melilla. The checked reference list is in [spain.ts](../src/write/spain.ts). |
| Income accounts | Yes | All 12 codes in [articles.ts](../src/tukonta/articles.ts). Use `incomeType` on income and invoice lines. The response values `product` and `service` map to their ten-digit codes. |
| Expense accounts | Yes | All 57 codes in [articles.ts](../src/tukonta/articles.ts). Use `expenseType` on a line or let MCP derive it from `customsVat`. |

## Features absent from the API

The following methods and fields are absent from API reference v1.7.3 as of **10 December 2026**. [Reference version](https://developers.tukonta.com/referencia/versiones/)

- The “Productos y servicios” catalogue and links to its entries from document lines. [Facturas resource](https://developers.tukonta.com/recursos/facturas/)
- Currency and discount fields, and a separate field for the basis of VAT exemption. The basis can be written as text in the invoice `footer`. [Facturas resource](https://developers.tukonta.com/recursos/facturas/) · [Ingresos resource](https://developers.tukonta.com/recursos/ingresos/)
- Attachments for invoices and income. Expenses have a separate documented PDF upload request. [Facturas resource](https://developers.tukonta.com/recursos/facturas/) · [Ingresos resource](https://developers.tukonta.com/recursos/ingresos/) · [Gastos resource](https://developers.tukonta.com/recursos/gastos/#adjuntar-un-documento-a-un-gasto-ya-creado)
- Reading an expense PDF, editing company details and separate HTTP operations for reference lists or payment schedules. [Gastos resource](https://developers.tukonta.com/recursos/gastos/) · [Empresa resource](https://developers.tukonta.com/recursos/empresa/) · [Vencimientos resource](https://developers.tukonta.com/recursos/vencimientos/)
