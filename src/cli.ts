#!/usr/bin/env node
import { quotedRecordText } from "./write/document-language.js";
import { t, resolveLanguage, withLanguage } from "./i18n/index.js";
import { parseArgs } from "node:util";
import { ConfigError, resolveProfile } from "./config/index.js";
import { askConfirmation } from "./setup/confirm.js";
import { createDeadline } from "./tukonta/client.js";
import { CompanyError, getCompany, verifyCompany } from "./tukonta/company.js";

import { npxCommand } from "./setup/release.js";

const usage = () => t("cli.usageSetupYesCheckVerbose", { value: npxCommand(), value2: npxCommand() });

function whoamiOptions(args: string[]) {
  try {
    return parseArgs({ args, options: { profile: { type: "string" } } }).values;
  } catch {
    return undefined;
  }
}

function confirm(question: string) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) return Promise.resolve(false);
  return askConfirmation(question, process.stdin, process.stderr);
}

const [command, ...args] = process.argv.slice(2);
await withLanguage(resolveLanguage({ setup: command === "setup" || command === "uninstall" }), async () => {
  if (command === undefined) {
    await import("./server.js");
  } else if (command === "setup" || command === "uninstall") {
    try {
      const { values } = parseArgs({ args, options: command === "setup"
        ? { yes: { type: "boolean" }, check: { type: "boolean" }, verbose: { type: "boolean" } } : {} });
      if (values.check && values.yes) throw new Error();
      const { manageSetup } = await import("./setup/index.js");
      if (!await manageSetup(values.check ? "check" : command,
        { yes: values.yes === true, verbose: values.verbose === true, confirm, output: console.error })) {
        process.exitCode = 1;
      }
    } catch {
      console.error(command === "setup" ? t("cli.setupFailed") + usage() : t("cli.uninstallCouldNotFinish") + usage());
      process.exitCode = 1;
    }
  } else if (command === "whoami") {
    const options = whoamiOptions(args);
    if (!options) {
      console.error(usage());
      process.exitCode = 1;
    } else {
      try {
        const profile = await resolveProfile(options.profile, { allowUnbound: true });
        const context = createDeadline();
        const company = profile.expectedCompanyId === undefined
          ? await getCompany(profile, context)
          : (await verifyCompany(profile, context)).company;

        console.log(t("cli.idNameNifEnvironment", {
          id: quotedRecordText(String(company.id)),
          business_name: company.business_name,
          cif: company.cif,
          env: profile.env,
        }));
      } catch (error) {
        const message = error instanceof ConfigError || error instanceof CompanyError
          ? error.message
          : t("cli.couldNotGetTukontaCompany");
        console.error(message);
        process.exitCode = 1;
      }
    }
  } else {
    console.error(usage());
    process.exitCode = 1;
  }
});
