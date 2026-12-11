export const isOssSeries = (name?: string | null) => /(?:^|[-/])IVA[- ]?OSS(?:$|[-/])/i.test(name?.trim() ?? "");
