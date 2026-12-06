/**
 * Whole-project evaluation path for the source-project track (synthetic apps,
 * assisted mode): materialize a candidate project, check syntax and linkage,
 * typecheck TS sources for undeclared names/types, rebuild the deployed site
 * with a pinned scaffold, replay the app's browser fixture, and measure
 * restoration against the compiled input.
 *
 * Grading-side only. Nothing here sends anything to a model. Ownership labels
 * and replay observations are grading inputs and are never written into a
 * candidate project or its build scaffold.
 */
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import {parse} from '@babel/parser';
import traverseModule from '@babel/traverse';
import * as esbuild from 'esbuild';
import {serveSite} from '../host.mjs';
import {StageRecorder, validateProjectSchema, safeRelativePath, PROJECT_SCHEMA, EVAL_PROTOCOL} from './schema.mjs';
import {assetRestoration, aggregateRestoration} from './project_restoration.mjs';

const traverse = traverseModule.default || traverseModule;
const require = createRequire(import.meta.url);

export const HARNESS_VERSION = 'source-project-harness-v1';
export const BUILD_KINDS = Object.freeze(['copy', 'esbuild-transform', 'esbuild-bundle']);
/** Undeclared name/type diagnostics: the TypeScript track fails on these even if a transpiler could erase them. */
export const TYPECHECK_CODES = Object.freeze([2304, 2503, 2552, 2580, 2582, 2583, 2584, 2694, 2724]);
export const SCRIPT_EXTENSIONS = Object.freeze(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts']);
const LOADERS = {'.js': 'js', '.mjs': 'js', '.cjs': 'js', '.jsx': 'jsx', '.ts': 'ts', '.mts': 'ts', '.cts': 'ts', '.tsx': 'tsx'};

export const sha256 = data => createHash('sha256').update(data).digest('hex');
const ext = file => path.extname(file).toLowerCase();
const isScript = file => SCRIPT_EXTENSIONS.includes(ext(file));
const firstLine = error => String(error?.message ?? error).split('\n')[0].slice(0, 400);

/** Description of the assisted-mode scaffold, copied into every report. */
export const ASSISTED_SCAFFOLD = Object.freeze({
  mode: 'assisted',
  description: 'Harness copies the deployed non-JS resources (index.html, CSS, images) unchanged and produces each deployed JS asset from the candidate entrypoint mapping with a pinned esbuild ' +
    esbuild.version + ' (copy | esbuild-transform: per-file, no bundling, classic-script globals preserved | esbuild-bundle: format chosen from how index.html loads the asset). ' +
    'The contender sees deployed assets, index.html/CSS and the loading mode of each asset; it does not see fixtures, observations, ownership labels, source maps or authored source.',
  toolchain: {esbuild: esbuild.version},
});

// ---------------------------------------------------------------------------
// Materialization

async function assertNoSymlinkPath(root, target) {
  const relative = path.relative(root, target);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw Error('path_escape:' + relative);
  let current = root;
  for (const part of relative.split(path.sep).slice(0, -1)) {
    current = path.join(current, part);
    let stat = null;
    try { stat = await fs.lstat(current); } catch { stat = null; }
    if (stat?.isSymbolicLink()) throw Error('symlink_in_path:' + path.relative(root, current));
    if (stat && !stat.isDirectory()) throw Error('file_directory_conflict:' + path.relative(root, current));
  }
}

/** Write `project.files` into a fresh, empty directory. Refuses escapes, symlinks and overwrites. */
export async function materializeProject(project, directory) {
  const error = validateProjectSchema(project);
  if (error) throw Error('schema:' + error);
  await fs.mkdir(directory, {recursive: true});
  const root = await fs.realpath(directory);
  if ((await fs.readdir(root)).length) throw Error('materialize_target_not_empty');
  let bytes = 0;
  const files = Object.keys(project.files).sort();
  const lower = new Set();
  for (const file of files) {
    if (!safeRelativePath(file)) throw Error('unsafe_path:' + file);
    const key = file.toLowerCase();
    if (lower.has(key)) throw Error('case_collision:' + file);
    lower.add(key);
    const target = path.resolve(root, file);
    if (!target.startsWith(root + path.sep)) throw Error('path_escape:' + file);
    await assertNoSymlinkPath(root, target);
    await fs.mkdir(path.dirname(target), {recursive: true});
    await assertNoSymlinkPath(root, target);
    // O_EXCL: never follows or replaces an existing entry (including a symlink).
    await fs.writeFile(target, project.files[file], {flag: 'wx'});
    bytes += Buffer.byteLength(project.files[file]);
  }
  return {directory: root, files: files.length, bytes, filesSha256: sha256(JSON.stringify(files.map(f => [f, sha256(project.files[f])])))};
}

// ---------------------------------------------------------------------------
// Site inspection

export async function listFiles(directory) {
  const entries = await fs.readdir(directory, {recursive: true, withFileTypes: true});
  return entries.filter(e => e.isFile()).map(e => path.relative(directory, path.join(e.parentPath, e.name)).split(path.sep).join('/')).sort();
}

const attribute = (tag, name) => {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return match ? (match[1] ?? match[2] ?? match[3]) : null;
};
const normalizeRef = ref => ref && !/^[a-z][a-z0-9+.-]*:|^\/\//i.test(ref) ? ref.split(/[?#]/)[0].replace(/^\.\//, '').replace(/^\//, '') : null;

/** How index.html loads each JS asset (classic | module), plus inline script bodies and handler attributes. */
export function scriptLoading(html) {
  const loading = {}, inline = [];
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    const tag = '<script ' + match[1] + '>';
    const src = normalizeRef(attribute(tag, 'src'));
    const type = (attribute(tag, 'type') || '').toLowerCase();
    const kind = type === 'module' ? 'module' : (!type || /javascript|ecmascript/.test(type)) ? 'classic' : null;
    if (!kind) continue;
    if (src) loading[src] ??= kind;
    else if (match[2].trim()) inline.push({kind, code: match[2]});
  }
  for (const match of html.matchAll(/<link\b[^>]*>/gi))
    if ((attribute(match[0], 'rel') || '').toLowerCase() === 'modulepreload') {
      const href = normalizeRef(attribute(match[0], 'href'));
      if (href) loading[href] ??= 'module';
    }
  const handlers = [...html.matchAll(/\son[a-z]+\s*=\s*"([^"]*)"/gi)].map(m => m[1]);
  return {loading, inline, handlers};
}

