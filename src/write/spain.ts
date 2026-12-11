// INE codes and official names from the Nombre oficial column in Tukonta.
// https://developers.tukonta.com/referencia/listados/#listado-de-provincias
const provinces = [
  "", "Araba/Álava", "Albacete", "Alicante/Alacant", "Almería", "Ávila",
  "Badajoz", "Illes Balears", "Barcelona", "Burgos", "Cáceres", "Cádiz",
  "Castellón/Castelló", "Ciudad Real", "Córdoba", "A Coruña", "Cuenca", "Girona",
  "Granada", "Guadalajara", "Gipuzkoa", "Huelva", "Huesca", "Jaén", "León",
  "Lleida", "La Rioja", "Lugo", "Madrid", "Málaga", "Murcia", "Navarra",
  "Ourense", "Asturias/Asturies", "Palencia", "Las Palmas", "Pontevedra",
  "Salamanca", "Santa Cruz de Tenerife", "Cantabria", "Segovia", "Sevilla",
  "Soria", "Tarragona", "Teruel", "Toledo", "València", "Valladolid", "Bizkaia",
  "Zamora", "Zaragoza", "Ceuta", "Melilla",
];

export function spanishProvince(postalCode: string): string | undefined {
  return /^\d{5}$/.test(postalCode) ? provinces[Number(postalCode.slice(0, 2))] || undefined : undefined;
}

const provinceAliases = ["Baleares", "Coruña", "La Coruña", "Gerona", "Lérida", "Orense", "Oviedo", "Guipúzcoa", "Vizcaya"];
export function isSpanishProvince(region: string): boolean {
  return [...provinces.slice(1).flatMap((province) => [province, ...province.split("/")]), ...provinceAliases]
    .some((province) => province.localeCompare(region, "es", { sensitivity: "base" }) === 0);
}

const dniPattern = /^\d{8}[A-Z]$/;
const niePattern = /^[XYZ]\d{7}[A-Z]$/;
const cifPattern = /^[ABCDEFGHJNPQRSUVW]\d{7}[A-Z0-9]$/;
// The AEAT table uses a letter for the check digit of these organization types.
// https://www.caib.es/sites/civitasmanualsisuport/f/41519#page=4
const alphabeticCifPrefixes = "NPQRSW";
const personalNifPattern = /^[KLM]\d{7}[A-Z]$/;
const personalControl = "TRWAGMYFPDXBNJZSQVHLCKE";

export function spanishNifKind(nif: string): "dni" | "nie" | "personal" | "cif" | undefined {
  if (dniPattern.test(nif)) return "dni";
  if (niePattern.test(nif)) return "nie";
  if (personalNifPattern.test(nif)) return "personal";
  if (cifPattern.test(nif)) return "cif";
}

export function validSpanishNif(nif: string, kind: NonNullable<ReturnType<typeof spanishNifKind>>): boolean {
  const control = nif.at(-1);
  if (kind !== "cif") {
    const digits = kind === "dni" ? nif.slice(0, -1) : nif.slice(1, -1);
    const prefix = kind === "nie" ? "XYZ".indexOf(nif[0]) : 0;
    return control === personalControl[(prefix * 10_000_000 + Number(digits)) % 23];
  }

  let sum = 0;
  for (const [index, char] of [...nif.slice(1, -1)].entries()) {
    const digit = Number(char);
    const weighted = index % 2 === 0 ? digit * 2 : digit;
    sum += Math.floor(weighted / 10) + weighted % 10;
  }
  const checksum = (10 - sum % 10) % 10;
  const expected = alphabeticCifPrefixes.includes(nif[0]) ? "JABCDEFGHI"[checksum] : String(checksum);
  return control === expected;
}
