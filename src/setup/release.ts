import manifest from "../../package.json" with { type: "json" };

export function npxCommand(version = "latest") {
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
    if (!current[4]) return undefined;
    if (!latest[4]) return version;
    return comparePrerelease(latest[4].slice(1), current[4].slice(1)) > 0 ? version : undefined;
  } catch {
    return undefined;
  }
}

// SemVer 2.0.0 section 11: numeric identifiers compare numerically and sort before alphanumeric ones.
function comparePrerelease(left: string, right: string) {
  const a = left.split(".");
  const b = right.split(".");
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    const [x, y] = [a[index], b[index]];
    if (x === y) continue;
    const [xNumeric, yNumeric] = [/^\d+$/u.test(x), /^\d+$/u.test(y)];
    if (xNumeric && yNumeric) return Number(x) - Number(y);
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return a.length - b.length;
}
