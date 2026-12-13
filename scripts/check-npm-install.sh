#!/usr/bin/env bash
set -euo pipefail

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
archive="$(npm pack --silent --pack-destination "$tmp")"
cd "$tmp"
tar -xzf "$archive"
node --input-type=module <<'JS'
import { readFileSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

const root = resolve("package");
const readmes = readdirSync(root).filter((file) => /^README.*\.md$/u.test(file));
for (const readme of readmes) {
  const markdown = readFileSync(resolve(root, readme), "utf8");
  const links = /\]\(\s*<?([^\s)>]+)>?|^ {0,3}\[[^\]\n]+\]:\s*<?([^\s>]+)>?/gmu;
  for (const match of markdown.matchAll(links)) {
    const href = match[1] ?? match[2];
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/iu.test(href)) continue;
    const target = decodeURIComponent(href.split(/[?#]/u, 1)[0]);
    if (!target) continue;
    const path = resolve(root, target);
    const fromRoot = relative(root, path);
    if (isAbsolute(target) || isAbsolute(fromRoot) || fromRoot === ".." ||
        fromRoot.startsWith(".." + sep) || !statSync(path, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(readme + ": link target is outside the npm package or missing: " + href);
    }
  }
}
JS
# Use native absolute paths in Node and npm environment variables, including on Windows.
root="$(node -p 'process.cwd()')"
export npm_config_cache="$root/cache"
for major in "$@"; do
  npm install --prefix "$root/npm-$major" --no-save "npm@$major"
  npx_cli="$root/npm-$major/node_modules/npm/bin/npx-cli.js"
  node "$npx_cli" --version
  profile="$root/profile-$major"
  mkdir -p "$profile/.codex"
  if [[ "$(uname -s)" == Darwin ]]; then
    # The test HOME has no login keychain, so give it an unlocked default one.
    HOME="$profile" security create-keychain -p tukonta-ci login.keychain
    HOME="$profile" security list-keychains -d user -s login.keychain
    HOME="$profile" security default-keychain -d user -s login.keychain
    HOME="$profile" security unlock-keychain -p tukonta-ci login.keychain
    HOME="$profile" security default-keychain -d user
  fi
  for options in --yes "--check --verbose"; do
    # shellcheck disable=SC2086 # $options holds separate flags.
    env HOME="$profile" USERPROFILE="$profile" CODEX_HOME="$profile/.codex" CLAUDE_CONFIG_DIR="$profile" \
      LOCALAPPDATA="$profile/local" APPDATA="$profile/roaming" XDG_DATA_HOME="$profile/data" \
      XDG_CONFIG_HOME="$profile/config" XDG_STATE_HOME="$profile/state" TUKONTA_MCP_CONFIG="$profile/profiles.json" \
      node "$npx_cli" -y "./$archive" setup $options
  done
done
