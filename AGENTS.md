# Instructions for tukonta-mcp

- Writes to Tukonta go through the shared pipeline in `src/write/operation.ts`. The `prepare_*` tools only prepare a preview card. After confirmation, `confirm_operation` carries out the write. See the [write design](docs/write-design.md) for production and recovery rules.
- Keep keys out of code, logs and responses.
- Send all logs to stderr. Stdout is reserved for the MCP protocol.
- Add MCP tools only if `tools/list` stays within 25 tools, 30,000 bytes of the serialized tools/list result, 3,000 bytes of instructions (checked in test/stdio.test.ts). Use the shared response size limiter for data lists.
- Changes to write operations must update the corresponding scenarios in `test/e2e`.
- Follow [CONTRIBUTING.md](CONTRIBUTING.md) for checks and pull requests.
