#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';

import { inspectReleaseArchive } from '#scripts/release-artifact.mjs';
import {
  NODE_DEFERRALS,
  readNodeAcceptance,
  trustedCloudIdentity,
} from '#scripts/node-acceptance.mjs';
import { ReleaseInputError } from '#scripts/release-input-error.mjs';

export { inspectReleaseArchive } from '#scripts/release-artifact.mjs';

import {
  bytesSha256,
  expectedReleaseInventory,
  validateReleaseEvidence,
} from '#scripts/release-evidence.mjs';

const INPUT_LIMIT = 16 * 1024 * 1024;

function requireValid(condition, message) {
  if (!condition) throw new ReleaseInputError(message);
}

function checked(command, args, cwd, maximum = 16 * 1024 * 1024) {
  const result = spawnSync(command, args, { cwd, maxBuffer: maximum, timeout: 120_000 });
  requireValid(
    !result.error && result.status === 0 && !result.signal,
    `${command} inspection did not complete successfully.`,
  );
  return result.stdout;
}

function boundedBytes(path, name) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    throw new ReleaseInputError(`Cannot read the ${name}.`);
  }
  requireValid(
    stat.isFile() && stat.size <= INPUT_LIMIT,
    `The ${name} must be a regular file of at most 16 MiB.`,
  );
  return readFileSync(path);
}

function parsedJson(text, name) {
  try {
    return JSON.parse(text);
  } catch {
    throw new ReleaseInputError(`The ${name} is not valid JSON.`);
  }
}

