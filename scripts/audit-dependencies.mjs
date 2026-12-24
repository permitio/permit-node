import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

import { toFindings } from '#scripts/audit-findings.mjs';

export const TRIVY_VERSION = '0.74.0';
const SKILL = 'skills/permit-node-3-migration';
/** The manifests that pin pnpm, which no lockfile scan reports as a dependency. */
export const PNPM_PINS = ['package.json', `${SKILL}/package.json`, '.github/scripts/package.json'];
// pnpm publishes some advisories only in its own repository, so the database alone is not enough.
const PNPM_ADVISORY_LISTS = [
  ['github-advisories', 'advisories?ecosystem=npm&affects=pnpm,@pnpm/exe&is_withdrawn=false'],
  ['pnpm-advisories', 'repos/pnpm/pnpm/security-advisories?state=published'],
];
// pnpm, its standalone executable and that executable's platform packages share one version. Other
// @pnpm packages are libraries with version numbers of their own.
const pnpmPackage = /^(?:pnpm|@pnpm\/exe(?:\.[\w-]+)?)$/u;
const severities = ['info', 'low', 'moderate', 'high', 'critical', 'unknown'];
const serious = (finding) => ['high', 'critical'].includes(finding.severity) && finding.fixable;
const blocked = (finding) => serious(finding) && !finding.consumerRisk;
const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function requireValid(condition, message) {
  if (!condition) throw new Error(message);
}

/** Validates scanner process and JSON evidence before interpreting its findings. */
export function parsePnpmAudit(result) {
  requireValid(!result.error && [0, 1].includes(result.status), 'pnpm audit did not complete.');
  const data = JSON.parse(result.stdout);
  requireValid(!data.error && object(data.advisories), 'pnpm audit returned no advisory report.');
  const count = data.metadata?.totalDependencies;
  requireValid(Number.isSafeInteger(count) && count > 0, 'pnpm audit scanned no packages.');
  const counts = data.metadata?.vulnerabilities;
  requireValid(object(counts), 'pnpm audit omitted severity counts.');
  for (const severity of severities.slice(0, 5)) {
    requireValid(
      Number.isSafeInteger(counts[severity]) && counts[severity] >= 0,
      `pnpm audit has an invalid ${severity} count.`,
    );
  }
  const findings = Object.values(data.advisories).map((advisory) => {
    // With null, pnpm knows no patched version. Any other value without text is malformed.
    const fixedVersions = advisory.patched_versions === null ? '' : advisory.patched_versions;
    requireValid(
      nonempty(advisory.module_name) &&
        nonempty(advisory.url) &&
        (advisory.patched_versions === null || nonempty(fixedVersions)) &&
        severities.includes(advisory.severity) &&
        Array.isArray(advisory.findings) &&
        advisory.findings.length > 0,
      'pnpm audit returned an incomplete advisory.',
    );
    for (const occurrence of advisory.findings) {
      requireValid(
        nonempty(occurrence.version) &&
          Array.isArray(occurrence.paths) &&
          occurrence.paths.length > 0 &&
          occurrence.paths.every(nonempty),
        'pnpm audit returned an advisory without affected versions or paths.',
      );
    }
    return {
      id: advisory.github_advisory_id ?? String(advisory.id),
      package: advisory.module_name,
      versions: [...new Set(advisory.findings.map((finding) => finding.version))],
      severity: advisory.severity,
      fixedVersions,
      fixable: nonempty(fixedVersions) && fixedVersions !== '<0.0.0',
      paths: advisory.findings.flatMap((finding) => finding.paths),
      url: advisory.url,
    };
  });
  for (const severity of severities.slice(0, 5)) {
    const described = findings.filter((finding) => finding.severity === severity).length;
    const hasReported = counts[severity] > 0;
    const hasDescribed = described > 0;
    requireValid(
      counts[severity] >= described &&
        (!['high', 'critical'].includes(severity) || hasReported === hasDescribed),
      `pnpm audit ${severity} findings/counts disagree.`,
    );
  }
  const reported = severities.slice(0, 5).reduce((sum, severity) => sum + counts[severity], 0);
  const hasFindings = findings.length > 0;
  requireValid(reported > 0 === hasFindings, 'pnpm audit findings/counts disagree.');
  requireValid(result.status === (reported > 0 ? 1 : 0), 'pnpm audit exit status/report disagree.');
  return { packageCount: count, findings, severityCounts: counts };
}

