import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import semver from 'semver';
import { expect, onTestFinished, test } from 'vitest';
import { parse } from 'yaml';

import {
  classifyLowestFindings,
  exitCodeFor,
  gateExitCode,
  parseInventory,
  parsePnpmAdvisories,
  parsePnpmAudit,
  parseTrivy,
  PNPM_PINS,
  registryPackuments,
  resolveLowestTree,
  summarize,
} from '#scripts/audit-dependencies.mjs';

const roots = { fixture: '1.0.0' };
const inventory = ['child@1.0.0', 'fixture@1.0.0'];
const cleanPnpm = () => ({
  advisories: {},
  metadata: {
    totalDependencies: 3,
    vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 },
  },
});
const cleanTrivy = () => ({
  SchemaVersion: 2,
  Results: [
    {
      Type: 'pnpm',
      Packages: [
        { ID: 'fixture@1.0.0', Name: 'fixture', Version: '1.0.0', DependsOn: ['child@1.0.0'] },
        { ID: 'child@1.0.0', Name: 'child', Version: '1.0.0' },
      ],
      Vulnerabilities: [],
    },
  ],
});
const response = (data, status = 0) => ({ stdout: JSON.stringify(data), status });

function advisory(severity = 'high', fixed = '>=1.0.1') {
  return {
    id: 123,
    module_name: 'child',
    severity,
    patched_versions: fixed,
    github_advisory_id: 'GHSA-fixture',
    url: 'https://example.test/advisory',
    findings: [{ version: '1.0.0', paths: ['.>fixture>child'] }],
  };
}

function trivyAdvisory(severity = 'HIGH', fixed = '1.0.1') {
  return {
    PkgID: 'child@1.0.0',
    PkgName: 'child',
    InstalledVersion: '1.0.0',
    VulnerabilityID: 'CVE-fixture',
    PrimaryURL: 'https://example.test/advisory',
    Severity: severity,
    FixedVersion: fixed,
  };
}

function lane(scans) {
  return { status: 'PASS', scans };
}

test('nonempty clean reports prove both scanners ran', () => {
  const scans = [
    parsePnpmAudit(response(cleanPnpm())),
    parseTrivy(response(cleanTrivy()), roots, inventory),
  ];
  expect(scans.map((scan) => scan.packageCount)).toEqual([3, 2]);
  expect(summarize([lane(scans)])).toBe('PASS');
});

for (const [severity, fix, expected] of [
  ['high', '>=1.0.1', 'FAIL'],
  ['critical', '>=1.0.1', 'FAIL'],
  ['moderate', '>=1.0.1', 'PASS'],
  ['low', '>=1.0.1', 'PASS'],
  ['high', '<0.0.0', 'PASS'],
  // Null is what pnpm 12 prints for an advisory with no patched version.
  ['high', null, 'PASS'],
  ['critical', null, 'PASS'],
  ['low', null, 'PASS'],
]) {
  test(`pnpm ${severity} with fix ${fix} is ${expected} and remains in the report`, () => {
    const data = cleanPnpm();
    data.advisories['123'] = advisory(severity, fix);
    data.metadata.vulnerabilities[severity] = 1;
    const parsed = parsePnpmAudit(response(data, 1));
    expect(parsed.findings).toHaveLength(1);
    expect(parsed.findings[0].paths).toEqual(['.>fixture>child']);
    const trivy = parseTrivy(response(cleanTrivy()), roots, inventory);
    expect(summarize([lane([parsed, trivy])])).toBe(expected);
  });
}

for (const [severity, fix, expected] of [
  ['HIGH', '1.0.1', 'FAIL'],
  ['CRITICAL', '1.0.1', 'FAIL'],
  ['MEDIUM', '1.0.1', 'PASS'],
  ['HIGH', '', 'PASS'],
  ['UNKNOWN', '', 'PASS'],
]) {
  test(`Trivy ${severity} with fix ${JSON.stringify(fix)} is ${expected} and visible`, () => {
    const data = cleanTrivy();
    data.Results[0].Vulnerabilities.push(trivyAdvisory(severity, fix));
    const parsed = parseTrivy(response(data), roots, inventory);
    expect(parsed.findings).toHaveLength(1);
    const pnpm = parsePnpmAudit(response(cleanPnpm()));
    expect(summarize([lane([pnpm, parsed])])).toBe(expected);
  });
}

for (const bad of [
  { stdout: '', status: 0 },
  { stdout: '{invalid', status: 0 },
  { stdout: '{}', status: 0 },
  { stdout: '{"error":"offline"}', status: 1 },
  response(cleanPnpm(), 1),
  response(cleanPnpm(), 2),
  { ...response(cleanPnpm()), error: new Error('spawn failed') },
  response({ ...cleanPnpm(), metadata: { ...cleanPnpm().metadata, totalDependencies: 0 } }),
]) {
  test(`rejects invalid pnpm evidence ${JSON.stringify(bad)}`, () => {
    expect(() => parsePnpmAudit(bad)).toThrow();
  });
}

for (const fixed of [undefined, '', [], 0]) {
  test(`pnpm malformed fix ${JSON.stringify(fixed)} cannot turn HIGH into unfixable`, () => {
    const data = cleanPnpm();
    data.advisories['123'] = { ...advisory(), patched_versions: fixed };
    data.metadata.vulnerabilities.high = 1;
    expect(() => parsePnpmAudit(response(data, 1))).toThrow(/incomplete advisory/u);
  });
}

test('pnpm advisory/count disagreement cannot erase a finding', () => {
  const data = cleanPnpm();
  data.advisories['123'] = advisory();
  expect(() => parsePnpmAudit(response(data))).toThrow(/disagree/u);
});

for (const [name, mutate] of [
  [
    'empty results',
    (data) => {
      data.Results = [];
    },
  ],
  [
    'null results',
    (data) => {
      data.Results = null;
    },
  ],
  [
    'empty inventory',
    (data) => {
      data.Results[0].Packages = [];
    },
  ],
  [
    'missing root',
    (data) => {
      data.Results[0].Packages.shift();
    },
  ],
  [
    'missing edge',
    (data) => {
      data.Results[0].Packages.pop();
    },
  ],
  [
    'duplicate package',
    (data) => {
      data.Results[0].Packages.push(data.Results[0].Packages[0]);
    },
  ],
  [
    'orphan advisory',
    (data) => {
      data.Results[0].Vulnerabilities.push({ ...trivyAdvisory(), PkgID: 'absent' });
    },
  ],
  [
    'invalid severity',
    (data) => {
      data.Results[0].Vulnerabilities.push(trivyAdvisory('NONE'));
    },
  ],
]) {
  test(`Trivy ${name} is invalid`, () => {
    const data = cleanTrivy();
    mutate(data);
    expect(() => parseTrivy(response(data), roots, inventory)).toThrow();
  });
}

for (const edges of [undefined, []]) {
  test(`Trivy omitted runtime edges ${JSON.stringify(edges)} cannot hide a package`, () => {
    const data = cleanTrivy();
    data.Results[0].Packages[0].DependsOn = edges;
    expect(() => parseTrivy(response(data), roots, inventory)).toThrow(/independent pnpm lock/u);
  });
}

