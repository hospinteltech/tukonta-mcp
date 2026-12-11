English · [Español](README.es.md) · [Euskara](README.eu.md) · [Русский](README.ru.md)

# Tukonta MCP (unofficial)

Tukonta MCP connects Tukonta to a chat app on your computer. You can look up invoices, expenses and income, check expenses against a spreadsheet, and prepare invoice drafts. Issuing or emailing an invoice requires your confirmation.

> Unofficial community project. Not affiliated with, endorsed by, or supported by Gesfiser Ibr, S.L. (Tukonta). "Tukonta" is a registered trademark of its owner and is used here only to describe compatibility. This software is not tax, legal or accounting advice.

## What you need

- A paid Tukonta plan with API access. Ask the company owner to create an API key in the Tukonta web app under **Configuración → Claves de API**. [Tukonta's guide to API keys](https://developers.tukonta.com/empezar/autenticacion/)
- Claude Desktop, Codex App or CLI, or Claude Code. Tukonta MCP runs locally. The server interface is available in English, Spanish, Basque and Russian. Choose the language on the company connection page or set `TUKONTA_MCP_LANG`. The system language is the default.

## Install

> Pre-release: the npm package and Claude Desktop bundles are not published yet. Install from source: see [docs/development.md](https://github.com/hospinteltech/tukonta-mcp/blob/main/docs/development.md).

### Claude Desktop

When a release is available, download the `.mcpb` file for your computer from [GitHub Releases](https://github.com/hospinteltech/tukonta-mcp/releases). Double-click the file and follow the prompts. You can also open **Settings → Extensions → Advanced settings → Install Extension…** in Claude Desktop and select the file. [Claude Desktop's installation guide](https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop)

The `.mcpb` bundles are unsigned. Compare the downloaded file's SHA-256 hash with its entry in `SHA256SUMS.txt` from the same release.

### Codex App or CLI and Claude Code

Install Node.js 22 LTS (22.13 or later) or a newer supported release, including npm.

Open a terminal in the same environment as your chat app and run the setup command.

```sh
npx -y @hospinteltech/tukonta-mcp@0.2.0-rc.3 setup
```

Choose the apps to connect and restart them. If Codex already has Tukonta keys, setup asks whether to move them to protected storage. [Manual setup for developers](https://github.com/hospinteltech/tukonta-mcp/blob/main/docs/development.md#install-from-source)

## First steps

Start with Sandbox, Tukonta's test environment. Use it for your first connection, to try requests and to learn how preview cards and confirmations work. Sandbox starts with a copy of your company, customers, suppliers and products, without invoices, expenses or income. Its invoices are marked as test documents, nothing is sent to the tax authority, and invoice emails go only to your own Tukonta email address. Sandbox allows 100 invoices a month and 20 invoice emails a day. To get a Sandbox key, the company owner opens **Configuración → Claves de API** in Tukonta and chooses **Crear entorno de pruebas**. Sandbox keys begin with `tuk_test_`. When you are comfortable, add a Production connection for your real records. You can keep both and choose the company in chat. [Tukonta Sandbox](https://developers.tukonta.com/empezar/entorno-de-pruebas/)

1. Open a new chat and type **“Add a company.”**
2. Follow the link to the setup page on your computer. Enter your Tukonta API key there and choose **Check**.
3. Make sure the company name, tax ID (NIF) and environment are correct. Choose **Save** and return to the chat.

Try one of these requests in chat.

- “Show my connected companies.”
- “Show unpaid invoices for November.”
- “Compare November's expenses with this spreadsheet.”
- “Prepare an invoice draft for client Rivera for two hours of consulting at €50 an hour plus VAT.”
- “Issue this draft in series SERIE1.”
- “Email invoice F2026-3 to the customer.”

You can also ask to change a connection, set a default company, or remove a connection. Removing a connection deletes it and its saved key from this computer. Your records stay in Tukonta.

## Safety

- New connections let you read data. To make changes, the company owner must enable writes for that connection and provide a key with write access.
- Before any change in Tukonta, the chat shows a preview card and waits for your confirmation. In Production, use an app with a confirmation window, such as Codex, to issue, undo issuance, edit an issued invoice, email an invoice, delete a customer, supplier or document, edit a confirmed expense (including its note or payment schedule), return it to draft, or attach or replace its PDF. The window is also required to mark or unmark a payment on an invoice, expense or income record, including edits to an income payment schedule with paid rows and edits to a draft invoice schedule that change a paid row (its paid flag, amount or date), add one or remove one. Creating an invoice, expense or income record with any payment already marked as paid also requires the window. [Confirmation rules](https://github.com/hospinteltech/tukonta-mcp/blob/main/docs/write-design.md#production)
- When you confirm in chat, the server cannot verify who gave consent. The assistant can give consent. For a Production company, require confirmation in a dialog.
- Sandbox is for testing. Production uses real company records, and its responses are marked `PRODUCTION —`. Check the company and environment on the card before you confirm.
- Enter the API key only on the local setup page. Tukonta MCP saves it in your system's secure storage or, if that is unavailable, in a file accessible only to your user account.

## Tools

Ask in your own words. Your chat app chooses the tool.

| Tool | What it does |
|---|---|
| `list_companies` | Lists company connections and their environments and access. |
| `add_company` | Opens the page for connecting a company. |
| `update_company` | Opens the settings for an existing connection. |
| `remove_company` | Removes a connection and its saved key after confirmation. |
| `set_default_company` | Sets the default company. |
| `get_company` | Shows company details, invoice series and business activities. |
| `find_party` | Searches for customers or suppliers. |
| `get_party` | Opens a customer or supplier record. |
| `list_documents` | Lists invoices, expenses or income with filters. |
| `get_document` | Opens a specific invoice, expense or income record. |
| `get_invoice_pdf` | Saves an invoice PDF on your computer. |
| `prepare_party` | Prepares creating, editing or deleting a customer or supplier. |
| `prepare_invoice` | Prepares creating or editing an invoice draft. |
| `prepare_issue_invoice` | Previews issuing an invoice in the selected series. |
| `prepare_invoice_correction` | Prepares correcting, editing or returning an issued invoice to draft. |
| `prepare_email_invoice` | Previews the invoice or draft and the email recipient. |
| `prepare_expense` | Prepares creating, editing or changing the status of an expense. |
| `prepare_attach_expense_pdf` | Prepares attaching or replacing the PDF on an existing expense. |
| `prepare_income` | Prepares recording or editing income from an external document. |
| `prepare_delete_document` | Previews deletion of an eligible draft invoice, expense or income record. |
| `prepare_payment` | Prepares marking a payment as paid or unpaid. |
| `confirm_operation` | Confirms an action from its preview card. |

[API coverage and filters](https://github.com/hospinteltech/tukonta-mcp/blob/main/docs/api-coverage.md) · [How to check expenses against a list](https://github.com/hospinteltech/tukonta-mcp/blob/main/docs/development.md#expense-reconciliation-and-result-completeness)

## Update, check, uninstall

For the Claude Desktop extension, download the newer `.mcpb` and open it to update. To remove it, use Claude Desktop's extension settings.

To update or roll back a command-line installation, run setup again with the desired [npm package version](https://www.npmjs.com/package/@hospinteltech/tukonta-mcp?activeTab=versions).

Use the check command to see the installed version and check the connection.

```sh
npx -y @hospinteltech/tukonta-mcp@0.2.0-rc.3 setup --check
```

Use the uninstall command to remove the installation.

```sh
npx -y @hospinteltech/tukonta-mcp@0.2.0-rc.3 uninstall
```

The uninstaller asks separately whether to remove your company connections and saved keys.

## Troubleshooting

- **Tukonta or setup stops working during football matches (Spain).** By court order, Movistar, O2, Vodafone, MásOrange, Digi and their sub-brands block IP addresses at LaLiga's request while matches are on, most often at weekends. The blocks also hit shared Cloudflare addresses. The Tukonta API, npm and nodejs.org use Cloudflare, so chat requests, the setup command or an update can fail even though other websites work. The chat shows an error such as “Could not connect to api.tukonta.com…”. Wait until the match is over and try again, or use another connection, such as mobile data from a different operator or a VPN. Some VPN addresses are blocked as well. [Check whether blocks are active now](https://hayahora.futbol/) · [About the blocks (bandaancha.eu)](https://bandaancha.eu/bloqueos-futbol)
- **Connection or Cloudflare error.** Check your internet connection and whether you can open Tukonta in your browser. If you see a Cloudflare block, contact Tukonta support or your network administrator.
- **The terminal command stops or fails.** Update Node.js and npm, then run the command again.
- **Codex on Windows.** If Codex is set to WSL, run setup inside WSL. If Codex is set to Windows native, run it in PowerShell. Restart Codex after setup.
- **Tukonta tools are missing or a company fails to connect.** Restart your app, then use the check command above. Add `--verbose` for more details. [More troubleshooting](https://github.com/hospinteltech/tukonta-mcp/blob/main/docs/development.md#troubleshooting)

## Privacy

Your chat app receives the results of Tukonta requests and handles them under its own privacy policy. [Privacy information](https://github.com/hospinteltech/tukonta-mcp/blob/main/PRIVACY.md)

## License

MIT © HospIntelTech. [License text](LICENSE)

## Contributing and security

[How to contribute](https://github.com/hospinteltech/tukonta-mcp/blob/main/CONTRIBUTING.md) · [How to report a security issue](https://github.com/hospinteltech/tukonta-mcp/blob/main/SECURITY.md)
