/**
 * Build corrected-contract function rows (plan B1-B3) from the audited OSS pairs.
 *
 * For every train (or dev) function row whose audit disposition is supported_local
 * or linkable, this
 *   1. re-locates its pair and emitted chunk by hash and span,
 *   2. rebuilds the learner input from compiled evidence only: the primary carrier,
 *      its complete closure for linked rows, the public imports, and the exact names
 *      of every outside binding the unit uses (external_bindings),
 *   3. adapts the authored teacher so outside bindings take their emitted spelling,
 *      using the private source map (see benchmarks/source_project/teacher_adapt.mjs),
 *   4. makes TypeScript types conservative and verifies syntax, linkage and typecheck,
 *   5. records every deferral with its reason.
 *
 * Offline. The sealed held-out split is refused. Authored text, maps and chunks are
 * read from the private wave directory and never written into learner inputs; the
 * output is private (.local) because targets are authored-derived source.
 *
 *   node research/scripts/build_source_project_rows.mjs \
 *     --dataset .local/oss-wave-v1/dataset --audit .local/source-context-audit-v1 \
 *     --wave .local/oss-wave-v1 --output .local/source-project-rows-v1 [--splits train] [--family repo]
 *
 * JSX re-adaptation (additive; the default run is unchanged): pairs that earlier runs deferred as
 * `jsx_tag_needs_capitalized_binding` (a JSX tag naming an outside binding with a lowercase emitted spelling) can be
 * adapted with a capitalized local alias (`const Ce = ce;`, see teacher_adapt.mjs):
 *   --jsx-alias                 adapt such pairs instead of deferring them
 *   --only-deferred DIR[,DIR]   restrict to ids that deferred-*.jsonl files in DIR deferred for that reason
 *   --only-jsx-alias            write only rows whose target needed an alias (the rows that are new; others are
 *                               byte-identical to the existing rows)
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {TraceMap, traceSegment} from '@jridgewell/trace-mapping';
import {indexCompiledContext} from '../compiled_context.mjs';
import {indexAsset} from '../context_graph.mjs';
import {adaptTeacher} from '../benchmarks/source_project/teacher_adapt.mjs';

const root = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const args = process.argv.slice(2), option = (name, fallback = null) => args.includes('--' + name) ? args[args.indexOf('--' + name) + 1] : fallback;
const datasetDir = path.resolve(option('dataset', path.join(root, '.local/oss-wave-v1/dataset')));
const auditDir = path.resolve(option('audit', path.join(root, '.local/source-context-audit-v1')));
const waveDir = path.resolve(option('wave', path.join(root, '.local/oss-wave-v1')));
const outputDir = path.resolve(option('output', path.join(root, '.local/source-project-rows-v1')));
const splits = option('splits', 'train').split(','), onlyFamily = option('family');
const JSX_ALIAS = args.includes('--jsx-alias'), ONLY_JSX_ALIAS = args.includes('--only-jsx-alias'), onlyDeferred = option('only-deferred');
const JSX_DEFERRAL = 'adapt_references:jsx_tag_needs_capitalized_binding';
const deferredIds = onlyDeferred === null ? null : new Set(onlyDeferred.split(',').flatMap(dir => fs.readdirSync(path.resolve(dir)).filter(f => /^deferred.*\.jsonl$/.test(f))
  .flatMap(f => fs.readFileSync(path.join(path.resolve(dir), f), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(r => r.reason === JSX_DEFERRAL).map(r => r.id))));
if (splits.includes('heldout')) throw Error('The sealed held-out split is not opened');
const BUDGET = {maxChars: 32000, maxUnits: 128}, ASSET_BOUND = 40 * 1024 * 1024;
const PROFILE_DIR = {'native-production': 'native'};
const LOCAL_CONTEXT = 'complete emitted function carrier; every outside name it uses is an import or definition named in external_bindings';
const LINKED_CONTEXT = 'primary emitted carrier plus its complete lexical dependency closure; ambient runtime globals may remain';

const dispositions = new Map(fs.readFileSync(path.join(auditDir, 'dispositions.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).map(r => [r.id, r]));
const manifest = JSON.parse(fs.readFileSync(path.join(datasetDir, 'manifest.json'), 'utf8'));
const rows = [];
for (const split of splits) {
  const bytes = fs.readFileSync(path.join(datasetDir, split + '.jsonl'));
  if (sha(bytes) !== manifest.splits[split].sha256) throw Error('Dataset hash changed: ' + split);
  for (const line of bytes.toString().split('\n')) if (line) rows.push(JSON.parse(line));
}
const wanted = rows.filter(r => {
  const d = dispositions.get(r.id);
  return d && r.task_type === 'function' && (d.role ?? 'source') === 'source' && ['supported_local', 'linkable'].includes(d.disposition) && (!onlyFamily || r.family === onlyFamily) && (!deferredIds || deferredIds.has(r.id));
});

// ---- pair index -----------------------------------------------------------------------------
const pairIndex = new Map(), key = (repo, file, start, end, chunk, kind, profile) => [repo, file, start, end, chunk, kind, profile].join('|');
for (const family of [...new Set(wanted.map(r => r.family))]) {
  const directory = path.join(waveDir, 'apps', family.toLowerCase().replace('/', '__'));
  for (const name of fs.readdirSync(directory)) {
    if (!/^pairs-(.+)\.jsonl$/.test(name)) continue;
    for (const line of fs.readFileSync(path.join(directory, name), 'utf8').split('\n')) {
      if (!line) continue;
      const p = JSON.parse(line), k = key(p.repo, p.authoredPath, p.authoredStart, p.authoredEnd, p.compiledChunkSha256, p.unitKind, p.profile);
      const list = pairIndex.get(k) ?? []; list.push({pair: p, directory}); pairIndex.set(k, list);
    }
  }
}

// Authored name of a reference: the map's `names` entry when the build wrote one, otherwise the identifier
// found in the pinned authored file at the segment's original position (many builds map positions only).
const treeByRepo = new Map(), fileCache = new Map();
function authoredLines(repo, file) {
  if (!treeByRepo.has(repo)) treeByRepo.set(repo, JSON.parse(fs.readFileSync(path.join(waveDir, 'apps', repo.toLowerCase().replace('/', '__'), 'source.json'), 'utf8')).tree);
  const full = path.join(treeByRepo.get(repo), file);
  if (!fileCache.has(full)) fileCache.set(full, fs.existsSync(full) ? fs.readFileSync(full, 'utf8').split('\n') : null);
  return {file, lines: fileCache.get(full)};
}
function authoredNameAt(map, segment, authored) {
  // The authored text at the original position is authoritative: composed stress maps keep intermediate
  // minified spellings in `names`. Only when the position cannot be read does a `names` entry stand in.
  if (segment.length >= 4 && authored.lines) {
    const source = String(map.sources[segment[1]] ?? '').split('/').filter(x => x && x !== '..' && x !== '.');
    const wanted = authored.file.split('/');
    if (source.length && source.at(-1) === wanted.at(-1)) {
      const line = authored.lines[segment[2]];
      const m = line === undefined ? null : /^[A-Za-z_$][\w$]*/.exec(line.slice(segment[3]));
      if (m) return m[0];
    }
  }
  return segment.length >= 5 && segment[4] != null && map.names[segment[4]] ? map.names[segment[4]] : null;
}