/** Rebuilds and packs clean source with pinned pnpm and disabled package lifecycle hooks. */
export function prepareReleaseReference(root) {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const pnpm = checked('pnpm', ['--version'], root).toString('utf8').trim();
  requireValid(
    manifest.packageManager === `pnpm@${pnpm}`,
    'Use the repository-pinned pnpm version.',
  );
  checked('pnpm', ['run', 'build'], root);
  const directory = mkdtempSync(join(tmpdir(), 'permit-release-reference-'));
  try {
    checked('pnpm', ['pack', '--ignore-scripts', '--pack-destination', directory], root);
    const entries = readdirSync(directory, { withFileTypes: true });
    requireValid(
      entries.length === 1 && entries[0].isFile() && entries[0].name.endsWith('.tgz'),
      'Reference packing did not produce exactly one regular archive.',
    );
    return inspectReleaseArchive(join(directory, entries[0].name));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Requires exact bytes from a freshly rebuilt package, including every file boundary. */
export function verifyCandidateArchive(candidate, reference) {
  requireValid(
    candidate.sha256 === reference.sha256 &&
      candidate.fileCount === reference.fileCount &&
      isDeepStrictEqual(candidate.manifest, reference.manifest),
    'Candidate differs from the freshly built reference package.',
  );
}

/**
 * Builds independent local inputs; baseline identity comes from reviewed official npm metadata.
 * The cloud directory is the received node-cloud-final artifact: for each reviewed Node version,
 * candidate-cloud-NODE holds the completed run.json, native.json and consumer-lock.yaml.
 */
export async function inspectReleaseInputs({
  root,
  artifact,
  baseline,
  candidateLock,
  baselineLock,
  cloud,
  env = process.env,
}) {
  const status = checked(
    'git',
    ['status', '--porcelain', '--untracked-files=normal'],
    root,
  ).toString('utf8');
  requireValid(status.length === 0, 'Release evidence requires a clean committed SDK checkout.');
  const tree = checked('git', ['rev-parse', 'HEAD^{tree}'], root).toString('utf8').trim();
  const requirements = JSON.parse(
    readFileSync(join(root, 'api-coverage/release-matrix.json'), 'utf8'),
  );
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const candidate = inspectReleaseArchive(artifact);
  const released = inspectReleaseArchive(baseline);
  const reference = prepareReleaseReference(root);
  verifyCandidateArchive(candidate, reference);
  requireValid(
    checked('git', ['status', '--porcelain', '--untracked-files=normal'], root).length === 0 &&
      checked('git', ['rev-parse', 'HEAD^{tree}'], root).toString('utf8').trim() === tree,
    'SDK source changed during independent package inspection.',
  );
  requireValid(
    released.manifest.version === requirements.baseline.version &&
      released.sha256 === requirements.baseline.sha256 &&
      released.integrity === requirements.baseline.integrity,
    'Baseline differs from the reviewed official npm release.',
  );
  requireValid(
    candidate.sha256 !== released.sha256,
    'Candidate and baseline artifacts are identical.',
  );
  const { inventory, methodLevels } = await expectedReleaseInventory(root);
  const { acceptance } = readNodeAcceptance(root);
  const commit = checked('git', ['rev-parse', 'HEAD'], root).toString('utf8').trim();
  const ci = trustedCloudIdentity(env, { commit, tree });
  const cells = requirements.nodes.map((node) => {
    const read = (file, name) =>
      boundedBytes(join(cloud, `candidate-cloud-${node}`, file), `Node ${node} cloud ${name}`);
    return {
      node,
      lock: read('consumer-lock.yaml', 'consumer lock'),
      run: read('run.json', 'run report'),
      native: read('native.json', 'native report'),
    };
  });
  const byNode = (value) => Object.fromEntries(cells.map((cell) => [cell.node, value(cell)]));
  return {
    tree,
    inventory,
    methodLevels,
    requirements,
    acceptance,
    ci,
    cloudLocks: byNode((cell) => bytesSha256(cell.lock)),
    cloudRuns: byNode((cell) =>
      parsedJson(cell.run.toString('utf8'), `Node ${cell.node} cloud run report`),
    ),
    cloudNativeReports: byNode((cell) => bytesSha256(cell.native)),
    gateResults: parsedJson(env['GATE_RESULTS'] ?? 'null', 'GATE_RESULTS job summary'),
    artifact: {
      name: 'permitio',
      version: manifest.version,
      sha256: candidate.sha256,
      fileCount: candidate.fileCount,
      lockSha256: bytesSha256(boundedBytes(candidateLock, 'candidate consumer lock')),
    },
    baseline: {
      version: released.manifest.version,
      sha256: released.sha256,
      fileCount: released.fileCount,
      lockSha256: bytesSha256(boundedBytes(baselineLock, 'baseline consumer lock')),
      kind: 'released-npm',
      integrity: released.integrity,
    },
  };
}

/**
 * Validates one allowlisted schema2 bundle against archive, source, locks, received cloud reports
 * and trusted CI inputs. A failed input check reports its fixed ReleaseInputError message.
 */
export async function main(
  args = process.argv.slice(2),
  root = resolve(import.meta.dirname, '..'),
) {
  let output = resolve(root, 'coverage/release-evidence');
  let report;
  try {
    const { values } = parseArgs({
      args,
      strict: true,
      allowPositionals: false,
      options: {
        evidence: { type: 'string' },
        artifact: { type: 'string' },
        baseline: { type: 'string' },
        'candidate-lock': { type: 'string' },
        'baseline-lock': { type: 'string' },
        cloud: { type: 'string' },
        output: { type: 'string' },
      },
    });
    if (values.output) output = resolve(values.output);
    requireValid(
      ['evidence', 'artifact', 'baseline', 'candidate-lock', 'baseline-lock', 'cloud'].every(
        (key) => values[key],
      ),
      'Use --evidence FILE --artifact TGZ --baseline TGZ ' +
        '--candidate-lock FILE --baseline-lock FILE --cloud DIRECTORY.',
    );
    const evidence = parsedJson(
      boundedBytes(values.evidence, 'release evidence').toString('utf8'),
      'release evidence',
    );
    const expected = await inspectReleaseInputs({
      root,
      artifact: values.artifact,
      baseline: values.baseline,
      candidateLock: values['candidate-lock'],
      baselineLock: values['baseline-lock'],
      cloud: values.cloud,
    });
    report = validateReleaseEvidence(evidence, expected);
  } catch (error) {
    // Only ReleaseInputError messages are fixed text; other errors can carry paths or file content.
    const message =
      error instanceof ReleaseInputError
        ? error.message
        : 'Independent input inspection failed unexpectedly; its details may name private paths.';
    console.error(`Release evidence inspection failed: ${message}`);
    report = {
      schema: 2,
      scope: 'permit-node',
      nodeEvidence: 'INVALID',
      nodeReleaseReady: false,
      exitCode: 2,
      releaseReady: false,
      ...NODE_DEFERRALS,
      incomplete: [message],
      failures: [],
    };
  }
  try {
    mkdirSync(output, { recursive: true });
    writeFileSync(join(output, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  } catch {
    console.error('Cannot save release evidence. Check the output directory permissions.');
    return 2;
  }
  console.log(
    `Node release evidence: ${report.nodeEvidence}; release ready: ${report.releaseReady}.`,
  );
  return report.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  process.exitCode = await main();
