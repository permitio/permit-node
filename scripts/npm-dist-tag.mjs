import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { appendGithubOutput } from '#scripts/github-output.mjs';

// The publish job installs no dependencies, so this script uses only Node builtins.
//
// npm dist-tag policy:
// - A stable version is tagged `latest`. It is refused unless it is greater than the registry's
//   current `latest`, so `npm install permitio` never goes back to an older release.
// - A prerelease is tagged with its first prerelease identifier: 3.1.0-beta.2 -> `beta`,
//   3.1.0-alpha.1 -> `alpha`, 3.1.0-rc.1 -> `rc`. Other identifiers are refused, so a typo
//   cannot create a new public dist-tag.
// - A prerelease is refused when its tag, or any dist-tag in the same major line, already points
//   at a newer release. `rc`, `alpha` and `beta` are shared across lines, so a prerelease of an
//   older line cannot move them backwards either. A maintainer must then choose the tag in the
//   policy code.
// A version that npm already has keeps its dist-tag: it cannot be published again.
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
  if (!match) return;
  const core = match.slice(1, 4).map(BigInt);
  return { core, prerelease: match[4] === undefined ? [] : match[4].split('.') };
}

function compareValues(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function compareIdentifiers(left, right) {
  const leftNumeric = /^\d+$/u.test(left);
  const rightNumeric = /^\d+$/u.test(right);
  if (leftNumeric && rightNumeric) return compareValues(BigInt(left), BigInt(right));
  if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
  return compareValues(left, right);
}

/** Compares two versions by SemVer 2.0.0 precedence; build metadata is ignored. */
export function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) throw new Error('Cannot compare invalid semantic versions.');
  for (let index = 0; index < 3; index++) {
    if (a.core[index] !== b.core[index]) return a.core[index] < b.core[index] ? -1 : 1;
  }
  // A version without a prerelease ranks above the same core with one.
  const aHasPrerelease = a.prerelease.length > 0;
  const bHasPrerelease = b.prerelease.length > 0;
  if (aHasPrerelease !== bHasPrerelease) return aHasPrerelease ? -1 : 1;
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
  if (!parsed || version.includes('+')) {
    throw new Error('The release version must be a normalized semantic version.');
  }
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
  if (parsed.prerelease.length === 0) return;
  const [identifier] = parsed.prerelease;
  if (!PRERELEASE_TAGS.has(identifier)) {
    throw new Error(
      `Prerelease identifier must be one of ${[...PRERELEASE_TAGS].join(', ')}; ` +
        `got ${JSON.stringify(identifier)}.`,
    );
  }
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
 * not one of alpha, beta or rc, `latest` is missing or not a semantic version, a stable version is
 * not newer than `latest`, or a prerelease's tag (or the newest release in the same major line)
 * already points at a newer release.
 */
export function chooseDistTag({ version, distTags }) {
  const parsed = parseReleaseVersion(version);
  assertPrereleaseIdentifier(version);
  if (!parseVersion(distTags.latest)) {
    throw new Error('The registry latest dist-tag is missing or not a semantic version.');
  }
  if (parsed.prerelease.length === 0) {
    if (compareVersions(version, distTags.latest) > 0) return 'latest';
    throw new Error(
      `Refusing to publish ${version}: a stable release must be newer than the registry's ` +
        `latest, which is ${distTags.latest}. Release a newer version.`,
    );
  }
  const [tag] = parsed.prerelease;
  const newest = newestInMajor(distTags, parsed.core[0]);
  const current = distTags[tag];
  const blocking = [newest, current].find(
    (value) => parseVersion(value) !== undefined && compareVersions(value, version) > 0,
  );
  if (blocking !== undefined) {
    throw new Error(
      `Refusing to tag ${version} as ${tag}: ${blocking} is already tagged and is newer. ` +
        'Publishing it needs a reviewed change to the dist-tag policy in ' +
        'scripts/npm-dist-tag.mjs (see CONTRIBUTING, npm dist-tags) and a new release; ' +
        'a maintainer must make that choice.',
    );
  }
  return tag;
}

/**
 * Finds the dist-tag of a version that npm already has.
 * @param options - The published version and the registry's current dist-tags.
 * @returns `latest`, `alpha`, `beta` or `rc`, or `none` when a newer release has taken its tag.
 */
export function publishedDistTag({ version, distTags }) {
  return ['latest', ...PRERELEASE_TAGS].find((tag) => distTags[tag] === version) ?? 'none';
}

/**
 * Reads the package's versions and dist-tags from the registry. `write=true` is how npm itself
 * reads a package before it changes one (`npm deprecate`, `npm unpublish`). It only reads, and it
 * skips the registry's cache, which can miss a version for 300 seconds after its publication.
 * @param options - Package name, registry URL and an injectable `fetch` for tests.
 * @returns The published versions, and the dist-tags mapping each tag name to a version string.
 * Both come from one answer, and `latest` is present.
 * @throws When the registry cannot be reached, does not answer 200 (a missing package included), or
 * its answer lacks the versions or `latest`. An unknown state never reads as "not published".
 */
export async function readRegistryPackage({ name, registry, request = fetch }) {
  const url = new URL(`${name}?write=true`, registry);
  let response;
  try {
    response = await request(url, { signal: AbortSignal.timeout(60_000) });
  } catch (error) {
    throw new Error(`Could not reach the npm registry: ${error.message}.`, { cause: error });
  }
  if (response.status !== 200) {
    throw new Error(
      `The npm registry answered ${response.status} for ${name}; its versions are unknown.`,
    );
  }
  let document;
  try {
    document = await response.json();
  } catch (error) {
    throw new Error('The npm registry answer is incomplete or not JSON.', { cause: error });
  }
  const versions = Object.keys(document?.versions ?? {});
  const distTags = document?.['dist-tags'] ?? {};
  if (versions.length === 0) throw new Error('The npm registry answer lists no versions.');
  if (distTags.latest === undefined) {
    throw new Error('The npm registry answer has no latest dist-tag.');
  }
  for (const value of Object.values(distTags)) {
    if (typeof value !== 'string') {
      throw new TypeError('The npm registry answer has a malformed dist-tag.');
    }
  }
  return { versions, distTags };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const version = process.env['RELEASE_VERSION'];
    const prerelease = process.env['IS_PRERELEASE'];
    const parsed = parseVersion(version);
    if (!parsed || !['true', 'false'].includes(prerelease)) {
      throw new Error('RELEASE_VERSION and IS_PRERELEASE must be set.');
    }
    if (parsed.prerelease.length > 0 !== (prerelease === 'true')) {
      throw new Error('The release prerelease setting does not match the version.');
    }
    const { versions, distTags } = await readRegistryPackage({
      name: 'permitio',
      // npm reads its registry from the same variable.
      registry: process.env['NPM_CONFIG_REGISTRY'] ?? 'https://registry.npmjs.org/',
    });
    const published = versions.includes(version);
    const tag = published
      ? publishedDistTag({ version, distTags })
      : chooseDistTag({ version, distTags });
    const output = process.env['GITHUB_OUTPUT'];
    if (output) {
      appendGithubOutput({ file: output, name: 'published', value: String(published) });
      appendGithubOutput({ file: output, name: 'tag', value: tag });
    }
    console.log(
      published
        ? `npm already has permitio ${version} (dist-tag: ${tag}). It is not published ` +
            'again; the next steps check what npm serves.'
        : `npm dist-tag for ${version}: ${tag} (registry latest: ${distTags.latest}).`,
    );
  } catch (error) {
    console.error(`Cannot choose the npm dist-tag: ${error.message}`);
    process.exitCode = 1;
  }
}
