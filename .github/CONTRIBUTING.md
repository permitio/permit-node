# Contributing

Install the Node version from `.nvmrc` and pnpm 12.8.1. From the repository root:

```sh
pnpm audit --audit-level=moderate
pnpm install --frozen-lockfile --ignore-scripts
pnpm hooks:install
pnpm verify
```

`verify` runs the frozen dependency check, Oxlint, Oxfmt, strict TypeScript, the zizmor and
actionlint workflow checks, both module builds, all local unit, module-import, and tooling tests,
and the reviewed API contract inventory. It requires no Permit credentials or Java. prek
downloads the two remote workflow-check hooks on its first run, so that run needs network access.
CI runs these checks in separate required jobs,
then validates generated contracts, workflows, packed consumers and dependency security.
Use `pnpm fix` for lint fixes and formatting, then rerun `pnpm verify`.
Hooks check files without rewriting them.

Packed-customer fixture preparation resolves and audits an isolated dependency lock before a
frozen installation with scripts disabled. It may fetch packages and registry audit data, so a
fresh checkout does not depend on a developer's pnpm metadata cache. The copied migration skill
uses its shipped compiler lock without re-resolving it. SDK behavior tests use local fixtures;
package preparation does not contact Permit services. Cold dependency setup has a separate bounded
setup budget; behavioral assertions and failure/skip gates remain unchanged.

The hook installer writes pinned prek shims under `permit-hooks/hooks` in the current checkout's
Git directory, then enables Git's per-worktree configuration and selects that private hook path.
Primary and linked checkouts preserve shared default/custom hook files and sibling configuration.
The one shared change is `extensions.worktreeConfig=true`. When that extension is off and the
shared config sets `core.bare=true` or `core.worktree` (a bare clone or relocated work tree),
enabling it would apply those keys to every worktree, so the installer stops before changing
anything. Move those keys to `$GIT_COMMON_DIR/config.worktree` as described under
CONFIGURATION FILE in git-worktree(1), then rerun `pnpm hooks:install`. A failed shim
installation leaves the existing hook selection intact. Repeated installation is safe.
Tool versions are pinned in the pnpm lockfile; Dependabot groups updates with a seven-day delay.
The remote zizmor and actionlint prek hooks use frozen commit hashes, which Dependabot does not
update; review their updates with `pnpm exec prek update --cooldown-days 7 --freeze`.

## Builds and imports

Authored source is ESM under `src/package.json`. Use `#src/` imports, including type-only imports
where appropriate. The root package keeps its CommonJS metadata because it publishes both
`build/index.js` and `build/index.mjs`. TypeScript emits declarations; a checked AST pass replaces
source aliases with paths that resolve inside the packed package. Do not publish source aliases
or change public entry points as an incidental tooling fix.

TypeScript 7 is the SDK checker and emitter. TypeDoc and the generation guard need a JavaScript
compiler API, so the private `tools/compiler` workspace explicitly owns maintained TypeScript 6
and TypeDoc. The SDK has no runtime dependency on that workspace.

## Tests

Use `pnpm exec vitest run --project unit path/to/file.test.ts` for focused unit work.
`pnpm test:unit` runs the complete unit project with the execution report gate;
`pnpm test:module-imports` checks the built entry points.
Add new source tests beside the code as `*.test.ts`; existing grouped `src/tests` suites can be
extended in place. Mock external boundaries and test malformed input and failures. Demonstrate
that a representative regression fails when its fix is removed.

`pnpm test:codegen` tests the generator guard and local tooling without Java. Regeneration requires
Java 17: `pnpm generate-openapi-client` reads the reviewed committed snapshot and shared
configuration, then validates and normalizes the generated output before replacing it.
`pnpm check:openapi` compares two clean generations with each other and the committed output.
The separate `pnpm check:codegen`
guard regenerates the historical fixture using the same pinned generator and configuration.
See [the generation guide][generation] before refreshing the snapshot. Never replace the
historical fixture or change API shapes merely to make a tooling check pass.

`test:integration` and `test:e2e` use a Permit backend. Run them locally only with explicit
authorization. The standard verification command uses local fixtures only.

Gated commands write native JSON and execution summaries to `.test-results/`. They reject missing
files, empty/all-skipped suites and unreasoned skips. Missing `PDP_API_KEY` reports `UNAVAILABLE`
and exits 2 before backend tests start. Optional organization/project credentials may be absent,
but supplied keys with the wrong scope fail. Named optional gaps and the existing PER-16553 ABAC
block appear separately from executed tests as a `PARTIAL` result. `pnpm coverage` reports every
authored runtime module, excluding generated clients and tests, without a percentage threshold.

## API operation and shape evidence

