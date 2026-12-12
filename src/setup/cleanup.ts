import { t } from "../i18n/index.js";
import { lstatSync, realpathSync, unlinkSync } from "node:fs";
import { dirname, relative } from "node:path";
import { lockProfileFile } from "../config/profile-file.js";
import { readText } from "./files.js";

function samePath(a: string, b: string) {
  if (!relative(a, b)) return true;
  try {
    return !relative(realpathSync.native(a), realpathSync.native(b));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

// Never follow a junction/symlink into another directory or remove a hard-linked file.
function regularFile(path: string) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1) return false;
  for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) {
    if (lstatSync(dir).isSymbolicLink()) return false;
  }
  return true;
}

export async function cleanDisplacedProfile(path: string, references: () => string[],
  output?: (line: string) => void) {
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return;
    if (!regularFile(path)) {
      output?.(t("cleanup.oldPathUsesSymlinkOr", { path }));
      return;
    }
    if (references().some((ref) => samePath(path, ref))) {
      output?.(t("cleanup.keptOldProfileFileBecause", { path }));
      return;
    }
    const empty = () => {
      const file = JSON.parse(readText(path) ?? "null");
      return file?.default === null && Object.keys(file).length === 2 && file.companies !== null &&
        typeof file.companies === "object" && !Array.isArray(file.companies) && Object.keys(file.companies).length === 0;
    };
    if (!empty()) {
      output?.(t("cleanup.keptOldProfileFileWithData", { path }));
      return;
    }
    await lockProfileFile(path, async (assertOwner) => {
      if (!regularFile(path) || !empty() || references().some((ref) => samePath(path, ref))) throw new Error();
      assertOwner();
      unlinkSync(path);
    });
  } catch {
    output?.(t("cleanup.couldNotSafelyFinishCleaning", { path }));
  }
}