const ledger = {considered: wanted.length, deferred: {}, adapted: 0, byContract: {}, typeRepl: 0, renamedRows: 0, unchangedRows: 0};
const defer = (record, reason, extra = {}) => { ledger.deferred[reason] = (ledger.deferred[reason] || 0) + 1; deferredRows.push({id: record.id, family: record.family, reason, ...extra}); };
const deferredRows = [], output = [];
const byChunk = new Map();
for (const row of wanted) {
  const p = row.provenance, profile = p.compiler_profile ?? p.profile, user = JSON.parse(row.messages[1].content), record = {id: row.id, family: row.family};
  const k = key(p.upstream, p.source_file, p.source_start, p.source_end, p.compiled_sha256, row.task_type, profile);
  const supplied = user.compiled_units.map(u => u.code).sort().join('\0');
  const candidates = (pairIndex.get(k) ?? []).filter(c => c.pair.compiled.map(u => u.code).sort().join('\0') === supplied);
  if (!candidates.length) { defer(record, 'no_matching_pair_row'); continue; }
  const {pair, directory} = candidates[0];
  const primaries = pair.compiled.filter(u => u.primary !== false);
  const asset = pair.compiled[0].asset;
  if (primaries.length !== 1) { defer(record, 'not_single_primary'); continue; }
  if (pair.compiled.some(u => u.asset !== asset)) { defer(record, 'multi_asset_units'); continue; }
  const profileDir = PROFILE_DIR[profile] ?? profile;
  const buildFile = profileDir === 'native' ? path.join(directory, 'build.json') : path.join(directory, 'profiles', profileDir, 'build.json');
  const build = JSON.parse(fs.readFileSync(buildFile, 'utf8'));
  const capture = profileDir === 'native' ? build.capture : path.join(directory, 'profiles', profileDir, 'capture');
  const maps = profileDir === 'native' ? build.evaluator_maps : path.join(directory, 'profiles', profileDir, 'maps');
  const list = byChunk.get(path.join(capture, asset)) ?? []; list.push({row, record, pair, user, primary: primaries[0], mapFile: path.join(maps, asset + '.map'), profile});
  byChunk.set(path.join(capture, asset), list);
}