for (const fixed of [[], {}, null]) {
  test(`Trivy malformed fix ${JSON.stringify(fixed)} cannot turn HIGH into unfixable`, () => {
    const data = cleanTrivy();
    data.Results[0].Vulnerabilities.push(trivyAdvisory('HIGH', fixed));
    expect(() => parseTrivy(response(data), roots, inventory)).toThrow(/required evidence/u);
  });
}

for (const mismatch of [{ PkgName: 'other' }, { InstalledVersion: '2.0.0' }]) {
  test(`Trivy advisory identity mismatch ${JSON.stringify(mismatch)} is invalid`, () => {
    const data = cleanTrivy();
    data.Results[0].Vulnerabilities.push({ ...trivyAdvisory(), ...mismatch });
    expect(() => parseTrivy(response(data), roots, inventory)).toThrow(/required evidence/u);
  });
}

for (const expected of [[], ['fixture@1.0.0'], [...inventory, 'extra@1.0.0']]) {
  test(`Trivy requires matching independent inventory ${JSON.stringify(expected)}`, () => {
    expect(() => parseTrivy(response(cleanTrivy()), roots, expected)).toThrow(/inventory/u);
  });
}

test('Trivy process failure cannot become clean from valid stdout', () => {
  expect(() => parseTrivy(response(cleanTrivy(), 1), roots, inventory)).toThrow(
    /did not complete/u,
  );
});

test('runtime excludes disconnected tooling; the tooling lane retains its findings', () => {
  const data = cleanTrivy();
  data.Results[0].Packages.push({ ID: 'tool@1.0.0', Name: 'tool', Version: '1.0.0' });
  data.Results[0].Vulnerabilities.push({
    ...trivyAdvisory(),
    PkgID: 'tool@1.0.0',
    PkgName: 'tool',
  });
  expect(parseTrivy(response(data), roots, inventory)).toMatchObject({
    packageCount: 2,
    findings: [],
  });
  expect(parseTrivy(response(data), undefined, [...inventory, 'tool@1.0.0'])).toMatchObject({
    packageCount: 3,
    findings: [expect.anything()],
  });
});

test('missing lanes/scanners and invalid evidence never summarize as clean', () => {
  expect(summarize([])).toBe('INVALID');
  expect(summarize([lane([])])).toBe('INVALID');
  expect(summarize([{ status: 'INVALID', scans: [] }])).toBe('INVALID');
});

const lookup = (data) => async (name) => {
  if (!data[name]) throw new Error(`fixture metadata has no ${name}`);
  return data[name];
};

test('the lowest tree takes the lowest version each transitive range allows', async () => {
  const data = {
    root: {
      versions: {
        '1.0.0': {
          dependencies: { a: '^1.2.0', b: '~2.0.0' },
          optionalDependencies: { optional: '>=3' },
          peerDependencies: { peer: '*' },
        },
      },
    },
    a: {
      versions: {
        '1.1.0': {},
        '1.2.0': { dependencies: { b: '^2.0.1' } },
        '1.3.0': {},
        '2.0.0': {},
      },
    },
    b: {
      versions: {
        '2.0.0': { dependencies: { a: '1.2.0' } },
        '2.0.1': {},
        '2.0.2-beta.1': {},
        '2.1.0': {},
      },
    },
    optional: { versions: { '3.0.0-rc.1': {}, '3.0.0': {}, '4.0.0': {} } },
  };
  const tree = await resolveLowestTree({ root: '1.0.0' }, lookup(data), semver);
  expect(tree.packages).toEqual(['a@1.2.0', 'b@2.0.0', 'b@2.0.1', 'optional@3.0.0', 'root@1.0.0']);
  expect(tree.overrides).toEqual({
    'root@1.0.0>a': '1.2.0',
    'root@1.0.0>b': '2.0.0',
    'root@1.0.0>optional': '3.0.0',
    'a@1.2.0>b': '2.0.1',
    'b@2.0.0>a': '1.2.0',
  });
});

for (const [range, message] of [
  ['npm:other@1.0.0', /not a registry semver range/u],
  ['github:owner/repo', /not a registry semver range/u],
  ['latest', /not a registry semver range/u],
  ['^9.0.0', /No published a satisfies \^9\.0\.0 \(root@1\.0\.0\)/u],
]) {
  test(`the lowest tree rejects ${range} instead of guessing a floor`, async () => {
    const data = {
      root: { versions: { '1.0.0': { dependencies: { a: range } } } },
      a: { versions: { '1.0.0': {} } },
    };
    await expect(resolveLowestTree({ root: '1.0.0' }, lookup(data), semver)).rejects.toThrow(
      message,
    );
  });
}

test('the lowest tree rejects metadata without the pin or with invalid fields', async () => {
  const missing = { root: { versions: { '1.0.0': {} } } };
  await expect(resolveLowestTree({ root: '9.9.9' }, lookup(missing), semver)).rejects.toThrow(
    /omits root@9\.9\.9/u,
  );
  const invalid = { root: { versions: { '1.0.0': { dependencies: 'a' } } } };
  await expect(resolveLowestTree({ root: '1.0.0' }, lookup(invalid), semver)).rejects.toThrow(
    /invalid dependencies/u,
  );
});

async function serve(handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(async () => {
    await new Promise((done) => {
      server.close(done);
    });
  });
  return `http://127.0.0.1:${server.address().port}/`;
}

function serveRegistry(registry, requests = []) {
  return serve((request, reply) => {
    requests.push(request.url);
    const body = registry[decodeURIComponent(request.url.slice(1))];
    reply.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
    reply.end(JSON.stringify(body ?? {}));
  });
}

/** Serves GitHub's two pnpm advisory lists, one advisory a page, as `{ database, repository }`. */
function serveGithub({ database, repository, status = 200 }, requests) {
  return serve((request, reply) => {
    const url = new URL(request.url, `http://${request.headers.host}`);
    requests.push({ url: request.url, authorization: request.headers.authorization });
    const list = {
      '/advisories': database,
      '/repos/pnpm/pnpm/security-advisories': repository,
    }[url.pathname];
    const page = Number(url.searchParams.get('after') ?? 0);
    url.searchParams.set('after', page + 1);
    const link = page + 1 < list.length ? { link: `<${url}>; rel="next"` } : {};
    reply.writeHead(status, { 'content-type': 'application/json', ...link });
    reply.end(JSON.stringify(status === 200 ? list.slice(page, page + 1) : { message: 'no' }));
  });
}

const PINNED_PNPM = '12.1.0';

/** An advisory as pnpm's repository lists it; GitHub's database names the fix differently. */
function pnpmAdvisory({ range = '>= 12.0.0 <12.2.0', fixed = '12.2.0', ...fields } = {}) {
  return {
    ghsa_id: 'GHSA-pnpm',
    severity: 'critical',
    html_url: 'https://example.test/GHSA-pnpm',
    vulnerabilities: [
      {
        package: { ecosystem: 'npm', name: 'pnpm' },
        vulnerable_version_range: range,
        patched_versions: fixed,
      },
    ],
    ...fields,
  };
}

const oldPnpmAdvisory = () =>
  pnpmAdvisory({ ghsa_id: 'GHSA-old', range: '< 10.0.0', fixed: '>=10.0.0' });