/** Projects an explicit scanner graph from runtime roots; missing inventory is invalid. */
export function parseTrivy(result, roots, expectedPackages) {
  requireValid(!result.error && result.status === 0, 'Trivy did not complete.');
  const data = JSON.parse(result.stdout);
  requireValid(data.SchemaVersion === 2 && Array.isArray(data.Results), 'Trivy omitted results.');
  const reports = data.Results.filter((entry) => entry.Type === 'pnpm');
  requireValid(reports.length === 1, 'Trivy must scan exactly one pnpm lockfile.');
  const [report] = reports;
  requireValid(
    Array.isArray(report.Packages) && report.Packages.length > 0,
    'Trivy scanned no packages.',
  );
  const inventory = new Map();
  for (const pkg of report.Packages) {
    requireValid(
      nonempty(pkg.ID) && nonempty(pkg.Name) && nonempty(pkg.Version) && !inventory.has(pkg.ID),
      'Trivy returned incomplete or duplicate inventory.',
    );
    inventory.set(pkg.ID, pkg);
  }
  for (const pkg of inventory.values()) {
    requireValid(
      pkg.DependsOn === undefined || Array.isArray(pkg.DependsOn),
      'Trivy returned invalid dependency edges.',
    );
    for (const dependency of pkg.DependsOn ?? []) {
      requireValid(inventory.has(dependency), `Trivy omitted dependency ${dependency}.`);
    }
  }
  const reachable = new Set();
  const pending = [];
  if (roots) {
    for (const [name, version] of Object.entries(roots)) {
      const matches = [...inventory.values()].filter(
        (pkg) => pkg.Name === name && pkg.Version === version,
      );
      requireValid(matches.length > 0, `Trivy omitted runtime root ${name}@${version}.`);
      pending.push(...matches.map((pkg) => pkg.ID));
    }
    requireValid(pending.length > 0, 'Runtime dependencies are empty.');
  } else pending.push(...inventory.keys());
  while (pending.length > 0) {
    const id = pending.pop();
    if (reachable.has(id)) continue;
    reachable.add(id);
    pending.push(...(inventory.get(id).DependsOn ?? []));
  }
  requireValid(
    Array.isArray(expectedPackages) && expectedPackages.length > 0,
    'Independent lock inventory is empty.',
  );
  const observed = [
    ...new Set(
      [...reachable].map((id) => {
        const pkg = inventory.get(id);
        return `${pkg.Name}@${pkg.Version}`;
      }),
    ),
  ].toSorted();
  requireValid(
    isDeepStrictEqual(observed, [...expectedPackages].toSorted()),
    'Trivy graph differs from the independent pnpm lock inventory.',
  );
  requireValid(
    report.Vulnerabilities === undefined || Array.isArray(report.Vulnerabilities),
    'Trivy returned invalid vulnerabilities.',
  );
  const findings = [];
  for (const advisory of report.Vulnerabilities ?? []) {
    const pkg = inventory.get(advisory.PkgID);
    requireValid(
      pkg &&
        pkg.Name === advisory.PkgName &&
        pkg.Version === advisory.InstalledVersion &&
        (advisory.FixedVersion === undefined || typeof advisory.FixedVersion === 'string') &&
        nonempty(advisory.VulnerabilityID) &&
        nonempty(advisory.PrimaryURL) &&
        nonempty(advisory.InstalledVersion) &&
        ['UNKNOWN', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'].includes(advisory.Severity),
      'Trivy advisory has no inventory entry or required evidence.',
    );
    if (!reachable.has(advisory.PkgID)) continue;
    const severity = advisory.Severity === 'MEDIUM' ? 'moderate' : advisory.Severity.toLowerCase();
    findings.push({
      id: advisory.VulnerabilityID,
      package: advisory.PkgName,
      versions: [advisory.InstalledVersion],
      severity,
      fixedVersions: advisory.FixedVersion ?? '',
      fixable: nonempty(advisory.FixedVersion),
      paths: [advisory.PkgID],
      url: advisory.PrimaryURL,
    });
  }
  return { packageCount: reachable.size, findings };
}

/** Classifies all lanes without allowing an incomplete scanner to report a clean gate. */
export function summarize(lanes) {
  const invalid =
    lanes.length === 0 ||
    lanes.some(
      (lane) =>
        lane.status === 'INVALID' ||
        lane.scans.length !== 2 ||
        lane.scans.some(
          (scan) => !Number.isSafeInteger(scan.packageCount) || scan.packageCount < 1,
        ),
    );
  const fail = lanes.some((lane) => lane.scans.some((scan) => scan.findings.some(blocked)));
  if (invalid) return 'INVALID';
  return fail ? 'FAIL' : 'PASS';
}

function command(binary, args, cwd) {
  // Caller-level scanner filters must not turn missing findings into a clean report, and only the
  // advisory requests need GH_TOKEN.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('TRIVY_') && key !== 'GH_TOKEN'),
  );
  return spawnSync(binary, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 300_000,
    maxBuffer: 32 * 1024 * 1024,
  });
}

function checked(binary, args, cwd) {
  const result = command(binary, args, cwd);
  const detail = result.error?.message ?? result.stderr ?? result.stdout;
  requireValid(
    !result.error && result.status === 0,
    `${binary} ${args[0]} did not complete: ${detail}`,
  );
  return result.stdout;
}

