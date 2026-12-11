import { readFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const { version } = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
const tag = process.argv[2];
if (tag !== `v${version}`) {
  console.error(`The release tag must match v${version} in package.json (received ${tag ?? "no tag"}).`);
  process.exit(1);
}

const changelog = readFileSync(new URL("CHANGELOG.md", root), "utf8");
const notes = changelog.split(/^## /mu).find((section) => section.split(/\r?\n/u, 1)[0].trim() === version);
const body = notes?.slice(notes.indexOf("\n") + 1).trim();
if (!body || body === version) {
  console.error(`Add release notes under ## ${version} in CHANGELOG.md.`);
  process.exit(1);
}
console.log(body);