test('registry metadata is fetched once per package and failures are explicit', async () => {
  const requests = [];
  const url = await serveRegistry(
    { '@scope/pkg': { versions: { '1.0.0': {} } }, empty: { versions: {} } },
    requests,
  );
  const packument = registryPackuments(url.slice(0, -1));
  await packument('@scope/pkg');
  await packument('@scope/pkg');
  expect(requests).toEqual(['/@scope%2fpkg']);
  await expect(packument('absent')).rejects.toThrow(/absent returned HTTP 404/u);
  await expect(packument('empty')).rejects.toThrow(/empty lists no versions/u);
  expect(() => registryPackuments('file:///registry')).toThrow(/Unsupported registry/u);
});

test.each(['@scope/pkg/extra', 'a/b', '..', '../secrets', '@scope/', '%2e%2e', ''])(
  'registry metadata refuses %j before any request',
  async (name) => {
    const requests = [];
    const packument = registryPackuments(await serveRegistry({}, requests));
    await expect(packument(name)).rejects.toThrow(/not an npm package name/u);
    expect(requests).toEqual([]);
  },
);

function vulnerableChild(fields = {}) {
  return {
    id: 'GHSA-child',
    package: 'child',
    versions: ['1.0.0'],
    severity: 'high',
    fixedVersions: '>=1.0.1',
    fixable: true,
    paths: ['.>root>child'],
    url: 'https://example.test/advisory',
    ...fields,
  };
}

function lowestTree(rootReleases, parent = 'root@1.0.0') {
  return {
    roots: { root: '1.0.0' },
    edges: [{ parent, name: 'child', range: '^1.0.0', version: '1.0.0' }],
    metadata: new Map([
      ['root', { versions: { '1.0.0': { dependencies: { child: '^1.0.0' } }, ...rootReleases } }],
      ['child', { versions: { '1.0.0': {}, '1.0.1': {}, '2.0.0': {} } }],
    ]),
  };
}

const gate = (finding) =>
  summarize([
    lane([
      { packageCount: 1, findings: [finding] },
      { packageCount: 1, findings: [] },
    ]),
  ]);

for (const [name, releases, fields, expected] of [
  ['no newer SDK dependency release', {}, {}, 'risk'],
  [
    'a newer release still allows it',
    { '1.1.0': { dependencies: { child: '^1.0.0' } } },
    {},
    'risk',
  ],
  ['only a new major raises it', { '2.0.0': { dependencies: { child: '^1.0.1' } } }, {}, 'risk'],
  [
    'a compatible release raises it',
    { '1.1.0': { dependencies: { child: '^1.0.1' } } },
    {},
    'raise',
  ],
  ['a compatible release drops it', { '1.1.0': {} }, {}, 'raise'],
  ['metadata also lists a malformed version', { garbage: {}, '1.1.0': {} }, {}, 'raise'],
  [
    'a Trivy fix list covers the raised floor',
    { '1.1.0': { dependencies: { child: '^1.0.1' } } },
    { fixedVersions: '2.0.1, 1.0.1' },
    'raise',
  ],
]) {
  test(`a lowest-tree HIGH is ${expected} when ${name}`, () => {
    const finding = vulnerableChild(fields);
    classifyLowestFindings([finding], lowestTree(releases), semver);
    if (expected === 'risk') {
      expect(finding.consumerRisk).toEqual(['root@1.0.0 allows child@^1.0.0']);
      expect(gate(finding)).toBe('PASS');
    } else {
      expect(finding).toMatchObject({ raiseFloor: 'root@1.1.0' });
      expect(finding.consumerRisk).toBeUndefined();
      expect(gate(finding)).toBe('FAIL');
    }
  });
}

test('a floor set below a direct dependency is consumer risk', () => {
  const finding = vulnerableChild();
  const tree = lowestTree({ '1.1.0': {} }, 'middle@1.0.0');
  classifyLowestFindings([finding], tree, semver);
  expect(finding.consumerRisk).toEqual(['middle@1.0.0 allows child@^1.0.0']);
});

for (const [name, fields] of [
  ['an SDK pin', { package: 'root', versions: ['1.0.0'] }],
  ['a finding no edge explains', { versions: ['0.9.0'] }],
]) {
  test(`${name} in the lowest tree keeps blocking`, () => {
    const finding = vulnerableChild(fields);
    classifyLowestFindings([finding], lowestTree({}), semver);
    expect(finding.consumerRisk).toBeUndefined();
    expect(gate(finding)).toBe('FAIL');
  });
}

test('moderate and unfixable lowest-tree findings stay reported without classification', () => {
  const findings = [
    vulnerableChild({ severity: 'moderate' }),
    vulnerableChild({ fixable: false, fixedVersions: '' }),
  ];
  classifyLowestFindings(findings, lowestTree({}), semver);
  for (const finding of findings) expect(finding.consumerRisk).toBeUndefined();
});

test('pnpm HIGH counts cannot be hidden behind a LOW advisory', () => {
  const data = cleanPnpm();
  data.metadata.vulnerabilities.high = 1;
  data.advisories['123'] = advisory('low');
  expect(() => parsePnpmAudit(response(data, 1))).toThrow(/findings\/counts disagree/u);
});

test('pnpm retains legitimate extra LOW meta-vulnerability counts', () => {
  const data = cleanPnpm();
  data.metadata.vulnerabilities.high = 1;
  data.metadata.vulnerabilities.low = 2;
  data.advisories['123'] = advisory('high');
  const parsed = parsePnpmAudit(response(data, 1));
  expect(parsed.severityCounts.low).toBe(2);
  const trivy = parseTrivy(response(cleanTrivy()), roots, inventory);
  expect(summarize([lane([parsed, trivy])])).toBe('FAIL');
});

const pnpmPins = { 'package.json': PINNED_PNPM, 'tools/package.json': '11.0.0' };
const pnpmFindings = (...advisories) => parsePnpmAdvisories(advisories, pnpmPins, semver);

test('a pnpm advisory names the manifests whose pin it affects', () => {
  expect(pnpmFindings(oldPnpmAdvisory(), pnpmAdvisory())).toEqual([
    {
      id: 'GHSA-pnpm',
      package: 'pnpm',
      versions: [PINNED_PNPM],
      severity: 'critical',
      fixedVersions: '12.2.0',
      fixable: true,
      paths: ['package.json'],
      url: 'https://example.test/GHSA-pnpm',
    },
  ]);
});

test.each([
  ['>= 12.0.0, < 12.2.0', ['package.json']],
  ['<=12.1.0', ['package.json', 'tools/package.json']],
  ['<7.33.4 || >=11.0.0 <11.0.7', ['tools/package.json']],
  ['> 12.1.0', []],
])('a pnpm advisory for %s affects %j', (range, affected) => {
  expect(pnpmFindings(pnpmAdvisory({ range })).flatMap((finding) => finding.paths)).toEqual(
    affected,
  );
});

test('a pnpm advisory covers a pinned prerelease', () => {
  const pins = { 'package.json': '13.0.0-alpha.1' };
  expect(parsePnpmAdvisories([pnpmAdvisory({ range: '>=12.0.0' })], pins, semver)).toHaveLength(1);
});

test('a pnpm advisory gives the fix that GitHub names as the first patched version', () => {
  const reviewed = pnpmAdvisory({ severity: 'medium' });
  delete reviewed.vulnerabilities[0].patched_versions;
  reviewed.vulnerabilities[0].first_patched_version = '12.2.0';
  expect(pnpmFindings(reviewed)).toMatchObject([
    { severity: 'moderate', fixedVersions: '12.2.0', fixable: true },
  ]);
});

