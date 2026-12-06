/**
 * Offline regrade of EXISTING callable-track outputs with the staged natural-form
 * grader. No model calls. Historical scores are not changed: this writes a new,
 * separately labelled report next to them.
 *
 *   node regrade_callable.mjs --benchmark .local/oss-callable-v3 \
 *     --comparison .local/oss-learning-cycle-v2/dev-comparison --output DIR
 *
 * For each frozen development case it grades the stored raw responses of every
 * model directory found (base, source-v2) and three controls built from the shipped
 * code: identity (the compiled function itself), formatter-only (the same code,
 * pretty-printed) and a return-first-argument stub. Identity and formatter-only
 * must pass behavior and earn zero restoration; the stub must fail.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {gradeUnit, primaryStatement} from './unit_grade.mjs';
import {nameAgreement} from './restoration.mjs';
import {grade as frozenGrade} from '../oss_source/callable.mjs';
const require = createRequire(import.meta.url);
const beautify = require('js-beautify').js;

const root = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const opt = (name, fallback = null) => process.argv.includes('--' + name) ? process.argv[process.argv.indexOf('--' + name) + 1] : fallback;
const benchmark = path.resolve(opt('benchmark')), comparison = path.resolve(opt('comparison')), output = path.resolve(opt('output'));
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const read = file => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const manifest = JSON.parse(fs.readFileSync(path.join(benchmark, 'manifest.json'), 'utf8'));
const cases = read(path.join(benchmark, 'cases.jsonl')).filter(c => c.split === 'dev');
if (sha(fs.readFileSync(path.join(benchmark, 'cases.jsonl'))) !== manifest.casesSha256) throw Error('Frozen cases changed');

const specFor = (c, extra = {}) => ({unitKind: 'function', language: c.language, interfaceNames: [], closure: [], executionMode: 'sloppy', referenceSignature: c.oracle.signature,
  probes: c.oracle.probes, withEffects: null, compiledPrimary: primaryStatement(c.user.compiled_units[0].code, {allowAnonymous: true}).js,
  requestKeys: ['compiled_units', 'public_imports', 'context_kind', 'requested_language'], ...extra});

function compiledFunction(c) {
  // The compiled carrier may be a bare declarator (`a=function...`); the unit source is its function expression.
  const text = c.user.compiled_units[0].code;
  const p = primaryStatement(text, {allowAnonymous: true});
  return {name: p.name, source: p.fnSource, statement: p.js};
}
const wrap = (c, source, name) => JSON.stringify({unit_kind: 'function', language: 'js', path: 'recovered/unit.js', suggested_name: name, source});

const report = {schema: 'sourcemedic.callable-regrade.v1', date: new Date().toISOString().slice(0, 10), modelCalls: 0, historicalScoresChanged: false,
  benchmarkCasesSha256: manifest.casesSha256, node: process.version, cases: cases.length, models: {}, controls: {}};
const details = [];

// ---- controls -------------------------------------------------------------------------------
const controls = {identity: [], formatter: [], firstArgumentStub: []};
for (const c of cases) {
  try {
    const f = compiledFunction(c);
    const language = c.oracle.language === 'js' ? 'js' : 'js'; // shipped code is JavaScript
    const run = (kind, source, name) => {
      const spec = specFor(c, {language: 'js'});
      const result = gradeUnit(JSON.stringify({unit_kind: 'function', language: 'js', path: 'recovered/unit.js', suggested_name: name, source}), spec);
      controls[kind].push({id: c.id, passed: result.passed, failedAt: result.failedAt, restored: Boolean(result.restored),
        renameCoverage: result.restoration?.renameCoverage ?? null, formattingOnly: result.restoration?.formattingOnly ?? null});
    };
    run('identity', `const ${f.name} = ${f.source};`, f.name);
    run('formatter', `const ${f.name} = ${beautify(f.source, {indent_size: 2})};`, f.name);
    run('firstArgumentStub', 'const stub = (a, b, c, d) => a;', 'stub');
  } catch (error) { for (const k of Object.keys(controls)) controls[k].push({id: c.id, error: error.message.slice(0, 120)}); }
}
const count = (rows, fn) => rows.filter(fn).length;
report.controls = {
  identity: {cases: cases.length, behaviorPassed: count(controls.identity, r => r.passed), restored: count(controls.identity, r => r.restored),
    meanRenameCoverage: controls.identity.filter(r => r.renameCoverage !== null).reduce((s, r) => s + r.renameCoverage, 0) / Math.max(1, controls.identity.filter(r => r.renameCoverage !== null).length),
    errors: count(controls.identity, r => r.error)},
  formatterOnly: {cases: cases.length, behaviorPassed: count(controls.formatter, r => r.passed), restored: count(controls.formatter, r => r.restored),
    flaggedFormattingOnly: count(controls.formatter, r => r.formattingOnly), errors: count(controls.formatter, r => r.error)},
  returnFirstArgumentStub: {cases: cases.length, behaviorPassed: count(controls.firstArgumentStub, r => r.passed), failedBehavior: count(controls.firstArgumentStub, r => r.failedAt === 'behavior')},
};

// ---- stored responses of existing runs ---------------------------------------------------------
for (const model of fs.readdirSync(comparison).filter(d => !d.endsWith('-checked'))) {
  const responseFile = path.join(comparison, model, 'responses.jsonl'), resultFile = path.join(comparison, model, 'results.jsonl');
  if (!fs.existsSync(responseFile)) continue;
  const responses = new Map(read(responseFile).map(r => [r.id, r])), official = new Map(read(resultFile).map(r => [r.id, r]));
  const rows = [];
  for (const c of cases) {
    const response = responses.get(c.id); if (!response) continue;
    const result = gradeUnit(response.raw ?? '', specFor(c, {language: c.oracle.language, tokens: response.tokens, maxTokens: 8192, error: response.error}));
    // Frozen grader, re-run on the stored response, for an unmodified historical reference.
    const frozen = official.get(c.id)?.grade?.behaviorPassed === true;
    let agreement = null;
    if (result.passed) { try { agreement = nameAgreement(JSON.parse(response.raw).source, c.oracle.authoredSource, {candidateLanguage: c.oracle.language, authoredLanguage: c.oracle.language, candidateEntry: result.entry, authoredEntry: c.oracle.authoredName}); } catch {} }
    rows.push({id: c.id, family: c.family, frozenPassed: frozen, newPassed: result.passed, failedAt: result.failedAt, framing: result.framing,
      reason: result.failedAt ? result.stages[result.failedAt].reason : null, restored: Boolean(result.restored), renameCoverage: result.restoration?.renameCoverage ?? null,
      formattingOnly: result.restoration?.formattingOnly ?? null, tokens: response.tokens ?? null, agreement});
  }
  const firstFailed = {}; for (const r of rows) { const k = r.failedAt ?? 'passed'; firstFailed[k] = (firstFailed[k] || 0) + 1; }
  const passed = rows.filter(r => r.newPassed), coverage = passed.filter(r => r.renameCoverage !== null).map(r => r.renameCoverage);
  report.models[model] = {
    cases: rows.length, frozenGraderBehaviorPassed: count(rows, r => r.frozenPassed), stagedGraderPassedAllStages: passed.length, firstFailedStage: firstFailed,
    gainedUnderStagedGrader: rows.filter(r => !r.frozenPassed && r.newPassed).map(r => r.id.slice(-8)), lostUnderStagedGrader: rows.filter(r => r.frozenPassed && !r.newPassed).map(r => ({id: r.id.slice(-8), at: r.failedAt, reason: r.reason})),
    stillFailing: rows.filter(r => !r.frozenPassed && !r.newPassed).map(r => ({id: r.id.slice(-8), at: r.failedAt, reason: r.reason, framing: r.framing})),
    restoredUnits: count(rows, r => r.restored), passedButNotRestored: passed.length - count(rows, r => r.restored),
    meanRenameCoverageOfPassing: coverage.length ? coverage.reduce((s, v) => s + v, 0) / coverage.length : null, formattingOnlyOutputs: count(rows, r => r.formattingOnly),
    meanDeclaredSubtokenF1OfPassing: (() => { const v = passed.map(r => r.agreement?.declaredSubtokenF1).filter(x => x !== null && x !== undefined); return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null; })(),
    byFamily: Object.fromEntries([...new Set(rows.map(r => r.family))].sort().map(f => { const rs = rows.filter(r => r.family === f); return [f, {cases: rs.length, frozen: count(rs, r => r.frozenPassed), staged: count(rs, r => r.newPassed), restored: count(rs, r => r.restored)}]; })),
  };
  details.push({model, rows});
}
fs.mkdirSync(output, {recursive: true});
fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify(report, null, 2) + '\n');
fs.writeFileSync(path.join(output, 'private-details.json'), JSON.stringify({controls, details}, null, 2) + '\n');
console.log(JSON.stringify(report, null, 2));
