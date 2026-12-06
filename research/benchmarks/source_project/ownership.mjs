/**
 * First-party / vendor ownership of deployed synthetic assets, derived from the
 * private build provenance in fixtures/v1/apps/<id> (package.json, build
 * scripts, src/ and node_modules/). Grading-side only: these labels must never
 * be placed into candidate inputs, prompts or build scaffolds.
 *
 * Attribution methods (every byte claim is checked against the app directory):
 *   esbuild-sections  esbuild (incl. the Angular builder, unminified) writes a
 *                     `// <path>` comment before each input module. A header
 *                     counts only if <path> exists in the app directory;
 *                     node_modules/ paths are vendor, other app paths first-party.
 *                     Bytes before the first header (bundle wrapper, runtime
 *                     helpers) and export trailers are toolchain bytes.
 *   concat-headers    concatenation builds with per-file header comments; each
 *                     segment must contain the named file's text.
 *   verbatim          the asset (or a prefix of it) equals a node_modules file.
 *   elm-names         raw `elm make` output: top-level declarations are
 *                     attributed by Elm's generated name prefixes.
 *   build-config      rollup/vite output without module markers: the label comes
 *                     from the build configuration; bytes are not attributed.
 *   unknown           provenance could not be established.
 * A label is `mixed` whenever both first-party and vendor bytes are attributed.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import {parse} from '@babel/parser';
import {sha256, listFiles} from './project_harness.mjs';

export const OWNERSHIP_VERSION = 'synthetic-ownership-v1';
export const LABELS = Object.freeze(['first-party', 'vendor', 'mixed', 'unknown']);

/**
 * Per-app provenance for assets that are not esbuild-section bundles. Derived
 * by reading each app's build script; every entry is verified mechanically below.
 */
export const APP_PROVENANCE = Object.freeze({
  'claims-knockout': {'vendor.js': {method: 'verbatim', file: 'node_modules/knockout/build/output/knockout-latest.js', source: 'scripts/build.mjs copies the knockout dist file'}},
  'hotel-jquery': {
    'vendor.js': {method: 'verbatim', file: 'node_modules/jquery/dist/jquery.js', source: 'scripts/build.mjs copies the jQuery dist file'},
    'app.js': {method: 'concat-headers', pattern: /^\/\* ---- (.+?) ---- \*\/$/gm, base: 'src/js', source: 'scripts/build.mjs joins src/js/**/*.js with per-file headers'},
  },
  'fieldservice-amd': {
    'vendor.js': {method: 'verbatim', file: 'node_modules/handlebars/dist/handlebars.runtime.js', prefix: true, suffixLabel: 'first-party', source: 'scripts/build.mjs: handlebars runtime dist + one-line window.__handlebarsRuntime glue'},
    'app.js': {method: 'concat-headers', pattern: /^\/\* ---- (.+?) ---- \*\/$/gm, base: 'src/js', generated: {prefix: 'generated templates/', base: 'src/templates'},
      source: 'scripts/build.mjs joins src/js/**/*.js and appends Handlebars-precompiled first-party templates'},
  },
  'hospital-angularjs': {'vendor.js': {method: 'concat-headers', pattern: /^\/\* vendor: (.+?) \*\/$/gm, base: 'node_modules', label: 'vendor', source: 'build.mjs joins angular, angular-sanitize and angular-ui-router dist files'}},
  'genealogy-elm': {'app-elm.js': {method: 'elm-names', source: 'scripts/build.mjs runs elm make src/elm/Main.elm (no --optimize)'}},
  'legal-vue2': {stdinGlue: {'_entry.js': 'build.mjs vendor stdin entry (sourcefile _entry.js) that assigns window.SMVendor'}},
  'festival-svelte': {
    'app.js': {method: 'build-config', label: 'first-party', evidence: ['FestivalVendor'], source: 'build.mjs (vite, configFile:false): svelte externalized to the FestivalVendor global'},
    'vendor.js': {method: 'build-config', label: 'mixed', evidence: ['FestivalVendor'], source: 'build.mjs: src/vendor.js bundles svelte runtime and builds globalThis.FestivalVendor (first-party glue)'},
  },
  'vetclinic-vue': {
    'app.js': {method: 'build-config', label: 'first-party', source: 'vite.config.js SM_PART=app: vue, vue-router, pinia external (globals Vue, VueRouter, Pinia)'},
    'vendor.js': {method: 'build-config', label: 'mixed', evidence: ['globalThis.Vue'], source: 'vite.config.js SM_PART=vendor: src/vendor-entry.js bundles vue/vue-router/pinia and assigns globals (first-party glue)'},
  },
  'trading-solid': {
    // The configured canary banner is absent from both deployed files, so the
    // current config is not byte-verified; the iife signatures match it.
    'app.js': {method: 'build-config', label: 'first-party', evidence: ['(function(web, router, solidJs, store) {'], caveat: 'configured canary banner absent from deployed bytes',
      source: 'vite.config.js lib iife: solid-js, solid-js/web, solid-js/store, @solidjs/router external (SolidVendor.*)'},
    'vendor.js': {method: 'build-config', label: 'mixed', evidence: ['var SolidVendor = (function(exports) {'], caveat: 'configured canary banner absent from deployed bytes',
      source: 'vite.vendor.config.js lib iife SolidVendor from src/vendor.js (first-party re-export glue around solid-js)'},
  },
});

