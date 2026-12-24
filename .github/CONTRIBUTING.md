# Contributing

Install the Node version from `.nvmrc` and pnpm 12.27.0. From the repository root:

```sh
pnpm audit --prod --audit-level=moderate
pnpm install --frozen-lockfile --ignore-scripts
pnpm hooks:install
pnpm verify
```

The audit checks the packages that permitio ships. The [dependency security](#dependency-security)
gate also scans the build and test tools.

`verify` runs the frozen dependency check, Oxlint, Oxfmt, strict TypeScript, the zizmor and
actionlint workflow checks, the gitleaks scan of staged changes, the typos spelling check, both
module builds, all local unit, module-import, and tooling tests, and the reviewed API contract
inventory. It requires no Permit credentials or Java. prek downloads and builds the four remote
hooks on its first run, so that run needs network access.
CI's lint job runs the same prek hooks with `--all-files`. CI stages nothing, so the gitleaks hook
has nothing to scan there; the CI secret scan checks the pushed commits instead. Separate required
jobs check strict types and run the tests, then validate generated contracts, workflows, packed
consumers and dependency security.
Use `pnpm fix` for lint fixes and formatting, then rerun `pnpm verify`.
Hooks check files without rewriting them.

Packed-customer fixture preparation resolves an isolated dependency lock before a frozen
installation with scripts disabled. It may fetch packages, so a fresh checkout does not depend on
a developer's pnpm metadata cache. The copied migration skill uses its shipped compiler lock
without re-resolving it. The fixtures do not audit these trees: the dependency security gate scans
the same ones in its newest-runtime and migration-skill lanes. SDK behavior tests use local fixtures;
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
Rerun `pnpm hooks:install` after a prek update: the installed hook names the exact prek binary in
`node_modules`, and once an install removes that version, the hook falls back to `prek` on PATH.
Tool versions are pinned in the pnpm lockfile; Dependabot groups updates with a seven-day delay.
The remote zizmor, actionlint, gitleaks and typos prek hooks use frozen commit hashes, which
Dependabot does not update; review their updates with
`pnpm exec prek update --cooldown-days 7 --freeze`.
The typos hook reports misspelled words in tracked text. Fix a real typo. Add an exception to
`_typos.toml` only for text this repository cannot change, such as generated OpenAPI code, the
pinned upstream schemas, or a quote of upstream text, as narrowly as the existing entries.
The gitleaks hook rejects a commit whose staged changes hold a secret, using gitleaks' default
rules plus the `permit-api-key` rule in `.gitleaks.toml`. Remove the secret and rotate it if it
was real. Add an allowlist entry only for a proven false positive, scoped as narrowly as the API
coverage baseline entry, with a comment saying why. `.gitignore` excludes env files (except
`.env.example`), keys, certificates, Terraform state and `credentials` or `credentials.json`
files.

## Builds and imports

Authored source is ESM under `src/package.json`. Use `#src/` imports, including type-only imports
where appropriate. The root package keeps its CommonJS metadata because it publishes both
`build/index.js` and `build/index.mjs`. TypeScript emits declarations; a checked AST pass replaces
source aliases with paths that resolve inside the packed package. Do not publish source aliases
or change public entry points as an incidental tooling fix.

TypeScript 7 is the SDK checker and emitter. TypeDoc and the generation guard need a JavaScript
compiler API, so the private `tools/compiler` workspace explicitly owns maintained TypeScript 6
and TypeDoc. The SDK has no runtime dependency on that workspace.

`tools/compiler` also pins two TypeScript 5 versions, as `typescript-5.3` and `typescript-5.9`.
`pnpm check:packed-consumers` compiles the customer fixtures with them, because customers use older
compilers than the one that builds the SDK. TypeScript 5.3 is the minimum that the README and the
migration guide state.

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

`test:integration`, `test:e2e` and `test:e2e-cloud` use a Permit backend. Run them locally only with
explicit authorization. The standard verification command uses local fixtures only. The specs in
`src/tests/e2e` need a container PDP; the ones in `src/tests/e2e-cloud` need the cloud PDP, so set
`CLOUD_PDP=true` and `API_TIER=prod` for them and leave `PDP_URL` unset.

Gated commands write native JSON and execution summaries to `.test-results/`. They reject missing
files, empty/all-skipped suites and unreasoned skips. Missing `PDP_API_KEY` reports `UNAVAILABLE`
and exits 2 before backend tests start. Optional organization/project credentials may be absent,
but supplied keys with the wrong scope fail. A CI run that is not for a pull request must have the
project key. Named optional gaps appear separately from
executed tests as a `PARTIAL` result. `pnpm coverage` reports every authored runtime module,
excluding generated clients and tests, without a percentage threshold. It runs at most two test
files at a time.

Pull requests must test the source lines they change. CI runs `pnpm coverage`, then
`pnpm check:changed-coverage --base HEAD^1` on the merge commit, and fails when a line or branch
added under `src/` (outside `src/openapi` and tests) never runs in a unit test. Lines without
executable code, such as types and comments, are skipped. Run the same check locally against your
base branch with `pnpm coverage` and `pnpm check:changed-coverage --base origin/main`.

## API operation and shape evidence

`pnpm check:api-contracts` verifies the local AST inventory, source provenance and exact operation
omission decisions. `pnpm check:api-drift` also compares current public schema documentation with
the pinned snapshots; it makes no backend operation calls. Reports distinguish local integrity,
coverage gaps, the unavailable shared parity target and unmeasured backend behavior. A failed
check lists each difference from `api-coverage/baseline.json`. Removing a package export or public
method, or removing or changing a public overload or a member of an exported interface or enum, is
labelled BREAKING and belongs only in a major release. See [the evidence guide][inventory] before
changing a baseline or exclusion.

## Documentation and changes

Run `pnpm run docs` to regenerate the tracked `docs/` reference, or `pnpm run docs:watch` while
editing TSDoc. Commit the regenerated `docs/` in the same change as the TSDoc, public API or
Markdown edit it reflects: the reference copies README and the files it links into `docs/media/`.
Keep generated documentation out of unrelated changes. The reference leaves out source file
locations, so every checkout builds the same files and moving code needs no regeneration.
Use `pnpm run docs -- --out /absolute/output/path` to inspect output without replacing tracked docs.
Generation fails on TypeDoc warnings, including an exported type that references one the root does
not export, and on missing root method contracts, API group navigation/member links and broken
local files, fragments or media assets. `pnpm run check:docs` checks an existing output tree;
pass an absolute output directory to check a preview. These checks do not fetch external links
or publish the reference. Root API exports determine the grouped interface inventory.

`pnpm run check:docs:fresh` builds the reference into `.test-results/reference` and fails when
tracked `docs/` differs from it, listing each changed, missing or no longer generated file.
CI's candidate `docs` job runs it, so it rebuilds the public reference, checks these links and
rejects a stale `docs/`. Failed, skipped, cancelled or missing docs prevent the candidate and `CI`
from passing.

### Website publication

Website publication uses the separate manual `Publish API reference` workflow
(`reference-pages.yaml`); it does not publish npm. After the owner switches Pages to GitHub Actions,
no push, PR, release tag or npm publication automatically deploys the website. Until that switch,
the existing legacy `main:/docs` publisher remains active. Run the manual workflow only after the
owner approves reference publication.

Before that approved rollout, the repository owner must switch Settings → Pages → Build and
deployment → Source from the current legacy `main:/docs` source to GitHub Actions. The owner must
also configure the `github-pages` environment with a main-only deployment branch policy. These are
prerequisites, not settings applied by the workflow.
It does not run `configure-pages` or enable/switch Pages automatically.

After the approved source commit is on main, select main in the workflow's Run workflow control and
enter that exact full 40-character commit SHA in `commit`. The guard requires a successful `CI`
check run on that commit and fails if main has moved past it. Another branch, repository or
mismatched SHA fails before checkout. The build checks HEAD, requires a clean tracked/untracked
source checkout, rebuilds/validates docs and records the commit, run and attempt with a digest of
the actual files in `reference-source.json`. Symlinks, hard links and excluded repository paths
fail the artifact check. Only that run's uniquely named artifact reaches the deployment job; it
runs no checkout or repository code and alone receives Pages/OIDC write permissions. Before it
deploys, it checks again that the commit is the head of main, so it stops when main moved during
the build and when the deployment job of an older run is run again.

After an authorized deployment succeeds, use the workflow's deployed URL to fetch
`reference-source.json` and compare its commit, run/attempt and content digest with the build's
`Reference source/content identity PASS` output. Check the intended public class/interface pages
and their navigation at that URL. Record this hosted verification before claiming the intended
commit is published; local builds and green CI do not establish the hosted site's identity.
The existing site is `https://permitio.github.io/permit-node/`. This rollout does not change npm
publisher settings or publish to npm.

Keep changes focused, preserve supported runtime behavior, and describe validation and remaining
limitations in the PR. Check [AGENTS.md][rules] for repository development rules.

### Slack notifications

Two organization secrets hold the Slack webhooks. No other secret posts to Slack.

- `PERMITIO_SECURITY_ALERTS_SLACK_WEBHOOK_URL` posts to the security channel, from the
  Monday and Thursday security scan (`security.yaml`):
  - an alert, with a red header, for a HIGH or CRITICAL advisory, a verified secret, secret
    candidates that TruffleHog could not check, or any part of the run that failed, was cancelled,
    did not run or could not be read. The message marks that part red and shows the others as they
    are;
  - a notice for anything else to review: an advisory below HIGH or a gitleaks finding;
  - no message when every part ran and found nothing. Open Dependabot pull requests alone post
    nothing. A message for another reason gives their number and marks the queue when the oldest is
    more than 7 days old.

  Before that message, TruffleHog posts each verified secret's detector, file, line and commit,
  never the secret.

- `PERMITIO_RND_SLACK_WEBHOOK_URL` posts to the R&D channel: each release or failed release
  (`node_sdk_publish.yaml`), each reference deployment or failed one (`reference-pages.yaml`), the
  leftover environments the daily sweep found or could not delete (`scratch-env-sweep.yaml`), an
  alert when `CI` or the published API contract check does not pass on `main`, and an alert when the
  backend tests of `backend-e2e.yaml` do not pass or may have left their environment behind.

[`permitio/actions/slack-notify`][slack-notify] words and posts every message. It escapes untrusted
text, checks the message against Slack's limits and tries a refused post again. Each workflow gives
it the kind of message (`message`), the results of the jobs (`needs`) and what is specific to this
repository (`config`).

- Each job named `notify` or `alert` ends with a step that runs only when the action did not start.
  It posts a short text with `curl`. The TruffleHog job has no such step: when its post fails, the
  message of the `notify` job says so.
- A post that Slack refuses fails the job. So does a missing webhook secret on
  `permitio/permit-node`; a fork only logs it. The messages about `CI`, the API contract check and
  the backend tests log a warning in both.
- The security message reads the `findings.json` that `scripts/audit-dependencies.mjs` writes for
  each Node version. A test fails when its `config` does not name the report of every version that
  `dependency-security.yaml` scans.

To change a message, change the `config` in its workflow. The README of the action lists the keys of
each message. To try the change, set `dry-run: true` on the step: nothing is posted, an error in the
`config` fails the step, and the output `payload` holds the message.

- Run `security.yaml` or `scratch-env-sweep.yaml` by hand from your branch. Do not print the
  `payload` of `security.yaml`: it holds the findings, and the run log is public.
- The other messages need a release, `main` or a failure. Copy the step to a temporary workflow that
  runs on a push to your branch, and write the job results into `needs`.

Remove `dry-run` and any temporary workflow before you merge. After the change, run:

```sh
pnpm exec vitest run --project unit slack-workflows secret-scan-workflows
pnpm exec vitest run --project codegen security-notifications audit-findings
```

## Dependency security

Install [Trivy 0.74.0](https://github.com/aquasecurity/trivy/releases/tag/v0.74.0) for the same
scanner used in CI. With `--locked-only` the audit runner uses Node built-ins and runs before SDK
dependencies install; the full gate also reads registry metadata and GitHub advisories with the
installed `semver`. Set `GH_TOKEN` if GitHub refuses the advisory requests for their rate limit:

```sh
node scripts/audit-dependencies.mjs --locked-only --out security-preinstall
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm pack --out candidate.tgz --ignore-scripts
pnpm audit:dependencies --artifact candidate.tgz --out security-report
```

The report covers the locked SDK runtime graph, the complete development/tooling workspace, the
migration skill's install tree and two independently resolved consumers of the actual tarball.
`--locked-only` scans the repository's skill; the full gate scans the copy inside the tarball.
The skill lane takes its roots from the skill's `package.json`, so a pin change without a
refreshed `compiler-lock.yaml` is INVALID.

No lockfile scan covers pnpm itself, so the full gate checks the version that each `packageManager`
field pins (the root and the packed migration skill) against the vulnerabilities in GitHub's
advisory database and the advisories in pnpm's own repository. It does not read GitHub's malware
advisories. A list that cannot be read is INVALID.

Runtime dependencies are exact pins. The newest-runtime consumer resolves current compatible
transitive versions. The minimum-runtime consumer picks, from registry metadata, the lowest
published version that each transitive range allows below those pins and forces it with exact
parent-scoped overrides in that scratch consumer only; its lock must match the computed tree or the
lane is INVALID. A fixable HIGH/CRITICAL finding there fails the gate where the SDK can raise the
floor: the vulnerable version is an SDK pin, or a newer compatible release of a direct dependency
requires a patched version (the report names it). Otherwise the report lists it as unresolved
consumer risk, because an existing application lock may keep that version; MIGRATION P1 names the
known floors. Adding dependency ranges or peer dependencies requires explicit supported-range lanes.

Each consumer runs the pinned pnpm with scripts disabled and a 24-hour release delay, which
imitates a customer install rather than the repository's 7-day delay. It resolves a consumer
lockfile, audits it, then performs a frozen installation only after that lane passes. Trivy's
runtime dependency graph must match an independent pnpm lock inventory. Empty results, incomplete
inventory, malformed output, process failures and unresolved consumer installs are INVALID.

Exit codes are 0 (PASS), 1 (FAIL: fixable HIGH/CRITICAL findings) and 2 (INVALID: not completed).
All other advisories and registry severity totals remain visible in JSON and Markdown, including
findings without available fixes. Raw scanner output, each consumer and skill lockfile and the
lowest tree's overrides are retained. Do not add ignored advisory IDs, dependency overrides or
scanner suppression files to the repository.

CI requires these checks on Node 22.13 and 24.0. `security.yaml` runs the same scan on Monday and
Thursday at 09:17 UTC and on manual dispatch. It publishes the reports as downloadable evidence and
does not fail on findings: one Slack message to `PERMITIO_SECURITY_ALERTS_SLACK_WEBHOOK_URL`
lists them, as the Slack notifications section above describes. The run fails when a scan did
not complete (INVALID), when Slack refuses the message, and when the message finds the secret
not set. PR and release runs fail on fixable HIGH/CRITICAL findings directly.
The shared candidate security jobs scan the same versioned archive as the packed consumer jobs.
The packed consumer jobs also run the built-package tests (`src/tests/module-imports/`) on the
archive's own `build/`, so the tested files are the ones that npm receives.
Failed, skipped, cancelled or missing candidate gates prevent the publisher from running.
npm Trusted Publishing requires Node >=22.14.0 and npm >=11.5.1; the release job validates
the npm bundled with its Node 24 runner.
The SDK supports Node >=22.13.0, including later major versions. Local behavior and packed
consumer CI retain the 22.13.0 and 24.0.0 floors and test current Node 22, 24 and 26 releases.

The repository workspace and the shipped migration skill set `minimumReleaseAge: 10080`, so pnpm
rejects any version published less than 7 days ago, including locked versions during
`pnpm install --frozen-lockfile`. When a security fix cannot wait, add that exact release (for
example `axios@1.22.1`, never a bare package name) to `minimumReleaseAgeExclude` in the workspace
file that installs it, with a comment giving the date it turns 7 days old. Remove the entry once
that date has passed. Never lower `minimumReleaseAge` instead.

### Dependabot

Dependabot groups minor and patch updates: tooling first (TypeScript, Oxlint, Oxfmt, Vitest and
prek), then runtime and development dependencies. Security updates form one group per entry, and
each major update opens its own pull request. It uses `increase`, waits seven days (fourteen for
majors), and prefixes commits with `deps` (`deps-dev` for development dependencies).

Two entries open complete pull requests:

- **The root package.** Dependabot updates `package.json` and the pnpm 12 `pnpm-lock.yaml`, and the
  lockfile passes the frozen install. An Oxlint update can report new findings: fix them in the
  code on the pull request branch. The entry skips majors of `@types/node`, which stays on the
  lowest Node.js major that the SDK supports.
- **GitHub Actions.** Dependabot changes the commit SHA and the version comment in every workflow.
  A test requires one pin per action, so do not write a SHA in another test. The actions of
  `permitio/actions` have no waiting time.

**The migration skill** needs a commit from a maintainer on each pull request. Dependabot changes
the skill's `package.json` but cannot read its `compiler-lock.yaml`, so the locked dependency
security jobs report the skill as INVALID. On the pull request branch, write the new version in the
skill's `SKILL.md` and in `scripts/migration-*.test.mjs`, then refresh the lock from the repository
root:

```sh
pnpm --dir skills/permit-node-3-migration install --lockfile-only
mv skills/permit-node-3-migration/pnpm-lock.yaml skills/permit-node-3-migration/compiler-lock.yaml
pnpm exec oxfmt skills/permit-node-3-migration/compiler-lock.yaml
```

The entry skips majors of TypeScript: the scanner uses the compiler's JavaScript API, which
TypeScript 7.0 does not have.

Dependabot opens no version updates for `tools/compiler`, so a maintainer updates it: when
Dependabot updates the root TypeScript, and when it reports an alert for one of its packages.

**`tools/compiler`** holds TypeDoc and the TypeScript 6 that it needs. Its versions are in the root
lockfile, next to the SDK's TypeScript 7. Dependabot would take both for one dependency and move
`tools/compiler` to 7, so the root entry leaves the directory out. From the repository root:

```sh
pnpm --filter @permitio/compiler-tools outdated
pnpm --filter @permitio/compiler-tools add --save-dev typedoc@<version>
pnpm test:codegen
pnpm run docs
```

`outdated` also lists the two TypeScript 5 versions. Keep `typescript-5.3` as it is: it is the lowest
version that the SDK supports. To raise that minimum, change the pin and the pages that state it
together.

**pnpm** runs only at the exact version that `packageManager` pins, so change the root and the
migration skill in one pull request, with the version in `README.md`, this guide and the skill's
`SKILL.md`. With the new pnpm, run `pnpm install --lockfile-only` in the root, refresh the skill's
lock with the commands above, and run `pnpm run docs`.

A security update can also fail with `security_update_not_possible`. Then a dependency of ours does
not allow the patched version of one of its own dependencies. The alert stays open until that
dependency has a release that does; update it then. Do not add an override.

The scheduled security gate does not depend on Dependabot and continues to scan all five trees and
the pinned pnpm versions.

## CI and release

The `CI` aggregate requires the shared candidate, the explicit trusted/fork backend path, cleanup
and the secret scan to succeed, and dependency review to succeed on pull requests and be skipped
otherwise. The secret scan runs gitleaks with `.gitleaks.toml` over the commits the push or pull
request adds, prints findings redacted, and fails when the checkout is shallow or lacks either end
of that range, or when git fails during the scan, which gitleaks itself does not report as a
failure. Candidate gates require lint, strict types, public docs,
unit/tooling tests, workflow checks, generated contracts, the versioned archive,
the floor and current-release packed consumers
and dependency security. Fork and Dependabot runs report backend coverage as UNAVAILABLE and run
local checks; same-repository backend runs fail when PERMITIO_SDK_CI_PROJECT_API_KEY is missing.
It is an organization secret that the SDK repositories share: the API key of the CI project. The
scripts ask the API which project that is. On pushes to `main` and in `backend-e2e.yaml`, the
integration tests also get it, as PROJECT_PDP_API_KEY, for the project-level environment test.
Cleanup deletes every environment the run owns and checks that the API no longer finds it. When
one may still exist, it goes on to the others, then fails the aggregate.

The Monday and Thursday security scan (`security.yaml`, also run by manual dispatch) uploads a
redacted gitleaks SARIF report of every branch and tag to code scanning. Its findings do not fail
the run; a shallow checkout, or git failing during the scan, does. TruffleHog verifies a candidate
by signing in with it, and a verified secret fails the run. The run log prints only each secret's
redacted form, and the Slack alert names its detector, file, line and commit, never the secret.

A candidate whose check failed, as when its provider is down, may still be a live secret. The run
does not fail, but the Slack message is an alert with the number of such candidates. Run the
workflow again. If they stay, list them in a full clone, then check each one by hand:

```sh
trufflehog git file://. --results=unknown --json |
  jq '{DetectorName} + .SourceMetadata.Data.Git'
```

That list also has the URL logins for test or local hosts (no dot in the name, or under a reserved
name such as `.test` or `example.com`) that this repository's tests hold. The scan leaves them out
of the number, since their check fails every time, and logs how many there are.

Both scanners and the CI secret scan run release binaries pinned by version and SHA-256, which
Dependabot does not update: change a version and its checksum together, and keep the CI gitleaks
version equal to the frozen prek hook.

### Backend tests outside CI

`backend-e2e.yaml` runs the integration and end-to-end tests on Node 24 against the Permit API and a
PDP on the runner. It never runs for a pull request, and a fork skips it. It runs:

- for each published release, with the PDP image that CI pins. This is a run of its own, beside the
  release run: the package is published whether these tests pass or not;
- every day at 04:23 UTC on `main`, with the newest PDP image, `permitio/pdp-v2:latest`. The log of
  the `Start local PDP` step shows the digest of that image;
- by hand, from `main` or a tag, with either image:
  `gh workflow run backend-e2e.yaml -f pdp=latest`.

The pinned image is in both `ci.yaml` and `backend-e2e.yaml`. Change the two together; a test fails
when they differ.

Each of these runs also has a job that runs `pnpm test:e2e-cloud` against the cloud PDP, with no PDP
on the runner. It covers `check`, `bulkCheck`, `getUserPermissions`, `getAuthorizedUsers` and
`getUserTenants`. The two test jobs do not wait for each other, and each has an environment of its
own.

### Leftover scratch environments

The test jobs of `ci.yaml` and `backend-e2e.yaml` create environments in the CI project, and the
cleanup job of each workflow deletes them. Their keys start with `node-sdk-ci-<run id>-<attempt>-`
and `node-sdk-ci-<run id>-e2e-<attempt>-`. A run that is killed before the cleanup job, or whose
delete fails, leaves them behind with their API keys.

`scratch-env-sweep.yaml` runs every day at 05:37 UTC. It finds the environments whose key this
repository's CI made and that are older than 6 hours, which is past the end of any run that could
still use them. Other repositories' CI shares the project, and the sweep takes no other key. Its job
summary lists each leftover, its age and what became of it.

The sweep only lists until someone asks it to delete:

- once: run the workflow with `delete` ticked, or
  `gh workflow run scratch-env-sweep.yaml -f delete=true`;
- on every scheduled run: set the repository variable `SCRATCH_ENV_SWEEP` to `delete`.

It posts to the R&D channel on every manual run, and on a scheduled run that found a leftover or did
not pass:

- **found, none deleted**: the run only listed them. Each key names the run that left it, and that
  run's cleanup job says why. Then run the workflow with `delete` ticked.
- **deleted**: nothing is left to delete. Look at the runs that left them, as above.
- **could not all be deleted**: the job summary says what the API answered for each one. Run the
  workflow again, or delete them by hand in the CI project.
- **did not complete**: there is no result, which is not a clean one. Read the log and run the
  workflow again.

To release, create a GitHub Release. `node_sdk_publish.yaml` runs the shared candidate, which
tests, builds and scans the archive, then publishes that archive to npm with trusted publishing.
The publisher receives the archive from the same workflow run. Its SHA-256, metadata and committed
source identity must match before npm executes, and the SBOM it signs must have the SHA-256 that
the build recorded. The tagged commit must also be on `main`, and every check run named `CI` on
that commit must have completed with success.

### When a release does not finish

npm can serve a new version minutes after it accepted it, so the last step of the publish job tries
the download for 10 minutes. It then compares the bytes with the candidate's and verifies the
attestation; if either is wrong, it fails at once.

If the publish job fails, use **Re-run failed jobs** on the same run. The job first asks the
registry, past its cache, whether it has the version. If it does, the job does not publish again: it
only does the checks, and the Slack message gives the dist-tag that the version has now. If the
registry should still not list a version it has, `npm publish` refuses to publish it twice and the
job fails; nothing is overwritten, so run the failed job again later. **Re-run all jobs** builds a
new archive, and the check fails if its bytes differ from those on npm.

Releases run one at a time. Publish each one after the one before it has finished: when three are
in the queue, GitHub cancels the second without a Slack message.

### Settings that protect a release

- The `production` environment needs a review from the R&D team, administrators cannot bypass it,
  and only release tags (`[0-9]*` and `v[0-9]*`) can deploy to it. Keep the name `production`,
  because the npm Trusted Publisher binds it.
- The "Release tags" ruleset lets only administrators create, change or delete those tags.

Before an authorized release, an npm package owner must verify that the active Trusted Publisher
binds `permitio/permit-node`, `node_sdk_publish.yaml` and `production`, with publication permission
and appropriate account protection. Provenance on a previously published version does not prove the
current configuration; a package owner checks it in npm.
No credentials belong in the archive, validation evidence or workflow logs. Website reference
publication remains separate from npm publication.

### npm dist-tags

`scripts/npm-dist-tag.mjs` chooses the dist-tag from the registry's current dist-tags. A stable
release gets `latest`, and it must be newer than the registry's `latest`. A prerelease gets its
first identifier, which must be `alpha`, `beta` or `rc`. The release candidate, which CI also runs
on pull requests and pushes to `main`, refuses any other identifier in the committed version. `rc`,
`alpha` and `beta` are shared across major lines, so they also refuse any release that is older
than the release the tag already points at. The publish job fails before `npm publish` when:

- the registry cannot be read, or `latest` is missing;
- the prerelease identifier is anything else;
- a stable release is not newer than `latest`;
- the tag of a prerelease, or a release in the same major line, already points at a newer release.

Changing that choice is a maintainer decision made in the policy code, not a workaround in the
workflow.

[generation]: https://github.com/permitio/permit-node/blob/main/openapi/README.md
[inventory]: https://github.com/permitio/permit-node/blob/main/api-coverage/README.md
[rules]: https://github.com/permitio/permit-node/blob/main/AGENTS.md
[slack-notify]: https://github.com/permitio/actions/tree/main/slack-notify