/** What a contender is given in assisted mode (no fixtures, observations or ownership). */
export async function candidateInputs(siteDir) {
  const files = await listFiles(siteDir);
  const html = files.includes('index.html') ? await fs.readFile(path.join(siteDir, 'index.html'), 'utf8') : '';
  const {loading} = scriptLoading(html);
  const anyModule = Object.values(loading).includes('module');
  const assets = [];
  for (const file of files.filter(isScript)) {
    const data = await fs.readFile(path.join(siteDir, file));
    assets.push({asset: file, bytes: data.length, sha256: sha256(data), loadAs: loading[file] ?? (anyModule ? 'module-chunk' : 'unreferenced')});
  }
  return {assets, resources: files.filter(f => !isScript(f)), scaffold: ASSISTED_SCAFFOLD};
}

// ---------------------------------------------------------------------------
// Parsing helpers

function babelPlugins(file) {
  const e = ext(file);
  if (['.ts', '.mts', '.cts'].includes(e)) return [['typescript', {}], 'decorators-legacy'];
  if (e === '.tsx') return [['typescript', {}], 'jsx', 'decorators-legacy'];
  if (e === '.jsx') return ['jsx'];
  return [];
}
/** Parse a source file for its language. Plain .js is retried with JSX only if it fails as JS. */
export function parseSource(code, file = 'file.js', {tokens = false} = {}) {
  const options = {sourceType: 'unambiguous', allowReturnOutsideFunction: false, errorRecovery: false, tokens, sourceFilename: file};
  try { return parse(code, {...options, plugins: babelPlugins(file)}); }
  catch (error) {
    if (ext(file) === '.js') { try { return parse(code, {...options, plugins: ['jsx']}); } catch {} }
    throw error;
  }
}