function exactDependencies(manifest) {
  const dependencies = { ...manifest.dependencies, ...manifest.optionalDependencies };
  requireValid(Object.keys(dependencies).length > 0, 'Published runtime dependencies are empty.');
  for (const [name, version] of Object.entries(dependencies)) {
    requireValid(
      typeof version === 'string' && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u.test(version),
      `${name} needs an exact runtime pin; add supported-range lanes before widening it.`,
    );
  }
  requireValid(
    !manifest.peerDependencies || Object.keys(manifest.peerDependencies).length === 0,
    'Peer dependencies need explicit consumer audit lanes.',
  );
  return dependencies;
}

/**
 * Reads registry package identities from pnpm's lockfile-only dependency walk. An `npm:` alias
 * counts as the package it installs, which pnpm gives in `from`, as Trivy does.
 */
export function parseInventory(result) {
  requireValid(!result.error && result.status === 0, 'pnpm lock inventory did not complete.');
  const projects = JSON.parse(result.stdout);
  requireValid(Array.isArray(projects) && projects.length > 0, 'pnpm lock inventory is empty.');
  const packages = new Set();
  function visit(node) {
    for (const field of ['dependencies', 'optionalDependencies', 'devDependencies']) {
      if (node[field] === undefined) continue;
      requireValid(object(node[field]), `Invalid ${field} in pnpm lock inventory.`);
      for (const [name, pkg] of Object.entries(node[field])) {
        requireValid(
          object(pkg) && nonempty(pkg.version),
          'Lock inventory package has no version.',
        );
        if (!/^(?:link:|file:|workspace:)/u.test(pkg.version)) {
          requireValid(
            /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u.test(pkg.version),
            `Unsupported lock inventory version ${name}@${pkg.version}.`,
          );
          packages.add(`${pkg.from ?? name}@${pkg.version}`);
        }
        visit(pkg);
      }
    }
  }
  for (const project of projects) visit(project);
  requireValid(packages.size > 0, 'pnpm lock inventory scanned no registry packages.');
  return [...packages].toSorted();
}

async function fetchJson(url, headers, what) {
  let response;
  try {
    response = await fetch(url, { headers, signal: AbortSignal.timeout(60_000) });
  } catch (error) {
    throw new Error(`${what} failed: ${error.cause?.message ?? error}`, { cause: error });
  }
  requireValid(response.ok, `${what} returned HTTP ${response.status}.`);
  return { data: await response.json(), link: response.headers.get('link') ?? '' };
}

const npmPackageName = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/iu;

/**
 * Fetches registry metadata (packuments) once per package name.
 *
 * @param {string} registry Registry base URL, as `pnpm config get registry` prints it.
 * @returns {(name: string) => Promise<object>} Packument lookup; rejects on HTTP or shape errors,
 *   and on a name that is not an npm package name.
 */
