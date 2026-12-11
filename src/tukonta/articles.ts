import { legacyArticleAliases } from "../i18n/locales/ru.js";
import { t, currentLanguage, translate } from "../i18n/index.js";
// https://developers.tukonta.com/referencia/listados/#cuentas-de-gasto
// https://developers.tukonta.com/referencia/listados/#cuentas-de-ingreso
const expense = {
  "2000000000": ["Investigación", legacyArticleAliases["2000000000"]],
  "2010000000": ["Desarrollo", legacyArticleAliases["2010000000"]],
  "2020000000": ["Concesiones administrativas", legacyArticleAliases["2020000000"]],
  "2030000000": ["Propiedad industrial", legacyArticleAliases["2030000000"]],
  "2050000000": ["Derechos de traspaso", legacyArticleAliases["2050000000"]],
  "2060000000": ["Aplicaciones informáticas", legacyArticleAliases["2060000000"]],
  "2100000000": ["Terrenos y bienes naturales", legacyArticleAliases["2100000000"]],
  "2110000000": ["Construcciones", legacyArticleAliases["2110000000"]],
  "2120000000": ["Instalaciones eléctricas", legacyArticleAliases["2120000000"]],
  "2130000000": ["Maquinaria", legacyArticleAliases["2130000000"]],
  "2140000000": ["Utillaje y herramientas", legacyArticleAliases["2140000000"]],
  "2150000000": ["Otras instalaciones", legacyArticleAliases["2150000000"]],
  "2160000000": ["Mobiliario", legacyArticleAliases["2160000000"]],
  "2170000000": ["Equipos para procesos de información", legacyArticleAliases["2170000000"]],
  "2180000000": ["Elementos de transporte", legacyArticleAliases["2180000000"]],
  "2190000000": ["Otro inmovilizado material", legacyArticleAliases["2190000000"]],
  "2500000000": ["Otras inversiones financieras a largo plazo", legacyArticleAliases["2500000000"]],
  "2600000000": ["Fianzas y depósitos constituidos a largo plazo", legacyArticleAliases["2600000000"]],
  "5200000000": ["Devolución principal del préstamo", legacyArticleAliases["5200000000"]],
  "6000000000": ["Compras de productos para vender", legacyArticleAliases["6000000000"]],
  "6010000000": ["Compras de materias primas", legacyArticleAliases["6010000000"]],
  "6020000000": ["Compras de otros aprovisionamientos", legacyArticleAliases["6020000000"]],
  "6070000000": ["Trabajos realizados por otras empresas", legacyArticleAliases["6070000000"]],
  "6200000000": ["Gastos en I + D", legacyArticleAliases["6200000000"]],
  "6210000000": ["Arrendamientos y alquileres", legacyArticleAliases["6210000000"]],
  "6210000001": ["Alquiler de otro inmovilizado", legacyArticleAliases["6210000001"]],
  "6220000000": ["Reparaciones y mantenimiento", legacyArticleAliases["6220000000"]],
  "6230000000": ["Servicios de profesionales independientes", legacyArticleAliases["6230000000"]],
  "6230000001": ["Asesorías y jurídicos", legacyArticleAliases["6230000001"]],
  "6240000000": ["Gastos de transporte", legacyArticleAliases["6240000000"]],
  "6250000000": ["Primas de seguros", legacyArticleAliases["6250000000"]],
  "6260000000": ["Comisiones y gastos bancarios", legacyArticleAliases["6260000000"]],
  "6270000000": ["Gastos de publicidad y propaganda", legacyArticleAliases["6270000000"]],
  "6280000000": ["Suministros", legacyArticleAliases["6280000000"]],
  "6280000001": ["Teléfono móvil y fijo", legacyArticleAliases["6280000001"]],
  "6280000002": ["Gasolinas y combustibles", legacyArticleAliases["6280000002"]],
  "6280000003": ["Electricidad y energía", legacyArticleAliases["6280000003"]],
  "6280000004": ["Agua", legacyArticleAliases["6280000004"]],
  "6290000000": ["Otros servicios externos", legacyArticleAliases["6290000000"], "Otros servicios"],
  "6290000001": ["Material de oficina", legacyArticleAliases["6290000001"]],
  "6290000002": ["Gastos dietas y desplazamientos", legacyArticleAliases["6290000002"]],
  "6290000003": ["Hosting y servicios online", legacyArticleAliases["6290000003"]],
  "6310000000": ["Otros tributos", legacyArticleAliases["6310000000"]],
  "6310000001": ["Impuestos y tasas municipales y regionales", legacyArticleAliases["6310000001"]],
  "6400000000": ["Nóminas de socios", legacyArticleAliases["6400000000"]],
  "6400000001": ["Nóminas de trabajadores", legacyArticleAliases["6400000001"]],
  "6400000002": ["Otros gastos de personal", legacyArticleAliases["6400000002"]],
  "6420000000": ["Seguridad social autónomos", legacyArticleAliases["6420000000"]],
  "6420000001": ["Seguridad social régimen general", legacyArticleAliases["6420000001"]],
  "6620000000": ["Intereses de préstamos", legacyArticleAliases["6620000000"]],
  "6680000000": ["Diferencias negativas de cambio", legacyArticleAliases["6680000000"]],
  "6690000000": ["Otros gastos financieros", legacyArticleAliases["6690000000"]],
  "6780000000": ["Gastos extraordinarios", legacyArticleAliases["6780000000"]],
  "6800000000": ["Amortización de inversiones inmateriales", legacyArticleAliases["6800000000"]],
  "6810000000": ["Amortización de inversiones materiales", legacyArticleAliases["6810000000"]],
  "6820000000": ["Amortización de inversiones inmobiliarias", legacyArticleAliases["6820000000"]],
  "6990000000": ["Gastos no deducibles", legacyArticleAliases["6990000000"]],
};

