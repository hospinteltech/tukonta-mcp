import { russianAnswers } from "../i18n/locales/ru.js";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

export function askConfirmation(question: string, input: Readable, output: Writable) {
  return new Promise<boolean>((resolve) => {
    const prompt = createInterface({ input, output, prompt: question });
    prompt.on("line", (answer) => {
      const value = answer.trim().toLowerCase();
      const yes = ["y", "yes", "s", "sí", "si", "b", "bai", ...russianAnswers.yes].includes(value);
      if (yes || ["n", "no", "e", "ez", ...russianAnswers.no].includes(value)) {
        resolve(yes);
        prompt.close();
      } else {
        prompt.prompt();
      }
    });
    prompt.once("close", () => resolve(false));
    prompt.prompt();
  });
}
