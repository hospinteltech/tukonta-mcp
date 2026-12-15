English · [Español](README.es.md) · [Euskara](README.eu.md) · [Русский](README.ru.md)

# Unofficial MCP Connector for Tukonta

Use the connector to access Tukonta from a chat app on your computer. You can look up invoices, expenses and income, check expenses against a spreadsheet, and prepare invoice drafts. Issuing or emailing an invoice requires your confirmation.

> **Unofficial, independent project developed and supported by Hospitality Intelligence Technologies, S.L.**
>
> This project is not affiliated with or endorsed by Gesfiser Ibr, S.L. (Tukonta). Gesfiser Ibr, S.L. has not reviewed this software, does not provide technical support for it and assumes no responsibility for its operation.
>
> "Tukonta" is a registered trademark of its owner and is used solely to indicate compatibility.
>
> This software does not provide tax, legal or accounting advice.

## Privacy

The connector runs on your computer. Your data does not pass through servers of Hospitality Intelligence Technologies, S.L. When you use the connector, the results of Tukonta requests, including invoices, customers, suppliers, income and expenses, are sent to the AI assistant you use. The AI assistant's provider may process and store this data under its own privacy policy, possibly outside the European Union. Before you connect, make sure the data processing terms of your AI assistant meet your requirements. [Privacy policy](https://github.com/hospinteltech/tukonta-mcp/blob/main/PRIVACY.md)

## What you need

