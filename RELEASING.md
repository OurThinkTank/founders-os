# Releasing FoundersOS

How FoundersOS is built, tested as a package, and published to npm. This repo ships two packages that publish together:

- `@ourthinktank/founders-os-core` - the transport-agnostic core (`packages/core`)
- `@ourthinktank/founders-os` - the MCP server (`packages/mcp-server`), which depends on core

Ground rules that apply to every path below:

- The two packages share one version and move in lockstep.
- Core must be published before mcp-server, because mcp-server depends on it.
- In the repo, mcp-server declares the core dependency as `"*"`; at publish time it is pinned to the exact version so consumers resolve a concrete release.
- The version fields in the `package.json` files are not the source of truth. The release tag (or the workflow input) is, and CI overwrites the version fields at publish time. They may lag in the repo, which is fine.
- Publishing uses npm trusted publishing (OIDC) with staged publishing. There is no npm token: each workflow exchanges its GitHub OIDC token for a short-lived token that can only **stage** a version. Nothing goes live until a maintainer approves it with 2FA. This needs `id-token: write` on the job, npm 11.15.0 or later (the workflows upgrade npm before staging), and a trusted publisher configured on npmjs.com for both packages.
- `main` is the public release line; `develop` is the integration line. Releases come from `main`, prereleases from `develop`.

## 1. Standard release (publishes to `latest`)

Driven by `.github/workflows/publish.yml`, which fires when a GitHub release is published.

1. Land everything for the release on `develop`, refresh the lock file with `npx -y npm@11 update`, and confirm it is green (`npm test` from the root runs both packages). The lock file is not published, so users always get the newest allowed dependencies. Refreshing it makes the tests run on the same ones.
2. Open a PR `develop` -> `main` and merge once reviewed.
3. On `main`, create a GitHub release with a tag of the form `vX.Y.Z` (the leading `v` is stripped by CI). Leave "Set as a pre-release" unchecked: `publish.yml` skips pre-releases, which go through section 3.
4. CI then, in order: syncs all package versions from the tag, runs `npm ci`, builds, runs the tests, stages core, pins mcp-server's core dependency to the exact version, stages mcp-server, and then, only if all of that worked, builds the standalone setup page and attaches it to the release as an asset. The run summary lists what to approve.
5. Approve both staged versions with 2FA, **core first, then mcp-server**. Use the Approve action on npmjs.com, or `npm stage list` then `npm stage approve <stage-id>`. Approving mcp-server first would briefly make it installable while its pinned core version is not.
6. Confirm with `npm view @ourthinktank/founders-os dist-tags`.

You do not bump versions by hand for a release; the tag is authoritative.

The tag must point at a commit whose `publish.yml` is the one you want to run: a release event runs the workflow file from the tagged commit, so re-running a failed job after fixing the workflow on `main` still runs the old file. If a publish fails before anything reaches npm, fix the workflow, then delete the release and tag and create them again on the new commit.

## 2. Local test build (no registry) - `npm pack`

Use this to test the exact packaged artifact (the `files`/`bin`/`exports` boundary, not just the source) without publishing anything. Good for a quick pre-release smoke test or verifying packaging changes.

```bash
git checkout develop && git pull && npm ci
npm run build
npm test                       # gate: both packages green

# Pack core, then test the pair from a scratch consumer so the core dep resolves
npm pack -w packages/core      # -> ourthinktank-founders-os-core-<version>.tgz

mkdir -p /tmp/fos-pack-test && cd /tmp/fos-pack-test && npm init -y
npm install /path/to/ourthinktank-founders-os-core-<version>.tgz
```

Then pack mcp-server with its core dependency pinned to the packed version and install the resulting tarball:

```bash
cd /path/to/founders-os
npm -w packages/mcp-server pkg set "dependencies.@ourthinktank/founders-os-core=<version>"
npm pack -w packages/mcp-server   # -> ourthinktank-founders-os-<version>.tgz
# (revert the pkg set afterwards: it should stay "*" in the repo)

cd /tmp/fos-pack-test
npm install /path/to/ourthinktank-founders-os-<version>.tgz
npx founders-os                   # or point an MCP client at ./node_modules/.bin/founders-os
```

Verify the running server with `get_version` in your client. For a faster loop that skips the packaging boundary, just point a client at `packages/mcp-server/dist/index.js` after `npm run build` (see the README "Local install for testing").

## 3. Prerelease channel (registry) - the `next` dist-tag

Use this to put a real, installable build on npm for remote testers without moving `latest`. Driven by `.github/workflows/prerelease.yml` (manual, `workflow_dispatch`).

1. Run the "Publish prerelease to npm" workflow from the Actions tab.
2. Inputs: a prerelease `version` such as `0.15.0-rc.1` (it must contain a hyphen), the `ref` to build from (defaults to `develop`), and the `dist_tag` (defaults to `next`).
3. The workflow validates the inputs (rejects a non-prerelease version and refuses `latest`), syncs versions, builds, tests, then stages core and mcp-server under the chosen dist-tag.
4. Approve both staged versions with 2FA, core first, then mcp-server. The dist-tag is fixed at stage time; to change it, reject the staged version and run the workflow again.

Testers install with:

```bash
npx -y @ourthinktank/founders-os@next
```

Two footguns this flow is built to avoid:

- `npm publish` applies the `latest` dist-tag even to a prerelease version unless you pass `--tag`. The workflow always passes `--tag` and refuses `latest`, so a prerelease can never become `latest`.
- A prerelease version (with a hyphen) is not surfaced to plain `npm install` / `@latest` users, so it stays opt-in.

When a prerelease is good, ship the final version through the standard release flow in section 1; then remove the old tag from both packages, because dist-tags do not expire and `@next` would keep installing the old prerelease: `npm dist-tag rm @ourthinktank/founders-os next` and `npm dist-tag rm @ourthinktank/founders-os-core next`. Do not promote a prerelease build to `latest` by hand.

## Trusted publisher setup

Configured once per package on npmjs.com (package settings, Trusted Publisher, GitHub Actions), for both `@ourthinktank/founders-os-core` and `@ourthinktank/founders-os`:

- Organization: `OurThinkTank`
- Repository: `founders-os`
- Workflow filename: `publish.yml` (and `prerelease.yml` if the prerelease channel is used)
- Environment: none
- Allowed actions: leave **Allow npm publish** unchecked. Staging is always allowed, and requiring approval is the point. Leave **Allow npm dist-tag** unchecked too; the workflows set the tag at stage time.

Changing this configuration requires interactive 2FA. If a publish fails with a 404 or "access token expired or revoked" on `PUT`, check that the workflow filename here matches the file that ran, that the npm upgrade step printed 11.15.0 or later, and that no `NODE_AUTH_TOKEN` is set in the publish step's environment.

## Rejecting a staged version

If a staged version is wrong, reject it with 2FA (on npmjs.com or `npm stage reject <stage-id>`). A version can be staged again after it is rejected, so fix the problem and re-run the workflow. Reject both packages if either is wrong, so the pair stays in lockstep.

## Manual fallback

If CI is unavailable, the prerelease can be run by hand from a clean `develop` checkout, mirroring the workflow steps: set the version on root + both packages, `npm ci`, `npm run build`, `npm test`, `npm publish -w packages/core --tag next`, pin mcp-server's core dep to the exact version, then `npm publish -w packages/mcp-server --tag next`. A manual publish runs as a maintainer logged in with `npm login` and 2FA, not with a token, and cannot carry provenance (that only comes from CI), so leave out `--provenance`.
