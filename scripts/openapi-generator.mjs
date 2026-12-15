import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

// These generator diagnostics have specific contract tests; all other warnings fail generation.
const KNOWN_WARNINGS = [
  'OpenAPI 3.1 support is still in beta. To report an issue related to 3.1 spec, please kindly ' +
    'open an issue in the Github repo: https://github.com/openAPITools/openapi-generator.',
  // The checked callback tuple repair below preserves its type.
  'Failed to get the schema name: null',
  // The generator safely renames the inline Object model; its shape is checked with all models.
  'Object (model name matches existing language type) cannot be used as a model name. ' +
    'Renamed to ModelObject',
];

/** Loads the single generator configuration shared by regeneration and both CI guards. */
export function generatorOptions(root) {
  const path = join(root, 'openapi/generator.json');
  const config = JSON.parse(readFileSync(path, 'utf8'));
  if (config.generatorName !== 'typescript-axios') {
    throw new Error('Expected typescript-axios generator.');
  }
  const allowed = ['generatorName', 'additionalProperties', 'globalProperties', 'typeMappings'];
  if (Object.keys(config).some((key) => !allowed.includes(key))) {
    throw new Error('Unsupported generator configuration option.');
  }
  if (config.typeMappings?.set !== 'Array' || Object.keys(config.typeMappings).length !== 1) {
    throw new Error('Generator typeMappings must preserve unique JSON arrays with set: Array.');
  }
  for (const key of ['apiPackage', 'modelPackage']) {
    if (!/^[A-Za-z][A-Za-z0-9-]*$/u.test(config.additionalProperties?.[key] ?? '')) {
      throw new Error(`Generator ${key} must be a single directory name.`);
    }
  }
  return config;
}

/** Checks completion metadata and every generated TypeScript file before consuming output. */
export function assertGeneratedComplete(output, pin) {
  const metadata = join(output, '.openapi-generator');
  for (const file of ['VERSION', 'FILES']) {
    if (!existsSync(join(metadata, file))) {
      throw new Error(`Missing completion metadata ${file}; rerun generation.`);
    }
  }
  const version = readFileSync(join(metadata, 'VERSION'), 'utf8').trim();
  if (version !== pin) {
    throw new Error(`Generator ran ${version}, but openapitools.json pins ${pin}.`);
  }
  const manifest = readFileSync(join(metadata, 'FILES'), 'utf8')
    .split(/\r?\n/u)
    .filter((file) => file.endsWith('.ts'));
  if (manifest.length === 0) {
    throw new Error('Completion manifest FILES lists no TypeScript files.');
  }
  for (const file of manifest) {
    if (file.startsWith('/') || file.split('/').includes('..') || !existsSync(join(output, file))) {
      throw new Error(`Incomplete generation: manifest file ${file} is missing or invalid.`);
    }
  }
  const actual = readdirSync(output, { recursive: true }).filter((file) => file.endsWith('.ts'));
  if (actual.length !== new Set(manifest).size) {
    throw new Error('Generated files differ from the completion manifest FILES.');
  }
  return manifest;
}

/** Restores the one tuple that the pinned generator currently widens to Array<any>. */
export function repairCallbackTuple(output, modelDirectory) {
  const file = join(output, modelDirectory, 'callbacks-inner.ts');
  const text = readFileSync(file, 'utf8');
  const expected = /^export type CallbacksInner = Array<any> \| string;$/mu;
  if (!expected.test(text)) {
    throw new Error(
      'Callback tuple generator behavior changed; review the narrow tuple correction.',
    );
  }
  writeFileSync(
    file,
    text.replace(
      expected,
      "import type { OPALHttpFetcherConfig } from './opalhttp-fetcher-config';\n" +
        'export type CallbacksInner = string | [string, OPALHttpFetcherConfig];',
    ),
  );
}

