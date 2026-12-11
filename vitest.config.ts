import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { env: { TUKONTA_MCP_LANG: "ru" } },
});