test('a pnpm advisory with no severity yet is reported as unknown', () => {
  expect(pnpmFindings(pnpmAdvisory({ severity: null }))).toMatchObject([{ severity: 'unknown' }]);
});

test.each([null, '', 'None', 'TBD', '<0.0.0'])(
  'a pnpm advisory whose fix is %j is not fixable',
  (fixed) => {
    expect(pnpmFindings(pnpmAdvisory({ fixed }))).toMatchObject([
      { fixedVersions: fixed ?? '', fixable: false },
    ]);
  },
);

test.each(['>=12.2.0', '11.9.0, 12.2.0', '12.2.0 and 11.9.0'])(
  'a pnpm advisory whose fix is %j is fixable',
  (fixed) => {
    expect(pnpmFindings(pnpmAdvisory({ fixed }))).toMatchObject([{ fixable: true }]);
  },
);

const vulnerabilityIn = (name) => ({ ...pnpmAdvisory().vulnerabilities[0], package: { name } });

test('a pnpm advisory counts for the pnpm executables, not for pnpm libraries', () => {
  const executables = ['pnpm', ' PNPM ', '@pnpm/exe', '@pnpm/exe.linux-x64'];
  const vulnerabilities = [...executables, '@pnpm/cafs', '@pnpm/exec'].map((name) =>
    vulnerabilityIn(name),
  );
  const findings = pnpmFindings(pnpmAdvisory({ vulnerabilities }));
  expect(findings.map((finding) => finding.package)).toEqual([
    'pnpm',
    'pnpm',
    '@pnpm/exe',
    '@pnpm/exe.linux-x64',
  ]);
});

test.each([
  ['an unreadable range', { range: 'all versions' }, /GHSA-pnpm.*"all versions"/u],
  ['no range', { range: null }, /GHSA-pnpm.*null/u],
  ['a list in place of a range', { range: '12.0.0, 12.1.0' }, /GHSA-pnpm.*"12\.0\.0, 12\.1\.0"/u],
  ['a range that lacks its ||', { range: '<11.5.0, >=12.0.0 <12.2.0' }, /GHSA-pnpm.*"<11\.5\.0/u],
  ['an unknown severity', { severity: 'severe' }, /incomplete pnpm advisory: GHSA-pnpm/u],
  ['no vulnerabilities', { vulnerabilities: null }, /incomplete pnpm advisory: GHSA-pnpm/u],
  ['no package', { vulnerabilities: [{ package: null }] }, /incomplete pnpm advisory: GHSA-pnpm/u],
  [
    'an empty package name',
    { vulnerabilities: [vulnerabilityIn('')] },
    /incomplete pnpm advisory: GHSA-pnpm/u,
  ],
])('a pnpm advisory with %s is rejected', (_, fields, message) => {
  expect(() => pnpmFindings(pnpmAdvisory(fields))).toThrow(message);
});

const SKILL = 'skills/permit-node-3-migration';
const lockTree = (pins) =>
  Object.fromEntries(Object.entries(pins).map(([name, version]) => [name, { version }]));
const sdkTree = (child) => ({
  fixture: { version: '1.0.0', dependencies: { child: { version: child } } },
});

function packuments(fixtureReleases, childVersions) {
  return {
    fixture: {
      versions: Object.fromEntries(
        Object.entries(fixtureReleases).map(([version, range]) => [
          version,
          { dependencies: { child: range } },
        ]),
      ),
    },
    child: { versions: Object.fromEntries(childVersions.map((version) => [version, {}])) },
  };
}

function writeSkill(directory, pins, lock, pnpmVersion) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, 'package.json'),
    JSON.stringify({
      name: 'fixture-skill',
      private: true,
      packageManager: `pnpm@${pnpmVersion}`,
      dependencies: pins,
    }),
  );
  writeFileSync(join(directory, 'pnpm-workspace.yaml'), 'packages: []\n');
  writeFileSync(join(directory, 'compiler-lock.yaml'), JSON.stringify(lockTree(lock)));
}

/**
 * Stub pnpm, Trivy and tar derive every lane from its own lock. A stub lock is the JSON
 * dependency tree `pnpm list` prints; `vulnerable` entries are reported by both scanners
 * wherever that exact version is locked. The minimum consumer honors the forced child version
 * unless IGNORE_OVERRIDES is set. `github` holds the pnpm advisories a stub GitHub API serves.
 */