/** Preserves explicit SDK API/PDP routing when the injected Axios instance has a baseURL. */
export function repairRequestRouting(output) {
  const file = join(output, 'common.ts');
  const text = readFileSync(file, 'utf8');
  const original =
    "(axios.defaults.baseURL ? '' : configuration?.basePath ?? basePath) + axiosArgs.url";
  if (text.split(original).length !== 2) {
    throw new Error(
      'Generated request routing changed; review the explicit SDK base-path correction.',
    );
  }
  writeFileSync(
    file,
    text.replace(original, '(configuration?.basePath || basePath) + axiosArgs.url'),
  );
}

/** Restores the reviewed Axios return type without asserting a generic Promise shape. */
export function repairRequestReturnType(output) {
  const file = join(output, 'common.ts');
  let text = readFileSync(file, 'utf8');
  for (const [original, replacement] of [
    [': Promise<R> => {', ': ReturnType<typeof globalAxios.request<T, R>> => {'],
    [
      'axios.request<T, R>(axiosRequestArgs) as Promise<R>',
      'axios.request<T, R>(axiosRequestArgs)',
    ],
  ]) {
    if (text.split(original).length !== 2) {
      throw new Error(
        'Generated Axios return type changed; review the generic return-type correction.',
      );
    }
    text = text.replace(original, replacement);
  }
  writeFileSync(file, text);
}

const pathSegmentHelper = `/**
 * Encodes a path parameter as one segment, or refuses a key that would reach another route. URL
 * parsing drops an empty or \`.\` segment, and a \`..\` segment with the one before it. The API
 * decodes \`%2F\` before it routes, and a PDP that forwards a request decodes the path once more.
 *
 * A user key may have any character but \`/\`: the schema has no pattern for the key of a user that
 * bulk role assignment creates. No other key or ID has \`/ ? # % \\\` or a control character.
 * \`%3A\` and one final newline stay, because calls with them work: a PDP decodes a \`type:key\`
 * that the caller encoded.
 *
 * @throws If the parameter is empty, \`.\` or \`..\`, or has a refused character.
 */
export const encodePathSegment = function (
  functionName: string,
  paramName: string,
  paramValue: unknown,
) {
  const segment = String(paramValue);
  let reason;
  if (/^\\.{0,2}\\n?$/u.test(segment)) {
    reason = "a key or ID must not be empty, '.' or '..'.";
  } else if (paramName === 'userId') {
    if (segment.includes('/')) reason = "a user key or ID must not contain '/'.";
  } else if (/[/?#\\\\]|%(?!3A)|(?!\\n$)\\p{Cc}/iu.test(segment)) {
    reason =
      "a key or ID must not contain '/', '?', '#', '%', a backslash or a control character.";
  }
  if (reason) {
    throw new RequiredError(
      paramName,
      \`Invalid \${paramName} when calling \${functionName}: \${reason}\`,
    );
  }
  return encodeURIComponent(segment);
};

`;

/**
 * Routes every generated path parameter through `encodePathSegment`, which refuses a key that
 * cannot stay one path segment before any request. URL parsing would collapse `..` into a parent
 * route, so `environments.delete('proj', '..')` would send `DELETE /v2/projects/proj/`.
 *
 * @param output - Completed generator output directory.
 * @param apiDirectory - Checked API directory from the shared generator configuration.
 * @throws If the common helpers, an API import or a path parameter's encoding or required-argument
 *   check changes; nothing is written then.
 */