/** Static and literal dynamic import specifiers, with whether the file is an ES module. */
export function importSpecifiers(ast) {
  const specifiers = [];
  let isModule = ast.program.sourceType === 'module';
  for (const node of ast.program.body) {
    if (['ImportDeclaration', 'ExportAllDeclaration', 'ExportNamedDeclaration'].includes(node.type) && node.source) specifiers.push(node.source.value);
  }
  // Literal dynamic imports; an iterative walk (no scope crawl) keeps 1 MB bundles cheap.
  const stack = [ast.program];
  while (stack.length) {
    const node = stack.pop();
    if (node.type === 'ImportExpression' && node.source?.type === 'StringLiteral') specifiers.push(node.source.value);
    if (node.type === 'CallExpression' && node.callee?.type === 'Import' && node.arguments?.[0]?.type === 'StringLiteral') specifiers.push(node.arguments[0].value);
    for (const key in node) {
      if (key === 'loc' || key === 'leadingComments' || key === 'trailingComments' || key === 'innerComments' || key === 'extra') continue;
      const value = node[key];
      if (Array.isArray(value)) { for (const child of value) if (child && typeof child.type === 'string') stack.push(child); }
      else if (value && typeof value.type === 'string') stack.push(value);
    }
  }
  return {isModule, specifiers: [...new Set(specifiers)]};
}

/** Names a classic script makes visible to later scripts, and free names it reads. */
export function scriptGlobals(code, file = 'script.js') {
  const ast = parseSource(code, file);
  const provides = new Set(), reads = new Set();
  traverse(ast, {
    Program(p) {
      for (const name of Object.keys(p.scope.bindings)) provides.add(name);
      for (const name of Object.keys(p.scope.globals)) reads.add(name);
    },
    AssignmentExpression(p) {
      const left = p.node.left;
      if (left.type === 'Identifier' && !p.scope.hasBinding(left.name)) provides.add(left.name);
      if (left.type === 'MemberExpression' && left.object.type === 'Identifier' && ['window', 'globalThis', 'self'].includes(left.object.name) && !p.scope.hasBinding(left.object.name)) {
        const name = left.computed ? (left.property.type === 'StringLiteral' ? left.property.value : null) : left.property.name;
        if (name) provides.add(name);
      }
    },
  });
  return {provides, reads, isModule: ast.program.sourceType === 'module'};
}

// ---------------------------------------------------------------------------
// Build

const exists = async file => { try { await fs.access(file); return true; } catch { return false; } };

/**
 * Global names that other classic scripts on the page read from `asset`: the
 * asset's top-level declarations that inline scripts, handlers or other
 * deployed classic assets read as free names.
 */
export async function requiredGlobals(siteDir, asset) {
  const html = await fs.readFile(path.join(siteDir, 'index.html'), 'utf8');
  const {loading, inline, handlers} = scriptLoading(html);
  if (loading[asset] !== 'classic') return [];
  const own = scriptGlobals(await fs.readFile(path.join(siteDir, asset), 'utf8'), asset).provides;
  const read = new Set();
  for (const [other, kind] of Object.entries(loading)) {
    if (other === asset || kind !== 'classic' || !(await exists(path.join(siteDir, other)))) continue;
    for (const name of scriptGlobals(await fs.readFile(path.join(siteDir, other), 'utf8'), other).reads) read.add(name);
  }
  for (const {code} of inline) { try { for (const name of scriptGlobals(code, 'inline.js').reads) read.add(name); } catch {} }
  for (const code of handlers) { try { for (const name of scriptGlobals(`(function(event){${code}\n})`, 'handler.js').reads) read.add(name); } catch {} }
  return [...own].filter(name => read.has(name)).sort();
}

/**
 * Assisted-mode pinned scaffold. Copies the deployed site's non-JS resources to
 * `outDir`, then produces every entrypoint's asset from its source file.
 */