async function fixture({
  pnpm,
  trivy,
  pnpmStatus = 0,
  trivyStatus = 0,
  lockedChild = '1.0.0',
  newestChild = '1.0.0',
  vulnerable = [],
  skill = { 'skill-tool': '2.0.0' },
  skillLock = skill,
  packedSkill = skill,
  packedSkillLock = packedSkill,
  registry = packuments({ '1.0.0': '^1.0.0' }, ['1.0.0']),
  packedSkillPnpm = PINNED_PNPM,
  scriptsPackageManager = `pnpm@${PINNED_PNPM}+sha512.${'a'.repeat(128)}`,
  github = {},
} = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'permit audit '));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const registryUrl = await serveRegistry(registry);
  const githubRequests = [];
  const githubUrl = await serveGithub(
    { database: [oldPnpmAdvisory()], repository: [oldPnpmAdvisory()], ...github },
    githubRequests,
  );
  const bin = join(cwd, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(cwd, 'package.json'),
    JSON.stringify({
      name: 'fixture-sdk',
      version: '1.0.0',
      packageManager: `pnpm@${PINNED_PNPM}`,
      dependencies: roots,
    }),
  );
  writeFileSync(join(cwd, 'artifact.tgz'), 'packed bytes');
  writeFileSync(join(cwd, 'artifact-manifest.json'), readFileSync(join(cwd, 'package.json')));
  writeFileSync(join(cwd, 'pnpm-lock.yaml'), JSON.stringify(sdkTree(lockedChild)));
  writeSkill(join(cwd, SKILL), skill, skillLock, PINNED_PNPM);
  writeSkill(join(cwd, 'packed', SKILL), packedSkill, packedSkillLock, packedSkillPnpm);
  mkdirSync(join(cwd, '.github/scripts'), { recursive: true });
  writeFileSync(
    join(cwd, '.github/scripts/package.json'),
    JSON.stringify({ private: true, packageManager: scriptsPackageManager }),
  );
  const recordToken = `if(process.env.GH_TOKEN)
  require('node:fs').appendFileSync(${JSON.stringify(join(cwd, 'token-readers'))}, '1\\n');`;
  const writeTool = (name, body) =>
    writeFileSync(join(bin, name), `#!${process.execPath}\n${recordToken}\n${body}`, {
      mode: 0o755,
    });
  const flatten = `const flatten=(deps, found=new Map())=>{
for(const [name,pkg] of Object.entries(deps??{})){
  found.set(name+'@'+pkg.version,{name,version:pkg.version}); flatten(pkg.dependencies,found);
}
return found;};
const vulnerable=${JSON.stringify(vulnerable)};`;
  writeTool(
    'pnpm',
    `const fs=require('node:fs'); const args=process.argv.slice(2); ${flatten}
const lock=()=>JSON.parse(fs.readFileSync('pnpm-lock.yaml','utf8'));
if(args.includes('list') || args.includes('audit'))
  fs.appendFileSync(${JSON.stringify(join(cwd, 'scans'))}, JSON.stringify(args)+'\\n');
if(args.includes('--version')) console.log('${PINNED_PNPM}');
else if(args[0]==='config') console.log(process.env.FIXTURE_REGISTRY);
else if(args.includes('list')) console.log(JSON.stringify([{dependencies:lock()}]));
else if(args.includes('audit')) {
  const fixed=${JSON.stringify(pnpm ?? null)};
  if(fixed) { console.log(JSON.stringify(fixed)); process.exitCode=${pnpmStatus}; }
  else {
    const packages=flatten(lock());
    const counts={info:0,low:0,moderate:0,high:0,critical:0};
    const advisories={};
    for(const [index,v] of vulnerable.entries()) if(packages.has(v.name+'@'+v.version)) {
      counts[v.severity]+=1;
      advisories[index]={id:index,module_name:v.name,severity:v.severity,
        patched_versions:'>='+v.fixed,github_advisory_id:'GHSA-'+v.name,
        url:'https://example.test/'+v.name,findings:[{version:v.version,paths:['.>'+v.name]}]};
    }
    console.log(JSON.stringify({advisories,
      metadata:{totalDependencies:packages.size,vulnerabilities:counts}}));
    process.exitCode=Object.keys(advisories).length ? 1 : 0;
  }
}
else {
fs.appendFileSync(${JSON.stringify(join(cwd, 'calls'))}, JSON.stringify(args)+'\\n');
if(args.includes('--lockfile-only')) {
  const settings=fs.readFileSync('pnpm-workspace.yaml','utf8');
  const forced=/"fixture@1\\.0\\.0>child": "([^"]+)"/.exec(settings);
  const child=forced && !process.env.IGNORE_OVERRIDES ? forced[1] : ${JSON.stringify(newestChild)};
  const sdk={'fixture-sdk':{version:'1.0.0',dependencies:{fixture:{version:'1.0.0',
    dependencies:{child:{version:child}}}}}};
  fs.writeFileSync('pnpm-lock.yaml',JSON.stringify(sdk));
  process.exitCode=Number(process.env.RESOLVE_STATUS ?? 0);
}
else {
  fs.appendFileSync(${JSON.stringify(join(cwd, 'installed'))},JSON.stringify(args)+'\\n');
  process.exitCode=Number(process.env.INSTALL_STATUS ?? 0);
}
}`,
  );
  writeTool(
    'trivy',
    `const fs=require('node:fs'); const path=require('node:path'); ${flatten}
if(process.argv.includes('version')) console.log('{"Version":"0.74.0"}');
else {
let data=${JSON.stringify(trivy ?? null)};
if(!data) {
  const lock=JSON.parse(fs.readFileSync(path.join(process.argv.at(-1),'pnpm-lock.yaml'),'utf8'));
  const packages=new Map();
  const visit=(deps)=>Object.entries(deps??{}).map(([name,pkg])=>{
    const id=name+'@'+pkg.version;
    packages.set(id,{ID:id,Name:name,Version:pkg.version,DependsOn:visit(pkg.dependencies)});
    return id;
  });
  visit(lock);
  const Vulnerabilities=vulnerable.filter((v)=>packages.has(v.name+'@'+v.version)).map((v)=>({
    PkgID:v.name+'@'+v.version,PkgName:v.name,InstalledVersion:v.version,
    VulnerabilityID:'CVE-'+v.name,PrimaryURL:'https://example.test/'+v.name,
    Severity:v.severity==='moderate' ? 'MEDIUM' : v.severity.toUpperCase(),FixedVersion:v.fixed}));
  data={SchemaVersion:2,Results:[{Type:'pnpm',Packages:[...packages.values()],Vulnerabilities}]};
}
console.log(JSON.stringify(data)); process.exitCode=${trivyStatus}; }`,
  );
  writeTool(
    'tar',
    `const member=process.argv.at(-1);
const file=member==='package/package.json' ? ${JSON.stringify(join(cwd, 'artifact-manifest.json'))}
  : require('node:path').join(${JSON.stringify(join(cwd, 'packed'))}, member.slice(8));
process.stdout.write(require('node:fs').readFileSync(file, 'utf8'));`,
  );
  return {
    cwd,
    githubRequests,
    read: (file) => readFileSync(join(cwd, file), 'utf8'),
    lines(file) {
      if (!existsSync(join(cwd, file))) return [];
      return readFileSync(join(cwd, file), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    },
    run(args = [], env = {}) {
      const script = join(process.cwd(), 'scripts/audit-dependencies.mjs');
      const mode = args.includes('--artifact') ? [] : ['--locked-only'];
      return new Promise((done) => {
        execFile(
          process.execPath,
          [script, ...mode, '--out', 'report', ...args],
          {
            cwd,
            encoding: 'utf8',
            env: {
              ...process.env,
              ...env,
              FIXTURE_REGISTRY: registryUrl,
              GITHUB_API_URL: githubUrl.slice(0, -1),
              PATH: bin + delimiter + process.env['PATH'],
            },
          },
          (error, stdout, stderr) => {
            const file = join(cwd, 'report/report.json');
            const report = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
            done({ status: error ? error.code : 0, stdout, stderr, report });
          },
        );
      });
    },
  };
}

const laneNamed = (report, name) => report.lanes.find((entry) => entry.name === name);
const findingsOf = (entry) => entry.scans.flatMap((scan) => scan.findings);

for (const [name, input, expected] of [
  ['clean', {}, 0],
  ['scanner error', { trivyStatus: 17 }, 2],
  ['empty scan', { trivy: { SchemaVersion: 2, Results: [] } }, 2],
  [
    'omitted runtime dependency edges',
    (() => {
      const trivy = cleanTrivy();
      delete trivy.Results[0].Packages[0].DependsOn;
      return { trivy };
    })(),
    2,
  ],
  [
    'fixable vulnerability',
    (() => {
      const pnpm = cleanPnpm();
      pnpm.advisories['123'] = advisory();
      pnpm.metadata.vulnerabilities.high = 1;
      return { pnpm, pnpmStatus: 1 };
    })(),
    1,
  ],
]) {
  test(`CLI ${name} exits ${expected} with persistent evidence`, async () => {
    const project = await fixture(input);
    const result = await project.run();
    expect(result.status, result.stderr + result.stdout).toBe(expected);
    expect(result.report.lanes).toHaveLength(3);
    expect(result.report.status).toBe(['PASS', 'FAIL', 'INVALID'][expected]);
    expect(project.read('report/report.md')).toContain(result.report.status);
  });
}

test('both scanners audit the repository skill lock before installation', async () => {
  const project = await fixture();
  const result = await project.run();
  expect(result.status, result.stderr + result.stdout).toBe(0);
  expect(result.report.lanes.map((entry) => entry.name)).toEqual([
    'locked-runtime',
    'development-tooling',
    'migration-skill',
  ]);
  const skill = laneNamed(result.report, 'migration-skill');
  expect(skill.scans.map((scan) => [scan.scanner, scan.packageCount])).toEqual([
    ['pnpm', 1],
    ['trivy', 1],
  ]);
  expect(JSON.parse(project.read('report/migration-skill-inventory.json'))).toEqual([
    'skill-tool@2.0.0',
  ]);
  expect(project.read('report/migration-skill-pnpm-lock.yaml')).toBe(
    project.read(`${SKILL}/compiler-lock.yaml`),
  );
});

