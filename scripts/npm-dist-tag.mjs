import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { appendGithubOutput } from '#scripts/github-output.mjs';

// The publish job installs no dependencies, so this script uses only Node builtins.
//
// npm dist-tag policy:
// - A stable version is tagged `latest` only when it is greater than the registry's current
//   `latest`. Any other stable version is a maintenance release of an older line and is tagged
//   `latest-<major>`, e.g. `latest-2` for a 2.x fix published after 3.0.0, so `npm install
//   permitio` keeps resolving to the newest line.
// - A prerelease is tagged with its first prerelease identifier: 3.1.0-beta.2 -> `beta`,
//   3.1.0-alpha.1 -> `alpha`, 3.1.0-rc.1 -> `rc`. Other identifiers are refused, so a typo
//   cannot create a new public dist-tag.
// - A tag other than `latest` is refused when the tag itself, or any dist-tag in the same major
//   line, already points at a newer release. `rc`, `alpha` and `beta` are shared across lines, so
//   a prerelease of an older line cannot move them backwards either. A maintainer must then
//   choose the tag in the policy code.
const PRERELEASE_TAGS = new Set(['alpha', 'beta', 'rc']);
const NUMBER = String.raw`0|[1-9]\d*`;
const IDENTIFIER = String.raw`(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)`;
const SEMVER = new RegExp(
  String.raw`^(${NUMBER})\.(${NUMBER})\.(${NUMBER})` +
    String.raw`(?:-(${IDENTIFIER}(?:\.${IDENTIFIER})*))?` +
    String.raw`(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$`,
  'u',
);

/** Parses a normalized semantic version, or returns undefined. */
export function parseVersion(version) {
  const match = typeof version === 'string' ? SEMVER.exec(version) : null;
  if (!match) return undefined;
  const core = match.slice(1, 4).map(BigInt);
  return { core, prerelease: match[4] === undefined ? [] : match[4].split('.') };
}

function compareIdentifiers(left, right) {
  const leftNumeric = /^\d+$/u.test(left),
    rightNumeric = /^\d+$/u.test(right);
  if (leftNumeric && rightNumeric) {
    const a = BigInt(left),
      b = BigInt(right);
    return a === b ? 0 : a < b ? -1 : 1;
  }
  if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
  return left === right ? 0 : left < right ? -1 : 1;
}

/** Compares two versions by SemVer 2.0.0 precedence; build metadata is ignored. */
export function compareVersions(left, right) {
  const a = parseVersion(left),
    b = parseVersion(right);
  if (!a || !b) throw new Error('Cannot compare invalid semantic versions.');
  for (let index = 0; index < 3; index++)
    if (a.core[index] !== b.core[index]) return a.core[index] < b.core[index] ? -1 : 1;
  // A version without a prerelease ranks above the same core with one.
  if (!a.prerelease.length || !b.prerelease.length)
    return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length ? -1 : 1;
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index++) {
    if (a.prerelease[index] === undefined) return -1;
    if (b.prerelease[index] === undefined) return 1;
    const order = compareIdentifiers(a.prerelease[index], b.prerelease[index]);
    if (order) return order;
  }
  return 0;
}

function parseReleaseVersion(version) {
  const parsed = parseVersion(version);
  if (!parsed || version.includes('+'))
    throw new Error('The release version must be a normalized semantic version.');
  return parsed;
}

/**
 * Checks that a prerelease version uses an allowed identifier. It reads no registry state, so
 * it can run before the candidate is built. Stable versions always pass.
 * @param version - A normalized semantic version without build metadata.
 * @throws When the version is malformed or its first prerelease identifier is not alpha, beta or
 * rc.
 */
export function assertPrereleaseIdentifier(version) {
  const parsed = parseReleaseVersion(version);
  if (!parsed.prerelease.length) return;
  const [identifier] = parsed.prerelease;
  if (!PRERELEASE_TAGS.has(identifier))
    throw new Error(
      `Prerelease identifier must be one of ${[...PRERELEASE_TAGS].join(', ')}; ` +
        `got ${JSON.stringify(identifier)}.`,
    );
}