`pnpm check:api-contracts` verifies the local AST inventory, source provenance and exact operation
omission decisions. `pnpm check:api-drift` also compares current public schema documentation with
the pinned snapshots; it makes no backend operation calls. Reports distinguish local integrity,
coverage gaps, the unavailable shared parity target and unmeasured backend behavior. See
[the evidence guide][inventory] before changing a baseline or exclusion.

## Documentation and changes

Run `pnpm run docs` to generate API documentation, or `pnpm run docs:watch` while editing TSDoc.
Use `pnpm run docs -- --out /absolute/output/path` to inspect output without replacing tracked docs.
Keep generated documentation out of unrelated changes.
Generation fails on missing root method contracts, API group navigation/member links and broken
local files, fragments or media assets. `pnpm run check:docs` checks an existing output tree;
pass an absolute output directory to check a preview. These checks do not fetch external links
or publish the reference. Root API exports determine the grouped interface inventory.

CI's candidate `docs` job rebuilds the public reference and checks these links. Failed, skipped,
cancelled or missing docs prevent the candidate and `CI` from passing.

### Website publication

Website publication uses the separate manual `Publish API reference` workflow
(`reference-pages.yaml`); it does not publish npm. After the owner switches Pages to GitHub Actions,
no push, PR, release tag or npm publication automatically deploys the website. Until that switch,
the existing legacy `main:/docs` publisher remains active. Run the manual workflow only after the
owner approves reference publication.

Before that approved rollout, the repository owner must switch Settings → Pages → Build and
deployment → Source from the current legacy `main:/docs` source to GitHub Actions. The owner must
also configure the `github-pages` environment with a main-only deployment branch policy and
required reviewer approval. These are prerequisites, not settings applied by the workflow.
It does not run `configure-pages` or enable/switch Pages automatically.

After the approved source commit is on main and its required checks pass, select main in the
workflow's Run workflow control and enter that exact full 40-character commit SHA in `commit`.
Another branch, repository or mismatched SHA fails before checkout. The build checks HEAD,
requires a clean tracked/untracked source checkout, rebuilds/validates docs and records the commit,
run and attempt with a digest of the actual files in `reference-source.json`. Symlinks, hard links
and excluded repository paths fail the artifact check. Only that run's uniquely named artifact
reaches the deployment job; it runs no checkout or repository code and alone receives Pages/OIDC
write permissions.

After an authorized deployment succeeds, use the workflow's deployed URL to fetch
`reference-source.json` and compare its commit, run/attempt and content digest with the build's
`Reference source/content identity PASS` output. Check the intended public class/interface pages
and their navigation at that URL. Record this hosted verification before claiming the intended
commit is published; local builds and green CI do not establish the hosted site's identity.
The existing site is `https://permitio.github.io/permit-node/`. This rollout does not change npm
publisher settings or bypass npm's separate publication acceptance.

Keep changes focused, preserve supported runtime behavior, and describe validation and remaining
limitations in the PR. Check [AGENTS.md][rules] for repository development rules.

## Dependency security

