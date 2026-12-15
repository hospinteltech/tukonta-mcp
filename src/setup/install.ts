import {
  copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { jsonConfig, readText, record, stringMap } from "./files.js";

const packageRoot = fileURLToPath(new URL("../../", import.meta.url));

function within(parent: string, child: string) {
  const path = relative(parent, child);
  return path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
}

type ApplicationPart = { source: string; path: string; kind: "file" | "dist" | "dependency" };
const dependencyEntry = (path: string) => basename(path) !== "node_modules";

function applicationParts(source: string) {
  const parent = dirname(source);
  const scopeParent = basename(parent).startsWith("@") ? dirname(parent) : parent;
  const sharedModules = basename(scopeParent) === "node_modules" ? scopeParent : join(source, "node_modules");
  const parts: ApplicationPart[] = [
    ...["package.json", "LICENSE", "NOTICE.md"].map<ApplicationPart>((path) => ({ source: join(source, path), path, kind: "file" })),
    { source: join(source, "dist"), path: "dist", kind: "dist" },
  ];
  const targets = new Set<string>();

  function collectDependencies(owner: string) {
    const packageFile = join(owner, "package.json");
    const { dependencies, optionalDependencies, peerDependencies, peerDependenciesMeta } = jsonConfig(readFileSync(packageFile, "utf8"));
    const optional = stringMap(optionalDependencies);
    const peers = record(peerDependenciesMeta);
    const require = createRequire(packageFile);
    for (const name of Object.keys({ ...stringMap(dependencies), ...stringMap(peerDependencies), ...optional })) {
      const module = require.resolve.paths(name)?.map((root) => join(root, name)).find((candidate) =>
        (within(source, candidate) || within(sharedModules, candidate)) && existsSync(join(candidate, "package.json")));
      if (module === undefined) {
        if (Object.hasOwn(optional, name) || (peers[name] as { optional?: boolean } | undefined)?.optional) continue;
        throw new Error();
      }
      const target = within(source, module) ? relative(source, module)
        : join("node_modules", relative(sharedModules, module));
      if (targets.has(target)) continue;
      targets.add(target);
      parts.push({ source: module, path: target, kind: "dependency" });
      collectDependencies(module);
    }
  }

  collectDependencies(source);
  return parts;
}

export function copyApplication(destination: string, source = packageRoot) {
  const parts = applicationParts(source);
  mkdirSync(destination, { mode: 0o700, recursive: true });
  copyParts(destination, parts);
}

function copyParts(destination: string, parts: ApplicationPart[]) {
  for (const part of parts) {
    const target = join(destination, part.path);
    if (part.kind === "file") {
      copyFileSync(part.source, target);
    } else {
      const dependency = part.kind === "dependency";
      // A filter selects the per-entry copy and avoids misencoding non-ASCII Windows paths.
      cpSync(part.source, target, { recursive: true, dereference: dependency, filter: dependency ? dependencyEntry : () => true });
    }
  }
}

function applicationTree(parts: ApplicationPart[]) {
  const entries = new Map<string, { file: string } | { link: string } | undefined>();
  function visit(source: string, path: string, dependency: boolean) {
    const stats = dependency ? statSync(source) : lstatSync(source);
    if (stats.isDirectory()) {
      entries.set(path, undefined);
      for (const name of readdirSync(source)) {
        const child = join(source, name);
        if (!dependency || dependencyEntry(child)) visit(child, join(path, name), dependency);
      }
    } else if (stats.isSymbolicLink()) {
      entries.set(path, { link: resolve(dirname(source), readlinkSync(source)) });
    } else {
      entries.set(path, { file: source });
    }
  }
  for (const part of parts) {
    for (let parent = dirname(part.path); parent !== "."; parent = dirname(parent)) {
      if (!entries.has(parent)) entries.set(parent, undefined);
    }
    if (part.kind === "file") entries.set(part.path, { file: part.source });
    else visit(part.source, part.path, part.kind === "dependency");
  }
  return entries;
}

function matchesApplication(root: string, entries: ReturnType<typeof applicationTree>) {
  let count = 0;
  function matchesFolder(folder: string, prefix: string): boolean {
    return readdirSync(folder, { withFileTypes: true }).every((item) => {
      const path = join(prefix, item.name);
      const target = join(folder, item.name);
      if (!entries.has(path)) return false;
      count++;
      const expected = entries.get(path);
      if (expected === undefined) return item.isDirectory() && matchesFolder(target, path);
      if ("link" in expected) return item.isSymbolicLink() && readlinkSync(target) === expected.link;
      return item.isFile() && readFileSync(target).equals(readFileSync(expected.file));
    });
  }
  try {
    return lstatSync(root, { throwIfNoEntry: false })?.isDirectory() === true
      && matchesFolder(root, "") && count === entries.size;
  } catch {
    // An unreadable old copy cannot be reused. Installing validates the source again.
    return false;
  }
}

// The registered command stays at the same path. A single rename publishes a fully prepared version.
// Never change these bytes. Setup compares existing launchers against this literal.
const launcher = `import { readFileSync } from "node:fs";
const version = readFileSync(new URL("../current", import.meta.url), "utf8");
if (!/^version-[a-zA-Z0-9]+$/.test(version)) throw new Error("Не удалось запустить Tukonta.");
await import(new URL("../versions/" + version + "/dist/server.js", import.meta.url).href);
`;

const acceptedLaunchers = new Set([
  launcher,
  // Accept the 0.2.1 variant only so those installations can upgrade.
  launcher.replace("Не удалось запустить Tukonta.", "Не удалось запустить коннектор."),
]);

const versionName = /^version-[a-zA-Z0-9]+$/u;

export function installedVersion(app: string) {
  try {
    const current = readText(join(app, "current"));
    if (!current || !versionName.test(current)) return undefined;
    const { version } = jsonConfig(readText(join(app, "versions", current, "package.json")));
    return typeof version === "string" && version.length > 0 ? version : undefined;
  } catch {
    return undefined;
  }
}

export function installApplication(app: string, source = packageRoot) {
  const initial = !existsSync(app);
  const previous = readText(join(app, "current"));
  const target = initial ? mkdtempSync(join(dirname(app), ".app-")) : app;
  let createdVersion: string | undefined;
  const versions = join(target, "versions");
  let pointer: string | undefined;
  try {
    if (initial) {
      mkdirSync(join(target, "dist"));
      mkdirSync(versions);
      writeFileSync(join(target, "package.json"), '{"name":"tukonta-mcp","type":"module","private":true}\n');
      writeFileSync(join(target, "dist", "server.js"), launcher);
    } else if (!acceptedLaunchers.has(readText(join(target, "dist", "server.js")) ?? "")) {
      throw new Error();
    }

    const parts = applicationParts(source);
    let installed: string | undefined;
    if (!initial) {
      const entries = applicationTree(parts);
      const names = [previous, ...readdirSync(versions).filter((name) => name !== previous)];
      installed = names.find((name): name is string =>
        name !== undefined && versionName.test(name) && matchesApplication(join(versions, name), entries));
      if (installed !== undefined && installed === previous) return () => undefined;
    }
    if (installed === undefined) {
      createdVersion = mkdtempSync(join(versions, "version-"));
      copyParts(createdVersion, parts);
      installed = basename(createdVersion);
    }
    pointer = join(target, "." + installed);
    writeFileSync(pointer, installed, { flag: "wx" });
    renameSync(pointer, join(target, "current"));
    if (initial) renameSync(target, app);
    const stagedPointer = pointer;
    const removeOnRollback = createdVersion;
    createdVersion = undefined;
    return () => {
      const current = join(app, "current");
      if (readText(current) !== installed) throw new Error();
      if (initial) {
        rmSync(app, { recursive: true });
        return;
      }
      if (previous === undefined) rmSync(current);
      else {
        try {
          writeFileSync(stagedPointer, previous, { flag: "wx" });
          renameSync(stagedPointer, current);
        } finally {
          rmSync(stagedPointer, { force: true });
        }
      }
      if (removeOnRollback) rmSync(removeOnRollback, { recursive: true });
    };
  } finally {
    if (pointer) rmSync(pointer, { force: true });
    if (createdVersion) rmSync(createdVersion, { force: true, recursive: true });
    if (initial) rmSync(target, { force: true, recursive: true });
  }
}