// ---- per chunk -----------------------------------------------------------------------------
let done = 0;
for (const [chunkPath, group] of byChunk) {
  if (++done % 20 === 0) console.error(JSON.stringify({chunks: done, of: byChunk.size, adapted: ledger.adapted}));
  let code;
  try { code = fs.readFileSync(chunkPath, 'utf8'); } catch { for (const j of group) defer(j.record, 'chunk_missing'); continue; }
  if (sha(code) !== group[0].row.provenance.compiled_sha256) { for (const j of group) defer(j.record, 'chunk_hash_mismatch'); continue; }
  let index, collect = null, map;
  try { index = indexAsset(code, {maxBytes: ASSET_BOUND}); } catch (error) { for (const j of group) defer(j.record, 'asset_index_failed'); continue; }
  try { map = new TraceMap(fs.readFileSync(group[0].mapFile, 'utf8')); } catch { for (const j of group) defer(j.record, 'source_map_missing'); continue; }
  const lineStarts = [0]; for (let i = 0; i < code.length; i++) if (code.charCodeAt(i) === 10) lineStarts.push(i + 1);
  const position = offset => { let lo = 0, hi = lineStarts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lineStarts[mid] <= offset) lo = mid; else hi = mid - 1; } return {line: lo, column: offset - lineStarts[lo]}; };
  for (const {row, record, pair, user, primary, profile} of group) {
    const span = {start: primary.start, end: primary.end};
    if (code.slice(span.start, span.end) !== primary.code) { defer(record, 'unit_span_text_mismatch'); continue; }
    const target = JSON.parse(row.messages.at(-1).content), language = target.language;
    const authoredText = authoredLines(pair.repo, row.provenance.source_file);
    // Outside names: every reference inside the unit whose binding is declared outside it.
    const outside = new Map();
    for (const ref of index.references) {
      if (ref.start < span.start || ref.start >= span.end || !ref.binding) continue;
      if (ref.binding.declaredAt >= span.start && ref.binding.declaredAt < span.end) continue;
      const entry = outside.get(ref.name) ?? {names: new Set(), unnamed: 0, imports: ref.binding.isImport};
      const {line, column} = position(ref.start), segment = traceSegment(map, line, column);
      const authoredName = segment && segment[0] === column ? authoredNameAt(map, segment, authoredText) : null;
      if (authoredName) entry.names.add(authoredName); else entry.unnamed++;
      outside.set(ref.name, entry);
    }
    const externalNames = [...outside.keys()].sort();
    const dispositionRow = dispositions.get(row.id), linked = dispositionRow.disposition === 'linkable';
    let support = [];
    if (linked) {
      if (!collect) { try { collect = indexCompiledContext(code, {maxBytes: ASSET_BOUND}); } catch { collect = false; } }
      const closure = collect ? collect([{...span}], BUDGET) : {ok: false};
      if (!closure.ok) { defer(record, 'closure_unavailable'); continue; }
      support = closure.units.filter(u => !(u.start === span.start && u.end === span.end)).sort((a, b) => a.start - b.start);
    }
    const adapted = adaptTeacher({source: target.source, language, outside, externalNames, jsxAlias: JSX_ALIAS});
    if (!adapted.ok) { defer(record, `${adapted.stage}:${adapted.reason}`, {name: adapted.name, ...(process.env.SM_DEBUG ? {outside: [...outside].map(([k, v]) => [k, [...v.names], v.unnamed]), compiled: primary.code.slice(0, 300), authored: target.source.slice(0, 300)} : {})}); continue; }
    const units = [{asset: 'asset-1.js', kind: 'primary_function_carrier', code: primary.code, primary: true, declaration_kind: null, start: span.start},
      ...support.map(u => ({asset: 'asset-1.js', kind: u.kind, code: u.code, primary: false, declaration_kind: u.declarationKind ?? null, start: u.start}))].sort((a, b) => a.start - b.start);
    const learnerInput = {
      unit_kind: 'function', requested_language: language, compiled_units: units.map(({start, ...unit}, emission_order) => ({...unit, emission_order})),
      public_imports: pair.moduleImports ?? [], context_kind: linked ? LINKED_CONTEXT : LOCAL_CONTEXT, execution_mode: pair.executionMode,
      compiled_contract: {declared_parameter_count: pair.compiledArity ?? pair.arity, target_scope: 'entire primary compiled function'}, external_bindings: externalNames,
    };
    if (!learnerInput.execution_mode) delete learnerInput.execution_mode;
    const extension = {js: 'js', jsx: 'jsx', ts: 'ts', tsx: 'tsx'}[language] ?? 'js';
    const adaptedTarget = {unit_kind: 'function', language, path: `recovered/unit.${extension}`, suggested_name: target.suggested_name, source: adapted.source};
    if (ONLY_JSX_ALIAS && !adapted.jsxAliases) continue;
    ledger.adapted++; ledger.byContract[linked ? 'linked' : 'local'] = (ledger.byContract[linked ? 'linked' : 'local'] || 0) + 1;
    ledger.typeRepl += adapted.replacedTypes; if (adapted.renamedReferences) ledger.renamedRows++; else ledger.unchangedRows++;
    output.push({id: row.id, split: row.split, family: row.family, task_contract: linked ? 'linked' : 'local', profile, language, user: learnerInput, target: adaptedTarget,
      provenance: row.provenance, authored_source_sha256: sha(target.source), adaptation: {renamedReferences: adapted.renamedReferences, renamedBindings: adapted.renamedBindings.length,
        replacedTypes: adapted.replacedTypes, verification: adapted.levels, behaviorVerified: false, ...(adapted.jsxAliases ? {jsxAliases: adapted.jsxAliases} : {})}, exampleWeightV1: row.example_weight});
  }
}