const exists = async file => { try { await fs.access(file); return true; } catch { return false; } };
const emptyBytes = () => ({firstParty: 0, vendor: 0, toolchain: 0, unattributed: 0});
const labelFor = (bytes, fallback = 'unknown') => bytes.firstParty && bytes.vendor ? 'mixed' : bytes.firstParty ? 'first-party' : bytes.vendor ? 'vendor' : fallback;
const pathLabel = rel => rel.startsWith('node_modules/') ? 'vendor' : 'first-party';

/** esbuild `// path` module markers, validated against the app directory. */
async function esbuildSections(text, appDir, stdinGlue = {}) {
  const headers = [];
  const rejected = new Map();
  for (const match of text.matchAll(/^[ \t]*\/\/ ([^\s]+\.[A-Za-z0-9]+)[ \t]*$/gm)) {
    const rel = match[1];
    if (Object.hasOwn(stdinGlue, rel)) { headers.push({offset: match.index, rel, label: 'first-party', glue: stdinGlue[rel]}); continue; }
    if (rel.includes('..') || rel.startsWith('/')) { rejected.set(rel, (rejected.get(rel) || 0) + 1); continue; }
    if (await exists(path.join(appDir, rel))) headers.push({offset: match.index, rel, label: pathLabel(rel)});
    else rejected.set(rel, (rejected.get(rel) || 0) + 1);
  }
  if (!headers.length) return null;
  const bytes = emptyBytes();
  const buf = Buffer.from(text);
  const byteOffset = offset => Buffer.byteLength(text.slice(0, offset));
  const starts = headers.map(h => byteOffset(h.offset));
  bytes.toolchain += starts[0];
  const packages = {}, firstPartyFiles = new Set();
  for (let i = 0; i < headers.length; i++) {
    let end = i + 1 < headers.length ? starts[i + 1] : buf.length;
    if (i + 1 === headers.length) {
      // Trailing bundle wrapper / ESM export clause after the last module.
      const tail = buf.subarray(starts[i], end).toString();
      const trailer = /\n(?:\}\)\(\);?|export \{[\s\S]*?\};?|\s)*\s*$/.exec(tail);
      if (trailer) { const t = Buffer.byteLength(trailer[0]); bytes.toolchain += t; end -= t; }
    }
    const size = end - starts[i];
    if (headers[i].label === 'vendor') {
      bytes.vendor += size;
      const parts = headers[i].rel.split('/');
      const pkg = parts[1]?.startsWith('@') ? parts.slice(1, 3).join('/') : parts[1];
      packages[pkg] = (packages[pkg] || 0) + size;
    } else { bytes.firstParty += size; firstPartyFiles.add(headers[i].rel); }
  }
  return {bytes, sections: headers.length, firstPartyFiles: firstPartyFiles.size, vendorPackages: packages,
    rejectedMarkers: rejected.size ? Object.fromEntries([...rejected].slice(0, 10)) : undefined,
    glue: headers.filter(h => h.glue).map(h => ({file: h.rel, note: h.glue}))};
}