export async function buildProject(project, sourceDir, siteDir, outDir) {
  const kind = project.build?.kind;
  const result = {kind, ok: false, entrypoints: [], copiedResources: [], missingAssets: [], extraAssets: [], error: null};
  if (!BUILD_KINDS.includes(kind)) return {...result, error: 'unsupported_build_kind:' + kind};
  await fs.mkdir(outDir, {recursive: true});
  if ((await fs.readdir(outDir)).length) return {...result, error: 'build_target_not_empty'};
  const siteFiles = await listFiles(siteDir);
  const deployedAssets = siteFiles.filter(isScript);
  for (const file of siteFiles.filter(f => !isScript(f) && !f.endsWith('.map'))) {
    await fs.mkdir(path.dirname(path.join(outDir, file)), {recursive: true});
    await fs.copyFile(path.join(siteDir, file), path.join(outDir, file));
    result.copiedResources.push(file);
  }
  const html = siteFiles.includes('index.html') ? await fs.readFile(path.join(siteDir, 'index.html'), 'utf8') : '';
  const {loading} = scriptLoading(html);
  const anyModule = Object.values(loading).includes('module');
  const produced = new Set();
  for (const entry of project.entrypoints) {
    // Optional per-entrypoint override, e.g. copy a vendor asset and bundle the app.
    const kind = entry.kind ?? project.build.kind;
    const record = {source: entry.source, asset: entry.asset, kind, loadAs: loading[entry.asset] ?? (anyModule ? 'module' : 'classic')};
    try {
      if (!BUILD_KINDS.includes(kind)) throw Error('unsupported_build_kind:' + kind);
      if (produced.has(entry.asset)) throw Error('duplicate_asset:' + entry.asset);
      // Only JS assets are produced; deployed HTML/CSS/resources are part of the pinned scaffold.
      if (!isScript(entry.asset)) throw Error('asset_not_script:' + entry.asset);
      const sourceFile = path.join(sourceDir, entry.source);
      const text = await fs.readFile(sourceFile, 'utf8');
      let output, inputs = [entry.source];
      if (kind === 'copy') output = text;
      else if (kind === 'esbuild-transform') {
        const loader = LOADERS[ext(entry.source)];
        if (!loader) throw Error('no_loader_for:' + entry.source);
        // No `format`: esbuild keeps the file's own module/script semantics, so
        // top-level var/function declarations of a classic script stay global.
        output = (await esbuild.transform(text, {loader, sourcefile: entry.source, target: 'esnext', jsx: 'transform', legalComments: 'inline', ...(project.build.jsxFactory ? {jsxFactory: project.build.jsxFactory} : {}), ...(project.build.jsxFragment ? {jsxFragment: project.build.jsxFragment} : {})})).code;
      } else {
        const format = record.loadAs === 'module' ? 'esm' : 'iife';
        if (entry.format && entry.format !== format) throw Error(`format_mismatch:${entry.asset} is loaded as ${record.loadAs} script; requested ${entry.format}`);
        const root = await fs.realpath(sourceDir);
        const built = await esbuild.build({
          entryPoints: [sourceFile], bundle: true, write: false, format, platform: 'browser', target: 'esnext', metafile: true,
          absWorkingDir: root, logLevel: 'silent', legalComments: 'inline', ...(entry.globalName ? {globalName: entry.globalName} : {}),
          ...(project.build.jsxFactory ? {jsxFactory: project.build.jsxFactory} : {}), ...(project.build.jsxFragment ? {jsxFragment: project.build.jsxFragment} : {}),
        });
        inputs = Object.keys(built.metafile.inputs).map(i => path.resolve(root, i));
        const outside = inputs.filter(i => !i.startsWith(root + path.sep));
        if (outside.length) throw Error('resolved_outside_project:' + outside.slice(0, 3).join(','));
        inputs = inputs.map(i => path.relative(root, i).split(path.sep).join('/'));
        output = built.outputFiles[0].text;
        if (record.loadAs === 'classic' && await exists(path.join(siteDir, entry.asset))) {
          // An iife hides top-level declarations; other scripts may read them as globals.
          const required = await requiredGlobals(siteDir, entry.asset);
          const provided = scriptGlobals(output, entry.asset).provides;
          const missing = required.filter(name => !provided.has(name));
          record.globalsRequired = required.length;
          if (missing.length) throw Error(`classic_globals_hidden_by_iife:${entry.asset} no longer provides ${missing.slice(0, 12).join(',')}${missing.length > 12 ? ',…' : ''} (use esbuild-transform, or assign them explicitly)`);
        }
      }
      const target = path.join(outDir, entry.asset);
      await fs.mkdir(path.dirname(target), {recursive: true});
      await fs.writeFile(target, output);
      produced.add(entry.asset);
      Object.assign(record, {ok: true, inputs, sourceBytes: Buffer.byteLength(text), sourceSha256: sha256(text), bytes: Buffer.byteLength(output), sha256: sha256(output)});
    } catch (error) {
      Object.assign(record, {ok: false, error: firstLine(error)});
    }
    result.entrypoints.push(record);
  }
  result.missingAssets = deployedAssets.filter(a => !produced.has(a));
  result.extraAssets = [...produced].filter(a => !deployedAssets.includes(a));
  const failed = result.entrypoints.filter(e => !e.ok);
  if (failed.length) result.error = failed.map(e => `${e.asset}: ${e.error}`).slice(0, 5).join('; ');
  else if (result.missingAssets.length) result.error = 'deployed_assets_not_produced:' + result.missingAssets.slice(0, 10).join(',');
  result.ok = !result.error;
  return result;
}