for (const args of [[], ['--artifact', 'artifact.tgz']]) {
  const gateName = args.length > 0 ? 'full' : 'locked';
  test(`a vulnerable skill lock pin fails the ${gateName} gate`, async () => {
    const project = await fixture({
      vulnerable: [{ name: 'skill-tool', version: '2.0.0', severity: 'critical', fixed: '2.0.1' }],
    });
    const result = await project.run(args);
    expect(result.status, result.stderr + result.stdout).toBe(1);
    const skill = laneNamed(result.report, 'migration-skill');
    expect(skill.status).toBe('FAIL');
    expect(findingsOf(skill).map((finding) => finding.package)).toEqual([
      'skill-tool',
      'skill-tool',
    ]);
    const others = result.report.lanes.filter((entry) => entry !== skill);
    for (const entry of others) expect(entry.status).toBe('PASS');
    expect(project.read('report/report.md')).toContain('CRITICAL skill-tool@2.0.0');
  });
}

test('the full gate scans the packed skill rather than the repository copy', async () => {
  const project = await fixture({
    skill: { 'skill-tool': '2.0.1' },
    packedSkill: { 'skill-tool': '2.0.0' },
    vulnerable: [{ name: 'skill-tool', version: '2.0.0', severity: 'high', fixed: '2.0.1' }],
  });
  const locked = await project.run();
  expect(locked.status, locked.stderr + locked.stdout).toBe(0);
  const full = await project.run(['--artifact', 'artifact.tgz']);
  expect(full.status, full.stderr + full.stdout).toBe(1);
  expect(laneNamed(full.report, 'migration-skill').status).toBe('FAIL');
});

test('a skill manifest bump without a refreshed compiler-lock.yaml is INVALID', async () => {
  const project = await fixture({
    skill: { 'skill-tool': '2.0.1' },
    skillLock: { 'skill-tool': '2.0.0' },
  });
  const result = await project.run();
  expect(result.status, result.stderr + result.stdout).toBe(2);
  const skill = laneNamed(result.report, 'migration-skill');
  expect(skill.status).toBe('INVALID');
  expect(skill.errors.join(' ')).toMatch(/omitted runtime root skill-tool@2\.0\.1/u);
});

test('a missing skill lock is INVALID', async () => {
  const project = await fixture();
  rmSync(join(project.cwd, SKILL, 'compiler-lock.yaml'));
  const result = await project.run();
  expect(result.status, result.stderr + result.stdout).toBe(2);
  expect(laneNamed(result.report, 'migration-skill').errors.join(' ')).toMatch(
    /skills\/permit-node-3-migration: .*compiler-lock\.yaml/u,
  );
});

const runPackageManagerLane = async (options, env) => {
  const project = await fixture(options);
  const result = await project.run(['--artifact', 'artifact.tgz'], env);
  return { project, result, packageManager: laneNamed(result.report, 'package-manager') };
};

for (const source of ['database', 'repository']) {
  test(`a pnpm pin with an advisory only in the ${source} list fails the full gate`, async () => {
    const { project, result, packageManager } = await runPackageManagerLane({
      github: { [source]: [oldPnpmAdvisory(), pnpmAdvisory()] },
    });
    expect(result.status, result.stderr + result.stdout).toBe(1);
    expect(packageManager.status).toBe('FAIL');
    expect(packageManager.scans.map((scan) => [scan.scanner, scan.findings.length])).toEqual([
      ['github-advisories', source === 'database' ? 1 : 0],
      ['pnpm-advisories', source === 'repository' ? 1 : 0],
    ]);
    expect(findingsOf(packageManager)[0].paths).toEqual(PNPM_PINS);
    const markdown = project.read('report/report.md');
    expect(markdown).toContain(`CRITICAL pnpm@${PINNED_PNPM}: GHSA-pnpm`);
    expect(markdown).toContain(`; pinned in ${PNPM_PINS.join(', ')}`);
    const scanner = source === 'database' ? 'github-advisories' : 'pnpm-advisories';
    const evidence = JSON.parse(project.read(`report/package-manager-${scanner}.json`));
    expect(evidence).toEqual([oldPnpmAdvisory(), pnpmAdvisory()]);
  });
}

test.each([
  ['the packed skill', { packedSkillPnpm: '12.0.1' }, `${SKILL}/package.json`],
  [
    'the workflow scripts',
    { scriptsPackageManager: 'pnpm@12.0.1' },
    '.github/scripts/package.json',
  ],
])('the full gate checks the pnpm that %s pins', async (_, pins, file) => {
  const { result, packageManager } = await runPackageManagerLane({
    ...pins,
    github: { repository: [pnpmAdvisory({ range: '<12.1.0', fixed: '12.1.0' })] },
  });
  expect(result.status, result.stderr + result.stdout).toBe(1);
  expect(findingsOf(packageManager)).toMatchObject([{ versions: ['12.0.1'], paths: [file] }]);
});

test('a moderate pnpm advisory passes and stays in the report', async () => {
  const { project, result } = await runPackageManagerLane({
    github: { repository: [pnpmAdvisory({ severity: 'medium' })] },
  });
  expect(result.status, result.stderr + result.stdout).toBe(0);
  expect(project.read('report/report.md')).toContain(`MODERATE pnpm@${PINNED_PNPM}: GHSA-pnpm`);
});

test.each([
  ['GitHub refuses the request', { github: { status: 403 } }, /returned HTTP 403/u],
  ['GitHub lists no advisories', { github: { repository: [] } }, /lists no advisories/u],
  [
    'a manifest pins no exact pnpm',
    { scriptsPackageManager: 'pnpm@12' },
    /\.github\/scripts\/package\.json does not pin an exact pnpm version/u,
  ],
])('the package-manager lane is INVALID when %s', async (_, options, message) => {
  const { result, packageManager } = await runPackageManagerLane(options);
  expect(result.status, result.stderr + result.stdout).toBe(2);
  expect(packageManager.status).toBe('INVALID');
  expect(packageManager.errors.join(' ')).toMatch(message);
});

test('the full gate asks GitHub for published pnpm advisories that are not withdrawn', async () => {
  const { project } = await runPackageManagerLane();
  expect(project.githubRequests.map(({ url }) => url)).toEqual([
    '/advisories?ecosystem=npm&affects=pnpm,@pnpm/exe&is_withdrawn=false&per_page=100',
    '/repos/pnpm/pnpm/security-advisories?state=published&per_page=100',
  ]);
});

test('only the advisory requests get GH_TOKEN, and only when it is set', async () => {
  for (const [token, authorization] of [
    ['fixture-token', 'Bearer fixture-token'],
    ['', undefined],
  ]) {
    const { project } = await runPackageManagerLane({}, { GH_TOKEN: token });
    expect(project.githubRequests).toHaveLength(2);
    for (const request of project.githubRequests) {
      expect(request.authorization).toBe(authorization);
    }
    expect(project.lines('token-readers')).toEqual([]);
  }
});

