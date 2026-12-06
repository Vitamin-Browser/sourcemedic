/**
 * Build corrected-contract stress-profile rows (terser-dense, obfuscated-control-flow) directly from the
 * extracted stress pair rows of TRAIN apps (`pairs-<profile>.jsonl`, written by extract_oss_reconstruction.mjs).
 *
 * Every stress pair already carries a complete compiled closure (`pair.compiled`: the primary carrier plus its
 * lexical dependency carriers and matching compiler bootstrap statements, all in one chunk). For each function pair:
 *   1. the emitted chunk and its composed source map are re-read by hash from the profile directory,
 *   2. outside names = every reference inside the primary whose binding is declared outside it (imports included),
 *   3. classification (same rule as context_graph.disposition):
 *        - no outside local definition (only imports/ambient)   -> LOCAL  row: primary carrier only
 *        - outside local definitions, complete closure          -> LINKED row: primary + closure units
 *        - unknown runtime name, closure overlapping the primary, incomplete closure -> deferred
 *   4. the authored teacher is adapted with adaptTeacher (outside names take their emitted spelling; the authored
 *      text at the original position is authoritative, `names` hold intermediate minified spellings) and is DEFERRED,
 *      never approximated, when a name is unmapped/ambiguous/colliding or verification fails.
 *
 * The learner input uses the same schema and context_kind strings as build_source_project_rows.mjs and
 * prepare_linked.mjs. Output is private (.local): targets are authored-derived source. The sealed held-out split is
 * refused; dev apps are built only with --split dev (their rows become evaluation cases, never training data).
 *
 *   node research/scripts/build_stress_rows.mjs --wave oss-wave-v1 [--repo OWNER/APP] \
 *     [--profiles terser-dense,obfuscated-control-flow] [--output .local/source-project-rows-stress-v1] [--include-unqualified]
 *
 * Files are written per app and profile: rows-<owner__app>--<profile>.jsonl, deferred-..., ledger-....
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {TraceMap, traceSegment} from '@jridgewell/trace-mapping';
import {indexAsset, ES_BUILTINS, BROWSER_GLOBALS, NODE_GLOBALS} from '../context_graph.mjs';
import {adaptTeacher} from '../benchmarks/source_project/teacher_adapt.mjs';

const root = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const args = process.argv.slice(2), option = (name, fallback = null) => args.includes('--' + name) ? args[args.indexOf('--' + name) + 1] : fallback;
const waveName = option('wave', 'oss-wave-v1').replace(/_/g, '-');
if (!/^oss-wave-v[0-9]+$/.test(waveName)) throw Error('Invalid wave');
const waveDir = path.join(root, '.local', waveName), manifestFile = path.join(root, 'research', waveName.replace('oss-wave-', 'oss_wave_'), 'manifest.json');
const outputDir = path.resolve(option('output', path.join(root, '.local/source-project-rows-stress-v1')));
const onlyRepo = option('repo'), profiles = option('profiles', 'terser-dense,obfuscated-control-flow').split(',');
const includeUnqualified = args.includes('--include-unqualified');
if (!profiles.every(p => ['terser-dense', 'obfuscated-control-flow', 'obfuscated-opaque-deadcode', 'obfuscated-numbers-strings'].includes(p))) throw Error('Only stress profiles are built here');
const ASSET_BOUND = 40 * 1024 * 1024;
const LOCAL_CONTEXT = 'complete emitted function carrier; every outside name it uses is an import or definition named in external_bindings';
const LINKED_CONTEXT = 'primary emitted carrier plus its complete lexical dependency closure; ambient runtime globals may remain';
const ambient = name => ES_BUILTINS.has(name) || BROWSER_GLOBALS.has(name) || NODE_GLOBALS.has(name);

const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
if (manifest.apps.some(a => a.split === 'heldout' && a.repo === onlyRepo)) throw Error('The sealed held-out split is not opened');
const statusFile = path.join(root, 'research', waveName.replace('oss-wave-', 'oss_wave_'), 'status.json');
const status = fs.existsSync(statusFile) ? new Map(JSON.parse(fs.readFileSync(statusFile, 'utf8')).apps.map(a => [a.repo, a])) : new Map();
// --split dev builds rows for DEVELOPMENT apps (evaluation-case sources, see rows_to_cases.mjs); the default stays train.
const wantSplit = option('split', 'train');
if (!['train', 'dev'].includes(wantSplit)) throw Error('Only train or dev rows can be built');
const apps = manifest.apps.filter(a => a.split === wantSplit && (!onlyRepo || a.repo === onlyRepo));
if (onlyRepo && !apps.length) throw Error(`Not a ${wantSplit} app of this wave: ` + onlyRepo);

// Authored name of a reference (same logic as build_source_project_rows.mjs): the authored text at the original
// position is authoritative; a `names` entry stands in only when the position cannot be read.
const fileCache = new Map();
function authoredLines(tree, file) {
  const full = path.join(tree, file);
  if (!fileCache.has(full)) fileCache.set(full, fs.existsSync(full) ? fs.readFileSync(full, 'utf8').split('\n') : null);
  return {file, lines: fileCache.get(full)};
}
function authoredNameAt(map, segment, authored) {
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

fs.mkdirSync(outputDir, {recursive: true});
for (const app of apps) {
  const directory = path.join(waveDir, 'apps', app.repo.toLowerCase().replace('/', '__')), base = '-' + app.repo.toLowerCase().replace('/', '__');
  const state = status.get(app.repo);
  if (state && state.family_qualified === false && !includeUnqualified) {
    console.log(JSON.stringify({repo: app.repo, skipped: 'family_not_qualified_in_native_wave (use --include-unqualified)'}));
    continue;
  }
  const tree = JSON.parse(fs.readFileSync(path.join(directory, 'source.json'), 'utf8')).tree;
  for (const profile of profiles) {
  const tag = base + '--' + profile;
  const ledger = {repo: app.repo, wave: waveName, profile, considered: 0, adapted: 0, byContract: {}, byProfileContract: {}, deferred: {},
    typeRepl: 0, renamedRows: 0, unchangedRows: 0, closureReferencesPrimary: 0, duplicatePrompts: 0, pairFileSha256: null};
  const deferredRows = [], output = [], seenPrompts = new Set();
  const defer = (record, reason, extra = {}) => {
    ledger.deferred[reason] = (ledger.deferred[reason] || 0) + 1;
    deferredRows.push({id: record.id, family: record.family, profile: record.profile, reason, ...extra});
  };
    const pairFile = path.join(directory, `pairs-${profile}.jsonl`), buildFile = path.join(directory, 'profiles', profile, 'build.json');
    if (!fs.existsSync(pairFile) || !fs.existsSync(buildFile)) { console.log(JSON.stringify({repo: app.repo, profile, skipped: 'no pair file or stress build'})); continue; }
    const bytes = fs.readFileSync(pairFile);
    ledger.pairFileSha256 = sha(bytes);
    const build = JSON.parse(fs.readFileSync(buildFile, 'utf8'));
    if (build.stage !== 'stress_built' || build.profile !== profile) throw Error('Stress build receipt mismatch: ' + buildFile);
    const capture = path.join(directory, 'profiles', profile, 'capture'), maps = path.join(directory, 'profiles', profile, 'maps');
    const pairs = bytes.toString().split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(p => p.unitKind === 'function');
    if (pairs.some(p => p.split !== wantSplit || p.repo !== app.repo)) throw Error(`Non-${wantSplit} pair row in a ${wantSplit} app file`);
    const stat = {adapted: 0};
    ledger.considered = pairs.length;
    const byChunk = new Map();
    for (const pair of pairs) {
      const asset = pair.compiled[0].asset, list = byChunk.get(asset) ?? [];
      list.push(pair); byChunk.set(asset, list);
    }
    let chunksDone = 0;
    for (const [asset, group] of byChunk) {
      const mk = pair => ({id: 'oss-stress-' + sha([pair.repo, profile, pair.compiledChunkSha256, pair.authoredPath, pair.authoredStart, pair.authoredEnd, pair.compiled.find(u => u.primary)?.start].join('|')).slice(0, 24), family: app.family, profile});
      if (++chunksDone % 10 === 0) console.error(JSON.stringify({repo: app.repo, profile, chunks: chunksDone, of: byChunk.size, adapted: ledger.adapted}));
      let code, map, index;
      try { code = fs.readFileSync(path.join(capture, asset), 'utf8'); } catch { for (const p of group) defer(mk(p), 'chunk_missing'); continue; }
      if (sha(code) !== group[0].compiledChunkSha256) { for (const p of group) defer(mk(p), 'chunk_hash_mismatch'); continue; }
      try { index = indexAsset(code, {maxBytes: ASSET_BOUND}); } catch { for (const p of group) defer(mk(p), 'asset_index_failed'); continue; }
      let mapBytes;
      try { mapBytes = fs.readFileSync(path.join(maps, asset + '.map')); map = new TraceMap(mapBytes.toString()); } catch { for (const p of group) defer(mk(p), 'source_map_missing'); continue; }
      const mapHash = sha(mapBytes), lineStarts = [0]; for (let i = 0; i < code.length; i++) if (code.charCodeAt(i) === 10) lineStarts.push(i + 1);
      const position = offset => { let lo = 0, hi = lineStarts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lineStarts[mid] <= offset) lo = mid; else hi = mid - 1; } return {line: lo, column: offset - lineStarts[lo]}; };
      for (const pair of group) {
        const record = mk(pair);
        if (mapHash !== pair.mapSha256) { defer(record, 'map_hash_mismatch'); continue; }
        const primaries = pair.compiled.filter(u => u.primary !== false);
        if (primaries.length !== 1) { defer(record, 'not_single_primary'); continue; }
        if (pair.compiled.some(u => u.asset !== asset)) { defer(record, 'multi_asset_units'); continue; }
        if (!pair.compiledContextComplete) { defer(record, 'compiled_context_incomplete'); continue; }
        const primary = primaries[0], span = {start: primary.start, end: primary.end};
        if (code.slice(span.start, span.end) !== primary.code) { defer(record, 'unit_span_text_mismatch'); continue; }
        // Unknown runtime names are never absorbed: the primary and the whole closure must resolve.
        const own = index.analyze([span]);
        if (own.unknownGlobals.length) { defer(record, 'unknown_runtime_name', {name: own.unknownGlobals[0].name}); continue; }
        const linked = own.omittedLocal.length > 0;
        let support = [];
        if (linked) {
          support = pair.compiled.filter(u => u.primary === false).sort((a, b) => a.start - b.start);
          if (!support.length) { defer(record, 'closure_unavailable'); continue; }
          if (support.some(u => u.start < span.end && u.end > span.start)) { defer(record, 'enclosing_scope_dependency'); continue; }
          if ((pair.compiledUnboundGlobals ?? []).some(n => !ambient(n))) { defer(record, 'closure_unknown_runtime_name'); continue; }
          const all = index.analyze([span, ...support.map(u => ({start: u.start, end: u.end}))]);
          if (all.omittedLocal.length || all.unknownGlobals.length) { defer(record, 'incomplete_closure'); continue; }
          if ([...index.analyze(support.map(u => ({start: u.start, end: u.end}))).referencedDeclarations].some(at => at >= span.start && at < span.end)) ledger.closureReferencesPrimary++;
        }
        const language = pair.language, authoredText = authoredLines(tree, pair.authoredPath);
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
        const adapted = adaptTeacher({source: pair.source, language, outside, externalNames});
        if (!adapted.ok) { defer(record, `${adapted.stage}:${adapted.reason}`, {name: adapted.name}); continue; }
        const units = [{asset: 'asset-1.js', kind: 'primary_function_carrier', code: primary.code, primary: true, declaration_kind: null, start: span.start},
          ...support.map(u => ({asset: 'asset-1.js', kind: u.kind, code: u.code, primary: false, declaration_kind: u.declarationKind ?? null, start: u.start}))].sort((a, b) => a.start - b.start);
        const user = {
          unit_kind: 'function', requested_language: language, compiled_units: units.map(({start, ...unit}, emission_order) => ({...unit, emission_order})),
          public_imports: pair.moduleImports ?? [], context_kind: linked ? LINKED_CONTEXT : LOCAL_CONTEXT, execution_mode: pair.executionMode,
          compiled_contract: {declared_parameter_count: pair.compiledArity ?? pair.arity, target_scope: 'entire primary compiled function'}, external_bindings: externalNames,
        };
        if (!user.execution_mode) delete user.execution_mode;
        const extension = {js: 'js', jsx: 'jsx', ts: 'ts', tsx: 'tsx'}[language] ?? 'js';
        const target = {unit_kind: 'function', language, path: `recovered/unit.${extension}`, suggested_name: pair.suggestedName, source: adapted.source};
        const promptKey = sha(JSON.stringify(user) + '\0' + adapted.source);
        if (seenPrompts.has(promptKey)) { ledger.duplicatePrompts++; continue; }
        seenPrompts.add(promptKey);
        const contract = linked ? 'linked' : 'local';
        ledger.adapted++; stat.adapted++;
        ledger.byContract[contract] = (ledger.byContract[contract] || 0) + 1;
        ledger.byProfileContract[profile + '/' + contract] = (ledger.byProfileContract[profile + '/' + contract] || 0) + 1;
        ledger.typeRepl += adapted.replacedTypes; if (adapted.renamedReferences) ledger.renamedRows++; else ledger.unchangedRows++;
        output.push({id: record.id, split: pair.split, family: app.family, task_contract: contract, profile, language, user, target,
          provenance: {origin: pair.origin, upstream: pair.repo, project_id: pair.projectId, revision: pair.revision, split: pair.split, wave: pair.wave,
            source_file: pair.authoredPath, source_sha256: pair.authoredSha256, source_start: pair.authoredStart, source_end: pair.authoredEnd,
            compiled_sha256: pair.compiledChunkSha256, map_sha256: pair.mapSha256, license: pair.license, compiler_profile: profile},
          authored_source_sha256: sha(pair.source),
          adaptation: {renamedReferences: adapted.renamedReferences, renamedBindings: adapted.renamedBindings.length, replacedTypes: adapted.replacedTypes,
            verification: adapted.levels, behaviorVerified: false}, exampleWeightV1: 1});
      }
    }
  const ids = new Set(output.map(r => r.id));
  if (ids.size !== output.length) throw Error('Row id collision inside ' + app.repo);
  fs.writeFileSync(path.join(outputDir, `rows${tag}.jsonl`), output.map(r => JSON.stringify(r)).join('\n') + (output.length ? '\n' : ''));
  fs.writeFileSync(path.join(outputDir, `deferred${tag}.jsonl`), deferredRows.map(r => JSON.stringify(r)).join('\n') + (deferredRows.length ? '\n' : ''));
  fs.writeFileSync(path.join(outputDir, `ledger${tag}.json`), JSON.stringify({...ledger, builder: sha(fs.readFileSync(fileURLToPath(import.meta.url))),
    adapterSha256: sha(fs.readFileSync(path.join(root, 'research/benchmarks/source_project/teacher_adapt.mjs')))}, null, 2) + '\n');
  console.log(JSON.stringify({repo: app.repo, profile, considered: ledger.considered, adapted: ledger.adapted, byContract: ledger.byContract, deferred: ledger.deferred}));
  }
}
