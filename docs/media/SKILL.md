---
name: permit-node-3-migration
description: >-
  Migrate applications from Permit Node SDK 2.x to 3.0. Use for permitio major-version upgrades,
  removed flat API calls, grouped return changes, constructor/error/OPA behavior, and migration
  readiness reviews in JavaScript or TypeScript. Includes a read-only compiler-based scanner.
---

# Permit Node SDK 3.0 migration

Read `references/changes.md` before editing. Its stable IDs identify required migrations, semantic
reviews, retained behavior and additions.

## Establish scope

Inspect the customer's installed version, package/lock/runtime pins, Permit imports, constructor
options, grouped/flat calls, results, errors, transport hooks and authorization tests. Use Node
`>=22.13.0`, including later major versions. Keep CJS and ESM as appropriate. Follow the customer's
repository instructions and existing authorization. Use supported grouped APIs; do not introduce
compatibility shims or new public context APIs.

## Install the scanner prerequisite

The copied skill directory is self-contained. Its manifest/lock explicitly pin TypeScript 6.0.3
for the JavaScript compiler API and semver 7.8.6 for runtime range validation. These are customer
tool dependencies, not Permit runtime dependencies. The scanner loads both only from the skill's
own `node_modules`, at exactly those versions; it never falls back to the customer's TypeScript or
semver (including any in an ancestor `node_modules`) or the SDK workspace's compiler tools.
Install only these locked prerequisites with lifecycle scripts disabled. Installation needs
registry access; scanning does not. The SDK package includes this directory; copy it to your
agent's skills directory first.
For Codex, use `$CODEX_HOME/skills/permit-node-3-migration` (usually `~/.codex/skills/...`).

The manifest also pins the package manager (`packageManager: pnpm@12.27.0`), and the skill's
`pnpm-workspace.yaml` sets `pmOnFail: error`, so only pnpm 12.27.0 runs the install. Another
version stops with `ERR_PNPM_BAD_PM_VERSION` before installing anything, rather than downloading
12.27.0 or installing with itself. Install pnpm 12.27.0 as a standalone binary, or use Corepack and
run the pnpm commands from the skill directory, as below: Corepack picks the pnpm version from the
current directory's `package.json` and ignores `--dir`, and pnpm does not switch versions under
Corepack. `corepack install` in the skill directory downloads 12.27.0 ahead of time. Never pass
`--pm-on-fail=ignore` or `--pm-on-fail=warn`, or set `pnpm_config_pm_on_fail`, to get past the
error: the install would then run with an unpinned pnpm. The skill fails closed with
`pmOnFail: error` rather than downloading and running a pnpm executable or turning off pnpm's
version management, because parts of the install depend on the pnpm version: how it applies
`engineStrict`, whether it checks the locked versions against `minimumReleaseAge` (pnpm 12.27.0
does, even with `--frozen-lockfile`), and how it reads the lock format. `ignoreScripts` does not:
the install command also passes `--ignore-scripts`.

```bash
set -euo pipefail
PERMIT_MIGRATION_SKILL=/absolute/path/to/permit-node-3-migration
cp "$PERMIT_MIGRATION_SKILL/compiler-lock.yaml" "$PERMIT_MIGRATION_SKILL/pnpm-lock.yaml"
(cd "$PERMIT_MIGRATION_SKILL" && pnpm audit --audit-level=moderate)
(cd "$PERMIT_MIGRATION_SKILL" && pnpm install --frozen-lockfile --ignore-scripts)
node "$PERMIT_MIGRATION_SKILL/scripts/scan.mjs" /absolute/path/to/customer-project
```