// ---------------------------------------------------------------------------
// Typecheck

export function typescriptVersion() {
  try { return require('typescript').version; } catch { return null; }
}

/** TS/TSX only: diagnostics for undeclared names or types (TYPECHECK_CODES). */
export async function typecheckProject(project, sourceDir) {
  const files = Object.keys(project.files).filter(f => /\.(c|m)?tsx?$/.test(f));
  if (!files.length) return {status: 'not_applicable', reason: 'no TypeScript sources'};
  let ts;
  try { ts = require('typescript'); } catch (error) { return {status: 'not_run', reason: 'typescript not installed: ' + firstLine(error)}; }
  const root = await fs.realpath(sourceDir);
  const program = ts.createProgram(files.map(f => path.join(root, f)), {
    noEmit: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.Preserve, strict: false, skipLibCheck: true, types: [], typeRoots: [], allowJs: false,
    lib: ['lib.esnext.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'], experimentalDecorators: true,
  });
  const all = ts.getPreEmitDiagnostics(program);
  const relevant = all.filter(d => TYPECHECK_CODES.includes(d.code) && (!d.file || d.file.fileName.startsWith(root + path.sep)));
  const describe = d => ({code: d.code, file: d.file ? path.relative(root, d.file.fileName) : null,
    line: d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start).line + 1 : null,
    message: ts.flattenDiagnosticMessageText(d.messageText, ' ').slice(0, 300)});
  return {status: relevant.length ? 'fail' : 'pass', typescript: ts.version, files: files.length, undeclared: relevant.slice(0, 50).map(describe),
    undeclaredCount: relevant.length, otherDiagnostics: all.length - relevant.length};
}

// ---------------------------------------------------------------------------
// Browser replay (same observation semantics as research/benchmarks/v1/check-app.mjs replay())

export async function replaySite(browser, directory, fixture) {
  const host = await serveSite(directory, 'index.html', {offline: true});
  const context = await browser.newContext({serviceWorkers: 'block'});
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push('pageerror: ' + error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push('console.error: ' + message.text()); });
  page.on('response', response => {
    if (response.status() >= 400 && ['document', 'script', 'xhr', 'fetch', 'stylesheet'].includes(response.request().resourceType()))
      errors.push(`HTTP ${response.status()} for ${new URL(response.url()).pathname}`);
  });
  const localOrigin = new URL(host.url).origin;
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === localOrigin || ['data:', 'blob:'].includes(url.protocol)) return route.continue();
    errors.push('blocked external request: ' + url.href);
    return route.abort();
  });
  const read = check => page.locator(check.observe).first().evaluate(
    (element, attribute) => attribute ? element.getAttribute(attribute) : element.innerText.trim(), check.attribute ?? null);
  const observations = [];
  let stage = 'load';
  try {
    page.setDefaultTimeout(5000);
    page.setDefaultNavigationTimeout(10000);
    await page.goto(host.url);
    await page.locator(fixture.ready).first().waitFor();
    for (const [index, check] of [fixture, ...(fixture.checks ?? [])].entries()) {
      stage = `check ${index} ${JSON.stringify(check)}`;
      const before = await read(check);
      if (check.reload) {
        await page.reload();
        await page.locator(fixture.ready).first().waitFor();
      } else {
        await page.locator(check.action).first().click();
      }
      await page.waitForFunction(({selector, attribute, before, same}) => {
        const element = document.querySelector(selector);
        if (!element) return false;
        const observed = attribute ? element.getAttribute(attribute) : element.innerText.trim();
        return same ? observed === before : observed !== before;
      }, {selector: check.observe, attribute: check.attribute, before, same: Boolean(check.reload)});
      observations.push({before: before.slice(0, 200), after: (await read(check)).slice(0, 200)});
    }
  } catch (error) {
    errors.push(`replay at ${stage}: ` + error.message.split('\n')[0]);
  } finally {
    await context.close();
    await host.close();
  }
  return {observations, errors};
}

