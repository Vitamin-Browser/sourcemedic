/**
 * Scope-aware context audit and per-row dispositions (plan section B2).
 *
 * Every training/dev row is re-resolved against its full emitted chunk: the
 * supplied compiled units are located by hash and byte span, every free
 * reference is classified by binding identity, and omitted local definitions
 * are closed with the existing dependency expansion under the same budget the
 * stress extractor uses. Nothing here reads authored source or maps; targets
 * are only measured for size.
 *
 * Offline: no model calls. The sealed held-out split is refused, not opened.
 *
 *   node research/scripts/audit_source_context.mjs \
 *     --dataset .local/oss-wave-v1/dataset --wave .local/oss-wave-v1 \
 *     --output .local/source-context-audit-v1 [--splits train,dev]
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {parse} from '@babel/parser';
import traverseModule from '@babel/traverse';
import {indexCompiledContext} from '../compiled_context.mjs';
import {indexAsset, disposition} from '../context_graph.mjs';
const traverse = traverseModule.default || traverseModule;
const root = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const args = process.argv.slice(2), option = (name, fallback = null) => args.includes('--' + name) ? args[args.indexOf('--' + name) + 1] : fallback;
const datasetDir = path.resolve(option('dataset', path.join(root, '.local/oss-wave-v1/dataset')));
const waveDir = path.resolve(option('wave', path.join(root, '.local/oss-wave-v1')));
const outputDir = path.resolve(option('output', path.join(root, '.local/source-context-audit-v1')));
const splits = option('splits', 'train,dev').split(','), onlyFamily = option('family');
if (splits.includes('heldout')) throw Error('The sealed held-out split is not opened by this audit');
for (const split of splits) if (!['train', 'dev'].includes(split)) throw Error('Unknown split ' + split);
const BUDGET = {maxChars: 32000, maxUnits: 128}, ASSET_BOUND = 40 * 1024 * 1024;

const manifest = JSON.parse(fs.readFileSync(path.join(datasetDir, 'manifest.json'), 'utf8'));
const rows = [];
for (const split of splits) {
  const file = path.join(datasetDir, split + '.jsonl'), bytes = fs.readFileSync(file);
  if (sha(bytes) !== manifest.splits[split].sha256) throw Error('Dataset hash changed: ' + split);
  for (const line of bytes.toString().split('\n')) if (line) rows.push(JSON.parse(line));
}

// ---- pair index: (repo, path, start, end, chunk hash, kind, profile) ------------------
const PROFILE_DIR = {'native-production': 'native'};
const pairFiles = [];
const pairIndex = new Map();
const key = (repo, file, start, end, chunk, kind, profile) => [repo, file, start, end, chunk, kind, profile].join('|');
function loadPairs(directory) {
  for (const name of fs.readdirSync(directory)) {
    const m = /^pairs-(.+)\.jsonl$/.exec(name); if (!m) continue;
    const full = path.join(directory, name); pairFiles.push({file: path.relative(waveDir, full), sha256: sha(fs.readFileSync(full))});
    for (const line of fs.readFileSync(full, 'utf8').split('\n')) {
      if (!line) continue;
      const p = JSON.parse(line);
      const k = key(p.repo, p.authoredPath, p.authoredStart, p.authoredEnd, p.compiledChunkSha256, p.unitKind, p.profile);
      const list = pairIndex.get(k) ?? []; list.push({pair: p, directory}); pairIndex.set(k, list);
    }
  }
}
if (onlyFamily) rows.splice(0, rows.length, ...rows.filter(r => r.family === onlyFamily));
const families = [...new Set(rows.map(r => r.family))];
for (const family of families) loadPairs(path.join(waveDir, 'apps', family.toLowerCase().replace('/', '__')));

// ---- locate each row's pair -----------------------------------------------------------
const userOf = row => JSON.parse(row.messages.find(m => m.role === 'user').content);
const targetOf = row => JSON.parse(row.messages.at(-1).content);
const jobs = [], results = new Map();
for (const row of rows) {
  const p = row.provenance, user = userOf(row);
  const record = {id: row.id, split: row.split, family: row.family, task: row.task_type, role: row.learning_role ?? 'source',
    profile: p.compiler_profile ?? p.profile, exampleWeight: row.example_weight,
    promptChars: row.messages[1].content.length, targetChars: row.messages.at(-1).content.length};
  results.set(row.id, record);
  const k = key(p.upstream ?? row.family, p.source_file ?? p.authoredPath, p.source_start ?? p.authoredStart, p.source_end ?? p.authoredEnd,
    p.compiled_sha256 ?? p.compiledChunkSha256, row.task_type, record.profile);
  const supplied = user.compiled_units.map(u => u.code).sort().join('\0');
  const candidates = (pairIndex.get(k) ?? []).filter(c => c.pair.compiled.map(u => u.code).sort().join('\0') === supplied);
  if (!candidates.length) { record.problems = [(pairIndex.get(k) ?? []).length ? 'supplied_units_differ_from_pair' : 'no_matching_pair_row']; continue; }
  if (candidates.length > 1 && new Set(candidates.map(c => sha(JSON.stringify(c.pair.compiled)))).size > 1) { record.problems = ['ambiguous_pair_rows']; continue; }
  const {pair, directory} = candidates[0];
  jobs.push({row, record, pair, directory, user});
}

// ---- legacy method, for agreement with the earlier audit --------------------------------
const LEGACY = new Set([...Object.getOwnPropertyNames(globalThis), 'window', 'document', 'navigator', 'location', 'history', 'localStorage', 'sessionStorage',
  'self', 'global', 'globalThis', 'console', 'fetch', 'Request', 'Response', 'Headers', 'URL', 'URLSearchParams', 'HTMLElement', 'Element', 'Node', 'Event', 'CustomEvent',
  'MouseEvent', 'KeyboardEvent', 'MutationObserver', 'ResizeObserver', 'IntersectionObserver', 'DOMParser', 'File', 'FileReader', 'Blob', 'FormData', 'WebSocket', 'Worker',
  'Image', 'Audio', 'requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'atob', 'btoa', 'performance', 'crypto',
  'queueMicrotask', 'structuredClone', 'undefined', 'module', 'exports', 'require', '__dirname', '__filename']);
function legacyMissing(user) {
  try {
    const fragments = user.compiled_units.map(({code}, index) => { try { parse(code, {sourceType: 'unambiguous'}); return code; } catch { return `const __audit_carrier_${index}=(${code});`; } });
    const ast = parse([...(user.public_imports ?? []), ...fragments].join('\n;\n'), {sourceType: 'unambiguous', allowReturnOutsideFunction: true});
    let missing = false;
    traverse(ast, {ReferencedIdentifier(path) { if (!path.scope.hasBinding(path.node.name, true) && !LEGACY.has(path.node.name)) missing = true; }});
    return missing;
  } catch { return null; }
}

// ---- analyze per chunk --------------------------------------------------------------------
const byChunk = new Map();
for (const job of jobs) {
  const profileDir = PROFILE_DIR[job.record.profile] ?? job.record.profile;
  const buildFile = profileDir === 'native' ? path.join(job.directory, 'build.json') : path.join(job.directory, 'profiles', profileDir, 'build.json');
  const capture = profileDir === 'native' ? JSON.parse(fs.readFileSync(buildFile, 'utf8')).capture : path.join(job.directory, 'profiles', profileDir, 'capture');
  const asset = job.pair.compiled[0].asset;
  const chunkPath = path.join(capture, asset);
  if (job.pair.compiled.some(u => u.asset !== asset)) { job.record.problems = ['multi_asset_units']; continue; }
  const list = byChunk.get(chunkPath) ?? []; list.push(job); byChunk.set(chunkPath, list);
}
let done = 0;
for (const [chunkPath, group] of byChunk) {
  const mark = () => { if (++done % 25 === 0) console.error(JSON.stringify({chunks: done, of: byChunk.size})); };
  let code;
  try { code = fs.readFileSync(chunkPath, 'utf8'); } catch { for (const j of group) j.record.problems = ['chunk_missing']; mark(); continue; }
  const chunkHash = sha(code);
  let index = null, indexError = null, collect = null, collectError = null;
  try { index = indexAsset(code, {maxBytes: ASSET_BOUND}); } catch (error) { indexError = error.message; }
  for (const {row, record, pair, user} of group) {
    const problems = [];
    if (chunkHash !== (row.provenance.compiled_sha256 ?? row.provenance.compiledChunkSha256)) problems.push('chunk_hash_mismatch');
    if (!pair.compiled.every(u => code.slice(u.start, u.end) === u.code)) problems.push('unit_span_text_mismatch');
    // An asset beyond the analyzer bound is a tool limit, not an alignment defect:
    // it is deferred to staged graph requests with its reason recorded.
    const bound = indexError === 'asset_index_bound';
    if (indexError && !bound) problems.push(indexError.split(':')[0]);
    const legacy = legacyMissing(userOf(row));
    record.legacyMissingBindings = legacy;
    if (problems.length) { record.problems = problems; continue; }
    if (bound) { Object.assign(record, {disposition: 'staged_graph', reasons: ['asset_index_bound'], suppliedUnits: pair.compiled.length}); continue; }
    const spans = pair.compiled.map(u => ({start: u.start, end: u.end}));
    const analysis = index.analyze(spans);
    let closure = null;
    if (analysis.omittedLocal.length) {
      if (!collect && !collectError) { try { collect = indexCompiledContext(code, {maxBytes: ASSET_BOUND}); } catch (error) { collectError = error.message; } }
      closure = collect ? collect(spans.map(s => ({...s})), BUDGET) : {ok: false, reason: collectError};
    }
    const verdict = disposition({analysis, closure});
    Object.assign(record, verdict, {
      suppliedUnits: pair.compiled.length, suppliedChars: pair.compiled.reduce((s, u) => s + u.code.length, 0),
      counts: analysis.counts, omittedLocalDefinitions: analysis.omittedLocal.length,
      omittedScopes: analysis.omittedLocal.reduce((o, x) => (o[x.scope] = (o[x.scope] || 0) + 1, o), {}),
      omittedKinds: analysis.omittedLocal.reduce((o, x) => (o[x.kind] = (o[x.kind] || 0) + 1, o), {}),
      importBindings: analysis.imports.length, unknownGlobals: analysis.unknownGlobals.map(g => g.name),
      closure: closure ? {ok: closure.ok, reason: closure.reason ?? null, units: closure.units?.length ?? null, chars: closure.chars ?? null} : null,
    });
  }
  mark();
}

// ---- aggregate ----------------------------------------------------------------------------
for (const record of results.values()) if (!record.disposition) { record.disposition = 'uncertain'; record.reasons = record.problems ?? ['unprocessed']; }
const all = [...results.values()];
const weights = {rows: () => 1, chars: r => r.promptChars + r.targetChars, lossMass: r => r.split === 'train' ? r.exampleWeight : 0};
const DISPOSITIONS = ['supported_local', 'linkable', 'staged_graph', 'needs_interface', 'uncertain'];
function tally(records) {
  const out = {};
  for (const [name, weight] of Object.entries(weights)) {
    const total = records.reduce((s, r) => s + weight(r), 0), part = {total};
    for (const d of DISPOSITIONS) part[d] = records.filter(r => r.disposition === d).reduce((s, r) => s + weight(r), 0);
    out[name] = part;
  }
  const apps = [...new Set(records.map(r => r.family))];
  out.appMacroFraction = Object.fromEntries(DISPOSITIONS.map(d => [d, apps.length ? apps.reduce((s, f) => {
    const rs = records.filter(r => r.family === f); return s + rs.filter(r => r.disposition === d).length / rs.length;
  }, 0) / apps.length : null]));
  out.apps = apps.length;
  return out;
}
const group = (records, fn) => Object.fromEntries([...new Set(records.map(fn))].sort().map(k => [k, tally(records.filter(r => fn(r) === k))]));
const counted = records => {
  const parsed = records.filter(r => r.legacyMissingBindings !== null && r.legacyMissingBindings !== undefined && r.counts);
  const agree = parsed.filter(r => Boolean(r.legacyMissingBindings) === Boolean(r.omittedLocalDefinitions || r.unknownGlobals?.length));
  return {rows: parsed.length, legacyFlagged: parsed.filter(r => r.legacyMissingBindings).length,
    scopeAwareFlagged: parsed.filter(r => r.omittedLocalDefinitions || r.unknownGlobals?.length).length, agree: agree.length,
    legacyOnly: parsed.filter(r => r.legacyMissingBindings && !(r.omittedLocalDefinitions || r.unknownGlobals?.length)).length,
    scopeAwareOnly: parsed.filter(r => !r.legacyMissingBindings && (r.omittedLocalDefinitions || r.unknownGlobals?.length)).length};
};
const names = new Map();
for (const r of all) for (const n of r.unknownGlobals ?? []) names.set(n, (names.get(n) || 0) + 1);
const kinds = {};
for (const r of all) for (const [k, n] of Object.entries(r.omittedKinds ?? {})) kinds[k] = (kinds[k] || 0) + n;
const scopes = {};
for (const r of all) for (const [k, n] of Object.entries(r.omittedScopes ?? {})) scopes[k] = (scopes[k] || 0) + n;
const reasons = {};
for (const r of all) for (const x of r.reasons ?? []) reasons[x] = (reasons[x] || 0) + 1;
const fingerprints = Object.fromEntries(['research/scripts/audit_source_context.mjs', 'research/context_graph.mjs', 'research/compiled_context.mjs', 'research/package-lock.json']
  .map(f => [f, sha(fs.readFileSync(path.join(root, f)))]));
const summary = {
  schema: 'sourcemedic.source-context-audit.v1', contextSchema: 'oss-source-context-v3', date: new Date().toISOString().slice(0, 10),
  purpose: 'Scope-aware context dispositions for every non-sealed row; offline, no model calls, no authored text or maps read',
  datasetRevision: manifest.dataset_revision ?? null, datasetSplitSha256: Object.fromEntries(splits.map(s => [s, manifest.splits[s].sha256])),
  splitsAudited: splits, heldoutOpened: false, budget: BUDGET, modelCalls: 0,
  dispositions: {supported_local: 'All non-ambient references supplied or resolved by supplied import declarations',
    linkable: 'Omitted local definitions exist and their closure fits the budget: reassemble as linked context',
    staged_graph: 'Omitted definitions exist and the closure exceeds the budget or asset bound: staged graph requests',
    needs_interface: 'Unknown runtime names remain and no local definition is omitted: declare an interface or defer',
    uncertain: 'Scope or alignment could not be established; excluded from active training with the recorded reason'},
  rows: all.length, overall: tally(all), bySplit: group(all, r => r.split), byTask: group(all, r => r.task), byProfile: group(all, r => r.profile),
  byRole: group(all, r => r.role), byApp: group(all, r => r.family),
  legacyAgreement: {all: counted(all), native: counted(all.filter(r => r.profile === 'native-production'))},
  omittedDefinitionKinds: kinds, omittedDefinitionScopes: scopes, reasons,
  unknownRuntimeNames: [...names].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([name, rows]) => ({name, rows})),
  closure: {units: all.filter(r => r.closure?.ok).map(r => r.closure.units), chars: all.filter(r => r.closure?.ok).map(r => r.closure.chars)},
  pairFiles, fingerprints, node: process.version,
};
const stat = xs => { const s = [...xs].sort((a, b) => a - b), q = p => s[Math.min(s.length - 1, Math.floor(p * s.length))]; return s.length ? {n: s.length, median: q(.5), p90: q(.9), max: s.at(-1)} : {n: 0}; };
summary.closure = {linkedRows: summary.closure.chars.length, units: stat(summary.closure.units), chars: stat(summary.closure.chars)};
fs.mkdirSync(outputDir, {recursive: true});
fs.writeFileSync(path.join(outputDir, 'dispositions.jsonl'), all.map(r => JSON.stringify(r)).join('\n') + '\n');
fs.writeFileSync(path.join(outputDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
console.log(JSON.stringify({output: outputDir, rows: summary.rows, overall: summary.overall.rows, byTask: Object.fromEntries(Object.entries(summary.byTask).map(([k, v]) => [k, v.rows])),
  legacyAgreement: summary.legacyAgreement.all, closure: summary.closure}, null, 2));
