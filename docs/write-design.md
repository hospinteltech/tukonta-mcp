# Writing to Tukonta

## Preview and confirmation

The user chooses the company and environment. A write requires `allowWrite` in the profile and a key with write permission. MCP checks the company ID against the profile's binding.

A `prepare_*` tool reads the current data from Tukonta and shows a card with the action, document, changes and warnings. If the user changes any details, prepare a new card. A card is valid for five minutes. The server stores it in memory with the hash of a one-time token bound to the operation, company, environment and confirmation method. The assistant passes the card's `profile`, `operationId` and `token` to `confirm_operation`. The token stays hidden from the user.

- **In a window.** The assistant calls `confirm_operation`. The user checks the card again and chooses the action or cancels in a window in an app that supports MCP elicitation.
- **In chat.** The user explicitly confirms the action and the short code shown on the current card. The assistant then calls `confirm_operation`. The server can identify the confirmation channel. In chat, it has no way to establish who gave consent.
- **After cancellation or expiry.** Request a new card to continue. On completion, the server reports the channel through which confirmation was received.

## Editing an invoice

For a draft, use `prepare_invoice` with `action: update`. For an issued invoice, use `prepare_invoice_correction` with `action: update_issued`. In either case, `changes.payments` is the complete new schedule and must add up to the invoice total to the cent. Take the IDs from `get_document`. An entry with an existing ID keeps its payment method and, unless supplied, its `charged` flag. An entry without an ID creates a payment, initially unpaid unless marked. Omitted payments are removed. The card shows the old and new schedules and identifies any paid payment being removed or changed in amount. After confirmation the server reads the invoice to verify the result.

To change the original on a rectificativa draft, pass the new issued invoice's ID in `changes.rectificativeInvoiceId`. The original must belong to the same customer and must have been issued by the draft date. An IVA-OSS original requires a compatible series in the PUT. When several are available, choose one with `changes.serie`. The card shows both invoice numbers, and confirmation verifies the new link by reading the draft.

After an invoice email is sent, `confirm_operation` returns the localized send summary, the actual recipient in `sentTo` and Tukonta's original response text in `tukontaMessage`. The detailed JSON text returned to clients includes the same field.

## Tool output schemas

Publish an `outputSchema` only when the client needs a specific field from it. Currently that is `confirm_operation.tukontaMessage`. Keep the rest of the response shape out of the published schema to stay within the `tools/list` size limit.

## Production

In production, a confirmation window is required for these actions.

- Issue an invoice, undo issuance, edit an issued invoice or email an invoice.
- Delete a customer, supplier or document.
- Edit a confirmed expense, including its note or payment schedule, return it to draft, or attach or replace its PDF.
- Mark or unmark any payment on an invoice, expense or income record. This includes editing a draft invoice schedule to change a paid row (its paid flag, amount or date), add one or remove one. It also includes income updates that change a paid flag or replace a schedule with paid rows.
- Create an invoice, expense or income record with any payment already marked as paid.

Creating a new expense with a PDF follows the rules for creating an expense. When `requireElicitation` is enabled, every write requires a window. A client without a confirmation window directs the user to an app that supports it, such as Codex.

On MCP `2026-07-28`, the server returns an elicitation request and a signed `requestState` with the operation ID. The client passes its response when it calls `confirm_operation` again. The server rechecks expiry and the card's binding to the profile, company and token. For clients on `2025-11-25` and `2025-06-18` that declare support for the earlier form, the SDK displays it.

## Pipeline and journal

All writes use `OperationPipeline`. The preview must still be valid when the first write request starts. `confirm_operation` checks the card and the token's expiry, obtains confirmation, and rechecks the company binding and that the preview data is current. The journal is locked during the write. After acquiring the lock, the server reloads the profile, rechecks its write settings and company binding, and uses the reloaded credentials. Before sending the request, the server records the `sent` state, the company binding, the operation type, whether the operation required a window, and the data needed to reconcile the result. Additional reconciliation evidence is stored as SHA-256 hashes or arrays of hashes. The journal excludes keys, confirmation tokens, document text and email recipients.

If individual entries are invalid, the journal retains the valid entries and quarantines the invalid ones. Existing previews remain valid.

If the whole file is unreadable as a JSON array, the server archives it and stops the current operation before sending any write. The response includes the archive path and asks the user to check recent operations in Tukonta before retrying. Only whole-file quarantine invalidates every earlier preview, including previews held by other server processes. Prepare a new preview to confirm the retry.

After a write, the pipeline checks the response or reads the record from Tukonta. For multi-step operations, each request has its own journal entry. For example, if the expense was created and the PDF upload result is unconfirmed, the response retains the expense creation status and reports the attachment status separately.

## Recovery

If Tukonta definitively rejects a write, the card is consumed. Fix the issue and prepare a new card. If the write may have succeeded but its result is unverified, it stays `unknown` and a new write is blocked while the outcome is unresolved.

1. Check the result in Tukonta.
2. Repeat preparation for the same operation so the server can reconcile the previous attempt. When a read proves the previous write succeeded, repeating the same request returns its result, document ID and `recovered: true` without a new token. If the request differs, the result also asks you to repeat the new request. For a rectificativa, the server checks for a matching correction before showing a preview and again under the journal lock before creation. If several matches exist, choose the existing document.
3. If manual resolution is needed, call `confirm_operation` with the same `profile` and put the previous `operationId` in `resolvePending`. Leave `operationId` and `token` unset on that call. The journal's window requirement applies to manual resolution. Older Production entries without this field require a window for expense edits, expense PDF attachment, payment updates and income edits. Clearing the block does not send a write to Tukonta.

Issuing an invoice and submitting it to Hacienda have separate statuses. When an issued invoice is waiting for TicketBAI, check its current status in Tukonta. [Invoices API](https://developers.tukonta.com/recursos/facturas/)

### Unknown email result

Tukonta's API cannot verify a past email send. Check in Tukonta whether the email went out. If you verify that it did not, explicitly request a resend with `allowResend: true` and `confirmPreviousUnknown: true` on a new preview. Approve the resend in a confirmation window.

## Tukonta limits and restrictions

- Production allows 600 requests per 5 minutes, and Sandbox allows 300. On `429`, wait according to `Retry-After` or `retryAfterSec` from the response and then prepare a new card. [API rate limits](https://developers.tukonta.com/empezar/limites/)
- Sandbox allows 100 invoices per month and 20 invoice emails per day. TicketBAI is simulated. [Sandbox conditions](https://developers.tukonta.com/empezar/entorno-de-pruebas/)
- Expense PDFs are limited to 5 MiB. The API supports attaching a PDF. Use Tukonta to check for or view the attachment later. In the local single-user setup, the time-of-check to time-of-use race between validating a `pdfPath` and opening the file is an accepted risk. [Expenses API](https://developers.tukonta.com/recursos/gastos/)
- The published `tools/list` schemas and the size of returned lists are controlled separately. If a list reaches its limit, resume with `nextOffset`. [Expense reconciliation and result completeness](development.md#expense-reconciliation-and-result-completeness)