export function repairPathSegments(output, apiDirectory) {
  const commonFile = join(output, 'common.ts');
  const common = readFileSync(commonFile, 'utf8');
  const anchor = 'export const setApiKeyToObject';
  if (common.split(anchor).length !== 2 || common.includes('encodePathSegment')) {
    throw new Error('Generated common helpers changed; review the path-segment check.');
  }
  const requiredCheck = /assertParamExists\('(?<operation>\w+)', '(?<param>\w+)', \k<param>\)/gu;
  const pathStatement = /(?<path>const localVarPath = `[^`]*`)(?<calls>[^;]*);/gu;
  const pathCall = /\s*\.replace\('\{\w+\}', encodeURIComponent\(String\((?<param>\w+)\)\)\)/gu;
  const updates = [];
  const directory = join(output, apiDirectory);
  for (const name of readdirSync(directory).filter((file) => file.endsWith('.ts'))) {
    const changed = () =>
      new Error(`Generated path parameters in ${name} changed; review the path-segment check.`);
    const text = readFileSync(join(directory, name), 'utf8');
    let operationStart = 0;
    let rewritten = 0;
    const repaired = text.replaceAll(pathStatement, (statement, path, calls, offset) => {
      const checked = new Map();
      for (const { groups } of text.slice(operationStart, offset).matchAll(requiredCheck)) {
        checked.set(groups.param, groups.operation);
      }
      operationStart = offset + statement.length;
      if (calls.replaceAll(pathCall, '') !== '') throw changed();
      const encoded = calls.replaceAll(pathCall, (call, param) => {
        if (!checked.has(param)) throw changed();
        rewritten += 1;
        const checkedCall = `encodePathSegment('${checked.get(param)}', '${param}', ${param})`;
        return call.replace(`encodeURIComponent(String(${param}))`, () => checkedCall);
      });
      return `${path}${encoded};`;
    });
    if (repaired.includes('encodeURIComponent(')) throw changed();
    if (rewritten === 0) continue;
    const imports = 'import { DUMMY_BASE_URL, ';
    if (repaired.split(imports).length !== 2) throw changed();
    updates.push([name, repaired.replace(imports, () => `${imports}encodePathSegment, `)]);
  }
  writeFileSync(
    commonFile,
    common.replace(anchor, () => pathSegmentHelper + anchor),
  );
  for (const [name, text] of updates) writeFileSync(join(directory, name), text);
}

/**
 * Restores five reviewed comment wraps flattened by the pinned generator.
 *
 * @param output - Completed generator output directory.
 * @param modelDirectory - Checked model directory from the shared generator configuration.
 * @param input - Prepared schema containing the five exact multiline descriptions.
 * @throws If a source description or its single generated property occurrence changes.
 */
export function repairPropertyDescriptions(output, modelDirectory, input) {
  const spec = JSON.parse(readFileSync(input, 'utf8'));
  for (const [model, property, filename] of [
    [
      'data_generator_lib__schemas__schema_opal_data__DerivationSettings',
      'superseded_by_direct_role',
      'data-generator-lib-schemas-schema-opal-data-derivation-settings',
    ],
    ...['GroupAssignment', 'GroupCreate', 'GroupReadSchema'].map((groupModel) => [
      groupModel,
      'group_instance_key',
      groupModel.replaceAll(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`).slice(1),
    ]),
    ['TenantBlockRead', 'attributes', 'tenant-block-read'],
  ]) {
    const description = spec.components?.schemas?.[model]?.properties?.[property]?.description;
    if (typeof description !== 'string' || !description.includes('\n')) {
      throw new Error(`Checked comment source for ${model}.${property} changed; review it.`);
    }
    const file = join(output, modelDirectory, `${filename}.ts`);
    const text = readFileSync(file, 'utf8');
    const suffix = `\n     */\n    '${property}'`;
    const original = `     * ${description.replaceAll('\n', ' ')}${suffix}`;
    if (text.split(original).length !== 2) {
      throw new Error(`Generated comment for ${model}.${property} changed; review the repair.`);
    }
    const wrapped = `     * ${description.split('\n').join('\n     * ')}${suffix}`;
    writeFileSync(file, text.replace(original, wrapped));
  }
}