export const sameObservations = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---------------------------------------------------------------------------
// Linkage

const RESOLVE_SUFFIXES = ['', '.js', '.mjs', '.jsx', '.ts', '.tsx', '/index.js', '/index.ts', '/index.tsx', '/index.jsx'];
function resolveRelative(fromFile, specifier, available) {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier));
  if (base.startsWith('../')) return null;
  for (const suffix of RESOLVE_SUFFIXES) if (available.has(base + suffix)) return base + suffix;
  if (/\.js$/.test(base)) for (const alt of ['.ts', '.tsx']) if (available.has(base.replace(/\.js$/, alt))) return base.replace(/\.js$/, alt);
  return null;
}

/**
 * Entry sources exist; relative imports resolve. For copy/transform builds an
 * entrypoint's imports are runtime URLs, so they must name a produced asset or a
 * deployed resource. For bundles they must resolve to project files; bare
 * specifiers must resolve to a package directory inside the project.
 */
export function checkLinkage(project, parsed, siteFiles) {
  const problems = [];
  const files = new Set(Object.keys(project.files));
  for (const entry of project.entrypoints) if (!files.has(entry.source)) problems.push('entry_source_missing:' + entry.source);
  const bundled = project.entrypoints.some(e => (e.kind ?? project.build.kind) === 'esbuild-bundle');
  // Entry sources built without bundling: their imports are runtime URLs.
  const runtimeEntries = new Map(project.entrypoints.filter(e => (e.kind ?? project.build.kind) !== 'esbuild-bundle').map(e => [e.source, e.asset]));
  const runtimeFiles = new Set([...siteFiles.filter(f => !isScript(f)), ...project.entrypoints.map(e => e.asset)]);
  const checked = [...files].filter(f => isScript(f) && (runtimeEntries.has(f) || bundled));
  let imports = 0;
  for (const file of checked) {
    const info = parsed.get(file);
    if (!info) continue;
    for (const specifier of info.specifiers) {
      imports++;
      if (!runtimeEntries.has(file)) {
        if (specifier.startsWith('.')) { if (!resolveRelative(file, specifier, files)) problems.push(`unresolved_import:${file} -> ${specifier}`); }
        else if (specifier.startsWith('/') || /^[a-z]+:/i.test(specifier)) problems.push(`non_relative_import:${file} -> ${specifier}`);
        else {
          const pkg = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0];
          if (![...files].some(f => f.startsWith(`node_modules/${pkg}/`))) problems.push(`unresolved_package:${file} -> ${specifier}`);
        }
      } else {
        if (!specifier.startsWith('.') && !specifier.startsWith('/')) { problems.push(`bare_specifier_in_unbundled_asset:${file} -> ${specifier}`); continue; }
        const asset = runtimeEntries.get(file);
        const target = path.posix.normalize(specifier.startsWith('/') ? specifier.slice(1) : path.posix.join(path.posix.dirname(asset), specifier));
        if (!runtimeFiles.has(target)) problems.push(`unresolved_runtime_import:${asset} -> ${specifier}`);
      }
    }
  }
  return {ok: !problems.length, problems: problems.slice(0, 50), problemCount: problems.length, importsChecked: imports};
}

// ---------------------------------------------------------------------------
// Whole evaluation

/**
 * Evaluate a candidate project against a deployed (compiled) site.
 *   site:      directory of the deployed input the candidate restores (also the
 *              source of non-JS resources for the scaffold)
 *   fixture:   browser journey; reference.observations are the qualified original's
 *   ownership: optional {asset: 'first-party'|'vendor'|'mixed'|'unknown'} (grading-side)
 *   workDir:   empty scratch directory for materialization and build
 */
