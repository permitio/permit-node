import { buildSync } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const entryInput = 'scripts/cloud-workflow-entry.mjs';

const ciEnvironmentSteps = [
  ['PROVISION', 'provision', 'provisionEnvironment'],
  ['FETCH_KEY', 'fetch-key', 'fetchEnvironmentKey'],
  ['CLEANUP', 'cleanup', 'cleanupEnvironments'],
].map(([name, command, entry]) => ({
  block: `CI_ENVIRONMENT_${name}`,
  contents: `import { ${entry}, runCiEnvironment } from '#scripts/ci-environment.mjs';
process.exitCode = await runCiEnvironment(${JSON.stringify(command)}, ${entry}, process.env);`,
}));

// The key-holding steps may bundle only these modules.
const allowedInputs = new Set([
  entryInput,
  'scripts/ci-environment.mjs',
  'scripts/cloud-http.mjs',
  'scripts/github-output.mjs',
]);

/**
 * Bundles reviewed public source into fixed pre-checkout steps with only Node builtins.
 * @param options - Source root and whether to replace the existing workflow blocks.
 * @returns The exact generated workflow; no candidate or dependency code executes with a key.
 * @throws When block boundaries, bundled imports or generated source diverge.
 */
export function generateCloudWorkflow({ root, write = false }) {
  const temp = mkdtempSync(join(tmpdir(), 'permit-cloud-bundle-'));
  try {
    const config = join(temp, 'format.json');
    writeFileSync(config, JSON.stringify({ printWidth: 90, singleQuote: true, semi: true }));
    const path = join(root, '.github/workflows/ci.yaml');
    let workflow = readFileSync(path, 'utf8');
    for (const { block, contents } of ciEnvironmentSteps) {
      workflow = replaceBlock({ root, config, workflow, block, contents });
    }
    if (write) writeFileSync(path, workflow);
    return workflow;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function replaceBlock({ root, config, workflow, block, contents }) {
  const bundle = buildSync({
    stdin: {
      contents,
      resolveDir: join(root, 'scripts'),
      sourcefile: 'cloud-workflow-entry.mjs',
      loader: 'js',
    },
    absWorkingDir: root,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    write: false,
    treeShaking: true,
    metafile: true,
    logLevel: 'silent',
  });
  if (
    bundle.errors.length > 0 ||
    bundle.warnings.length > 0 ||
    Object.keys(bundle.metafile.inputs).some((input) => !allowedInputs.has(input)) ||
    Object.values(bundle.metafile.outputs).some((output) =>
      output.imports.some((imported) => !imported.path.startsWith('node:')),
    )
  ) {
    throw new Error('Trusted bundle includes an unsupported runtime dependency.');
  }
  const formatted = execFileSync(
    process.execPath,
    [
      join(root, 'node_modules/oxfmt/bin/oxfmt'),
      '--config',
      config,
      '--stdin-filepath',
      'cloud-workflow-entry.mjs',
    ],
    { input: bundle.outputFiles[0].text, encoding: 'utf8', timeout: 30_000 },
  );
  const start = `          # BEGIN ${block}`;
  const end = `          # END ${block}`;
  if (workflow.split(start).length !== 2 || workflow.split(end).length !== 2) {
    throw new Error('Trusted workflow block is missing or repeated.');
  }
  const begin = workflow.indexOf(start);
  const endIndex = workflow.indexOf(end, begin);
  if (endIndex < begin) throw new Error('Trusted workflow block is missing or repeated.');
  const finish = endIndex + end.length;
  const text = [
    start,
    '          set -euo pipefail',
    "          node --input-type=module <<'NODE'",
    ...formatted
      .trimEnd()
      .split('\n')
      .map((line) => (line ? `          ${line}` : '')),
    '          NODE',
    end,
  ].join('\n');
  return workflow.slice(0, begin) + text + workflow.slice(finish);
}

/** Updates or checks generated fixed workflow blocks without executing them. */
export function main(args = process.argv.slice(2), root = resolve(import.meta.dirname, '..')) {
  try {
    if (args.length !== 1 || !['--write', '--check'].includes(args[0])) {
      throw new Error('Invalid mode.');
    }
    const result = generateCloudWorkflow({ root, write: args[0] === '--write' });
    if (
      args[0] === '--check' &&
      result !== readFileSync(join(root, '.github/workflows/ci.yaml'), 'utf8')
    ) {
      throw new Error('Trusted workflow bundles differ from reviewed public CI environment code.');
    }
    console.log('Trusted workflow bundles match reviewed public CI environment code.');
    return 0;
  } catch {
    console.error('Trusted cloud workflow generation failed.');
    return 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main();
}
