import { en, type Dictionary } from "./en.js";
import { es } from "./es.js";
import { eu } from "./eu.js";
import { ru } from "./ru.js";

export const locales = { en, es, eu, ru } satisfies Record<string, Dictionary>;