/** Returns the newest version in `distTags` whose major matches, or undefined when none does. */
function newestInMajor(distTags, major) {
  let newest;
  for (const value of Object.values(distTags)) {
    const parsed = parseVersion(value);
    if (!parsed || parsed.core[0] !== major) continue;
    if (newest === undefined || compareVersions(value, newest) > 0) newest = value;
  }
  return newest;
}

/**
 * Chooses the npm dist-tag for a release under the policy above.
 * @param options - The version being published and the registry's current dist-tags. The `latest`
 * entry is required.
 * @returns The dist-tag to pass to `npm publish --tag`.
 * @throws When the version is not a normalized semantic version, the prerelease identifier is
 * not one of alpha, beta or rc, `latest` is missing or not a semantic version, or the chosen tag
 * (or the newest release in the same major line) already points at a newer release.
 */
export function chooseDistTag({ version, distTags }) {
  const parsed = parseReleaseVersion(version);
  assertPrereleaseIdentifier(version);
  if (!parseVersion(distTags.latest))
    throw new Error('The registry latest dist-tag is missing or not a semantic version.');
  const major = parsed.core[0];
  let tag;
  if (parsed.prerelease.length) tag = parsed.prerelease[0];
  else if (compareVersions(version, distTags.latest) > 0) return 'latest';
  else tag = `latest-${major}`;
  const newest = newestInMajor(distTags, major);
  const current = distTags[tag];
  const blocking = [newest, current].find(
    (value) => parseVersion(value) !== undefined && compareVersions(value, version) > 0,
  );
  if (blocking !== undefined)
    throw new Error(
      `Refusing to tag ${version} as ${tag}: ${blocking} is already tagged and is newer. ` +
        'Publishing it needs a reviewed change to the dist-tag policy in ' +
        'scripts/npm-dist-tag.mjs (see CONTRIBUTING, npm dist-tags) and a new release; ' +
        'a maintainer must make that choice.',
    );
  return tag;
}

/**
 * Reads the package's dist-tags with a read-only `npm view`.
 * @param options - Package name and an injectable process runner for tests.
 * @returns The registry's dist-tags, mapping each tag name to a version string. `latest` is
 * present.
 * @throws When npm cannot read the package (including a missing package), the output is malformed,
 * or `latest` is absent. A missing registry state never defaults to publishing as `latest`.
 */
export function registryDistTags({ name, run = spawnSync }) {
  const result = run('npm', ['view', name, 'dist-tags', '--json'], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (result.error) throw new Error('Could not run npm view.', { cause: result.error });
  if (result.status !== 0)
    throw new Error(
      `npm view ${name} failed with status ${result.status}; the registry dist-tags are unknown.`,
    );
  let tags;
  try {
    tags = JSON.parse(result.stdout);
  } catch {
    tags = undefined;
  }
  if (!tags || typeof tags !== 'object' || Array.isArray(tags))
    throw new Error('npm view returned malformed dist-tags.');
  for (const value of Object.values(tags))
    if (typeof value !== 'string') throw new Error('npm view returned a malformed dist-tag.');
  if (tags.latest === undefined)
    throw new Error('npm view returned no latest dist-tag; refusing to choose a dist-tag.');
  return tags;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const version = process.env['RELEASE_VERSION'];
    const prerelease = process.env['IS_PRERELEASE'];
    const parsed = parseVersion(version);
    if (!parsed || !['true', 'false'].includes(prerelease))
      throw new Error('RELEASE_VERSION and IS_PRERELEASE must be set.');
    if (parsed.prerelease.length > 0 !== (prerelease === 'true'))
      throw new Error('The release prerelease setting does not match the version.');
    const distTags = registryDistTags({ name: 'permitio' });
    const tag = chooseDistTag({ version, distTags });
    const output = process.env['GITHUB_OUTPUT'];
    if (output) appendGithubOutput({ file: output, name: 'tag', value: tag });
    console.log(`npm dist-tag for ${version}: ${tag} (registry latest: ${distTags.latest}).`);
  } catch (error) {
    console.error(`Cannot choose the npm dist-tag: ${error.message}`);
    process.exitCode = 1;
  }
}
