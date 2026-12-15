import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import ts from '@permitio/compiler-tools';

/**
 * Rewrites authored source aliases in emitted declarations to published file paths.
 *
 * @param directory - Declaration output directory, containing every referenced SDK declaration.
 * @throws If an alias escapes the output directory or its declaration is missing.
 */
export function rewriteDeclarationAliases(directory) {
  const root = resolve(directory);
  const visitDirectory = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const file = join(current, entry.name);
      if (entry.isDirectory()) {
        visitDirectory(file);
        continue;
      }
      if (!entry.name.endsWith('.d.ts')) continue;
      let text = readFileSync(file, 'utf8');
      const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      const edits = [];
      const visit = (node) => {
        if (ts.isStringLiteral(node) && node.text.startsWith('#src/')) {
          const { parent } = node;
          const isModule =
            ((ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) &&
              parent.moduleSpecifier === node) ||
            (ts.isLiteralTypeNode(parent) && ts.isImportTypeNode(parent.parent));
          if (isModule) {
            const target = resolve(root, node.text.slice('#src/'.length));
            if (!target.startsWith(`${root}${sep}`) || !existsSync(`${target}.d.ts`)) {
              throw new Error(`Cannot publish ${file}: alias ${node.text} has no SDK declaration.`);
            }
            const path = relative(dirname(file), target).split(sep).join('/');
            edits.push({
              start: node.getStart(source) + 1,
              end: node.end - 1,
              text: `${path.startsWith('.') ? path : `./${path}`}.js`,
            });
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
      for (const edit of edits.toReversed()) {
        text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
      }
      writeFileSync(file, text);
    }
  };
  visitDirectory(root);
  if (existsSync(join(root, 'index.d.ts'))) {
    // Canonical class declarations preserve nominal identity across the two loader entry points.
    writeFileSync(join(root, 'index.d.mts'), "export * from './index.js';\n");
  }
}

const emittedAxiosImport = "import { type AxiosInstance } from 'axios';";
/*
 * TypeScript 5 reports a syntax error when `with` starts a new line. Before 5.8, Bundler resolution
 * gives both imports the file of the first one. Its callers have the `import` types, so that import
 * comes first.
 */
const widenedAxiosImport = [
  "import type { AxiosInstance as ImportAxiosInstance } from 'axios' " +
    "with { 'resolution-mode': 'import' };",
  "import type { AxiosInstance as RequireAxiosInstance } from 'axios' " +
    "with { 'resolution-mode': 'require' };",
  `/**
 * A caller's Axios instance, from any axios release that the constructor accepts. It lists the
 * members that the constructor checks, except \`clear()\` on the interceptors, which axios 1.0.0
 * has but does not declare.
 */
interface SuppliedAxiosInstance
    extends Record<
        | 'request' | 'get' | 'delete' | 'head' | 'options' | 'post' | 'put' | 'patch'
        | 'postForm' | 'putForm' | 'patchForm',
        (...args: never) => Promise<unknown>
    > {
    (...args: never): Promise<unknown>;
    getUri: (...args: never) => string;
    defaults: object;
    interceptors: Record<
        'request' | 'response',
        { use: (...args: never) => number; eject: (...args: never) => void }
    >;
}
/** The configured Axios instance, assignable to either loader's axios declarations. */
type ResolvedAxiosInstance = RequireAxiosInstance & ImportAxiosInstance;`,
].join('\n');

/** The published type of each interface's Axios instances. */
const publishedAxiosTypes = new Map([
  ['IPermitOptions', 'SuppliedAxiosInstance'],
  ['IPermitConfig', 'ResolvedAxiosInstance'],
]);

/**
 * Lets callers pass Axios instances from their own axios release, and lets ES module and CommonJS
 * callers on the SDK's axios release read them back. TypeScript does not accept one `AxiosInstance`
 * declaration for another when the releases differ: 1.22.0, for example, added `AxiosHeaders`
 * methods that 1.21.1 lacks. Nor does it relate one release's `import` and `require` declarations,
 * and `index.d.mts` re-exports the CommonJS ones. So `IPermitOptions` describes an instance without
 * naming an axios type, and `IPermitConfig`, which holds that same instance, is assignable to both
 * declarations of the SDK's release.
 *
 * @param directory - Declaration output directory containing the emitted `config.d.ts`.
 * @throws If `config.d.ts` no longer imports `AxiosInstance` as emitted, or uses it outside
 *   `IPermitOptions` and `IPermitConfig`.
 */
export function widenAxiosInstanceTypes(directory) {
  const file = join(resolve(directory), 'config.d.ts');
  let text = readFileSync(file, 'utf8');
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const imports = source.statements.filter(
    (statement) =>
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === 'axios',
  );
  if (imports.length !== 1 || imports[0].getText(source) !== emittedAxiosImport) {
    throw new Error(
      `Cannot publish ${file}: expected its only axios import to be \`${emittedAxiosImport}\`. ` +
        'Update widenAxiosInstanceTypes in scripts/declarations.mjs for the new import.',
    );
  }
  const edits = [
    { start: imports[0].getStart(source), end: imports[0].end, text: widenedAxiosImport },
  ];
  const visit = (node) => {
    if (
      ts.isTypeReferenceNode(node) &&
      ts.isIdentifier(node.typeName) &&
      node.typeName.text === 'AxiosInstance'
    ) {
      const owner = ts.findAncestor(node, ts.isInterfaceDeclaration)?.name.text;
      const published = publishedAxiosTypes.get(owner);
      if (published === undefined) {
        throw new Error(
          `Cannot publish ${file}: AxiosInstance in ${owner ?? 'a non-interface declaration'} ` +
            'is neither a constructor option nor resolved configuration. Classify it in ' +
            'widenAxiosInstanceTypes in scripts/declarations.mjs.',
        );
      }
      edits.push({
        start: node.typeName.getStart(source),
        end: node.typeName.end,
        text: published,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  for (const edit of edits.toSorted((left, right) => right.start - left.start)) {
    text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  }
  writeFileSync(file, text);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  rewriteDeclarationAliases('build');
  widenAxiosInstanceTypes('build');
}
