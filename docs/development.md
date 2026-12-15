# Developing and testing Unofficial MCP Connector for Tukonta

## Install from source

Run the following on the machine and in the environment where the MCP server will run.

```sh
git clone https://github.com/hospinteltech/tukonta-mcp.git
cd tukonta-mcp
npm ci
npm run build
```

The server starts with `node dist/server.js`. In your client settings, use absolute paths to the built file and to Node.js, especially when using a Node version manager. Find Node with `command -v node` on macOS, Linux and WSL or `(Get-Command node).Source` in PowerShell.

For a new installation, use the [setup command](../README.md#install). Add `--yes` to connect detected apps automatically. Key migration still requires a separate answer. The setup check displays the version, starts MCP, tests credential storage and verifies that each key matches its company. If npm reports a newer stable release, the check shows its setup command. Download extension packages from the corresponding GitHub Release. [Releases for maintainers](releasing.md)

## Company profiles and keys

> **Data privacy.** When you use the connector, Tukonta request results are sent to your AI assistant. Its provider may process and store them under its own terms, possibly outside the European Union. Before you configure a company, review your AI provider's data processing terms and the [privacy policy](../PRIVACY.md).

The local setup page reloads settings for the next MCP call. If the company is already connected in that environment, the page lets you replace its key or add a separate connection under another name. Ask the chat to list connections, change one, set a default or remove a connection. [Setup design and storage](setup-design.md)

For an environment-based installation, create `~/.config/tukonta-mcp/config.json` or set `TUKONTA_MCP_CONFIG` to its absolute path. On Windows, `~` is the Windows home folder. `default` selects a profile for calls without a `profile` argument. Use a separate profile for each company and environment. `keyEnv` names the variable holding the key.

```json
{
  "default": "main-sandbox",
  "companies": {
    "main-sandbox": { "env": "sandbox", "keyEnv": "TUKONTA_KEY_MAIN_SANDBOX", "expectedCompanyId": 1234 },
    "second-sandbox": { "env": "sandbox", "keyEnv": "TUKONTA_KEY_SECOND_SANDBOX", "expectedCompanyId": 5678 }
  }
}
```

To set up a new profile, leave out `expectedCompanyId` and supply the key in the variable named by `keyEnv`. From the repository root, run `node dist/cli.js whoami --profile main-sandbox`. Check the company and environment, enter the returned ID as `expectedCompanyId`, then repeat the command to verify the binding. MCP calls to Tukonta require a pinned company ID and reject a company mismatch. The `tuk_test_` prefix identifies Sandbox. Other keys with the `tuk_` prefix use Production.

For a single read-only profile, you can set `TUKONTA_API_KEY`, `TUKONTA_ENV` and `TUKONTA_COMPANY_ID` in the environment in place of a config file. That profile is named `default`. The server rereads the file on each call. If you change launch environment variables, restart the client so the MCP process inherits them.

Prefer entering keys on the local setup page. It uses the system credential store, with a file restricted to your user account as a fallback for new entries. Keep private `keys.env` and `config.toml` files outside the repository. Keep key values out of terminal history, logs, screenshots and messages. Verify the environment and company binding for each profile. If a key has leaked, revoke it in Tukonta and create a replacement.

## Interface languages

1. Add a `Dictionary` in `src/i18n/locales/`. Match the keys and placeholders in `en.ts`, including the language's own name and all plural keys.
2. Register the dictionary in `src/i18n/locales/index.ts` and add its regional locale to the table used by `formatLocale()` in `src/i18n/index.ts`.
3. Translate the `setup` confirmation prompts. Check that the letters shown in the hints are accepted by `askConfirmation` in `src/setup/confirm.ts`.
4. Update `test/i18n.test.ts` with the expected locale resolution and number formatting. Run `npm test` to verify dictionary coverage, placeholders and confirmation input.

## Connect Codex CLI or Codex App manually

Read the [data privacy note](#company-profiles-and-keys) before you connect a company.

Open `~/.codex/config.toml` on macOS or Linux, or `%USERPROFILE%\.codex\config.toml` for the local agent on Windows. Add the block below with your absolute paths. On Windows, TOML paths can use forward slashes, as in `C:/Program Files/nodejs/node.exe`.

```toml
[mcp_servers.tukonta]
command = "/absolute/path/to/node"
args = ["/absolute/path/to/tukonta-mcp/dist/server.js"]
tool_timeout_sec = 60

[mcp_servers.tukonta.env]
TUKONTA_MCP_CONFIG = "/absolute/path/to/config.json"
```

Enter the key on the local company setup page opened by `add_company`. The profile uses `keyRef` to refer to the protected key. For an environment-based profile, supply the key in the Codex process environment and add only the variable name to `[mcp_servers.tukonta]`, for example `env_vars = ["TUKONTA_KEY_MAIN_SANDBOX"]`. `tool_timeout_sec` sets the client timeout. The connector has a 45-second default call deadline, configurable through `TUKONTA_MCP_TOOL_DEADLINE_MS`. [Codex MCP documentation](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)

- **Codex CLI.** Check the configuration with `codex mcp list`. Open a new session and enter `/mcp`.
- **Codex App on macOS or Windows.** Fully restart the app and check that `tukonta` is enabled under **MCP servers**. In a new local chat, enter `/mcp`. [MCP settings in Codex App](https://learn.chatgpt.com/docs/extend/mcp?surface=app)

### WSL and Windows native

Check whether Codex App is in **Windows native** or **WSL** mode. A mode change takes effect after a restart. In Windows native mode, run setup from PowerShell. Setup replaces the WSL path when needed. [Codex App on Windows](https://learn.chatgpt.com/docs/windows/windows-app)

- **App using a WSL agent.** The server runs in the selected distribution. Edit `~/.codex/config.toml` in WSL and run `codex mcp list` there. The GUI may save its settings in the Windows config. Use absolute Linux paths for Node.js, the server and the profiles. If using nvm, find Node with `command -v node`. Codex App starts the process without loading `~/.bashrc`. Use the local company setup page to store a key under `keyRef`. For `keyEnv`, ensure the Codex process already inherits the variable and list its name in `env_vars`. Codex App logs identify this server with `hostId=remote-wsl:<distribution>`.
- **Manually launching a WSL server from Windows native.** Edit `%USERPROFILE%\.codex\config.toml`. Use the distribution name from `wsl.exe --list --quiet` and the path to Node in that distribution. The example passes an existing variable from the Windows Codex App process through to WSL. List only its name in `env_vars` and `WSLENV`. This configuration still needs a client check. [Codex in WSL](https://learn.chatgpt.com/docs/windows/wsl) · [Passing environment variables into WSL](https://learn.microsoft.com/en-us/windows/wsl/filesystems)

```toml
[mcp_servers.tukonta]
command = "wsl.exe"
args = ["--distribution", "Ubuntu", "--exec", "/usr/bin/node", "/home/user/tukonta-mcp/dist/server.js"]
tool_timeout_sec = 60
env_vars = ["TUKONTA_KEY_MAIN_SANDBOX"]

[mcp_servers.tukonta.env]
TUKONTA_MCP_CONFIG = "/home/user/.config/tukonta-mcp/config.json"
WSLENV = "TUKONTA_MCP_CONFIG/u:TUKONTA_KEY_MAIN_SANDBOX/u"
```

## Connect Claude manually

Read the [data privacy note](#company-profiles-and-keys) before you connect a company.

Both examples use a private environment file outside the repository, such as `~/.config/tukonta-mcp/keys.env`. Use the variable name from `keyEnv` and its key value. Node reads the file at startup. To verify the initial binding with the same file, run `node --env-file=/absolute/path/to/keys.env dist/cli.js whoami --profile main-sandbox`.

```dotenv
TUKONTA_KEY_MAIN_SANDBOX=<sandbox API key>
```

### Claude Code

Register the local stdio server from a terminal. `--scope user` makes it available across your projects. Substitute your absolute paths.

```sh
claude mcp add --scope user --transport stdio tukonta -- /absolute/path/to/node --env-file=/absolute/path/to/keys.env /absolute/path/to/tukonta-mcp/dist/server.js
claude mcp list
```

If the profile file is elsewhere, add `TUKONTA_MCP_CONFIG=/absolute/path/to/config.json` to the environment file. On Windows, quote paths with spaces, including the entire `--env-file=...` argument. Check the connection with `/mcp` in a new session. [Claude Code stdio syntax](https://code.claude.com/docs/en/mcp#option-3-add-a-local-stdio-server)

### Claude Desktop

In current Claude Desktop for Windows, use **Settings → Desktop app → Extensions → Local MCP servers → Edit Config** to open the active file. In other versions, look under **Developer → Edit Config**.

- macOS uses `~/Library/Application Support/Claude/claude_desktop_config.json`.
- Current Windows Microsoft Store (MSIX) builds use `%LOCALAPPDATA%\Claude-Data\claude_<id>\claude_desktop_config.json` where `<id>` is the MSIX package family name suffix.
- Earlier MSIX builds use `%LOCALAPPDATA%\Packages\<PackageFamilyName>\LocalCache\Roaming\Claude\claude_desktop_config.json`.
- The regular Windows installation uses `%APPDATA%\Claude\claude_desktop_config.json`.

`setup --check --verbose` reports the active path and flags unused files. Fully quit Claude Desktop before editing. Add `tukonta` to the `mcpServers` object and keep the existing entries. On Windows, use forward slashes or escape backslashes as `\\`.

```json
{
  "mcpServers": {
    "tukonta": {
      "command": "/absolute/path/to/node",
      "args": [
        "--env-file=/absolute/path/to/keys.env",
        "/absolute/path/to/tukonta-mcp/dist/server.js"
      ],
      "env": {
        "TUKONTA_MCP_CONFIG": "/absolute/path/to/config.json"
      }
    }
  }
}
```

Reopen Claude Desktop so it reads the file. Check for `tukonta` in the local server list or chat connectors. [MCP guide to local servers](https://modelcontextprotocol.io/docs/develop/connect-local-servers)

### Verify the connection

In a new Codex or Claude chat, ask “Use `get_company` for profile `main-sandbox` and show the name, company ID, NIF and environment.” Compare the response to the Sandbox company. `list_companies` lists the local profiles before you call Tukonta.

## Write workflows

The [API coverage matrix](api-coverage.md) lists the available preparation actions and their fields. For uncertain results, including party deletions and income edits, follow [Recovery](write-design.md#recovery). Use `profile` and the previous operation ID as `resolvePending` if you need to clear a pending operation manually. To resend an email after verifying that it did not go out, use `allowResend: true` and `confirmPreviousUnknown: true` with a new preview.

Before making a decision from a partial list, follow [result completeness](#expense-reconciliation-and-result-completeness) to check which records were covered.

For an expense PDF up to 5 MiB, use `pdfPath` for a file in your home directory or the system's temporary directory. The path must avoid dot-prefixed file and directory names, and links must resolve inside one of those directories. For other files, use the offered local upload page and wait for it to confirm the upload. A completed upload to that page stages the file locally. Confirm the preview to send it to Tukonta. If the expense was created but the PDF result is unconfirmed, check the attachment in Tukonta before preparing another upload. A confirmed upload to an existing expense replaces its earlier PDF. See also [invoice PDF states](#invoice-pdfs).

## Expense reconciliation and result completeness

Provide a file or message listing the supplier document number, supplier NIF, date and total. In clients with MCP prompts, choose `reconcile_expenses`, give `from` and `to` in `yyyy-MM-dd` format and supply a `profile` if needed. You can also make the request in chat.

> Check Tukonta's expenses for 1 to 3 December 2026 in profile `main-sandbox` against the attached list. Show matches, possible duplicates and documents that appear in only one list.

The report distinguishes drafts, confirmed expenses and unknown statuses. Use `list_documents` with `kind: "expense"`, `all: true` and `offset: 0`. Reconciliation is complete if `complete: true` or if a continuous series of calls starts at `offset: 0` and reaches `stopReason: "end"`. Each continuation uses the preceding `nextOffset` and keeps the company, environment, profile and filters in `query`. Resolve read errors and check that `unparsed` is empty in every part. A continuation on its own still returns `complete: false`. In a partial result you can show matches and mark the check for missing documents as incomplete with a reason. To match a party by NIF, use `nifMatch: "exact"`.

## Invoice PDFs

Pass the invoice ID to `get_invoice_pdf` and give a `profile` if needed. It saves the PDF to `~/Downloads/tukonta/<profile>/<env>/invoice-<id>.pdf` on the computer running the MCP server. To select a different base directory, set `TUKONTA_MCP_DOWNLOADS` in the server environment and restart the client.

| State | Result |
|---|---|
| `ready` | Saved. The response includes the absolute path, MIME type and size in bytes. |
| `ticketbai_pending` | Hacienda is still processing the invoice in TicketBAI. Try later. |
| `pdf_not_ready` | The invoice exists and the PDF is still being prepared. Try later. |
| `not_found` | The selected company has no invoice for this ID. |
| `unknown_error` | The PDF could not be retrieved or saved. See `reason` and wait for `retryAfterSec` seconds if provided. |

Reason codes include `deadline`, `rate_limited`, `invalid_mime`, `too_large`, `not_pdf`, `write_failed`, `network` and `other`. The summary explains the reason. The limit is 20 MiB. A successful repeat for the same invoice replaces the existing file atomically.

## Tukonta API limits

[Tukonta developer reference](https://developers.tukonta.com/)

- View expense attachments in Tukonta. The v1 API provides neither the file nor its presence on reads.
- The limit is 600 requests per 5 minutes in Production and 300 in Sandbox. A `429` signals rate limiting. Use `Retry-After`, which the server can report as `retryAfterSec`. [Tukonta API limits](https://developers.tukonta.com/empezar/limites/)
- Sandbox copies the company, customers, suppliers and products. Create test invoices, expenses and income independently. Sandbox allows 100 invoices per month and 20 invoice emails per day. It simulates TicketBAI and marks invoices as test documents. [Sandbox conditions](https://developers.tukonta.com/empezar/entorno-de-pruebas/)

## Troubleshooting

- **Missing tools.** Verify that the agent is local, the server is enabled, the paths are absolute and `dist/server.js` exists. Restart the client. For Codex, check `codex mcp list`, `/mcp`, `enabled_tools` and `disabled_tools`. For startup timeouts, check `startup_timeout_sec`, which defaults to 10 seconds. [Codex configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference)
- **Startup error.** Run `node dist/server.js` with the same environment in a terminal. On success it waits for MCP requests on stdin. Startup errors go to stderr. For Claude Desktop, check `~/Library/Logs/Claude` or `%APPDATA%\Claude\logs`. For Codex, search the app log for `tukonta`. [Claude Desktop logs](https://modelcontextprotocol.io/docs/develop/connect-local-servers#troubleshooting) · [Codex logs](https://learn.chatgpt.com/docs/reference/troubleshooting#feedback-and-logs)
- **`401` or company mismatch.** Run `whoami` with the same profile and environment. Check `expectedCompanyId`, the variable named by `keyEnv`, the key's environment and your plan's API access.
- **Network timeout.** On macOS, Linux or WSL, run `curl -sS -o /dev/null -w "%{http_code}\n" https://api-sandbox.tukonta.com/v1/company/` without a key. An HTTP response such as `401` shows that you can reach the server. With Node.js 22.21.0 or later, the built-in `fetch` can use `NODE_USE_ENV_PROXY=1` and `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` in the server environment. [Node.js proxy configuration](https://nodejs.org/learn/http/enterprise-network-configuration#proxy-configuration) In Spain, connections to Cloudflare addresses, including `api.tukonta.com` and `api-sandbox.tukonta.com`, can be blocked during football matches. See the [README troubleshooting section](../README.md#troubleshooting).
- **Setup command fails.** Update Node.js and npm, then retry with the package version shown in the installation guide.

## Local development checks

```sh
npm ci
npm run lint
npm run typecheck
npm run build
npm test
```

Run `npx playwright install chromium` to install Chromium, then `npm run test:ui` to run the company setup browser tests.

`npm start` starts the built server over stdio. It uses MCP TypeScript SDK 2.x and supports protocol versions `2026-07-28`, `2025-11-25` and `2025-06-18`. [Write design](write-design.md)

## Sandbox smoke test

Run `npm ci` with dev dependencies, build the server and configure a profile with `env: "sandbox"` and `expectedCompanyId`. The script requires a Sandbox profile with a `tuk_test_` key and network access to `api-sandbox.tukonta.com`.

The profile's `keyEnv` gives the variable name. The script looks for it in `[mcp_servers.tukonta.env]` in `~/.codex/config.toml`, then in the process environment, then in the `--env-file` file. For `TUKONTA_MCP_CONFIG`, the order is process environment, `--env-file`, then the Codex table.

```sh
npm run smoke:sandbox
npm run smoke:sandbox -- --profile main-sandbox --save-fixtures ./sandbox-fixtures
npm run smoke:sandbox -- --profile main-sandbox --env-file "/absolute/path/to/keys.env"
```

For Claude Code, pass the same private file you use to connect the server. The syntax matches `node --env-file`. You can include the key and `TUKONTA_MCP_CONFIG`.

This manual check uses the built server over stdio. It verifies the connection, advertised tools and prompt, reads the company and first party pages, and lists documents over 31 calendar days including today in UTC. It checks the first record in each nonempty list and saves the first invoice PDF in a temporary directory removed after the check. Create test documents in that period, including an invoice with a ready PDF, to exercise record and PDF checks.

The output includes each tool, result, `complete` flag, count and timing. A row is `ok`, `empty`, or `error` if the tool fails, cannot parse documents or cannot save the PDF. Exit code `0` requires all rows to be `ok` or empty. The `complete` value describes each individual response. A first page or the `max_items` limit can return `complete: false`. Use a new directory for each `--save-fixtures` run. It saves anonymised `structuredContent` as JSON, retaining known field names and types and replacing unknown field names to remove data that might be embedded there. The CI workflow runs local tests without contacting Tukonta. The separate E2E Sandbox workflow uses the Sandbox API.

## Sandbox end-to-end tests

To run the tests locally, run `npm ci`, `npm run build`, and `npm run test:e2e`. Use your own Sandbox key with write access from the `sandbox` profile or the `TUKONTA_E2E_SANDBOX` variable. Check that the Sandbox is free of other runs first.

In CI, E2E Sandbox runs only from the owner's private repository, which holds the Sandbox secret. The owner can run it from **Actions → E2E Sandbox → Run workflow** and use the optional `ref` input to test a branch or commit SHA. [Running a workflow manually](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow)

For manual runs using the public source repository, use `main` or a commit SHA reachable from `main`.

A run creates four invoices, two expenses and one income record. It issues the ordinary invoice twice and the correction invoice once, and sends one test email with a draft PDF. Tukonta lists 100 invoices per month without specifying whether drafts count. The tests print the number of requests including checks and cleanup. When quota is low, the next scenario or cleanup waits for reset. The first run creates persistent `E2E Cliente` and `E2E Proveedor` records. Cleanup matches the [test run marker and its UUID](../test/e2e/cleanup.ts) at the start of the value, followed by a space or the end of the value. An invoice remains in Sandbox if it has been issued and issuance cannot be undone. [Tukonta Sandbox limits](https://developers.tukonta.com/empezar/entorno-de-pruebas/)

The expense PDF test uses Tukonta's upload response, since expense reads omit the attachment. The email test uses the send response. A receipt blocks sending the same draft again and sending it again after issuance. [Expenses API](https://developers.tukonta.com/recursos/gastos/#adjuntar-un-documento-a-un-gasto-ya-creado) · [Invoices API](https://developers.tukonta.com/recursos/facturas/#enviar-factura-por-email)

For manual checks, open the confirmation window in Codex and use a card with a short code in Claude Desktop.

## Set up Production

1. Create an API key in Tukonta for the intended company. Choose read-only access if the plan allows it.
2. Add a separate `main` profile to `companies` with `env: "production"` and `keyEnv: "TUKONTA_KEY_MAIN"`. Supply the key through that variable the same way as for Sandbox. Keep `default: "main-sandbox"` through the pilot.
3. With the same configuration and key as the server, run `node dist/cli.js whoami --profile main`. If the key is in a private environment file, run `node --env-file=/absolute/path/to/keys.env dist/cli.js whoami --profile main`. Compare the name, NIF and environment with the intended company, put the returned ID in the `main` profile's `expectedCompanyId` and repeat the command.
4. Restart the client. Explicitly set `profile: "main"` for calls to the Production company. Check the company and `PRODUCTION` marker on responses. Production allows 600 requests per 5 minutes.

On `company_mismatch`, stop reconciliation and check the configuration, key variable named by `keyEnv` and company for which the key was issued. If the wrong key was selected, use the key for the intended company. Edit `expectedCompanyId` only after comparing the ID with the intended company in Tukonta. Repeat `whoami --profile main` and proceed after it verifies the binding.

## Run a Production pilot

Choose one closed accounting month. Use identical dates and filters in MCP and the Tukonta interface.

- [ ] Call `list_documents` with `profile: "main"`, `all: true`, `offset: 0` and the month's dates separately for `expense`, `invoice` and `income`. Compare record counts and sums of `total_amount` with Tukonta for each kind using result sets with `complete: true`. If a month is too large, use non-overlapping date ranges and add the totals from the complete runs.
- [ ] Open one record of each kind with `get_document` using an ID from the list. Check the number, date, status, amount and available lines and payments against Tukonta.
- [ ] Use `find_party` to look up a customer (`kind: "customer"`) and supplier (`kind: "provider"`) by NIF. Check for `nifMatch: "exact"` and compare the IDs and NIFs with the records in Tukonta.
- [ ] Use `get_invoice_pdf` for an issued invoice. Check for `ready`, open the local file and compare it with the invoice in Tukonta.
- [ ] Report discrepancies in repository issues with the tool, record kind, affected field and steps using synthetic data. Keep real record IDs, periods, amounts, names and NIFs private.