export function registryPackuments(registry) {
  const base = new URL(registry.endsWith('/') ? registry : `${registry}/`);
  requireValid(['https:', 'http:'].includes(base.protocol), `Unsupported registry ${registry}.`);
  const cache = new Map();
  async function load(name) {
    requireValid(
      npmPackageName.test(name),
      `Registry metadata for ${name} cannot be requested: not an npm package name.`,
    );
    const { data } = await fetchJson(
      new URL(name.replaceAll('/', '%2f'), base),
      { accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8' },
      `Registry metadata for ${name}`,
    );
    requireValid(
      object(data) && object(data.versions) && Object.keys(data.versions).length > 0,
      `Registry metadata for ${name} lists no versions.`,
    );
    return data;
  }
  return (name) => {
    if (!cache.has(name)) cache.set(name, load(name));
    return cache.get(name);
  };
}

function declaredDependencies(manifest, id) {
  for (const field of ['dependencies', 'optionalDependencies']) {
    requireValid(
      manifest[field] === undefined || object(manifest[field]),
      `Registry metadata for ${id} has invalid ${field}.`,
    );
  }
  return { ...manifest.dependencies, ...manifest.optionalDependencies };
}

/**
 * Resolves the lowest published version allowed by every transitive range below exact roots.
 * Peer dependencies are excluded because the scratch consumers never auto-install peers.
 *
 * @param {Record<string, string>} roots Exact runtime pins of the packed SDK.
 * @param {(name: string) => Promise<object>} packument Registry metadata lookup.
 * @param {object} semver The `semver` package.
 * @returns {Promise<object>} Sorted package identities, one exact override per parent edge, the
 *   edges that set each floor, and the metadata read. Rejects when a range is not a registry
 *   semver range, no published version satisfies it, or metadata omits a resolved version.
 */
export async function resolveLowestTree(roots, packument, semver) {
  const metadata = new Map();
  const read = async (name) => {
    const data = await packument(name);
    metadata.set(name, data);
    return data;
  };
  const packages = new Set();
  const edges = [];
  const overrides = {};
  let level = Object.entries(roots);
  while (level.length > 0) {
    const fresh = new Map();
    for (const [name, version] of level) {
      if (!packages.has(`${name}@${version}`)) fresh.set(`${name}@${version}`, [name, version]);
    }
    for (const id of fresh.keys()) packages.add(id);
    const expanded = await Promise.all(
      [...fresh].map(async ([id, [name, version]]) => {
        const manifest = (await read(name)).versions[version];
        requireValid(object(manifest), `Registry metadata omits ${id}.`);
        const dependencies = Object.entries(declaredDependencies(manifest, id));
        return Promise.all(
          dependencies.map(async ([dependency, range]) => {
            requireValid(
              typeof range === 'string' && semver.validRange(range) !== null,
              `${id} requires ${dependency}@${range}, which is not a registry semver range.`,
            );
            const published = Object.keys((await read(dependency)).versions);
            const lowest = semver.minSatisfying(published, range);
            requireValid(lowest !== null, `No published ${dependency} satisfies ${range} (${id}).`);
            return { parent: id, name: dependency, range, version: lowest };
          }),
        );
      }),
    );
    level = [];
    for (const edge of expanded.flat()) {
      edges.push(edge);
      overrides[`${edge.parent}>${edge.name}`] = edge.version;
      level.push([edge.name, edge.version]);
    }
  }
  return { roots, packages: [...packages].toSorted(), overrides, edges, metadata };
}

function patchedBy(version, fixedVersions, semver) {
  return fixedVersions
    .split(',')
    .map((piece) => piece.trim())
    .filter(Boolean)
    .some((piece) =>
      semver.valid(piece)
        ? semver.major(version) === semver.major(piece) && semver.gte(version, piece)
        : semver.validRange(piece) !== null && semver.satisfies(version, piece),
    );
}

/**
 * The first newer compatible release of an SDK pin that drops the vulnerable dependency or
 * requires a patched version of it, or undefined when there is none.
 */
function raisedFloor(edge, finding, tree, semver) {
  const at = edge.parent.lastIndexOf('@');
  const [name, version] = [edge.parent.slice(0, at), edge.parent.slice(at + 1)];
  if (tree.roots[name] !== version) return;
  const published = Object.keys(tree.metadata.get(edge.name).versions);
  const releases = tree.metadata.get(name).versions;
  const newer = Object.keys(releases)
    .filter(
      (candidate) =>
        semver.valid(candidate) !== null &&
        semver.gt(candidate, version) &&
        semver.satisfies(candidate, `^${version}`),
    )
    .toSorted(semver.compare);
  for (const candidate of newer) {
    const range = declaredDependencies(releases[candidate], `${name}@${candidate}`)[edge.name];
    if (range === undefined) return `${name}@${candidate}`;
    const lowest =
      semver.validRange(range) === null ? null : semver.minSatisfying(published, range);
    if (lowest !== null && patchedBy(lowest, finding.fixedVersions, semver)) {
      return `${name}@${candidate}`;
    }
  }
}

/**
 * Classifies fixable HIGH/CRITICAL findings of the lowest allowed tree. A finding blocks when the
 * SDK can raise its floor: the vulnerable version is an SDK pin, or a newer compatible release of
 * the direct dependency that allows it requires a patched version (recorded as `raiseFloor`).
 * Otherwise it is unresolved consumer risk (`consumerRisk` names the ranges that allow it).
 * A finding that no computed edge explains keeps blocking.
 */
export function classifyLowestFindings(findings, tree, semver) {
  for (const finding of findings) {
    if (!serious(finding) || finding.versions.includes(tree.roots[finding.package])) continue;
    const edges = tree.edges.filter(
      (edge) => edge.name === finding.package && finding.versions.includes(edge.version),
    );
    if (edges.length === 0) continue;
    const raise = edges.map((edge) => raisedFloor(edge, finding, tree, semver)).find(Boolean);
    if (raise) finding.raiseFloor = raise;
    else {
      finding.consumerRisk = edges.map(
        (edge) => `${edge.parent} allows ${edge.name}@${edge.range}`,
      );
    }
  }
}

function scanLane({ name, cwd, roots, prod, filter, out, scratch, classify }) {
  const lane = { name, status: 'PASS', scans: [], errors: [], expectedPackages: [] };
  const list = command(
    'pnpm',
    [
      ...(filter ? ['--filter', filter] : ['-r']),
      'list',
      '--lockfile-only',
      '--depth',
      'Infinity',
      '--json',
      ...(prod ? ['--prod'] : []),
    ],
    cwd,
  );
  try {
    lane.expectedPackages = parseInventory(list);
  } catch (error) {
    lane.errors.push(error.message);
  }
  writeFileSync(
    join(out, `${name}-inventory.json`),
    JSON.stringify(lane.expectedPackages, null, 2),
  );
  const args = [
    ...(filter ? ['--filter', filter] : []),
    'audit',
    '--json',
    '--audit-level',
    'info',
    ...(prod ? ['--prod'] : []),
  ];
  const trivyDir = join(scratch, name);
  mkdirSync(trivyDir, { recursive: true });
  copyFileSync(join(cwd, 'pnpm-lock.yaml'), join(trivyDir, 'pnpm-lock.yaml'));
  writeFileSync(join(trivyDir, 'empty-ignore'), '');
  writeFileSync(join(trivyDir, 'empty-config.yaml'), '{}\n');
  const scanners = [
    ['pnpm', args, () => cwd, parsePnpmAudit],
    [
      'trivy',
      [
        'fs',
        '--scanners',
        'vuln',
        '--pkg-types',
        'library',
        '--list-all-pkgs',
        '--include-dev-deps',
        '--format',
        'json',
        '--exit-code',
        '0',
        '--ignorefile',
        join(trivyDir, 'empty-ignore'),
        '--config',
        join(trivyDir, 'empty-config.yaml'),
        '--ignore-unfixed=false',
        '--severity',
        'UNKNOWN,LOW,MEDIUM,HIGH,CRITICAL',
        trivyDir,
      ],
      () => trivyDir,
      (result) => parseTrivy(result, roots, lane.expectedPackages),
    ],
  ];
  for (const [scanner, options, directory, parse] of scanners) {
    const result = command(scanner, options, directory());
    writeFileSync(join(out, `${name}-${scanner}.json`), result.stdout ?? '');
    writeFileSync(join(out, `${name}-${scanner}.log`), result.stderr ?? '');
    try {
      const scan = { scanner, ...parse(result) };
      classify?.(scan.findings);
      requireValid(
        scan.packageCount >= lane.expectedPackages.length,
        `${scanner} package count is below the independent inventory count.`,
      );
      lane.scans.push(scan);
      if (scan.findings.some(blocked)) lane.status = 'FAIL';
    } catch (error) {
      lane.errors.push(`${scanner}: ${error.message}`);
    }
  }
  if (lane.errors.length > 0) lane.status = 'INVALID';
  return lane;
}

/** Scans the migration skill's shipped install tree: its manifest pins and compiler-lock.yaml. */
function scanSkill({ read, out, scratch }) {
  const name = 'migration-skill';
  const cwd = join(scratch, `${name}-tree`);
  try {
    mkdirSync(cwd);
    const manifest = JSON.parse(read('package.json'));
    writeFileSync(join(cwd, 'package.json'), JSON.stringify(manifest));
    writeFileSync(join(cwd, 'pnpm-workspace.yaml'), read('pnpm-workspace.yaml'));
    writeFileSync(join(cwd, 'pnpm-lock.yaml'), read('compiler-lock.yaml'));
    copyFileSync(join(cwd, 'pnpm-lock.yaml'), join(out, `${name}-pnpm-lock.yaml`));
    return scanLane({ name, cwd, roots: exactDependencies(manifest), prod: true, out, scratch });
  } catch (error) {
    return { name, status: 'INVALID', scans: [], errors: [`${SKILL}: ${error.message}`] };
  }
}

/** Reads every page of a GitHub advisory list. GH_TOKEN, when set, raises the rate limit. */
async function githubAdvisories(list) {
  const token = process.env['GH_TOKEN'];
  const headers = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
  const what = `GitHub's ${list.split('?')[0]}`;
  const advisories = [];
  let url = `${process.env['GITHUB_API_URL'] ?? 'https://api.github.com'}/${list}&per_page=100`;
  while (url) {
    const { data, link } = await fetchJson(url, headers, what);
    requireValid(Array.isArray(data), `${what} returned no advisory list.`);
    advisories.push(...data);
    url = /<([^>]+)>; rel="next"/u.exec(link)?.[1];
  }
  requireValid(advisories.length > 0, `${what} lists no advisories.`);
  return advisories;
}

/**
 * Finds the pinned pnpm versions that GitHub security advisories affect.
 *
 * @param {object[]} advisories Advisories of GitHub's database or of a repository.
 * @param {Record<string, string>} pins The exact pnpm version each manifest pins, by its path.
 * @param {object} semver The `semver` package.
 * @returns {object[]} One finding per affected package entry; `paths` names the manifests.
 * @throws When an advisory is incomplete, or gives a pnpm version range that cannot be read.
 */
export function parsePnpmAdvisories(advisories, pins, semver) {
  const findings = [];
  for (const advisory of advisories) {
    const severity = advisory.severity === 'medium' ? 'moderate' : (advisory.severity ?? 'unknown');
    requireValid(
      nonempty(advisory.ghsa_id) &&
        nonempty(advisory.html_url) &&
        severities.includes(severity) &&
        Array.isArray(advisory.vulnerabilities) &&
        advisory.vulnerabilities.every((entry) => nonempty(entry.package?.name)),
      `GitHub returned an incomplete pnpm advisory: ${advisory.ghsa_id}.`,
    );
    for (const entry of advisory.vulnerabilities) {
      const name = entry.package.name.trim().toLowerCase();
      if (!pnpmPackage.test(name)) continue;
      const stated = entry.vulnerable_version_range;
      const range = nonempty(stated) ? semver.validRange(stated.replaceAll(',', ' ')) : null;
      // A list such as `12.0.0, 12.1.0` parses as a range that no version can satisfy.
      requireValid(
        range !== null && semver.minVersion(range) !== null,
        `${advisory.ghsa_id} has an unreadable version range: ${JSON.stringify(stated)}.`,
      );
      const affected = Object.entries(pins).filter(([, version]) =>
        semver.satisfies(version, range, { includePrerelease: true }),
      );
      if (affected.length === 0) continue;
      const fixedVersions = entry.patched_versions ?? entry.first_patched_version ?? '';
      findings.push({
        id: advisory.ghsa_id,
        package: name,
        versions: [...new Set(affected.map(([, version]) => version))],
        severity,
        fixedVersions,
        // Maintainers write the fix by hand: `None` and `<0.0.0` both name no version.
        fixable: /[1-9]/u.test(fixedVersions),
        paths: affected.map(([file]) => file),
        url: advisory.html_url,
      });
    }
  }
  return findings;
}

function pinnedPnpm(file, manifest) {
  const version = /^pnpm@(\d+\.\d+\.\d+(?:-[\w.-]+)?)(?:\+sha512\.[0-9a-f]+)?$/u.exec(
    JSON.parse(manifest).packageManager,
  )?.[1];
  requireValid(version !== undefined, `${file} does not pin an exact pnpm version.`);
  return version;
}

/** Checks the pnpm that each manifest pins against GitHub's advisories and pnpm's own. */
async function scanPackageManager({ read, out }) {
  const lane = { name: 'package-manager', status: 'PASS', scans: [], errors: [] };
  try {
    const pins = Object.fromEntries(PNPM_PINS.map((file) => [file, pinnedPnpm(file, read(file))]));
    const { default: semver } = await import('semver');
    for (const [scanner, list] of PNPM_ADVISORY_LISTS) {
      const advisories = await githubAdvisories(list);
      writeFileSync(join(out, `${lane.name}-${scanner}.json`), JSON.stringify(advisories, null, 2));
      const findings = parsePnpmAdvisories(advisories, pins, semver);
      lane.scans.push({ scanner, packageCount: PNPM_PINS.length, findings });
      if (findings.some((finding) => blocked(finding))) lane.status = 'FAIL';
    }
  } catch (error) {
    lane.status = 'INVALID';
    lane.errors.push(error.message);
  }
  return lane;
}

function floorNote(finding) {
  if (finding.consumerRisk) {
    return `; UNRESOLVED CONSUMER RISK: ${finding.consumerRisk.join(', ')}`;
  }
  return finding.raiseFloor ? `; raise the floor with ${finding.raiseFloor}` : '';
}

function markdown(report) {
  const lines = [
    `# Dependency security: ${report.status}`,
    '',
    'FAIL blocks fixable HIGH/CRITICAL findings. INVALID means the scan did not complete.',
    '',
    `Node ${report.node}; pnpm ${report.pnpm}; Trivy ${TRIVY_VERSION}.`,
    '',
    'minimum-runtime forces the lowest published version that every transitive range allows',
    'below the exact pins; newest-runtime resolves current versions. Each fresh consumer resolves',
    'independently, without development dependencies. migration-skill scans compiler-lock.yaml.',
    'package-manager checks each pnpm pin against the advisories of GitHub and of pnpm itself.',
    'In the lowest tree a fixable HIGH/CRITICAL finding fails only where the SDK can raise the',
    'floor; otherwise it is UNRESOLVED CONSUMER RISK that an existing application lock may keep.',
    '',
  ];
  if (report.consumerRisk > 0) {
    lines.push(`Unresolved consumer risk: ${report.consumerRisk} findings in the lowest tree.`, '');
  }
  if (report.artifact) lines.push(`Artifact SHA256: ${report.artifact.sha256}`, '');
  for (const lane of report.lanes) {
    lines.push(`## ${lane.name}: ${lane.status}`, '');
    for (const error of lane.errors) lines.push(`- INVALID: ${error}`);
    for (const scan of lane.scans) {
      lines.push(
        `- ${scan.scanner}: ${scan.packageCount} packages, ${scan.findings.length} findings.`,
      );
      if (scan.severityCounts) {
        const totals = JSON.stringify(scan.severityCounts);
        lines.push(`  - Registry totals (including meta-vulnerabilities): ${totals}`);
      }
      for (const finding of scan.findings) {
        const versions = finding.versions.join(', ');
        const pinned =
          lane.name === 'package-manager' ? `; pinned in ${finding.paths.join(', ')}` : '';
        lines.push(
          `  - ${finding.severity.toUpperCase()} ${finding.package}@${versions}: ` +
            `${finding.id}; fix: ${finding.fixedVersions || 'not available'}; ` +
            `${finding.url}${floorNote(finding)}${pinned}`,
        );
      }
    }
    lines.push('');
  }
  return lines.join('\n');
}

/**
 * Scans a fresh consumer of the packed SDK. `lowest` forces the lowest version that every
 * transitive range allows; otherwise the consumer gets the newest versions.
 */
async function scanConsumer({
  name,
  lowest,
  packed,
  packedRoots,
  packageManager,
  artifact,
  out,
  scratch,
}) {
  const cwd = join(scratch, `${name}-consumer`);
  mkdirSync(cwd);
  writeFileSync(
    join(cwd, 'package.json'),
    JSON.stringify({
      private: true,
      name: `permit-security-${name}`,
      version: '1.0.0',
      packageManager,
      dependencies: { [packed.name]: `file:${artifact}` },
    }),
  );
  let lane;
  try {
    let settings =
      'packages: []\nignoreScripts: true\nminimumReleaseAge: 1440\n' +
      'autoInstallPeers: false\nresolutionMode: highest\n';
    let tree;
    let classify;
    if (lowest) {
      // Loaded here so --locked-only still runs before dependencies are installed.
      const { default: semver } = await import('semver');
      const registry = checked('pnpm', ['config', 'get', 'registry'], cwd).trim();
      tree = await resolveLowestTree(packedRoots, registryPackuments(registry), semver);
      classify = (findings) => classifyLowestFindings(findings, tree, semver);
      writeFileSync(
        join(out, `${name}-tree.json`),
        JSON.stringify({ overrides: tree.overrides, edges: tree.edges }, null, 2),
      );
      const forced = Object.entries(tree.overrides);
      if (forced.length > 0) {
        settings += 'overrides:\n';
        for (const [selector, version] of forced) {
          settings += `  ${JSON.stringify(selector)}: ${JSON.stringify(version)}\n`;
        }
      }
    }
    writeFileSync(join(cwd, 'pnpm-workspace.yaml'), settings);
    // Resolve a lockfile without installing packages or running lifecycle scripts.
    checked(
      'pnpm',
      ['install', '--lockfile-only', '--ignore-scripts', '--prod', '--no-frozen-lockfile'],
      cwd,
    );
    copyFileSync(join(cwd, 'pnpm-lock.yaml'), join(out, `${name}-pnpm-lock.yaml`));
    lane = scanLane({
      name,
      cwd,
      roots: { [packed.name]: packed.version },
      prod: true,
      out,
      scratch,
      classify,
    });
    const sdk = `${packed.name}@${packed.version}`;
    const resolved = lane.expectedPackages.filter((id) => id !== sdk);
    if (tree && !isDeepStrictEqual(resolved, tree.packages)) {
      lane.status = 'INVALID';
      lane.errors.push('The minimum consumer lock differs from the computed lowest tree.');
    }
    if (lane.status === 'PASS') {
      checked('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts', '--prod'], cwd);
    }
    return lane;
  } catch (error) {
    if (!lane) return { name, status: 'INVALID', scans: [], errors: [error.message] };
    lane.status = 'INVALID';
    lane.errors.push(error.message);
    return lane;
  }
}

