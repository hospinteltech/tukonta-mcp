# Privacy policy

The MCP server runs on your computer and communicates locally with your MCP
client. It contacts `api.tukonta.com` for Production and
`api-sandbox.tukonta.com` for Sandbox. These are the only remote services the
server contacts for company data. Your MCP client receives tool results and
handles them according to its own privacy policy.

The server saves API keys in the operating system's credential store. If the
store is unavailable, it uses a local file with permissions `0600` on Unix or
an access control list restricted to your account on Windows. The server also
supports API keys supplied through environment variables.

Downloaded PDFs are saved on your computer. Company setup and expense PDF
selection can use a browser page served on your computer at `127.0.0.1`. An
expense PDF you attach is sent to Tukonta when you confirm the operation.

The server keeps local write state in `~/.local/state/tukonta-mcp` under your
home directory. `pending.json` tracks unfinished writes and removes each entry
after completion or recorded resolution. `email-receipts.json` stores send times
and hashed recipients to prevent duplicate sends. The directory can also hold
archives of the old write journal (`write-journal.old.jsonl`) and unreadable
pending state (`pending.broken-*.json`). If the journal cannot be read, the
server creates `pending-generation.json` so it can reject earlier previews.

The server has no telemetry or analytics. The only other external request is
the version check in `setup --check`. It makes an unauthenticated GET to
`registry.npmjs.org/@hospinteltech%2Ftukonta-mcp/latest` without
sending API keys, company records, or personal data in the request.
