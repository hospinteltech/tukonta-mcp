import { posix, win32 } from "node:path";

export function resolveProfilePath(platform: NodeJS.Platform, home: string, value?: string, cwd = process.cwd()) {
  const paths = platform === "win32" ? win32 : posix;
  const defaultPath = paths.resolve(home, ".config", "tukonta-mcp", "config.json");
  const wslPath = platform === "win32" && value?.startsWith("/") && !value.startsWith("//") ? value : undefined;
  const path = value === undefined || wslPath !== undefined ? defaultPath : paths.resolve(cwd, value);
  // The key-store namespace hashes the absolute spelling, including drive/path case.
  return { path, defaultPath, wslPath, isDefault: path === defaultPath };
}
