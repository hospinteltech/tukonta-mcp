# Changelog

## 0.2.2

- Setup can again update an existing installation made by 0.2.0 or 0.2.1 (0.2.1 stopped with “Could not prepare the connector”).
- Improved Basque (euskara) wording across the interface and the Basque README.

## 0.2.1

- The new public name is **Unofficial MCP Connector for Tukonta**. The expanded disclaimer explains who develops and supports the connector.
- A privacy notice now appears when you add or edit a company and when setup starts. The privacy policy and support information explain how data is shared and where to get help.
- Claude Desktop bundles are now named `unofficial-mcp-connector-for-tukonta-<target>.mcpb`.
- Tools, settings and saved companies are unchanged. You do not need to reconnect.

## 0.2.0

First stable release. It includes everything from the 0.2.0 release candidates:

- Install, check, update and remove the local server with the npm package `@hospinteltech/tukonta-mcp`. The commands use `@latest`, and the setup check shows the update command when a newer version is available.
- Four Claude Desktop `.mcpb` bundles with SHA-256 checksums are published in GitHub Releases. The server is listed in the official MCP Registry.
- The npm package is published from GitHub Actions with provenance.
- The setup page explains when to confirm a write in chat or in a confirmation window.
- If a connection drops during a write, repeating the same operation returns the earlier result when Tukonta can verify it.
- Write errors explain what to do when Tukonta is rate-limiting requests, the monthly quota is exhausted or maintenance is in progress.

## 0.2.0-rc.5

- The setup check no longer offers an older prerelease as an update.
- The Claude Desktop `.mcpb` bundles are published in GitHub Releases.
- The npm package is published from GitHub Actions with provenance.
- Install, check and uninstall commands use `@latest`, so they stay the same for every release.

## 0.2.0-rc.3

- The Claude Desktop package has its own icon. Both the Desktop bundle and the local npm installation include the license and notices.
- The setup page explains when to confirm a write in chat or in a confirmation window. Production requires a window to mark or unmark a payment, edit a confirmed expense or attach its PDF, or create a document with a payment already marked as paid.
- If a connection drops during a write, repeating the same operation returns the earlier result when Tukonta can verify it.
- Expense PDF attachment results include the filename and file size.
- Write errors now explain what to do when Tukonta is rate-limiting requests, the monthly quota is exhausted or maintenance is in progress.

## 0.2.0-rc.2

- Install, check, update and remove the local server with the versioned npm package `@hospinteltech/tukonta-mcp`.
- Download the four Claude Desktop bundles and their SHA-256 checksums from GitHub Releases. Stable releases also publish the local installation options to the official MCP Registry.

## 0.1.0

- Connect Tukonta to Codex and Claude. The setup check reports the installed version and shows the update command when a newer version is available.
- The release includes Claude Desktop packages and SHA-256 checksums.
