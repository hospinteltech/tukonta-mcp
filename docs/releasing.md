# Releasing Tukonta MCP

A release starts with a version tag and a draft on GitHub. Publishing the reviewed draft triggers distribution of the local stdio server. An RC goes to the npm `next` tag. A stable version goes to npm `latest` and the official MCP Registry.

## Open a new public repository

The repository owner prepares the new repository before making its source public.

1. Rename the current repository to `tukonta-mcp-archive` and keep it private.
2. Create `hospinteltech/tukonta-mcp` as a new empty private repository. Export the reviewed tree of the archive's `main` with `git archive` into a clean directory. Remove `.github/workflows/e2e-sandbox.yml` from the export, then initialize a new Git repository and push one initial commit to its `main`. Leave the archive's branches, tags, pull requests and Actions runs in the archive.
3. Verify a fresh clone of the new repository. `git rev-list --all --count` must print `1`, and `git rev-list --max-parents=0 --all` must show the initial commit. `git ls-remote --refs origin` must show only `refs/heads/main`. Verify that `.github/workflows/e2e-sandbox.yml` is absent and that `TUKONTA_E2E_SANDBOX` has no matches in `.github/`. Run the same Gitleaks scan as CI and the fixture tax ID check.
   ```sh
   test ! -e .github/workflows/e2e-sandbox.yml
   ! git grep -n TUKONTA_E2E_SANDBOX -- .github/
   gitleaks git --no-banner --redact=100 --log-opts='--all --full-history --diff-merges=first-parent' .
   npm ci
   npm test -- test/fixtures-identifiers.test.ts
   ```
4. In the organization, open **Settings → Actions → Runner groups** and manually inspect each group. Verify that **Repository access** is set to **Selected repositories** with the new repository unchecked and **Allow public repositories** off. The owner records the check as passed before changing visibility once both conditions are met in every group. All workflows use GitHub-hosted runners. [Runner group settings](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/manage-access)

   Under **Settings → Actions → General**, select **Require approval for all external contributors** for workflows from forks. [GitHub Actions settings](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository)
5. Under **Settings → Environments**, create `npm`, restrict deployments to tags matching `v*`, and select the owner as its sole required reviewer when GitHub makes that setting available. Protect `main` by requiring pull requests and preventing deletion and force pushes. Enable secret scanning and push protection where the GitHub plan supports them for private repositories.
6. Make the new repository public. Immediately enable private vulnerability reporting, verify secret scanning and push protection, and finish any settings GitHub made available only at public visibility. Complete these settings before publishing a release. [Reporting settings](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/configure-vulnerability-reporting/configure-for-a-repository) · [Environment availability](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)
7. In the private archive, set the Actions repository variable `E2E_SOURCE_REPOSITORY` to `hospinteltech/tukonta-mcp`. Keep `TUKONTA_E2E_SANDBOX` in the archive's `sandbox` environment. Verify its absence from both repository secrets and environment secrets in the public repository.

A private repository can build a release draft. The Publish workflow requires the public repository for npm provenance.

## Before the first publication (rc.3)

1. Verify the `hospinteltech` npm organization and enable 2FA. Configure the package's trusted publisher for the new `hospinteltech/tukonta-mcp` repository, workflow `publish.yml` and environment `npm`, with permission for direct publication. The hosted runner uses OIDC for npm provenance and for Registry namespace `io.github.hospinteltech`. [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) · [Registry authentication](https://modelcontextprotocol.io/registry/github-actions)

   If trusted publishing can be configured up front, use the GitHub workflow for `0.2.0-rc.3`. If npm requires an existing package, use a separate, reviewed RC version for a one-time manual bootstrap after the new repository is public. From the bootstrap RC's exact tag, run `npm ci`, inspect `npm pack --dry-run`, then run `npm publish --access public --tag next --provenance=false` with interactive 2FA. Configure the trusted publisher afterward and use the GitHub workflow to publish the next RC version.
2. Remove the pre-release installation notice from all four READMEs in the release commit.

## Prepare and publish a version

1. Set the same version in `package.json` and the lockfile. The README commands use `@latest` and need no change per release. Add release notes under the exact version in [CHANGELOG.md](../CHANGELOG.md). Use `X.Y.Z` for stable versions or `X.Y.Z-rc.N` for candidates.
2. Tag the reviewed commit with `v<version>` and push the tag. Run **Actions → Release → Run workflow** and select that tag. The workflow verifies the version and notes, then creates or resumes a draft. The four native runners test the npm tarball and upload their Desktop bundles directly to the draft.
3. Wait for the `checksums` job. In the draft, check the tag, notes, prerelease flag, four platform-specific `.mcpb` files, `SHA256SUMS.txt` and `server.json`. The `.mcpb` bundles are unsigned. To check a bundle, compare its SHA-256 hash with the entry in `SHA256SUMS.txt` from the same release. To verify all bundles locally, download the assets into the same directory and run `sha256sum --check SHA256SUMS.txt` (on macOS, `shasum -a 256 -c SHA256SUMS.txt`). Compare the bundle URLs and hashes with the entries in `server.json`.
4. The owner selects **Publish release** on GitHub. This is the `release: published` event for both stable and prerelease drafts. The Publish workflow verifies the assets, rejects an existing version and publishes with OIDC. Stable releases then publish the attached `server.json` using the pinned, SHA-256-verified `mcp-publisher`. [Registry package formats](https://modelcontextprotocol.io/registry/package-types)
5. Check the npm version, dist-tag and provenance. Run the exact README setup and check commands on Windows (PowerShell), macOS and WSL. Open the appropriate Desktop bundle in Claude Desktop. For a stable release, verify the version and all five package entries in the official Registry.

## Recover a partial release

- **An asset build or checksum failed.** Keep the release in draft. Re-run the failed jobs for the same tag. Each successful build uploads its own bundle, and the final job downloads all four to regenerate both metadata files. If the code needs a fix, use a new version and tag.
- **npm failed.** Check the package version and dist-tag on npm first. If the version is absent, correct the reported problem (repository visibility, trusted publisher settings or runner access) and re-run failed jobs. An existing version is immutable. If its contents are wrong or its provenance is missing, prepare a new version.
- **npm succeeded and the Registry failed.** Verify npm and the exact server version in the Registry. If the server version is absent, fix the Registry error and select **Re-run failed jobs** on the original Publish run. The separate `registry` job uses the original release manifest. If both versions already exist, verify them and stop. A fresh publish attempt against an existing version fails explicitly.