- A paid Tukonta plan with API access. Ask the company owner to create an API key in the Tukonta web app under **Configuración → Claves de API**. [Tukonta's guide to API keys](https://developers.tukonta.com/empezar/autenticacion/)
- Claude Desktop, Codex App, Codex CLI or Claude Code. The connector runs locally. The server interface is available in English, Spanish, Basque and Russian. Choose the language on the company connection page or set `TUKONTA_MCP_LANG`. The system language is the default.

## Install

### Claude Desktop

Download the `.mcpb` file for your computer from [GitHub Releases](https://github.com/hospinteltech/tukonta-mcp/releases). Double-click the file and follow the prompts. You can also open **Settings → Extensions → Advanced settings → Install Extension…** in Claude Desktop and select the file. [Claude Desktop's installation guide](https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop)

The `.mcpb` bundles are unsigned. Compare the downloaded file's SHA-256 hash with its entry in `SHA256SUMS.txt` from the same release.

### Codex App, Codex CLI and Claude Code

Install Node.js 22 LTS (22.13 or later) or a newer supported release, including npm.

Open a terminal in the same environment as your chat app and run the setup command.

```sh
npx -y @hospinteltech/tukonta-mcp@latest setup
```

Choose the apps to connect and restart them. If you already have Tukonta API keys in Codex, the installer asks whether to move them to secure storage. [Manual setup for developers](https://github.com/hospinteltech/tukonta-mcp/blob/main/docs/development.md#install-from-source)

Profiles configured manually with `TUKONTA_API_KEY` or `keyEnv` in `config.json` skip the connection page. The same [privacy notice](#privacy) applies.

## First steps

Start with Sandbox, Tukonta's test environment. Use it to connect for the first time, try out requests and learn how preview cards and confirmations work. Sandbox initially contains a copy of your company details and your customer, supplier and product records. It starts with no invoices, expenses or income records. Invoices created in Sandbox are marked as test documents. Nothing is sent to the tax authority, and invoices are emailed only to the address associated with your Tukonta account. Sandbox allows 100 invoices a month and 20 invoice emails a day. To get a Sandbox key, the company owner opens **Configuración → Claves de API** in Tukonta and chooses **Crear entorno de pruebas**. Sandbox keys begin with `tuk_test_`. When you are comfortable, add a Production connection for your real records. You can keep both and choose the company in chat. [Tukonta Sandbox](https://developers.tukonta.com/empezar/entorno-de-pruebas/)

1. Open a new chat and type **“Add a company.”**
2. Follow the link to the setup page on your computer. Enter your Tukonta API key there and choose **Check**.
3. Make sure the company name, tax ID (NIF) and environment are correct. Choose **Save** and return to the chat.

Try one of these requests in chat.

- “Show my connected companies.”
- “Show unpaid invoices for November.”
- “Compare November's expenses with this spreadsheet.”
- “Draft an invoice for Rivera covering two hours of consulting at €50 per hour plus VAT.”
- “Issue an invoice from this draft using series SERIE1.”
- “Email invoice F2026-3 to the customer.”

You can also ask to change a connection, set a default company, or remove a connection. Removing a connection deletes it and its saved key from this computer. Your records stay in Tukonta.

## Safety

- New connections let you read data. To make changes, the company owner must enable writes for that connection and provide a key with write access.
- Before any change in Tukonta, the chat app shows a preview card and asks for your confirmation. In Production, the following actions require a confirmation dialog. Use an app that supports this feature, such as Codex. [Confirmation rules](https://github.com/hospinteltech/tukonta-mcp/blob/main/docs/write-design.md#production)
  - Issue an invoice, undo its issuance, edit an issued invoice or email an invoice.
  - Delete a customer, supplier or document.
  - Edit a confirmed expense (including its note or payment schedule), return it to draft status, attach a PDF to it or replace the attached PDF.
  - On an invoice, expense or income record, mark a payment as paid or clear that mark.
  - Edit the payment schedule for an income record if it contains any payments marked as paid.
  - In the payment schedule for a draft invoice, add or remove a row marked as paid, or change the paid status, amount or date of such a row.
  - Create an invoice, expense or income record with at least one payment already marked as paid.
- If an action is confirmed in chat, the server cannot tell whether you or the assistant confirmed it. For companies in Production, turn on **Confirm every write in a dialog** on the company connection page.
- Sandbox is for testing. Production uses real company records, and its responses are marked `PRODUCTION —`. Check the company and environment on the card before you confirm.
- Enter the API key only on the local setup page. The connector saves it in your system's secure storage or, if that is unavailable, in a file accessible only to your user account.

## Tools

Ask in your own words. Your chat app chooses the tool.

| Tool | What it does |
|---|---|
| `list_companies` | Lists each company connection, its environment and its access permissions. |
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
| `prepare_party` | Shows a preview before you create, edit or delete a customer or supplier record. |
| `prepare_invoice` | Shows a preview before you create or edit a draft invoice. |
| `prepare_issue_invoice` | Shows a preview before you issue an invoice in the selected series. |
| `prepare_invoice_correction` | Shows a preview before you create a draft corrective invoice, edit an issued invoice or return it to draft status. |
| `prepare_email_invoice` | Shows the invoice or draft and the intended email recipient. |
| `prepare_expense` | Shows a preview before you create an expense, edit it or change its status. |
| `prepare_attach_expense_pdf` | Shows a preview before you attach a PDF to an existing expense or replace the attached PDF. |
| `prepare_income` | Shows a preview before you record or edit income based on an external document. |
| `prepare_delete_document` | Shows a preview before you delete a draft invoice, expense or income record, provided deletion is allowed. |
| `prepare_payment` | Shows a preview before you mark a payment as paid or unpaid. |
| `confirm_operation` | Confirms an action from its preview card. |

[API coverage and filters](https://github.com/hospinteltech/tukonta-mcp/blob/main/docs/api-coverage.md) · [How to check expenses against a list](https://github.com/hospinteltech/tukonta-mcp/blob/main/docs/development.md#expense-reconciliation-and-result-completeness)

## Update, check, uninstall

To update the Claude Desktop extension, download the new `.mcpb` file and open it. To remove the extension, use Claude Desktop's extension settings.

To update or roll back a command-line installation, run setup again with the desired [npm package version](https://www.npmjs.com/package/@hospinteltech/tukonta-mcp?activeTab=versions).

Run the check command to see the installed version and test the connection.

```sh
npx -y @hospinteltech/tukonta-mcp@latest setup --check
```

To uninstall the connector, run the following command.

```sh
npx -y @hospinteltech/tukonta-mcp@latest uninstall
```

The uninstaller asks separately whether to remove your company connections and saved keys.

## Troubleshooting

- **Tukonta or setup stops working during football matches (Spain).** By court order, Movistar, O2, Vodafone, MásOrange, Digi and their sub-brands block IP addresses at LaLiga's request while matches are on, most often at weekends. The blocks also hit shared Cloudflare addresses. The Tukonta API, npm and nodejs.org use Cloudflare, so chat requests, the setup command or an update can fail even though other websites work. The chat shows an error such as “Could not connect to api.tukonta.com…”. Wait until the match is over and try again, or use another connection, such as mobile data from a different operator or a VPN. Some VPN addresses are blocked as well. [Check whether blocks are active now](https://hayahora.futbol/) · [About the blocks (bandaancha.eu)](https://bandaancha.eu/bloqueos-futbol)
- **Connection or Cloudflare error.** Check your internet connection, then try opening Tukonta in your browser. If you see a Cloudflare block, contact your network administrator.
- **The terminal command stops or fails.** Update Node.js and npm, then run the command again.
- **Codex on Windows.** If Codex runs in WSL, run the setup command in WSL. If Codex runs directly on Windows, run the setup command in PowerShell. Restart Codex when setup is complete.
- **Connector tools are missing or a company fails to connect.** Restart your app, then use the check command above. Add `--verbose` for more details. [More troubleshooting](https://github.com/hospinteltech/tukonta-mcp/blob/main/docs/development.md#troubleshooting)

## Support

Hospitality Intelligence Technologies, S.L. develops and supports the connector. Ask questions and report bugs in [GitHub Issues](https://github.com/hospinteltech/tukonta-mcp/issues). For security issues, use [private vulnerability reporting](https://github.com/hospinteltech/tukonta-mcp/blob/main/SECURITY.md).

Tukonta support does not handle this connector. Contact Tukonta only about your Tukonta account.

## License

MIT © HospIntelTech. [License text](LICENSE)

## Contributing and security

[How to contribute](https://github.com/hospinteltech/tukonta-mcp/blob/main/CONTRIBUTING.md) · [How to report a security issue](https://github.com/hospinteltech/tukonta-mcp/blob/main/SECURITY.md)