The scanner prints JSON. Exit 0 means complete declared coverage with no recognized findings;
exit 1 means complete coverage with findings; exit 2 means incomplete coverage, even with findings.
These statuses do not certify semantic migration. A missing, foreign or differently versioned
compiler/semver is an installation failure: the scanner prints the reason to stderr, no JSON, and
exits 2. It never executes customer code, package scripts, configuration modules, target
dependencies, network calls or writes. Symlinks are not followed. `node_modules`, `.git` and
`.pnpm-store` are excluded everywhere, and `releases`, `plugins` and `unplugged` inside `.yarn`;
`build`, `dist`, `coverage` and `.next` only directly inside a directory with a `package.json`.
Extensionless files whose shebang starts Node, tsx, ts-node, Bun or Deno, directly or through
`env`, `npx`, `pnpx` or `bunx`, are scanned as sources; all but Node scripts parse as TypeScript.
An `npm:` specifier such as `npm:permitio@2` counts as the package it names. A dependency that
any scanned `package.json` aliases to permitio (`"permitio-v2": "npm:permitio@^2.7.5"`) counts as
permitio in every scanned file, and a URL import whose path names `permitio` or
`permitio@<version>` counts as its root entry. P1 reports an `npm:` specifier or URL whose
version is not a 3.x range, such as `npm:permitio@2`, `https://esm.sh/permitio@^2.7.5` or a
dist-tag like `beta`. It does not report one with no version, `*` or `latest`: that loads the
newest release, or the one an import map or `package.json` pins. Unsupported
Vue/Svelte/Astro/MDX sources, HTML with an inline script (any `<script>` without `src` and with a
nonblank body, except JSON data, import maps and speculation rules), files over the size limit
(2 MiB by default, `--max-file-bytes <n>`), parse/read errors, escaped/broken links, an expired
`--deadline-ms <n>` or zero supported source files make coverage incomplete. Of an extensionless
file over the limit only the first 256 bytes are read; without a supported shebang it is excluded.
The deadline is best effort: it is checked between directory entries, between parsed files and
during analysis, but the compiler's binding pass over the parsed files cannot be interrupted, so a
large project can overrun it by that pass. See the report's limitations, including the migration
IDs no rule detects, and its excluded paths.

The shipped `compiler-lock.yaml` is copied to pnpm's expected filename because package packing
omits pnpm-lock.yaml. These prerequisite writes happen inside the copied skill, not the target.

## Migrate and validate

1. Resolve INCOMPLETE inputs or document their uncovered scope explicitly. Trace imports and client
   provenance; do not rename unrelated or shadowed objects merely because they have similar names.
2. Apply A1's 29 grouped replacements within the authorized migration. Preserve receiver binding
   with closures. Review A3 results, T1 tenant/model data, and T2 bulk persistence expectations.
3. Review F1/F2 ownership, E1/E2 errors/logging, and W1–W6 policy, hooks, wire and
   retry semantics. The scanner has no rule for A4, W1, W4, W5 or W6; review those by hand. For
   W4, search for `retryCondition`: the function no longer receives the Axios error, and must return
   `true` or `false`.
   For C1 and P1 the scanner checks only Node versions and the `permitio` version in
   `package.json` and in import specifiers. Check the rest of those two sections by hand:
   TypeScript 5.3 or later, pino 9.8.0 or later where TypeScript code passes its own logger to an
   API class, the dependency versions in the application lock, and `permitio` versions pinned in
   `deno.json` or an import map, which the scanner does not read.
   REVIEW_REQUIRED findings need source inspection and focused behavioral tests, not guessed
   automated replacements. Clarify business intent only when it cannot be inferred.
4. Regenerate the application lock for the actual available release, compile its real CJS/ESM
   consumer code, and test meaningful request/auth/query/body behavior. Use permitted test fixtures;
   do not run a production write or publish a release as part of a migration scan.
5. Rerun the scanner and repository checks. Report applied IDs, tests, remaining review findings,
   incomplete coverage and external/manual checks separately. A clean syntax scan alone is not
   migration readiness. New N1–N3 capabilities are optional additions, not compulsory rewrites.

The scanner recognizes supported source syntax, local aliases/destructuring, `require` functions
made by `node:module`'s `createRequire`, and direct clients or clients typed in TypeScript or JSDoc.
Dynamic/reassigned/escaped values require review. External module indirection, environment
values, policy correctness, OPA transformations, live results and every downstream result consumer
remain manual review. Keep errors actionable and do not hide skipped or unavailable verification.