/** Downloads a missing pinned JAR and verifies its reviewed digest before any Java execution. */
export async function verifyGeneratorArtifact(root) {
  const provenance = JSON.parse(readFileSync(join(root, 'openapi/provenance.json'), 'utf8'));
  const pin = JSON.parse(readFileSync(join(root, 'openapitools.json'), 'utf8'))['generator-cli']
    ?.version;
  if (!/^\d+\.\d+\.\d+$/u.test(pin ?? '')) {
    throw new Error('openapitools.json must pin an explicit stable generator version.');
  }
  if (pin !== provenance.generator || !/^[a-f0-9]{64}$/u.test(provenance.generatorSha256 ?? '')) {
    throw new Error('Generator pin and reviewed artifact provenance disagree.');
  }
  const jar = join(root, `node_modules/.cache/openapi-generator/${pin}.jar`);
  const expected = provenance.generatorSha256;
  function verify(bytes) {
    if (createHash('sha256').update(bytes).digest('hex') !== expected) {
      throw new Error(
        'Generator JAR hash differs from the reviewed artifact; restore the pinned archive.',
      );
    }
  }
  if (!existsSync(jar)) {
    const url =
      'https://repo.maven.apache.org/maven2/org/openapitools/openapi-generator-cli/' +
      `${pin}/openapi-generator-cli-${pin}.jar`;
    let response;
    try {
      response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
    } catch (cause) {
      throw new Error(`Cannot download pinned generator ${pin} from Maven Central.`, { cause });
    }
    if (!response.ok) {
      throw new Error(`Generator download failed with HTTP ${response.status}: ${url}`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    verify(bytes);
    mkdirSync(dirname(jar), { recursive: true });
    writeFileSync(jar, bytes);
  }
  verify(readFileSync(jar));
  return pin;
}

/** Keeps the first and the last 8 KiB of a longer diagnostic. */
function truncated(text) {
  const limit = 16 * 1024;
  if (text.length <= limit) return text;
  const start = text.slice(0, limit / 2);
  const end = text.slice(-limit / 2);
  return `${start}\n[output truncated]\n${end}`;
}

/**
 * Generates a prepared local schema with validation enabled and rejects unexpected warnings.
 *
 * @param options - Repository, prepared input file and fresh output directory.
 * @returns The generated TypeScript manifest.
 */
export async function generateOpenApi({ root, input, output }) {
  const config = generatorOptions(root);
  const pin = await verifyGeneratorArtifact(root);
  const jar = join(root, `node_modules/.cache/openapi-generator/${pin}.jar`);
  const java = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin/java') : 'java';
  mkdirSync(dirname(output), { recursive: true });
  const result = spawnSync(
    java,
    [
      '-jar',
      relative(root, jar),
      'generate',
      '-i',
      relative(root, input),
      '-o',
      relative(root, output),
      '-c',
      'openapi/generator.json',
      '-t',
      'openapi/templates',
    ],
    {
      cwd: root,
      env: { ...process.env, PWD: root, INIT_CWD: root },
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
    },
  );
  const log = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  if (result.error || result.status !== 0) {
    const detail = result.error?.code ?? result.signal ?? `exit ${result.status}`;
    let message = `OpenAPI generator ${pin} failed (${detail}).`;
    if (result.error?.code === 'ENOENT') {
      message =
        `Cannot execute Java at ${java} (ENOENT); ` +
        'install Java 17 and check JAVA_HOME or PATH.';
    } else if (result.error?.code === 'EACCES') {
      message =
        `Cannot execute Java at ${java} (EACCES); ` +
        'check executable permissions and JAVA_HOME or PATH.';
    } else if (result.error?.code === 'ENOBUFS') {
      message =
        `OpenAPI generator ${pin} exceeded its 10 MiB output limit (ENOBUFS); ` +
        'inspect the captured diagnostics and reduce generator output.';
    }
    for (const [stream, text] of [
      ['stdout', result.stdout ?? ''],
      ['stderr', result.stderr ?? ''],
    ]) {
      if (text.length > 0) message += `\n${stream}:\n${truncated(text)}`;
    }
    throw new Error(message, { cause: result.error });
  }
  for (const warning of log.split(/\r?\n/u).filter((line) => /\b(?:WARN|ERROR)\b/u.test(line))) {
    if (/\bERROR\b/u.test(warning) || !KNOWN_WARNINGS.some((known) => warning.endsWith(known))) {
      throw new Error(`Unexpected generator diagnostic: ${warning}`);
    }
  }
  const manifest = assertGeneratedComplete(output, pin);
  repairCallbackTuple(output, config.additionalProperties.modelPackage);
  repairRequestRouting(output);
  repairRequestReturnType(output);
  repairPathSegments(output, config.additionalProperties.apiPackage);
  repairPropertyDescriptions(output, config.additionalProperties.modelPackage, input);
  return manifest;
}