async function concatHeaders(text, appDir, spec) {
  const matches = [...text.matchAll(spec.pattern)];
  if (!matches.length) return {error: 'no concatenation headers found'};
  const bytes = emptyBytes();
  const byteOffset = offset => Buffer.byteLength(text.slice(0, offset));
  bytes.toolchain += byteOffset(matches[0].index);
  let verified = 0, generated = 0;
  const failures = [];
  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].index, end = i + 1 < matches.length ? matches[i + 1].index : text.length;
    const segment = text.slice(start + matches[i][0].length, end);
    const size = byteOffset(end) - byteOffset(start);
    const name = matches[i][1];
    let label = null;
    if (spec.generated && name.startsWith(spec.generated.prefix)) {
      const stem = name.slice(spec.generated.prefix.length);
      const dir = path.join(appDir, spec.generated.base);
      const candidates = (await fs.readdir(dir).catch(() => [])).filter(f => f.replace(/\.[^.]+$/, '') === stem);
      if (candidates.length || stem === 'index') { label = 'first-party'; generated++; }
      else failures.push(name);
    } else {
      const file = path.join(appDir, spec.base, name);
      const content = await fs.readFile(file, 'utf8').catch(() => null);
      if (content !== null && segment.includes(content.trimEnd())) { label = spec.label || pathLabel(path.posix.join(spec.base, name)); verified++; }
      else failures.push(name);
    }
    if (label === 'vendor') bytes.vendor += size; else if (label) bytes.firstParty += size; else bytes.unattributed += size;
  }
  return {bytes, sections: matches.length, verifiedSegments: verified, generatedSegments: generated, unverifiedSegments: failures.slice(0, 10), unverifiedCount: failures.length};
}

async function verbatim(text, appDir, spec) {
  const content = await fs.readFile(path.join(appDir, spec.file), 'utf8').catch(() => null);
  if (content === null) return {error: 'provenance file missing: ' + spec.file};
  const bytes = emptyBytes();
  if (text === content) { bytes.vendor = Buffer.byteLength(text); return {bytes, verified: 'identical'}; }
  if (spec.prefix && text.startsWith(content)) {
    bytes.vendor = Buffer.byteLength(content);
    const suffix = Buffer.byteLength(text) - bytes.vendor;
    if (spec.suffixLabel === 'first-party') bytes.firstParty = suffix; else bytes.unattributed = suffix;
    return {bytes, verified: 'prefix', suffixBytes: suffix};
  }
  return {error: 'asset does not match ' + spec.file};
}

/** Elm names: $author$project$* first-party; $<pkg>$* package code and _Kernel_* runtime are vendor. */
function elmNames(text) {
  const ast = parse(text, {sourceType: 'script', errorRecovery: false});
  const bytes = emptyBytes();
  const total = Buffer.byteLength(text);
  // Body of the `(function(scope){ ... }(this));` wrapper.
  const wrapper = ast.program.body.find(s => s.type === 'ExpressionStatement');
  const fn = wrapper?.expression?.callee ?? wrapper?.expression?.expression?.callee;
  const body = fn?.body?.body;
  if (!body) return {error: 'elm wrapper not found'};
  const counts = {firstParty: 0, package: 0, kernel: 0, other: 0};
  const packages = {};
  const classify = name => {
    if (/^\$author\$project\$/.test(name)) return 'firstParty';
    const pkg = /^\$([a-z0-9-_]+)\$([a-z0-9-_]+)\$/i.exec(name);
    if (pkg) { packages[pkg[1] + '/' + pkg[2]] = (packages[pkg[1] + '/' + pkg[2]] || 0) + 1; return 'package'; }
    if (/^_[A-Z][A-Za-z0-9]*_/.test(name) || /^[FA][2-9]$/.test(name) || name === 'F') return 'kernel';
    return null;
  };
  let attributed = 0;
  for (const statement of body) {
    const names = statement.type === 'FunctionDeclaration' ? [statement.id.name]
      : statement.type === 'VariableDeclaration' ? statement.declarations.map(d => d.id.name).filter(Boolean) : [];
    const kinds = new Set(names.map(classify));
    const size = Buffer.byteLength(text.slice(statement.start, statement.end));
    attributed += size;
    const kind = kinds.size === 1 ? [...kinds][0] : null;
    if (kind === 'firstParty') { bytes.firstParty += size; counts.firstParty++; }
    else if (kind === 'package' || kind === 'kernel') { bytes.vendor += size; counts[kind]++; }
    else { bytes.unattributed += size; counts.other++; }
  }
  bytes.toolchain += total - attributed;
  return {bytes, statements: counts, elmPackages: packages};
}

