import { t } from "../i18n/index.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parseProfileConfig } from "../config/index.js";

const execute = promisify(execFile);
export type WslExec = (file: string, args: string[], options: { encoding: "utf8"; timeout: number; windowsHide: true }) =>
  Promise<{ stdout: string }>;

export async function readWslProfiles(path: string, output?: (line: string) => void, run: WslExec = execute) {
  let contents: string;
  try {
    ({ stdout: contents } = await run("wsl.exe", ["--exec", "cat", path], { encoding: "utf8", timeout: 5000, windowsHide: true }));
  } catch (error) {
    const { code, killed } = error as NodeJS.ErrnoException & { killed?: boolean };
    const reason = code === "ENOENT" ? t("wslProfiles.wslNotInstalled") : killed || code === "ETIMEDOUT" ? t("wslProfiles.5SecondTimeoutExpired") : t("wslProfiles.fileUnavailable");
    output?.(t("wslProfiles.couldNotReadWslProfiles", { reason }));
    return;
  }
  try {
    return parseProfileConfig(contents);
  } catch {
    output?.(t("wslProfiles.wslProfileFileContainsInvalid"));
  }
}
