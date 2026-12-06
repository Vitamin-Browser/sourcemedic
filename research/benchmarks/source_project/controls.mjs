/**
 * Mechanical baselines for the source-project track. Both must pass behavior
 * when packaged correctly and must receive zero restoration credit:
 *   identity   every deployed JS asset copied verbatim to src/<asset>
 *   formatter  every deployed JS asset pretty-printed (formatting credit only)
 * They read only deployed assets, never fixtures, observations or ownership.
 */
import {createRequire} from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import * as esbuild from 'esbuild';
import {parse} from '@babel/parser';
import * as babelGenerator from '@babel/generator';
import {listFiles, SCRIPT_EXTENSIONS} from './project_harness.mjs';

const require = createRequire(import.meta.url);
const generate = babelGenerator.generate || babelGenerator.default;
const deployedScripts = async siteDir => (await listFiles(siteDir)).filter(f => SCRIPT_EXTENSIONS.includes(path.extname(f).toLowerCase()));

export async function identityProject(siteDir) {
  const files = {}, entrypoints = [];
  for (const asset of await deployedScripts(siteDir)) {
    files['src/' + asset] = await fs.readFile(path.join(siteDir, asset), 'utf8');
    entrypoints.push({source: 'src/' + asset, asset});
  }
  return {files, entrypoints, build: {kind: 'copy'},
    manifest: {control: 'identity', description: 'deployed JS assets copied verbatim', claimsRestoration: false}};
}

export const FORMATTERS = Object.freeze({
  // AST reprint with @babel/generator: names, literals (raw spelling) and structure kept.
  babel: {version: () => require('@babel/generator/package.json').version,
    format: code => generate(parse(code, {sourceType: 'unambiguous', allowReturnOutsideFunction: false}), {comments: true, compact: false}, code).code + '\n'},
  // esbuild reprints, but its collision renamer turns e.g. `ee` into `ee2`; canonical comparison still
  // flags it formatting-only, yet those spellings count as new names in the raw diagnostic.
  esbuild: {version: () => esbuild.version,
    format: (code, file) => esbuild.transformSync(code, {loader: 'js', sourcefile: file, target: 'esnext', legalComments: 'inline'}).code},
  // js-beautify 2.0.3 rewrites some template literals in minified code (`?${n}` after a ternary
  // `?` becomes ` ? $ {\n n }`), changing string contents; diagnostic use only.
  'js-beautify': {version: () => require('js-beautify/package.json').version,
    format: code => require('js-beautify').js(code, {indent_size: 2, end_with_newline: true, preserve_newlines: true, max_preserve_newlines: 2})},
});

/** Default formatter: `babel` (see FORMATTERS for why not js-beautify or esbuild). */
export async function formatterProject(siteDir, {formatter = 'babel'} = {}) {
  const tool = FORMATTERS[formatter];
  if (!tool) throw Error('unknown_formatter:' + formatter);
  const files = {}, entrypoints = [];
  for (const asset of await deployedScripts(siteDir)) {
    files['src/' + asset] = tool.format(await fs.readFile(path.join(siteDir, asset), 'utf8'), asset);
    entrypoints.push({source: 'src/' + asset, asset});
  }
  return {files, entrypoints, build: {kind: 'copy'},
    manifest: {control: 'formatter', formatter, formatterVersion: tool.version(), description: 'deployed JS assets pretty-printed; names and structure unchanged', claimsRestoration: false}};
}
