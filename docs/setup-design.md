# Managing company connections from chat

After setup, users can connect, configure and disconnect a company from chat. New key verification uses the same `GET /company/` request as `whoami`. The prefix selects the Tukonta endpoint. Keys beginning with `tuk_test_…` use Sandbox, and other recognised `tuk_…` keys use Production. When replacing a key, the server checks the environment and the saved company ID.

## URL elicitation in clients

Snapshot as of 5 December 2026 for MCP `2025-11-25`. The specification requires clients to declare `elicitation.url` explicitly. An empty `elicitation: {}` declares form support only. URL mode passes an address and a request ID. Keys must be collected outside MCP forms. [MCP specification](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation)

| Client | URL mode support | User experience |
| --- | --- | --- |
| Codex CLI | Version 0.174.0 shows a native window for an external action URL. The TUI requires HTTPS, including for loopback addresses. [TUI source](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/tui/src/bottom_pane/app_link_view.rs) | A link to the local page in chat. |
| Codex App | App Server documents how it passes `mode: "url"` to the client. HTTP loopback support in the native desktop window has yet to be verified against public sources. App and CLI share the MCP client ID `codex-mcp-client`. [App Server protocol](https://learn.chatgpt.com/docs/app-server#mcp-server-elicitation-requests) · [MCP client source](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/codex-mcp/src/rmcp_client.rs) | The server returns a local link in chat for this client ID. |
| Claude Desktop | Anthropic's official guide leaves Desktop URL mode support unconfirmed. [Anthropic guide](https://github.com/anthropics/claude-plugins-official/blob/main/plugins/mcp-server-dev/skills/build-mcp-server/references/elicitation.md) | A link in chat if the client omitted `elicitation.url` or returned an error for the protocol request. |
| Claude Code | Anthropic confirms support for URL `elicitation/create` requests on `2025-11-25` starting with 2.1.287. The capability declaration format may depend on the client version and settings. [Claude Code developer confirmation](https://github.com/anthropics/claude-code/issues/48164) | A native window if the client declared `elicitation.url`. HTTP loopback support in that version still needs a client check. |

The client shows a link, which the user opens on the computer that can reach the local MCP server. For a link in chat, after saving the client calls `add_company` or `update_company` again with the original `requestId`. For a URL window on MCP `2026-07-28`, the SDK passes the response in a follow-up call and binds it to the local page through `requestState`. If the page is still awaiting a save, the result includes a link and `requestId` for the next check. On MCP `2025-11-25`, the SDK displays the earlier URL window. Once the user agrees, the tool waits for the result from the local page. An explicit decline or cancellation ends the attempt. In WSL, opening the page in Windows depends on whether the Windows browser can reach the WSL loopback address.

## Key storage on Node 22

`@napi-rs/keyring@2.1.2` uses Node-API to reach the system credential store from the MCP process. On supported architectures, npm installs a prebuilt native module. The profile stores a stable, opaque credential reference in `keyRef`. Renaming the profile keeps the same reference. A new or replacement key gets a new reference. Existing `tukonta-mcp/<profile>` references continue to work. Native entries for different configuration files are isolated by the absolute path of the file. [Release and platform builds](https://github.com/Brooooooklyn/keyring-node/releases/tag/v2.1.2) · [Backend implementation](https://github.com/Brooooooklyn/keyring-node/tree/v2.1.2/src)

| Environment | Primary store | Behaviour |
| --- | --- | --- |
| Windows | Credential Manager | Node 22 on Windows uses a prebuilt module for x64, arm64 or ia32. |
| macOS | Keychain | Prebuilt module for arm64 or x64. |
| Linux | Secret Service | Prebuilt modules for supported architectures and C libraries. Requires a secrets service available on the user's D-Bus session bus. |
| WSL without a desktop environment | Secret Service if available in WSL | Falls back to a protected file if the service is unavailable. Linux calls use the WSL store and have no access to Windows Credential Manager. |

Linux explicitly selects Secret Service. The library's built-in fallback, keyutils, stores data in kernel memory and loses it on reboot. If the backend is unavailable, new entries go into the JSON file `keys-*.json` in the configuration directory. The file is owned by the current user and has mode `0600`. Windows stores the fallback file in the user's profile with ACL inheritance disabled and access limited to the current user. The file contains cleartext keys and relies on OS permissions for protection. An entry already saved in the file stays there if Secret Service becomes available. If the native store opens but denies access, the operation returns an error. [keyring-node behaviour on Linux](https://github.com/Brooooooklyn/keyring-node/blob/v2.1.2/README.md#linux-backend-selection) · [Secret Service API](https://specifications.freedesktop.org/secret-service/latest/)

When the variable named by `keyEnv` is set, its value takes precedence. Otherwise, the server uses `keyRef`. Explicitly replacing a key through the page moves the selected connection to `keyRef` and leaves other key sources as they were. The configuration stores the name used in chat, environment, company ID, write and confirmation settings, and document language. Keys are stored separately.

## Saving and confirming

- The page listens on `127.0.0.1` on a random port. The link carries a one-time token valid for ten minutes. The server checks the Host and Origin headers, accepts the key only in the body of a local POST and prevents further saves after success or cancellation. During verification, the key goes only to Tukonta. The page response, MCP response and log omit the key.
- After verification, the page displays the name, NIF and environment. New connections default to read-only and use Spanish for documents. If the ID and environment match, the user can update the key on an existing connection or explicitly create another under a different name. Renaming keeps the default profile selected. The first connection becomes the default.
- Profiles are reloaded on each call. A lock alongside the configuration file serialises changes. The server writes the configuration to a temporary file and publishes it with a rename. It preserves other profiles and unknown fields. The server saves the new key under a fresh reference before publishing the profile. If publication fails, it attempts to remove the new entry while it still owns the lock. Publication commits the profile change. The server then removes the old entry only while it owns the lock and no profile still references the entry. A cleanup failure produces a warning and the published profiles stay in place. A crash or interrupted cleanup can leave an unused entry in the store.
- Confirm removal in a window or by typing the localised word for “yes” followed by the confirmation code in chat. When removing the default profile, choose a replacement from the remaining profiles. Removing the last profile leaves an empty list. Removal deletes the local connection and applies the same cleanup rule to its saved key without making any Tukonta requests.
- Reconciliation and duplicate-write protection use the company ID and environment. The journal keeps the profile name from the original event. After a rename, use the current profile name and follow [Recovery](write-design.md#recovery) for an operation that has already been sent. An action still awaiting submission needs a new preview under the current name.

## Setup and connection

The user runs one command in a terminal and answers a short question for each detected app. On success, the installer names the connected apps and asks the user to restart them and type “Add a company.” The user enters the key on the local company setup page. WSL and Node version guidance appears only in the relevant environments. A translated example of the result follows.

> Done. Connected to Codex and Claude Desktop. Restart the app and type “Add a company” in a new chat.

`--yes` confirms app connections. Migrating old keys and deleting profiles require separate answers in the terminal. The `[yes/no]` prompt is displayed in the installer’s language and accepts answers in English, Spanish, Basque and Russian. Any other input repeats the question.

`--check` verifies that MCP starts with `initialize` and `tools/list`, writes and removes a temporary entry in the credential store, then verifies each profile key and company ID through `GET /company/`. On success, it reports the storage type and a line such as “Demo · key verified”. `--verbose` adds the step, error type and local paths. Both modes mask keys.

On failure, the installer reports the cause and the rollback result.

### Installation and updates

The npm tarball includes the compiled `dist` directory. The installer copies the package and runtime dependencies from the local npm installation. The app directory is `${XDG_DATA_HOME:-~/.local/share}/tukonta-mcp/app` on Linux and WSL, `~/Library/Application Support/tukonta-mcp/app` on macOS, and `%LOCALAPPDATA%\tukonta-mcp\app` on Windows. For a new installation, the installer publishes the completed directory with a rename. When updating, it builds the new version in a neighbouring directory and switches the version selector file with one rename. Clients continue to launch `app/dist/server.js`. Copies already in use stay available to clients running them until the installation is removed. A local lock serialises installation.

The Node path comes from `process.execPath` so Codex App in WSL can start the server without nvm or interactive shell settings. A new installation creates an empty profile file at the standard profiles path. New clients inherit the Codex profile path unless the installer specifies one through `TUKONTA_MCP_CONFIG`. Claude Desktop and Claude Code keep their existing paths on updates unless explicitly overridden. When the user skips an env-only Codex connection, setup reserves the standard path for Codex and uses a separate `claude.json` for new Claude clients. On Windows, setup replaces a WSL path with the standard Windows path. If the former file is empty and all clients have stopped using it, setup removes the file and its lock.

For Codex, setup uses `codex mcp add` and, when needed, `codex mcp remove` if the CLI is available and the entry contains only launch settings. For entries with extra settings and Codex App without the CLI, setup updates the launch lines in `mcp_servers.tukonta` and preserves other tables and comments. This keeps `env` in place and avoids passing keys as process arguments. Claude Code uses user scope with `claude mcp add --scope user --transport stdio tukonta -- <command> <args>`. Updates preserve existing extra settings in the user entry. [Codex documentation](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) · [Claude Code documentation](https://code.claude.com/docs/en/mcp#option-3-add-a-local-stdio-server)

### Claude Desktop

The command backs up and updates `claude_desktop_config.json` to connect Claude Desktop alongside other detected apps. CI also builds separate `.mcpb` files with native dependencies for each target OS and architecture. The file can be installed from extension settings without Git or a separate Node lookup. Claude Desktop manages installation, updates and removal of that extension. Either method is sufficient for a single app. [Claude Desktop documentation](https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop) · [MCPB format](https://github.com/modelcontextprotocol/mcpb/blob/main/MANIFEST.md)

On Windows, setup uses the `Claude-Data\claude_<id>` directory that matches the MSIX package family ID. If this directory is missing, it uses the package's `LocalCache\Roaming\Claude`. A regular installation appears separately when present. When switching to `Claude-Data`, setup registers Tukonta there first, then removes the former entry from `LocalCache`. It preserves other settings and their order. The verbose check reports the active path and former paths. If Tukonta appears only in the former file, the check suggests running setup again.

### Migrating and removing keys

The installer asks once for permission to migrate `TUKONTA_KEY_*` and `TUKONTA_API_KEY` from the Codex entry. For a key from `keyEnv`, it verifies the company ID with `GET /company/`. For a key without a profile, it determines the environment from the prefix and requests the company ID. For an environment-only `TUKONTA_API_KEY`, it also checks any configured `TUKONTA_ENV` and `TUKONTA_COMPANY_ID` before storing keys. It uses this pair to find an existing profile or create one. If the old path points to WSL, the installer can take the name and settings for the matching company from there. A new profile defaults to read-only when these settings are unavailable.

After verification, the installer reuses a reference that already holds the same key. It writes each new key under a fresh reference and reads it back for comparison. When a system write throws, the installer reads the entry back. It accepts a matching value as saved and writes to the protected file if the system read confirms the entry is absent. A denied read or a different value produces an error. On Linux and WSL, the installer waits up to four seconds per Secret Service operation.

The installer publishes the profiles with their `keyRef` values before updating the Codex launch configuration and removing the migrated variables. A failure before publication triggers cleanup of new entries while the installer still owns the lock. After publication, the installer keeps the profiles and keys even if the Codex update fails. Migration leaves earlier key entries intact, including entries no longer referenced by a profile. A successful Codex update removes the migrated keys from its restricted configuration backup.

If the user declines migration or runs `--yes` without a terminal, setup updates the app and the selected connections. The keys and their variables stay in the Codex configuration, and the backup omits the keys offered for migration.

A normal uninstall removes the registrations and server files. If a registration still contains keys, removing it requires separate confirmation. The uninstaller asks separately whether to remove profiles and keys from local storage. Removal runs locally.