Install [Trivy 0.74.0](https://github.com/aquasecurity/trivy/releases/tag/v0.74.0) for the same
scanner used in CI. The audit runner uses Node built-ins and runs before SDK dependencies install:

```sh
node scripts/audit-dependencies.mjs --locked-only --out security-preinstall
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm pack --out candidate.tgz --ignore-scripts
pnpm audit:dependencies --artifact candidate.tgz --out security-report
```

The report covers the locked SDK runtime graph, the complete development/tooling workspace,
and two independently resolved consumers of the actual tarball. Runtime dependencies are exact
pins, so the minimum and newest supported direct versions are identical. Both consumer lanes
resolve current compatible transitive versions; neither claims to test the lowest transitive
versions. Adding dependency ranges or peer dependencies requires explicit supported-range lanes.

The pinned pnpm resolver uses a 24-hour release delay and disables scripts. It resolves a consumer
lockfile, audits it, then performs a frozen installation only after that lane passes. Trivy's
runtime dependency graph must match an independent pnpm lock inventory. Empty results, incomplete
inventory, malformed output, process failures and unresolved consumer installs are INVALID.

Exit codes are 0 (PASS), 1 (FAIL: fixable HIGH/CRITICAL findings) and 2 (INVALID: not completed).
All other advisories and registry severity totals remain visible in JSON and Markdown, including
findings without available fixes. Raw scanner output and each consumer lockfile are retained.
Do not add ignored advisory IDs, dependency overrides or scanner suppression files.

CI requires these checks on Node 22.13 and 24.0. The weekly Monday workflow and manual dispatch
publish GitHub summaries and downloadable evidence; repository maintainers review failed runs.
Slack delivery requires a separately authorized destination and is not configured here.
The shared candidate security jobs scan the same versioned archive as the packed consumer jobs.
Failed, skipped, cancelled or missing candidate gates prevent the publisher from running.
npm Trusted Publishing requires Node >=22.14.0 and npm >=11.5.1; the release job validates
the npm bundled with its Node 24 runner.
The SDK supports Node >=22.13.0, including later major versions. Local behavior and packed
consumer CI retain the 22.13.0 and 24.0.0 floors and test current Node 22, 24 and 26 releases.

Dependabot groups runtime and tooling minor/patch updates, uses `increase`, and waits seven days
(fourteen for majors). Its published support matrix currently lists pnpm through version 10;
pnpm 12 lock updates are not yet verified. Maintainers must review dependency update failures and
apply compatible pinned updates manually until the bot supports this lockfile. The scheduled
security gate does not depend on Dependabot and continues to scan all four trees.

## Release gate rollout

The `CI` aggregate requires the shared candidate, the explicit trusted/fork backend path and cleanup
to succeed, and the cloud legs to succeed on same-repo runs or be skipped on fork and Dependabot
runs. Candidate gates require lint, strict types, public docs,
unit/tooling tests, workflow checks, generated contracts, the versioned archive,
the floor and current-release packed consumers
and dependency security. Fork and Dependabot runs report backend coverage as UNAVAILABLE and run
local checks; same-repository backend runs fail when their required secret is missing. Failed
cleanup attempts every owned environment deletion, then fails the aggregate rather than warning
and reporting success.

The trusted cloud aggregate separately requires all five reviewed Node runtimes, both packed
entries,
all four published PDP operations and verified owned cleanup. Forks and Dependabot cannot execute
trusted cloud setup. A successful PR cloud run does not establish publication readiness.

The publisher receives the archive from the same workflow run. Its SHA-256, metadata and committed
source identity must match before npm executes. The tagged commit must also be on `main`, and every
check run named `CI` on that commit must have completed with success. Computed Node publication
acceptance also requires quality and security gates, exact local and trusted hosted evidence,
migration comparisons, persisted inline user-role and async-copy proof, verified cleanup and
backend rollout PER-16954.
The exact local-evidence handoff and rollout remain unavailable until approved and proven. The
shared five-SDK target remains UNAVAILABLE/PER-16345. Curtain Call is blocked on the shared
Curtain Call contract and UI (PER-16430, PER-16431); its machine label stays
OWNER_DEFERRED/PER-16574. Bulk counts are OWNER_DEFERRED/PER-9298. No dispatch flag or manual
boolean replaces proof.

Owner steps for the release path are not applied yet. Each one needs a separate owner approval
and runs only after the publication acceptance blockers above are cleared:

1. Protect the `production` environment: required reviewers from the R&D team, self-review
   prevented, admin bypass off, and deployments limited to release tags (`[0-9]*` and `v[0-9]*`).
   Keep the name `production`, because the npm Trusted Publisher binds it.
2. Add a tag ruleset, "Release tags", on `refs/tags/[0-9]*` and `refs/tags/v[0-9]*` that restricts
   creation, update and deletion. Only repository administrators bypass it.
3. Make the `CI` aggregate a required status check on the default branch, bound to the GitHub
   Actions app (integration ID 15368). Add it only after the ruleset's admin bypass is
   pull-request-only, never to a ruleset with an always bypass. Change only the required-check list;
   keep every other rule and setting of the ruleset (strict checks, bypass mode, approvals, thread
   resolution).

Before an authorized release, an npm package owner must verify that the active Trusted Publisher
binds `permitio/permit-node`, `node_sdk_publish.yaml` and `production`, with publication permission
and appropriate account protection. Provenance on a previously published version does not prove the
current configuration; a package owner checks it in npm.
No credentials belong in the archive, validation evidence or workflow logs. Website reference
publication remains separate from npm publication.

### npm dist-tags

`scripts/npm-dist-tag.mjs` chooses the dist-tag from the registry's current dist-tags. A stable
release gets `latest` only when it is newer than the registry's `latest`. Any other stable release
gets `latest-<major>`. A prerelease gets its first identifier, which must be `alpha`, `beta` or
`rc`. The release candidate, which CI also runs on pull requests and pushes to `main`, refuses any
other identifier in the committed version. `rc`, `alpha` and `beta` are shared across major lines,
so they also refuse any release that is older than the release the tag already points at. The
publish job fails before `npm publish` when the registry cannot be read, `latest` is missing, the
prerelease identifier is anything else, or the chosen tag, or a release in the same major line,
already points at a newer release. Changing that choice is a maintainer decision made in the
policy code, not a workaround in the workflow.

[generation]: https://github.com/permitio/permit-node/blob/097f8e37008e/openapi/README.md
[inventory]: https://github.com/permitio/permit-node/blob/097f8e37008e/api-coverage/README.md
[rules]: https://github.com/permitio/permit-node/blob/097f8e37008e/AGENTS.md
