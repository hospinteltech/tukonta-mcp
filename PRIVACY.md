# Privacy policy

The Unofficial MCP Connector for Tukonta runs on your computer. No data passes
through the infrastructure of Hospitality Intelligence Technologies, S.L.

## On your computer

The connector reads your local configuration, including company profiles in
`~/.config/tukonta-mcp/config.json` by default. It saves API keys in the operating
system's credential store. If the store is unavailable, it uses a local file
with permissions `0600` on Unix or an access control list restricted to your
account on Windows. You can also supply keys through environment variables.

Downloaded invoice PDFs are saved on your computer. The connector serves
local pages for company setup and expense PDF selection on `127.0.0.1`.

The connector keeps local write state in `~/.local/state/tukonta-mcp` under your
home directory. `pending.json` tracks unfinished writes and removes each entry
after completion or recorded resolution. `email-receipts.json` stores send times
and hashed recipients to prevent duplicate sends. The directory can also hold
archives of the old write journal (`write-journal.old.jsonl`) and unreadable
pending state (`pending.broken-*.json`). If the journal cannot be read, the
connector creates `pending-generation.json` so it can reject earlier previews.

## Requests to Tukonta

The connector sends your API key and the data for your requests to the Tukonta
API at `api.tukonta.com` (Production) or `api-sandbox.tukonta.com` (Sandbox).
When you attach an expense PDF, the connector sends the file to Tukonta after
you confirm the operation.

## Your MCP client and AI provider

The connector returns tool results to your MCP client. These can include
invoices and information about customers, suppliers, income and expenses.
The client can pass the results to your AI assistant's provider. That provider
determines how it processes and stores the data and where it does so, possibly
outside the European Union. Hospitality Intelligence Technologies, S.L. has
no control over the provider's handling of your data.

Check the provider's privacy policy and data processing terms before you
connect. The same information applies if you configure profiles manually
and skip the connection page.

## Other network requests

The connector has no telemetry or analytics. The only other external request is
the version check in `setup --check`. It makes an unauthenticated GET to
`registry.npmjs.org/@hospinteltech%2Ftukonta-mcp/latest` without
sending API keys, company records, or personal data in the request.

## Who maintains this policy

Hospitality Intelligence Technologies, S.L. is the controller of this document.
For questions, use [GitHub Issues](https://github.com/hospinteltech/tukonta-mcp/issues).
For security concerns, use [private vulnerability reporting](SECURITY.md).
Do not include API keys, tax IDs or customer data in public issues.