const income = {
  "7000000000": ["Venta de productos", legacyArticleAliases["7000000000"]],
  "7050000000": ["Prestación de servicios", legacyArticleAliases["7050000000"]],
  "7300000000": ["Autoconsumo", legacyArticleAliases["7300000000"]],
  "7400000000": ["Subvenciones ejercicio", legacyArticleAliases["7400000000"]],
  "7460000000": ["Subvenciones otros ejercicios", legacyArticleAliases["7460000000"]],
  "7520000000": ["Ingresos por alquileres", legacyArticleAliases["7520000000"]],
  "7540000000": ["Ingresos por comisiones", legacyArticleAliases["7540000000"]],
  "7590000000": ["Otros ingresos", legacyArticleAliases["7590000000"]],
  "7660000000": ["Ingresos financieros", legacyArticleAliases["7660000000"]],
  "7690000000": ["Otros ingresos financieros", legacyArticleAliases["7690000000"]],
  "7780000000": ["Ingresos extraordinarios", legacyArticleAliases["7780000000"]],
  "7990000000": ["Ingresos no computables", legacyArticleAliases["7990000000"]],
};

export const catalog: Record<"expense" | "income", Readonly<Record<string, string[]>>> = { expense, income };
type ArticleKind = keyof typeof catalog;
const articleTerm = { expense: "articles.expenseCategory", income: "articles.incomeCategory" } as const;
const exampleCode = { expense: "6290000000", income: "7050000000" };
const incomeApiAliases = new Map([["service", "7050000000"], ["product", "7000000000"]]);

export function knownArticleCode(kind: ArticleKind, value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return;
  const code = String(value).trim();
  return Object.hasOwn(catalog[kind], code) ? code : kind === "income" ? incomeApiAliases.get(code) : undefined;
}

function shortCode(code: string): string {
  const group = code.slice(0, 3);
  const subcategory = Number(code.slice(3));
  return subcategory === 0 ? group : `${group}-${subcategory}`;
}

function normalizeName(name: string): string {
  return name.toLowerCase().replaceAll("\u0451", "\u0435").normalize("NFD").replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function articleNameWithCode(kind: ArticleKind, code: string): string {
  const name = kind === "expense" && code === "6290000000" ? "Otros servicios" : catalog[kind][code][0];
  return `${name} (${shortCode(code)})`;
}

export function articleLabel(kind: ArticleKind, value: unknown, language = currentLanguage()): string {
  const code = knownArticleCode(kind, value);
  const term = translate(language, articleTerm[kind]);
  return code ? `${term}: ${articleNameWithCode(kind, code)}`
    : translate(language, "articles.notRecognizedTukontaCatalog", { value: term });
}

export function resolveArticle(kind: ArticleKind, value: string): { code: string } | { error: string } {
  const documented = knownArticleCode(kind, value);
  if (documented) return { code: documented };

  const entries = Object.entries(catalog[kind]);
  const selection = value.trim();
  const codeMatch = entries.find(([code]) => shortCode(code) === selection ||
    articleNameWithCode(kind, code) === selection || articleLabel(kind, code) === selection || articleLabel(kind, code, "ru") === selection);
  if (codeMatch) return { code: codeMatch[0] };

  const name = normalizeName(value);
  if (name) {
    const exact = entries.filter(([, names]) => names.some((candidate) => normalizeName(candidate) === name));
    const matches = exact.length ? exact : entries.filter(([, names]) =>
      names.some((candidate) => ` ${normalizeName(candidate)} `.includes(` ${name} `)));
    if (matches.length === 1) return { code: matches[0][0] };
    if (matches.length > 1) {
      const options = matches.slice(0, 3).map(([code]) => `• ${articleLabel(kind, code)}`).join("\n");
      return { error: t("articles.specifyNameOrChooseOne", { options }) };
    }
  }
  return { error: t("articles.noMatchingCategoryTukontaCatalog", { value: articleLabel(kind, exampleCode[kind]) }) };
}

export function articleLabels(kind: ArticleKind, lines: Record<string, unknown>[] | null | undefined): string[] {
  const field = kind === "expense" ? "expense_type" : "income_type";
  return [...new Set((lines ?? []).filter((line) => line[field] != null && line[field] !== "")
    .map((line) => articleLabel(kind, line[field])))];
}
