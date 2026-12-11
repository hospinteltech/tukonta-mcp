import manifest from "../../package.json" with { type: "json" };

export function npxCommand(version = manifest.version) {
  return `npx -y ${manifest.name}@${version}`;
}

export async function latestVersion(installed: string) {
  const pattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[\w.-]+)?(?:\+[\w.-]+)?$/u;
  const current = pattern.exec(installed);
  if (!current) return undefined;
  try {
    const response = await fetch("https://registry.npmjs.org/@hospinteltech%2Ftukonta-mcp/latest", {
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return undefined;
    const { version } = await response.json() as { version?: unknown };
    if (typeof version !== "string") return undefined;
    const latest = pattern.exec(version);
    if (!latest) return undefined;
    for (const index of [1, 2, 3]) {
      const difference = Number(latest[index]) - Number(current[index]);
      if (difference !== 0) return difference > 0 ? version : undefined;
    }
    return current[4] ? version : undefined;
  } catch {
    return undefined;
  }
}