/** Ownership report for one app. */
export async function ownershipReport(appDir, siteDir, id = path.basename(appDir)) {
  const provenance = APP_PROVENANCE[id] || {};
  const files = (await listFiles(siteDir)).filter(f => /\.(m?js|cjs)$/.test(f));
  const assets = [];
  for (const asset of files) {
    const text = await fs.readFile(path.join(siteDir, asset), 'utf8');
    const total = Buffer.byteLength(text);
    const spec = provenance[asset];
    let row = {asset, bytes: total, sha256: sha256(text)};
    let result;
    if (spec?.method === 'verbatim') result = {method: 'verbatim', ...(await verbatim(text, appDir, spec))};
    else if (spec?.method === 'concat-headers') result = {method: 'concat-headers', ...(await concatHeaders(text, appDir, spec))};
    else if (spec?.method === 'elm-names') { try { result = {method: 'elm-names', ...elmNames(text)}; } catch (error) { result = {method: 'elm-names', error: error.message.split('\n')[0]}; } }
    else if (spec?.method === 'build-config') {
      const missing = (spec.evidence || []).filter(e => !text.includes(e));
      result = missing.length ? {method: 'build-config', error: 'config evidence absent: ' + missing.join(',')}
        : {method: 'build-config', bytes: {...emptyBytes(), unattributed: total}, configLabel: spec.label, verified: false};
    } else if (spec?.method === 'unknown') result = {method: 'unknown', error: spec.reason, configLabel: spec.configLabel};
    else {
      const sections = await esbuildSections(text, appDir, provenance.stdinGlue);
      result = sections ? {method: 'esbuild-sections', ...sections} : {method: 'unknown', error: 'no validated module markers and no declared provenance'};
    }
    if (result.error) row = {...row, method: result.method, label: 'unknown', reason: result.error, ...(result.configLabel ? {configLabel: result.configLabel} : {}), bytesBy: {...emptyBytes(), unattributed: total}};
    else {
      const {method, bytes, ...detail} = result;
      const label = method === 'build-config' ? spec.label : labelFor(bytes);
      row = {...row, method, label, bytesBy: bytes, ...detail, ...(spec?.source ? {provenance: spec.source} : {}), ...(spec?.caveat ? {caveat: spec.caveat} : {})};
      // A vendor bundle whose only first-party bytes are a small entry/glue module.
      if (label === 'mixed' && bytes.firstParty < 0.01 * (bytes.firstParty + bytes.vendor)) row.firstPartyGlueOnly = true;
      const sum = bytes.firstParty + bytes.vendor + bytes.toolchain + bytes.unattributed;
      if (sum !== total) row.byteAccountingError = {sum, total};
    }
    if (provenance.stdinGlue && row.method === 'esbuild-sections' && row.glue?.length) row.provenance = 'esbuild sections; stdin glue declared in build.mjs';
    assets.push(row);
  }
  const totals = emptyBytes();
  for (const a of assets) for (const k of Object.keys(totals)) totals[k] += a.bytesBy[k];
  const labels = Object.fromEntries(LABELS.map(l => [l, assets.filter(a => a.label === l).map(a => a.asset)]));
  const attributed = totals.firstParty + totals.vendor;
  return {
    app: id, version: OWNERSHIP_VERSION, gradingOnly: true, assets, totals,
    vendorShareOfAttributed: attributed ? totals.vendor / attributed : null,
    labels: Object.fromEntries(Object.entries(labels).map(([k, v]) => [k, v.length])),
    unknownAssets: labels.unknown, mixedAssets: labels.mixed,
    configOnlyAssets: assets.filter(a => a.method === 'build-config').map(a => a.asset),
  };
}

/** Asset → label map for evaluateProject (grading side). */
export const ownershipLabels = report => Object.fromEntries(report.assets.map(a => [a.asset, a.label]));
