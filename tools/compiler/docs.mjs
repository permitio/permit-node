import { Application } from 'typedoc';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const usage = 'Usage: node tools/compiler/docs.mjs [--watch] [--out DIR]';
function options(args) {
  try {
    return parseArgs({
      args,
      options: {
        watch: { type: 'boolean', default: false },
        out: { type: 'string', default: 'docs' },
      },
    }).values;
  } catch (error) {
    throw new Error(`${error.message}\n${usage}`, { cause: error });
  }
}
const { watch, out: output } = options(process.argv.slice(2).filter((arg) => arg !== '--'));
if (!output) throw new Error(`--out requires an output directory.\n${usage}`);
const app = await Application.bootstrapWithPlugins({ options: 'typedoc.json', watch });
async function generate(project) {
  app.validate(project);
  await app.generateDocs(project, output);
  const { auditPublicExports, checkReferenceLinks } = await import(
    pathToFileURL(resolve('scripts/public-reference.mjs')).href
  );
  const contracts = auditPublicExports(process.cwd());
  const result = checkReferenceLinks(output, contracts.groups);
  console.log('Public reference check PASS: ' + JSON.stringify(result));
}
if (watch) {
  await app.convertAndWatch(generate);
} else {
  const project = await app.convert();
  if (!project) throw new Error('Documentation conversion failed; fix the reported diagnostics.');
  await generate(project);
  if (app.logger.hasErrors() || app.logger.hasWarnings()) process.exitCode = 1;
}
