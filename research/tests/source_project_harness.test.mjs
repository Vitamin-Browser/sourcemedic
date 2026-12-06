/**
 * Whole-project harness: materialization safety, schema errors, build kinds,
 * typecheck, and identity/formatter controls earning zero restoration on a
 * tiny inline site. Browser cases need Chromium (CHROMIUM_PATH or the
 * playwright-core default) and are skipped with a message when unavailable.
 *
 *   node --test research/tests/source_project_harness.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {validateProjectSchema} from '../benchmarks/source_project/schema.mjs';
import {materializeProject, buildProject, typecheckProject, evaluateProject, replaySite, scriptLoading, typescriptVersion} from '../benchmarks/source_project/project_harness.mjs';
import {identityProject, formatterProject} from '../benchmarks/source_project/controls.mjs';
import {assetRestoration} from '../benchmarks/source_project/project_restoration.mjs';

const require = createRequire(import.meta.url);
const tmp = prefix => fs.mkdtemp(path.join(os.tmpdir(), prefix));

const VENDOR = `var CounterLib = {
  increment: function (value, step) { return value + step; },
  format: function (label, value) { return label + ': ' + value; }
};
`;
const APP = `(function () {
  var storageKey = 'tiny-count';
  var count = Number(localStorage.getItem(storageKey) || 0);
  var clicks = 0;
  function render() {
    document.getElementById('count').textContent = String(count);
    document.getElementById('other').textContent = CounterLib.format('Other', clicks);
  }
  document.getElementById('btn').addEventListener('click', function () {
    count = CounterLib.increment(count, 1);
    localStorage.setItem(storageKey, String(count));
    render();
  });
  document.getElementById('btn2').addEventListener('click', function () {
    clicks = CounterLib.increment(clicks, 2);
    render();
  });
  render();
})();
`;
const HTML = `<!DOCTYPE html><html><head><link rel="stylesheet" href="styles.css"></head><body>
<span id="count"></span><span id="other"></span><button id="btn">+</button><button id="btn2">+2</button>
<script src="vendor.js"></script><script src="app.js"></script></body></html>`;
const FIXTURE = {id: 'tiny', ready: '#count', action: '#btn', observe: '#count',
  checks: [{action: '#btn2', observe: '#other'}, {reload: true, observe: '#count'}]};

async function makeSite(files = {'vendor.js': VENDOR, 'app.js': APP}) {
  const dir = await tmp('sp-site-');
  await fs.writeFile(path.join(dir, 'index.html'), HTML);
  await fs.writeFile(path.join(dir, 'styles.css'), 'body{font:12px sans-serif}');
  for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(dir, name), text);
  return dir;
}
async function minifiedSite() {
  const {minify} = require('terser');
  const files = {};
  for (const [name, text] of Object.entries({'vendor.js': VENDOR, 'app.js': APP}))
    files[name] = (await minify({[name]: text}, {compress: true, mangle: {toplevel: false}})).code;
  return makeSite(files);
}
async function launch() {
  try { return await require('playwright-core').chromium.launch({executablePath: process.env.CHROMIUM_PATH || undefined}); }
  catch (error) { return {error: error.message.split('\n')[0]}; }
}

test('schema validation reports specific errors', () => {
  const ok = {files: {'src/a.js': ''}, entrypoints: [{source: 'src/a.js', asset: 'a.js'}], build: {kind: 'copy'}, manifest: {}};
  assert.equal(validateProjectSchema(ok), null);
  assert.equal(validateProjectSchema({...ok, build: {kind: 'esbuild-transform'}}), null);
  assert.equal(validateProjectSchema([]), 'not_an_object');
  assert.equal(validateProjectSchema({files: {}}), 'missing_fields:entrypoints,build,manifest');
  assert.equal(validateProjectSchema({...ok, files: []}), 'files_not_object');
  assert.equal(validateProjectSchema({...ok, files: {'src/a.js': 1}}), 'file_not_text:src/a.js');
  assert.equal(validateProjectSchema({...ok, files: {'src/../../x.js': ''}}), 'unsafe_path:src/../../x.js');
  assert.equal(validateProjectSchema({...ok, entrypoints: []}), 'missing_entrypoints');
  assert.equal(validateProjectSchema({...ok, entrypoints: [{source: 'src/b.js', asset: 'b.js'}]}), 'entrypoint_source_missing:src/b.js');
  assert.equal(validateProjectSchema({...ok, entrypoints: [{source: 'src/a.js', asset: '../a.js'}]}), 'unsafe_entrypoint_path');
  assert.equal(validateProjectSchema({...ok, build: {kind: 'webpack'}}), 'unsupported_build_kind');
});

test('materialize rejects escapes, absolute paths, collisions and non-empty targets', async () => {
  const base = {entrypoints: [{source: 'a.js', asset: 'a.js'}], build: {kind: 'copy'}, manifest: {}};
  for (const bad of ['../escape.js', '/etc/passwd', 'src//a.js', 'src\\a.js', './a.js', 'a/../../b.js']) {
    const dir = await tmp('sp-mat-');
    await assert.rejects(materializeProject({...base, files: {'a.js': '', [bad]: 'x'}}, dir), /schema:unsafe_path/);
    assert.deepEqual(await fs.readdir(dir), []);
  }
  const collide = await tmp('sp-mat-');
  await assert.rejects(materializeProject({...base, files: {'a.js': '', 'A.js': ''}}, collide), /case_collision/);
  const conflict = await tmp('sp-mat-');
  await assert.rejects(materializeProject({...base, files: {'a.js': '', 'a.js/b.js': ''}}, conflict), /file_directory_conflict|EEXIST|ENOTDIR/);
  const nonEmpty = await tmp('sp-mat-');
  await fs.symlink(os.tmpdir(), path.join(nonEmpty, 'src'));
  await assert.rejects(materializeProject({...base, files: {'a.js': '', 'src/x.js': ''}}, nonEmpty), /not_empty/);
  const good = await tmp('sp-mat-');
  const result = await materializeProject({...base, files: {'a.js': 'x', 'lib/b.js': 'y'}}, good);
  assert.equal(result.files, 2);
  assert.equal(await fs.readFile(path.join(good, 'lib/b.js'), 'utf8'), 'y');
});

test('script loading is read from index.html', () => {
  const {loading, inline} = scriptLoading(`<script src="./a.js"></script><script type="module" src="b.js"></script><link rel="modulepreload" href="c.js"><script>boot()</script>`);
  assert.deepEqual(loading, {'a.js': 'classic', 'b.js': 'module', 'c.js': 'module'});
  assert.equal(inline.length, 1);
});

test('esbuild-bundle of a classic asset that provides globals is refused; esbuild-transform keeps them', async () => {
  const site = await makeSite();
  const files = {'src/vendor.js': VENDOR, 'src/app.js': APP};
  const entrypoints = [{source: 'src/vendor.js', asset: 'vendor.js'}, {source: 'src/app.js', asset: 'app.js'}];
  for (const [kind, ok] of [['esbuild-bundle', false], ['esbuild-transform', true], ['copy', true]]) {
    const project = {files, entrypoints, build: {kind}, manifest: {}};
    const src = await tmp('sp-src-'), out = await tmp('sp-out-');
    await materializeProject(project, src);
    const built = await buildProject(project, src, site, out);
    assert.equal(built.ok, ok, kind + ': ' + built.error);
    if (!ok) assert.match(built.error, /classic_globals_hidden_by_iife:vendor\.js no longer provides CounterLib/);
    else assert.deepEqual((await fs.readdir(out)).sort(), ['app.js', 'index.html', 'styles.css', 'vendor.js']);
  }
  // A missing deployed asset is a build failure, not silently served from the site.
  const partial = {files: {'src/app.js': APP}, entrypoints: [{source: 'src/app.js', asset: 'app.js'}], build: {kind: 'copy'}, manifest: {}};
  const src = await tmp('sp-src-'), out = await tmp('sp-out-');
  await materializeProject(partial, src);
  assert.match((await buildProject(partial, src, site, out)).error, /deployed_assets_not_produced:vendor\.js/);
});

test('typecheck: not_applicable for JS, fails on undeclared names/types, passes clean TS', async t => {
  const js = {files: {'a.js': 'x'}, entrypoints: [{source: 'a.js', asset: 'a.js'}], build: {kind: 'copy'}, manifest: {}};
  assert.equal((await typecheckProject(js, await tmp('sp-ts-'))).status, 'not_applicable');
  if (!typescriptVersion()) { t.skip('typescript not installed'); return; }
  const bad = {files: {'main.ts': 'import {Shape} from "./shape";\nconst s: Shape = {sides: 3};\nexport const out: MissingType = missingName(s);\n', 'shape.ts': 'export interface Shape { sides: number }\n'},
    entrypoints: [{source: 'main.ts', asset: 'app.js'}], build: {kind: 'esbuild-bundle'}, manifest: {}};
  const dir = await tmp('sp-ts-');
  await materializeProject(bad, dir);
  const failed = await typecheckProject(bad, dir);
  assert.equal(failed.status, 'fail');
  assert.deepEqual(failed.undeclared.map(d => d.code).sort(), [2304, 2304]);
  const good = {...bad, files: {...bad.files, 'main.ts': 'import {Shape} from "./shape";\nconst s: Shape = {sides: 3};\nexport const out: number = s.sides * 2;\ndocument.title = String(out);\n'}};
  const dir2 = await tmp('sp-ts-');
  await materializeProject(good, dir2);
  assert.equal((await typecheckProject(good, dir2)).status, 'pass');
});

test('project restoration: controls score zero, descriptive renames score', async () => {
  const site = await minifiedSite();
  const compiled = await fs.readFile(path.join(site, 'app.js'), 'utf8');
  const identity = assetRestoration(compiled, [{file: 'src/app.js', code: compiled}], {asset: 'app.js'});
  assert.equal(identity.renameCoverage, 0); assert.equal(identity.formattingOnly, true); assert.equal(identity.descriptiveNewNames, 0);
  const formatted = (await formatterProject(site)).files['src/app.js'];
  assert.notEqual(formatted, compiled);
  const formatter = assetRestoration(compiled, [{file: 'src/app.js', code: formatted}], {asset: 'app.js'});
  assert.equal(formatter.renameCoverage, 0); assert.equal(formatter.formattingOnly, true); assert.equal(formatter.descriptiveNewNames, 0);
  // The original (descriptive) source restores the minified asset's mangled bindings.
  const restored = assetRestoration(compiled, [{file: 'src/app.js', code: APP}], {asset: 'app.js'});
  assert.equal(restored.formattingOnly, false);
  assert.ok(restored.mangledBindings > 0 && restored.renameCoverage > 0.5, JSON.stringify(restored));
});

test('identity and formatter controls pass behavior with zero restoration (Chromium)', async t => {
  const browser = await launch();
  if (browser.error) { t.skip('Chromium unavailable: ' + browser.error); return; }
  try {
    for (const site of [await makeSite(), await minifiedSite()]) {
      const reference = await replaySite(browser, site, FIXTURE);
      assert.deepEqual(reference.errors, []);
      assert.deepEqual(reference.observations, [{before: '0', after: '1'}, {before: 'Other: 0', after: 'Other: 2'}, {before: '1', after: '1'}]);
      for (const project of [await identityProject(site), await formatterProject(site)]) {
        const result = await evaluateProject(project, {site, fixture: FIXTURE, browser, reference, workDir: await tmp('sp-eval-'), ownership: {'app.js': 'first-party', 'vendor.js': 'vendor'}});
        assert.equal(result.ok, true, JSON.stringify(result.stages));
        for (const stage of ['schema', 'syntax', 'linkage', 'build', 'behavior', 'restoration']) assert.equal(result.stages[stage].status, 'pass', stage);
        assert.equal(result.stages.typecheck.status, 'not_applicable');
        const restoration = result.stages.restoration;
        // Undefined (null) only when the compiled input has no mangled bindings at all.
        assert.equal(restoration.overall.renameCoverage, restoration.overall.mangledBindings ? 0 : null);
        assert.equal(restoration.overall.descriptiveRenames, 0);
        assert.equal(restoration.formattingOnly, true);
        assert.equal(restoration.claimsRestoration, false);
        assert.equal(restoration.byOwnership['first-party'].descriptiveRenames, 0);
      }
      // A behavior-breaking candidate fails at behavior, not later.
      const broken = await identityProject(site);
      broken.files['src/app.js'] = broken.files['src/app.js'].replace(/,\s*1\)/, ',3)');
      const result = await evaluateProject(broken, {site, fixture: FIXTURE, browser, reference, workDir: await tmp('sp-eval-')});
      assert.equal(result.failedAt, 'behavior');
      assert.equal(result.stages.restoration.status, 'not_run');
    }
  } finally { await browser.close(); }
});

test('natural source forms: helper modules with named/default exports are bundled and replayed (Chromium)', async t => {
  const browser = await launch();
  if (browser.error) { t.skip('Chromium unavailable: ' + browser.error); return; }
  try {
    const site = await minifiedSite();
    const reference = await replaySite(browser, site, FIXTURE);
    const project = {
      files: {
        'vendor/counter-lib.js': VENDOR,
        'src/storage.js': `const STORAGE_KEY = 'tiny-count';\nexport function loadCount() { return Number(localStorage.getItem(STORAGE_KEY) || 0); }\nexport function saveCount(value) { localStorage.setItem(STORAGE_KEY, String(value)); }\n`,
        'src/render.js': `export default function renderCounters(state) {\n  document.getElementById('count').textContent = String(state.count);\n  document.getElementById('other').textContent = CounterLib.format('Other', state.clicks);\n}\n`,
        'src/main.js': `import {loadCount, saveCount} from './storage.js';\nimport renderCounters from './render.js';\nconst state = {count: loadCount(), clicks: 0};\ndocument.getElementById('btn').addEventListener('click', () => { state.count = CounterLib.increment(state.count, 1); saveCount(state.count); renderCounters(state); });\ndocument.getElementById('btn2').addEventListener('click', () => { state.clicks = CounterLib.increment(state.clicks, 2); renderCounters(state); });\nrenderCounters(state);\n`,
      },
      entrypoints: [{source: 'vendor/counter-lib.js', asset: 'vendor.js', kind: 'copy'}, {source: 'src/main.js', asset: 'app.js'}],
      build: {kind: 'esbuild-bundle'}, manifest: {},
    };
    const result = await evaluateProject(project, {site, fixture: FIXTURE, browser, reference, workDir: await tmp('sp-eval-'), ownership: {'app.js': 'first-party', 'vendor.js': 'vendor'}});
    assert.equal(result.ok, true, JSON.stringify(result.stages));
    const app = result.stages.restoration.perAsset.find(a => a.asset === 'app.js');
    assert.equal(app.candidateFiles, 3);
    assert.equal(app.formattingOnly, false);
    assert.ok(app.renameCoverage > 0, JSON.stringify(app));
    // Unresolved helper import fails linkage before build.
    const broken = structuredClone(project);
    broken.files['src/main.js'] = broken.files['src/main.js'].replace('./render.js', './missing.js');
    const failed = await evaluateProject(broken, {site, fixture: FIXTURE, browser, reference, workDir: await tmp('sp-eval-')});
    assert.equal(failed.failedAt, 'linkage');
    assert.match(failed.stages.linkage.problems[0], /unresolved_import:src\/main\.js -> \.\/missing\.js/);
  } finally { await browser.close(); }
});