fs.mkdirSync(outputDir, {recursive: true});
const tag = onlyFamily ? '-' + onlyFamily.replace('/', '__') : '';
fs.writeFileSync(path.join(outputDir, `rows${tag}.jsonl`), output.map(r => JSON.stringify(r)).join('\n') + (output.length ? '\n' : ''));
fs.writeFileSync(path.join(outputDir, `deferred${tag}.jsonl`), deferredRows.map(r => JSON.stringify(r)).join('\n') + (deferredRows.length ? '\n' : ''));
fs.writeFileSync(path.join(outputDir, `ledger${tag}.json`), JSON.stringify({...ledger, ...(JSX_ALIAS ? {jsxAlias: true, onlyJsxAlias: ONLY_JSX_ALIAS, onlyDeferred} : {}), splits, builder: sha(fs.readFileSync(fileURLToPath(import.meta.url))),
  adapterSha256: sha(fs.readFileSync(path.join(root, 'research/benchmarks/source_project/teacher_adapt.mjs'))), datasetManifestSha256: sha(fs.readFileSync(path.join(datasetDir, 'manifest.json'))),
  auditSummarySha256: sha(fs.readFileSync(path.join(auditDir, 'summary.json')))}, null, 2) + '\n');
console.log(JSON.stringify(ledger));