/**
 * Runs the dependency security lanes, retaining each scanner's raw evidence. `lockedOnly` scans
 * the locked SDK, tooling and repository skill trees with Node built-ins before installation.
 * The full gate scans the packed skill, the pinned pnpm versions and two fresh consumers of
 * `artifact`; its package-manager and lowest-tree lanes need installed dependencies (`semver`), and
 * read GitHub advisories and registry metadata.
 *
 * Writes `report.json` and `report.md` to `out`, and `findings.json`, which the Security workflow
 * posts to Slack.
 */
export async function runSecurityGate({ root = process.cwd(), out, artifact, lockedOnly = false }) {
  out = resolve(out);
  mkdirSync(out, { recursive: true });
  const scratch = mkdtempSync(join(tmpdir(), 'permit-security-'));
  const report = {
    status: 'INVALID',
    node: process.version,
    pnpm: '',
    lanes: [],
    artifact: null,
    consumerRisk: 0,
  };
  try {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    const roots = exactDependencies(manifest);
    report.pnpm = checked('pnpm', ['--version'], root).trim();
    requireValid(
      manifest.packageManager === `pnpm@${report.pnpm}`,
      'pnpm version differs from packageManager.',
    );
    const trivy = JSON.parse(checked('trivy', ['version', '--format', 'json'], root));
    requireValid(
      trivy.Version === TRIVY_VERSION,
      `Install Trivy ${TRIVY_VERSION} before scanning.`,
    );
    for (const [name, prod] of [
      ['locked-runtime', true],
      ['development-tooling', false],
    ]) {
      report.lanes.push(
        scanLane({
          name,
          cwd: root,
          roots: prod ? roots : undefined,
          filter: prod ? manifest.name : undefined,
          prod,
          out,
          scratch,
        }),
      );
    }
    if (lockedOnly) {
      const read = (file) => readFileSync(join(root, SKILL, file), 'utf8');
      report.lanes.push(scanSkill({ read, out, scratch }));
    } else {
      requireValid(nonempty(artifact), 'Pass --artifact with the exact built npm tarball.');
      artifact = resolve(artifact);
      const bytes = readFileSync(artifact);
      report.artifact = {
        name: artifact.split(/[\\/]/u).pop(),
        sha256: createHash('sha256').update(bytes).digest('hex'),
      };
      const packed = JSON.parse(checked('tar', ['-xOf', artifact, 'package/package.json'], root));
      const packedRoots = exactDependencies(packed);
      requireValid(
        packed.name === manifest.name &&
          packed.version === manifest.version &&
          isDeepStrictEqual(packedRoots, roots),
        'Packed artifact does not match the current package version/runtime dependencies.',
      );
      const readPacked = (file) => checked('tar', ['-xOf', artifact, `package/${file}`], root);
      report.lanes.push(
        scanSkill({ read: (file) => readPacked(`${SKILL}/${file}`), out, scratch }),
        await scanPackageManager({
          read: (file) =>
            file.startsWith(SKILL) ? readPacked(file) : readFileSync(join(root, file), 'utf8'),
          out,
        }),
      );
      for (const [name, lowest] of [
        ['minimum-runtime', true],
        ['newest-runtime', false],
      ]) {
        const lane = await scanConsumer({
          name,
          lowest,
          packed,
          packedRoots,
          packageManager: manifest.packageManager,
          artifact,
          out,
          scratch,
        });
        report.lanes.push(lane);
      }
    }
    requireValid(report.lanes.length === (lockedOnly ? 3 : 6), 'Not every required lane ran.');
    report.status = summarize(report.lanes);
    report.consumerRisk = report.lanes
      .flatMap((lane) => lane.scans.flatMap((scan) => scan.findings))
      .filter((finding) => finding.consumerRisk).length;
  } catch (error) {
    report.lanes.push({ name: 'setup', status: 'INVALID', scans: [], errors: [error.message] });
  }
  writeFileSync(join(out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(out, 'findings.json'), `${JSON.stringify(toFindings(report), null, 2)}\n`);
  const summary = markdown(report);
  writeFileSync(join(out, 'report.md'), summary);
  if (process.env['GITHUB_STEP_SUMMARY']) {
    appendFileSync(process.env['GITHUB_STEP_SUMMARY'], summary);
  }
  console.log(summary);
  rmSync(scratch, { recursive: true, force: true });
  return report;
}

/**
 * Maps a gate status to a process exit code.
 *
 * @param options - The gate status: PASS, FAIL (fixable HIGH or CRITICAL findings) or INVALID (the
 *   scan did not complete).
 * @returns 0 for PASS, 1 for FAIL and 2 for INVALID.
 * @throws When the status is not PASS, FAIL or INVALID.
 */
export function exitCodeFor({ status }) {
  if (status === 'PASS') return 0;
  if (status === 'FAIL') return 1;
  if (status === 'INVALID') return 2;
  throw new Error(`Unknown dependency security status: ${status}`);
}

/**
 * Combines the `report.json` files that scan directories wrote into one exit code. A missing or
 * unreadable report means that scan did not complete, so the gate throws instead of passing.
 *
 * @param options - The scan output directories.
 * @returns The highest exit code across all reports.
 * @throws When no directory is given, or a report is missing, is not JSON, or has an unknown
 *   status.
 */
export function gateExitCode({ dirs }) {
  if (dirs.length === 0) throw new Error('Pass at least one scan output directory to --gate.');
  let code = 0;
  for (const dir of dirs) {
    const reportPath = join(dir, 'report.json');
    let report;
    try {
      report = JSON.parse(readFileSync(reportPath, 'utf8'));
    } catch (error) {
      throw new Error(`Cannot read the scan report ${reportPath}: ${error.message}`, {
        cause: error,
      });
    }
    code = Math.max(code, exitCodeFor({ status: report.status }));
  }
  return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        out: { type: 'string', default: 'security-report' },
        artifact: { type: 'string' },
        'locked-only': { type: 'boolean', default: false },
        gate: { type: 'boolean', default: false },
      },
    });
    if (values.gate) {
      process.exitCode = gateExitCode({ dirs: positionals });
    } else {
      if (positionals.length > 0) throw new Error(`Unexpected arguments: ${positionals.join(' ')}`);
      const report = await runSecurityGate({
        out: values.out,
        artifact: values.artifact,
        lockedOnly: values['locked-only'],
      });
      process.exitCode = exitCodeFor({ status: report.status });
    }
  } catch (error) {
    console.error(`Dependency security INVALID: ${error.message}`);
    process.exitCode = 2;
  }
}