export async function evaluateProject(project, {site, fixture, browser, reference, workDir, ownership = {}, label = null}) {
  const recorder = new StageRecorder();
  const started = Date.now();
  const timings = {};
  const time = async (name, fn) => { const t = Date.now(); try { return await fn(); } finally { timings[name] = Date.now() - t; } };
  const report = {schema: PROJECT_SCHEMA, protocol: EVAL_PROTOCOL, harness: HARNESS_VERSION, label, inputMode: 'assisted'};
  recorder.skip('framing', 'project object supplied directly (no model response)');

  const schemaError = validateProjectSchema(project);
  if (schemaError) { recorder.fail('schema', schemaError); return finish(); }
  recorder.pass('schema', {files: Object.keys(project.files).length, entrypoints: project.entrypoints.length, buildKind: project.build.kind});

  const sourceDir = path.join(workDir, 'source'), outDir = path.join(workDir, 'site');
  let materialized;
  try { materialized = await materializeProject(project, sourceDir); }
  catch (error) { recorder.fail('syntax', 'materialize_failed', {error: firstLine(error)}); return finish(); }
  report.materialized = materialized;

  // Syntax: every JS/TS file parses for its language.
  const parsed = new Map(), syntaxErrors = [];
  await time('syntax', async () => {
    for (const [file, text] of Object.entries(project.files)) {
      if (!isScript(file)) continue;
      try { parsed.set(file, importSpecifiers(parseSource(text, file))); }
      catch (error) { syntaxErrors.push({file, error: firstLine(error)}); }
    }
  });
  if (syntaxErrors.length) { recorder.fail('syntax', 'parse_error', {errors: syntaxErrors.slice(0, 20), count: syntaxErrors.length}); return finish(); }
  recorder.pass('syntax', {filesParsed: parsed.size});

  const siteFiles = await listFiles(site);
  const linkage = checkLinkage(project, parsed, siteFiles);
  if (!linkage.ok) { recorder.fail('linkage', 'unresolved', linkage); return finish(); }
  recorder.pass('linkage', linkage);

  const typecheck = await time('typecheck', () => typecheckProject(project, sourceDir));
  if (typecheck.status === 'fail') { recorder.fail('typecheck', 'undeclared_names_or_types', typecheck); return finish(); }
  if (typecheck.status === 'pass') recorder.pass('typecheck', typecheck);
  else if (typecheck.status === 'not_applicable') recorder.skip('typecheck', typecheck.reason);
  else recorder.stages.typecheck = {status: 'not_run', reason: typecheck.reason}; // later stages still run

  const build = await time('build', () => buildProject(project, sourceDir, site, outDir));
  report.build = build;
  if (!build.ok) { recorder.fail('build', build.error, {entrypoints: build.entrypoints}); return finish(); }
  recorder.pass('build', {entrypoints: build.entrypoints.map(({inputs, ...rest}) => rest), copiedResources: build.copiedResources.length});

  if (!browser) recorder.skip('behavior', 'no browser available');
  else {
    const replay = await time('behavior', () => replaySite(browser, outDir, fixture));
    const same = sameObservations(replay.observations, reference.observations);
    if (!same || replay.errors.length) {
      recorder.fail('behavior', !same ? 'observations_differ' : 'runtime_errors', {observations: replay.observations.length, expected: reference.observations.length, errors: replay.errors.slice(0, 10), firstDifference: firstDifference(replay.observations, reference.observations)});
      return finish();
    }
    recorder.pass('behavior', {observations: replay.observations.length});
  }

  // Restoration: each deployed (compiled) asset vs the candidate sources that built it.
  try {
    const perAsset = await time('restoration', async () => {
      const rows = [];
      for (const entry of build.entrypoints) {
        const compiledFile = path.join(site, entry.asset);
        if (!(await exists(compiledFile))) continue;
        const compiled = await fs.readFile(compiledFile, 'utf8');
        const sources = entry.inputs.filter(isScript).map(file => ({file, code: project.files[file]})).filter(s => typeof s.code === 'string');
        rows.push({asset: entry.asset, ownership: ownership[entry.asset] ?? 'unknown', ...assetRestoration(compiled, sources, {asset: entry.asset})});
      }
      return rows;
    });
    const aggregate = aggregateRestoration(perAsset);
    recorder.pass('restoration', {...aggregate, perAsset});
  } catch (error) {
    recorder.fail('restoration', 'measurement_failed', {error: firstLine(error)});
  }
  return finish();

  function finish() {
    return {...report, ...recorder.toJSON(), ok: recorder.ok, timingsMs: {...timings, total: Date.now() - started}};
  }
}

export function firstDifference(actual, expected) {
  for (let i = 0; i < Math.max(actual.length, expected.length); i++)
    if (JSON.stringify(actual[i]) !== JSON.stringify(expected[i])) return {index: i, actual: actual[i] ?? null, expected: expected[i] ?? null};
  return null;
}