test('the audit covers every tracked manifest that pins pnpm', () => {
  const manifests = execFileSync('git', ['ls-files', '-z', '--', '*package.json'], {
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean);
  const pinned = manifests.filter(
    (file) => JSON.parse(readFileSync(file, 'utf8')).packageManager !== undefined,
  );
  expect(pinned.toSorted()).toEqual(PNPM_PINS.toSorted());
});

test('the lowest tree differs from newest and reports a transitive HIGH as risk', async () => {
  const project = await fixture({
    lockedChild: '1.0.1',
    newestChild: '1.0.1',
    registry: packuments({ '1.0.0': '^1.0.0' }, ['1.0.0', '1.0.1']),
    vulnerable: [{ name: 'child', version: '1.0.0', severity: 'high', fixed: '1.0.1' }],
  });
  const result = await project.run(['--artifact', 'artifact.tgz']);
  expect(result.status, result.stderr + result.stdout).toBe(0);
  const inventoryOf = (name) => JSON.parse(project.read(`report/${name}-inventory.json`));
  expect(inventoryOf('minimum-runtime')).toEqual([
    'child@1.0.0',
    'fixture-sdk@1.0.0',
    'fixture@1.0.0',
  ]);
  expect(inventoryOf('newest-runtime')).toEqual([
    'child@1.0.1',
    'fixture-sdk@1.0.0',
    'fixture@1.0.0',
  ]);
  expect(JSON.parse(project.read('report/minimum-runtime-tree.json')).overrides).toEqual({
    'fixture@1.0.0>child': '1.0.0',
  });
  const minimum = laneNamed(result.report, 'minimum-runtime');
  expect(minimum.status).toBe('PASS');
  expect(findingsOf(minimum)).toHaveLength(2);
  for (const finding of findingsOf(minimum)) {
    expect(finding).toMatchObject({
      package: 'child',
      versions: ['1.0.0'],
      severity: 'high',
      consumerRisk: ['fixture@1.0.0 allows child@^1.0.0'],
    });
  }
  expect(findingsOf(laneNamed(result.report, 'newest-runtime'))).toEqual([]);
  expect(result.report.consumerRisk).toBe(2);
  const summary = project.read('report/report.md');
  expect(summary).toContain('Unresolved consumer risk: 2 findings in the lowest tree.');
  expect(summary).toContain('UNRESOLVED CONSUMER RISK: fixture@1.0.0 allows child@^1.0.0');
});

test('the lowest tree fails where a newer compatible SDK dependency raises the floor', async () => {
  const project = await fixture({
    lockedChild: '1.0.1',
    newestChild: '1.0.1',
    registry: packuments({ '1.0.0': '^1.0.0', '1.1.0': '^1.0.1' }, ['1.0.0', '1.0.1']),
    vulnerable: [{ name: 'child', version: '1.0.0', severity: 'high', fixed: '1.0.1' }],
  });
  const result = await project.run(['--artifact', 'artifact.tgz']);
  expect(result.status, result.stderr + result.stdout).toBe(1);
  const minimum = laneNamed(result.report, 'minimum-runtime');
  expect(minimum.status).toBe('FAIL');
  for (const finding of findingsOf(minimum)) expect(finding.raiseFloor).toBe('fixture@1.1.0');
  expect(result.report.consumerRisk).toBe(0);
  expect(project.read('report/report.md')).toContain('raise the floor with fixture@1.1.0');
  expect(project.lines('installed')).toHaveLength(1);
});

/*
 * The weekly Slack message is built from these reports. Its script has its own toolchain, so its
 * module is loaded by path.
 */
const { buildWeeklyMessage, parseAuditReport } = await import(
  new URL('../.github/scripts/security-slack.ts', import.meta.url).href
);

test('the Slack message reads the findings a report holds', async () => {
  const project = await fixture({
    lockedChild: '1.0.1',
    newestChild: '1.0.1',
    registry: packuments({ '1.0.0': '^1.0.0', '1.1.0': '^1.0.1' }, ['1.0.0', '1.0.1']),
    vulnerable: [{ name: 'child', version: '1.0.0', severity: 'high', fixed: '1.0.1' }],
  });
  const { report } = await project.run(['--artifact', 'artifact.tgz']);

  const read = parseAuditReport(report);
  expect(read.status).toBe('FAIL');
  expect(read.lanes.map((entry) => entry.name)).toEqual(report.lanes.map((entry) => entry.name));
  const minimum = laneNamed(read, 'minimum-runtime');
  expect(minimum.status).toBe('FAIL');
  expect(minimum.findings).toHaveLength(findingsOf(laneNamed(report, 'minimum-runtime')).length);
  for (const finding of minimum.findings) {
    expect(finding).toMatchObject({
      package: 'child',
      versions: ['1.0.0'],
      severity: 'HIGH',
      fixable: true,
      raiseFloor: 'fixture@1.1.0',
    });
  }
});

test('a HIGH advisory with no known fix passes and stays in the report and in Slack', async () => {
  const pnpm = cleanPnpm();
  pnpm.advisories['123'] = advisory('high', null);
  pnpm.metadata.vulnerabilities.high = 1;
  const project = await fixture({ pnpm, pnpmStatus: 1 });
  const result = await project.run();
  expect(result.status, result.stderr + result.stdout).toBe(0);
  expect(project.read('report/report.md')).toContain(
    'HIGH child@1.0.0: GHSA-fixture; fix: not available; https://example.test/advisory',
  );

  const message = buildWeeklyMessage({
    context: {
      repo: 'permitio/permit-node',
      branch: 'main',
      sha: 'a'.repeat(40),
      runUrl: 'https://example.test/run',
      commitUrl: 'https://example.test/commit',
      repoUrl: 'https://example.test/repo',
    },
    audit: {
      result: 'success',
      download: 'success',
      reports: [{ name: 'Node 24.0.0 security-report', report: parseAuditReport(result.report) }],
    },
    gitleaks: { result: 'success', findings: 0 },
    trufflehog: { result: 'success', verified: 0, unchecked: 0, locationsPost: null },
    dependabot: { open: 0, oldestDays: null },
  });
  const text = JSON.stringify(message?.payload);
  expect(message?.level).toBe('alert');
  expect(text).toContain('*HIGH/CRITICAL advisories in 1 package*, with no fix available yet.');
  expect(text).toMatch(/`child` `1\.0\.0` — HIGH worst \(GHSA-fixture\) — no fix available/u);
});

test('the Slack message reads why a lane of a report is INVALID', async () => {
  const project = await fixture();
  rmSync(join(project.cwd, SKILL, 'compiler-lock.yaml'));
  const { report } = await project.run();

  const read = parseAuditReport(report);
  expect(read.status).toBe('INVALID');
  const skill = laneNamed(read, 'migration-skill');
  expect(skill.status).toBe('INVALID');
  expect(skill.errors.join(' ')).toMatch(/compiler-lock\.yaml/u);
});

test('a minimum consumer lock that ignores the forced versions is INVALID', async () => {
  const project = await fixture({
    newestChild: '1.0.1',
    registry: packuments({ '1.0.0': '^1.0.0' }, ['1.0.0', '1.0.1']),
  });
  const result = await project.run(['--artifact', 'artifact.tgz'], { IGNORE_OVERRIDES: '1' });
  expect(result.status, result.stderr + result.stdout).toBe(2);
  const minimum = laneNamed(result.report, 'minimum-runtime');
  expect(minimum.status).toBe('INVALID');
  expect(minimum.errors).toContain(
    'The minimum consumer lock differs from the computed lowest tree.',
  );
  expect(project.lines('installed')).toHaveLength(1);
});

test('missing registry metadata is INVALID before the minimum consumer resolves', async () => {
  const project = await fixture({ registry: {} });
  const result = await project.run(['--artifact', 'artifact.tgz']);
  expect(result.status, result.stderr + result.stdout).toBe(2);
  const minimum = laneNamed(result.report, 'minimum-runtime');
  expect(minimum.errors.join(' ')).toMatch(/Registry metadata for fixture returned HTTP 404/u);
  expect(project.lines('calls').filter((args) => args.includes('--lockfile-only'))).toHaveLength(1);
});

test('full gate audits both independent consumers before frozen script-free install', async () => {
  const project = await fixture();
  const result = await project.run(['--artifact', 'artifact.tgz']);
  expect(result.status, result.stderr + result.stdout).toBe(0);
  expect(result.report.lanes.map((entry) => entry.name)).toEqual([
    'locked-runtime',
    'development-tooling',
    'migration-skill',
    'package-manager',
    'minimum-runtime',
    'newest-runtime',
  ]);
  expect(result.report.artifact.sha256).toMatch(/^[a-f0-9]{64}$/u);
  const installs = project.lines('installed');
  expect(installs).toHaveLength(2);
  for (const args of installs) {
    expect(args).toEqual(['install', '--frozen-lockfile', '--ignore-scripts', '--prod']);
  }
  const all = project.lines('calls');
  expect(all).toHaveLength(4);
  for (const args of all) expect(args).toContain('--ignore-scripts');
});

for (const status of [1, 2]) {
  test(`failed or invalid scans (${status}) never install consumer packages`, async () => {
    const project = await fixture(
      status === 1
        ? { vulnerable: [{ name: 'fixture', version: '1.0.0', severity: 'high', fixed: '1.0.1' }] }
        : { trivyStatus: 17 },
    );
    const result = await project.run(['--artifact', 'artifact.tgz']);
    expect(result.status, result.stdout + result.stderr).toBe(status);
    expect(result.report.lanes).toHaveLength(6);
    expect(existsSync(join(project.cwd, 'installed'))).toBe(false);
  });
}

for (const variable of ['RESOLVE_STATUS', 'INSTALL_STATUS']) {
  test(`${variable} failure is INVALID and retained in the report`, async () => {
    const project = await fixture();
    const result = await project.run(['--artifact', 'artifact.tgz'], { [variable]: '42' });
    expect(result.status, result.stdout + result.stderr).toBe(2);
    expect(result.report.lanes.filter((entry) => entry.status === 'INVALID')).toHaveLength(2);
  });
}

test('missing artifact is INVALID and cannot reach consumer installation', async () => {
  const project = await fixture();
  const result = await project.run(['--artifact', 'missing.tgz']);
  expect(result.status).toBe(2);
  expect(existsSync(join(project.cwd, 'installed'))).toBe(false);
});

test('a tarball with mismatched version or dependencies is INVALID', async () => {
  const project = await fixture();
  const packed = JSON.parse(project.read('artifact-manifest.json'));
  packed.version = '2.0.0';
  writeFileSync(join(project.cwd, 'artifact-manifest.json'), JSON.stringify(packed));
  const result = await project.run(['--artifact', 'artifact.tgz']);
  expect(result.status, result.stdout + result.stderr).toBe(2);
  expect(result.report.lanes.at(-1).errors.join(' ')).toMatch(/does not match/u);
  expect(existsSync(join(project.cwd, 'installed'))).toBe(false);
});

test('widened direct ranges require supported-range lanes, not silent newest', async () => {
  const project = await fixture();
  const manifest = JSON.parse(project.read('package.json'));
  manifest.dependencies.fixture = '^1.0.0';
  writeFileSync(join(project.cwd, 'package.json'), JSON.stringify(manifest));
  const result = await project.run();
  expect(result.status).toBe(2);
  expect(result.report.lanes.at(-1).errors.join(' ')).toMatch(/exact runtime pin/u);
});

for (const [status, expected] of [
  ['PASS', 0],
  ['FAIL', 1],
  ['INVALID', 2],
]) {
  test(`${status} exits ${expected}`, () => {
    expect(exitCodeFor({ status })).toBe(expected);
  });
}

test('an unknown gate status is rejected rather than passed', () => {
  expect(() => exitCodeFor({ status: 'WARN' })).toThrow(/WARN/u);
});

/** Writes a scan directory whose report.json has the given gate status. */
function scanDirectory(status) {
  const dir = mkdtempSync(join(tmpdir(), 'gate-report-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'report.json'), JSON.stringify({ status }));
  return dir;
}

test('the gate takes the worst exit code across every scan directory', () => {
  const dirs = [scanDirectory('PASS'), scanDirectory('FAIL')];
  expect(gateExitCode({ dirs: [scanDirectory('PASS')] })).toBe(0);
  expect(gateExitCode({ dirs })).toBe(1);
  expect(gateExitCode({ dirs: [...dirs, scanDirectory('INVALID')] })).toBe(2);
});

test('the gate fails closed when a scan directory has no report', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-missing-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  expect(() => gateExitCode({ dirs: [dir] })).toThrow(/Cannot read the scan report/u);
});

test('the gate rejects a report that is not JSON', () => {
  const dir = scanDirectory('PASS');
  writeFileSync(join(dir, 'report.json'), '{truncated');
  expect(() => gateExitCode({ dirs: [dir] })).toThrow(/Cannot read the scan report/u);
});

test('the gate with no directories is INVALID', () => {
  expect(() => gateExitCode({ dirs: [] })).toThrow(/at least one/u);
});

test('only the runtime lane leaves out the development dependencies of the workspace', async () => {
  const project = await fixture();
  const { status } = await project.run();
  expect(status).toBe(0);
  // The skill's lane reads its own lockfile, which has no development dependencies.
  const workspaceScans = project.lines('scans').slice(0, 4);
  expect(workspaceScans.map((args) => args.join(' '))).toStrictEqual([
    '--filter fixture-sdk list --lockfile-only --depth Infinity --json --prod',
    '--filter fixture-sdk audit --json --audit-level info --prod',
    '-r list --lockfile-only --depth Infinity --json',
    'audit --json --audit-level info',
  ]);
});

test('the lock inventory names an aliased package as Trivy does', () => {
  const devDependencies = { 'child-1': { from: 'child', version: '1.0.0' } };
  expect(parseInventory(response([{ devDependencies }]))).toStrictEqual(['child@1.0.0']);
});

/** Lists the locked production packages of a part of this repository's workspace. */
function productionPackages(...scope) {
  const args = [...scope, 'list', '--prod', '--lockfile-only', '--depth', 'Infinity', '--json'];
  return parseInventory(spawnSync('pnpm', args, { encoding: 'utf8' }));
}

test('the production dependencies of the workspace are those that permitio ships', () => {
  // `pnpm audit --prod` reads every workspace package, the private tools/compiler included.
  expect(productionPackages('-r')).toStrictEqual(productionPackages('--filter', 'permitio'));
});

test.each(['reference-pages.yaml', 'api-contract-drift.yaml'])(
  '%s audits what permitio ships before it installs',
  (file) => {
    const { jobs } = parse(readFileSync(join('.github/workflows', file), 'utf8'));
    const runs = Object.values(jobs).flatMap((job) => (job.steps ?? []).map((step) => step.run));
    const audit = runs.indexOf('pnpm audit --prod --audit-level=moderate');
    expect(audit).toBeGreaterThan(-1);
    expect(runs.indexOf('pnpm install --frozen-lockfile --ignore-scripts')).toBeGreaterThan(audit);
  },
);
