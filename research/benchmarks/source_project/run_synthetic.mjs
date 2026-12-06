#!/usr/bin/env node
/**
 * Synthetic whole-app track (batch 1, R10/R11): snapshot the v1 fixtures,
 * qualify the original and transformed profiles in Chromium, freeze the
 * qualified denominator, then run ONLY the identity and formatter controls
 * through the whole-project harness, plus the private ownership report.
 * No model is called.
 *
 * Usage:
 *   node research/benchmarks/source_project/run_synthetic.mjs --output DIR
 *     [--apps id1,id2 | --all] [--profiles original,minified,compiled,obfuscated]
 *     [--controls-on original,minified] [--scratch DIR] [--formatter babel|esbuild|js-beautify]
 *     [--audit-snapshot FILE] [--qualify-replays N (default 5)]
 * Chromium: CHROMIUM_PATH (falls back to playwright-core's default executable).
 * Exit code 2 when a control earns rename credit or fails behavior on a
 * qualified site (a harness bug), 1 on usage/infrastructure errors.
 */
import {createRequire} from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import * as esbuild from 'esbuild';
import {PROJECT_SCHEMA, EVAL_PROTOCOL, INPUT_MODES, STAGES} from './schema.mjs';
import {HARNESS_VERSION, ASSISTED_SCAFFOLD, replaySite, sameObservations, evaluateProject, listFiles, sha256, typescriptVersion, candidateInputs, firstDifference} from './project_harness.mjs';
import {identityProject, formatterProject, FORMATTERS} from './controls.mjs';
import {ownershipReport, ownershipLabels, OWNERSHIP_VERSION} from './ownership.mjs';
import {clearAnalysisCache} from './project_restoration.mjs';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const PROFILES = ['original', 'minified', 'compiled', 'obfuscated'];

function parseArgs(argv) {
  const args = {apps: null, all: false, profiles: ['original', 'minified'], controlsOn: ['original', 'minified'], formatter: 'babel',
    auditSnapshot: path.join(repoRoot, '.local/source-system-audit-v1/expanded-benchmark-snapshot.json'), scratch: null, output: null, qualifyReplays: 5};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i], value = () => { if (i + 1 >= argv.length) throw Error('missing value for ' + key); return argv[++i]; };
    if (key === '--output') args.output = path.resolve(value());
    else if (key === '--apps') args.apps = value().split(',').filter(Boolean);
    else if (key === '--all') args.all = true;
    else if (key === '--profiles') args.profiles = value().split(',').filter(Boolean);
    else if (key === '--controls-on') args.controlsOn = value().split(',').filter(Boolean);
    else if (key === '--formatter') args.formatter = value();
    else if (key === '--scratch') args.scratch = path.resolve(value());
    else if (key === '--audit-snapshot') args.auditSnapshot = path.resolve(value());
    else if (key === '--qualify-replays') args.qualifyReplays = Math.max(2, Number(value()) | 0);
    else throw Error('unknown argument ' + key);
  }
  if (!args.output) throw Error('--output DIR is required');
  if (!args.all && !args.apps) throw Error('pass --apps id1,id2 or --all');
  if (!args.profiles.includes('original')) args.profiles.unshift('original');
  for (const p of [...args.profiles, ...args.controlsOn]) if (!PROFILES.includes(p)) throw Error('unknown profile ' + p);
  if (!FORMATTERS[args.formatter]) throw Error('unknown formatter ' + args.formatter);
  return args;
}

// ---------------------------------------------------------------------------
// Transformed profiles: identical options and seeds to research/benchmarks/v1/check-app.mjs buildArtifact().

const stripMap = code => code.replace(/^\/\/[#@]\s*sourceMappingURL=.*$/gm, '');
export async function buildArtifact(profile, filename, source, mangleTopLevel) {
  const {minify} = require('terser');
  if (profile === 'obfuscated') {
    const obfuscator = require('javascript-obfuscator');
    const result = obfuscator.obfuscate(source, {
      seed: 104729, compact: true, stringArray: true, stringArrayThreshold: 0.6,
      renameGlobals: false, identifiersPrefix: filename.replace(/\W/g, '_') + '_',
    });
    return result.getObfuscatedCode();
  }
  const compiled = profile === 'compiled'
    ? await esbuild.transform(source, {loader: 'js', target: 'es2015', sourcefile: filename})
    : {code: source};
  const output = await minify({[filename]: compiled.code}, {compress: true, mangle: {toplevel: mangleTopLevel}});
  return stripMap(output.code);
}
export const PROFILE_SETTINGS = Object.freeze({
  minified: 'terser.minify {compress:true, mangle:{toplevel: <only asset>}}; sourceMappingURL comments stripped',
  compiled: 'esbuild.transform {loader:js, target:es2015} then the minified profile',
  obfuscated: 'javascript-obfuscator {seed:104729, compact:true, stringArray:true, stringArrayThreshold:0.6, renameGlobals:false, identifiersPrefix:<asset>_}',
});

async function buildProfileSite(site, profile, dir) {
  await fs.cp(site, dir, {recursive: true});
  const assets = (await listFiles(site)).filter(f => f.endsWith('.js'));
  const perAsset = {};
  for (const file of assets) {
    const started = Date.now();
    const source = await fs.readFile(path.join(site, file), 'utf8');
    const output = await buildArtifact(profile, file, source, assets.length === 1);
    await fs.writeFile(path.join(dir, file), output);
    perAsset[file] = {bytes: Buffer.byteLength(output), sha256: sha256(output), ms: Date.now() - started};
  }
  return perAsset;
}

function fixtureProblems(fixture, id) {
  const problems = [];
  if (fixture.id !== id) problems.push(`fixture.id must be "${id}"`);
  for (const key of ['ready', 'action', 'observe']) if (typeof fixture[key] !== 'string') problems.push(`missing ${key}`);
  const checks = fixture.checks ?? [];
  if (!checks.some(c => c.reload)) problems.push('needs a check with reload: true');
  if (!checks.some(c => c.action)) problems.push('needs a check with a second click action');
  return problems;
}

const fileSha = async file => sha256(await fs.readFile(file));
async function moduleHashes() {
  const files = ['schema.mjs', 'restoration.mjs', 'project_harness.mjs', 'project_restoration.mjs', 'controls.mjs', 'ownership.mjs', 'run_synthetic.mjs'];
  const out = {};
  for (const f of files) out[f] = await fileSha(path.join(here, f));
  out['../host.mjs'] = await fileSha(path.join(here, '../host.mjs'));
  return out;
}
async function replayRepeatedly(browser, dir, fixture, n) {
  const runs = [];
  for (let i = 0; i < n; i++) runs.push(await replaySite(browser, dir, fixture));
  return runs;
}
const distinctOutcomes = runs => [...new Set(runs.map(r => JSON.stringify(r.observations)))];
const writeJson = (file, value) => fs.writeFile(file, JSON.stringify(value, null, 2) + '\n');
const log = (...parts) => console.error(new Date().toISOString().slice(11, 19), ...parts);

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const fixturesRoot = path.resolve(process.env.SOURCEMEDIC_V1_FIXTURES || path.join(here, '../fixtures/v1'));
  const allApps = (await fs.readdir(path.join(fixturesRoot, 'apps'))).filter(id => /^[a-z0-9][a-z0-9-]*$/.test(id)).sort();
  const apps = args.all ? allApps : args.apps;
  for (const id of apps) if (!allApps.includes(id)) throw Error('unknown app ' + id);
  await fs.mkdir(args.output, {recursive: true});
  const scratch = args.scratch ? await fs.mkdtemp(path.join(args.scratch, 'run-')) : await fs.mkdtemp(path.join(os.tmpdir(), 'source-project-synthetic-'));
  let audit = null;
  try { audit = JSON.parse(await fs.readFile(args.auditSnapshot, 'utf8')); } catch (error) { log('audit snapshot unavailable:', error.message); }
  const auditRows = new Map((audit?.rows || []).map(r => [r.id, r]));

  const {chromium} = require('playwright-core');
  const browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH || undefined});
  const environment = {
    node: process.version, platform: `${os.platform()} ${os.release()}`, chromium: browser.version(), chromiumPath: process.env.CHROMIUM_PATH || 'playwright-core default',
    playwrightCore: require('playwright-core/package.json').version, esbuild: esbuild.version, terser: require('terser/package.json').version,
    javascriptObfuscator: require('javascript-obfuscator/package.json').version, jsBeautify: require('js-beautify/package.json').version,
    typescript: typescriptVersion(), harness: HARNESS_VERSION, ownership: OWNERSHIP_VERSION, modules: await moduleHashes(),
    checkAppSha256: await fileSha(path.join(here, '../v1/check-app.mjs')).catch(() => null), auditCheckAppSha256: audit?.checkAppSha256 ?? null,
  };
  const started = Date.now();
  const snapshot = {schema: PROJECT_SCHEMA, fixturesRoot: path.relative(repoRoot, fixturesRoot), auditSnapshot: path.relative(repoRoot, args.auditSnapshot), apps: {}};
  const qualification = {schema: PROJECT_SCHEMA, protocol: EVAL_PROTOCOL, profiles: args.profiles, profileSettings: PROFILE_SETTINGS, apps: {}};
  const profileSites = {};

  try {
    // Phase 1: snapshot and qualification for every app, before any control runs.
    for (const id of apps) {
      const appDir = path.join(fixturesRoot, 'apps', id), site = path.join(fixturesRoot, 'sites', id);
      const fixtureText = await fs.readFile(path.join(appDir, 'fixture.json'), 'utf8');
      const fixture = JSON.parse(fixtureText);
      const files = await listFiles(site);
      const siteHashes = {};
      for (const f of files) siteHashes[f] = await fileSha(path.join(site, f));
      const row = auditRows.get(id);
      const drift = [];
      if (!row) drift.push('app absent from audit snapshot');
      else {
        if (row.fixtureSha256 !== sha256(fixtureText)) drift.push('fixture.json hash differs from audit');
        // The audit counts the primary action plus fixture.checks.
        if (row.checks !== (fixture.checks?.length ?? 0) + 1) drift.push(`declared checks differ (audit ${row.checks} incl. primary, now ${(fixture.checks?.length ?? 0) + 1})`);
        for (const [asset, hash] of Object.entries(row.assetSha256 || {})) {
          if (!siteHashes[asset]) drift.push(`audit asset missing now: ${asset}`);
          else if (siteHashes[asset] !== hash) drift.push(`asset hash differs from audit: ${asset}`);
        }
        for (const asset of files.filter(f => f.endsWith('.js'))) if (!row.assetSha256?.[asset]) drift.push(`asset not in audit snapshot: ${asset}`);
      }
      snapshot.apps[id] = {fixtureSha256: sha256(fixtureText), checks: fixture.checks?.length ?? 0, files: siteHashes,
        siteSha256: sha256(JSON.stringify(Object.entries(siteHashes))), auditRow: Boolean(row), auditChecks: row?.checks ?? null, drift};

      log(id, 'qualifying original');
      const problems = fixtureProblems(fixture, id);
      const forbidden = files.filter(f => f.endsWith('.map') || f.endsWith('.mjs') || f.includes('node_modules'));
      const sourceMapRefs = [];
      for (const f of files.filter(f => f.endsWith('.js'))) if (/^\/\/[#@]\s*sourceMappingURL=/m.test(await fs.readFile(path.join(site, f), 'utf8'))) sourceMapRefs.push(f);
      const expected = 1 + (fixture.checks?.length ?? 0);
      // N replays must agree: some journeys race their own rendering (a timing-sensitive fixture is
      // excluded here, before any control runs, rather than surfacing later as a control failure).
      const runs = await replayRepeatedly(browser, site, fixture, args.qualifyReplays);
      const first = runs[0];
      const reasons = [];
      if (problems.length) reasons.push('fixture: ' + problems.join('; '));
      if (forbidden.length) reasons.push('site ships forbidden files: ' + forbidden.join(','));
      if (!files.includes('index.html')) reasons.push('index.html missing');
      const runErrors = runs.flatMap(r => r.errors);
      if (runErrors.length) reasons.push('runtime errors: ' + runErrors.slice(0, 3).join(' | '));
      if (first.observations.length !== expected) reasons.push(`observations ${first.observations.length} != 1 + checks (${expected})`);
      const outcomes = distinctOutcomes(runs);
      if (outcomes.length > 1) reasons.push(`replays not deterministic: ${outcomes.length} distinct outcomes in ${runs.length} replays; first difference ${JSON.stringify(firstDifference(runs.find(r => !sameObservations(r.observations, first.observations)).observations, first.observations))}`);
      const original = {qualified: !reasons.length, reasons, observations: first.observations, observationsSha256: sha256(JSON.stringify(first.observations)),
        expectedObservations: expected, replays: runs.length, distinctOutcomes: outcomes.length, errors: runErrors.slice(0, 10), sourceMapReferences: sourceMapRefs};
      const profiles = {};
      profileSites[id] = {original: site};
      for (const profile of args.profiles.filter(p => p !== 'original')) {
        if (!original.qualified) { profiles[profile] = {status: 'not_run', qualified: false, reason: 'original not qualified'}; continue; }
        const dir = path.join(scratch, id, profile);
        const t = Date.now();
        let assets;
        try { assets = await buildProfileSite(site, profile, dir); }
        catch (error) {
          profiles[profile] = {status: 'BUILD_FAILED', qualified: false, reason: 'compiler/obfuscator failed: ' + error.message.split('\n')[0], buildMs: Date.now() - t};
          continue;
        }
        const buildMs = Date.now() - t;
        log(id, profile, `built in ${buildMs}ms; replaying`);
        // As many replays as the original; every one must equal the qualified original.
        const profileRuns = await replayRepeatedly(browser, dir, fixture, args.qualifyReplays);
        const replay = profileRuns[0], again = profileRuns.find(r => !sameObservations(r.observations, original.observations)) ?? profileRuns.at(-1);
        const same = sameObservations(replay.observations, original.observations), stable = profileRuns.every(r => sameObservations(r.observations, original.observations));
        const pass = same && stable && profileRuns.every(r => !r.errors.length);
        profiles[profile] = {status: pass ? 'PASS' : 'FAIL', qualified: pass, buildMs, assets,
          ...(pass ? {} : {reason: 'excluded, not a model failure: ' + (!same ? 'observations differ from original (compiler breakage or timing-sensitive journey)' : !stable ? 'a later replay differs (nondeterministic under this profile)' : 'runtime errors'),
            observations: replay.observations.length, firstDifference: firstDifference(same ? again.observations : replay.observations, original.observations), errors: profileRuns.flatMap(r => r.errors).slice(0, 5), replays: profileRuns.length, distinctOutcomes: distinctOutcomes(profileRuns).length})};
        if (pass) profileSites[id][profile] = dir; else await fs.rm(dir, {recursive: true, force: true});
      }
      qualification.apps[id] = {checks: fixture.checks?.length ?? 0, original, profiles};
      log(id, 'original', original.qualified ? 'qualified' : 'NOT qualified', JSON.stringify(Object.fromEntries(Object.entries(profiles).map(([k, v]) => [k, v.status]))));
    }
    const denominator = [];
    for (const [id, q] of Object.entries(qualification.apps)) {
      if (q.original.qualified) denominator.push(`${id}/original`);
      for (const [profile, p] of Object.entries(q.profiles)) if (p.qualified) denominator.push(`${id}/${profile}`);
    }
    qualification.frozenDenominator = {cases: denominator, count: denominator.length, sha256: sha256(JSON.stringify(denominator)), frozenAt: new Date().toISOString(),
      note: 'Frozen before any control or contender ran in this invocation.'};
    qualification.exclusions = [];
    for (const [id, q] of Object.entries(qualification.apps)) {
      if (!q.original.qualified) qualification.exclusions.push({app: id, profile: 'original', reasons: q.original.reasons});
      for (const [profile, p] of Object.entries(q.profiles)) if (!p.qualified) qualification.exclusions.push({app: id, profile, status: p.status, reasons: [p.reason]});
    }
    await writeJson(path.join(args.output, 'snapshot.json'), {...snapshot, environment});
    await writeJson(path.join(args.output, 'qualification.json'), {...qualification, environment});

    // Phase 2: ownership (grading-side) and the identity/formatter controls.
    const ownership = {version: OWNERSHIP_VERSION, gradingOnly: true, note: 'Never placed in candidate inputs.', apps: {}};
    const controlsFile = path.join(args.output, 'controls.jsonl');
    await fs.writeFile(controlsFile, '');
    const controlRows = [];
    for (const id of apps) {
      const appDir = path.join(fixturesRoot, 'apps', id), site = path.join(fixturesRoot, 'sites', id);
      const fixture = JSON.parse(await fs.readFile(path.join(appDir, 'fixture.json'), 'utf8'));
      const report = await ownershipReport(appDir, site, id);
      ownership.apps[id] = report;
      const labels = ownershipLabels(report);
      const q = qualification.apps[id];
      for (const profile of args.controlsOn) {
        const dir = profileSites[id]?.[profile];
        const qualified = profile === 'original' ? q.original.qualified : Boolean(q.profiles[profile]?.qualified);
        if (!dir || !qualified) {
          for (const control of ['identity', 'formatter']) {
            const row = {app: id, profile, control, qualifiedSite: false, skipped: profile === 'original' || q.profiles[profile] ? 'site not qualified' : 'profile not requested'};
            controlRows.push(row); await fs.appendFile(controlsFile, JSON.stringify(row) + '\n');
          }
          continue;
        }
        const inputs = await candidateInputs(dir);
        for (const control of ['identity', 'formatter']) {
          log(id, profile, control);
          const project = control === 'identity' ? await identityProject(dir) : await formatterProject(dir, {formatter: args.formatter});
          const workDir = await fs.mkdtemp(path.join(scratch, `${id}-${profile}-${control}-`));
          const result = await evaluateProject(project, {site: dir, fixture, browser, reference: {observations: q.original.observations}, workDir, ownership: labels, label: `${id}/${profile}/${control}`});
          await fs.rm(workDir, {recursive: true, force: true});
          const row = {app: id, profile, control, qualifiedSite: true, manifest: project.manifest, candidateInputs: {assets: inputs.assets.length, resources: inputs.resources.length}, ...result};
          if (result.stages.behavior.status === 'fail') {
            // Diagnostic only (the violation stays): does the unmodified input site itself diverge?
            const recheck = await replayRepeatedly(browser, dir, fixture, args.qualifyReplays);
            row.inputSiteRecheck = {replays: recheck.length, divergent: recheck.filter(r => !sameObservations(r.observations, q.original.observations) || r.errors.length).length};
          }
          controlRows.push(row);
          await fs.appendFile(controlsFile, JSON.stringify(row) + '\n');
          const r = result.stages.restoration;
          log(id, profile, control, result.ok ? 'ok' : 'FAILED at ' + result.failedAt,
            r.status === 'pass' ? `coverage=${r.overall.renameCoverage} newNames=${r.overall.descriptiveNewNames} formattingOnly=${r.formattingOnly}` : '');
        }
        clearAnalysisCache();
      }
      for (const [profile, dir] of Object.entries(profileSites[id] || {})) if (profile !== 'original') await fs.rm(dir, {recursive: true, force: true});
    }
    await writeJson(path.join(args.output, 'ownership.json'), ownership);

    // Summary and harness self-checks.
    const violations = [], warnings = [];
    for (const row of controlRows.filter(r => r.qualifiedSite)) {
      const tag = `${row.app}/${row.profile}/${row.control}`;
      if (row.stages.behavior.status !== 'pass') violations.push(`${tag}: behavior ${row.stages.behavior.status} (failedAt ${row.failedAt}: ${row.stages[row.failedAt]?.reason ?? ''})` +
        (row.inputSiteRecheck ? `; unmodified input site diverged in ${row.inputSiteRecheck.divergent}/${row.inputSiteRecheck.replays} re-replays` : ''));
      const r = row.stages.restoration;
      if (r.status !== 'pass') { if (row.stages.behavior.status === 'pass') violations.push(`${tag}: restoration ${r.status}`); continue; }
      if ((r.overall.renameCoverage ?? 0) !== 0 || r.overall.descriptiveRenames !== 0) violations.push(`${tag}: non-zero rename coverage ${r.overall.renameCoverage}`);
      // Raw spellings absent from the compiled asset (before the formatting-only override): a diagnostic, since
      // a reprinter may legitimately rename for collisions; the gate is rename coverage and formatting-only.
      if (r.overall.descriptiveNewNames !== 0) warnings.push(`${tag}: ${r.overall.descriptiveNewNames} spellings not in the compiled asset (raw, before formatting-only override)`);
      if (!r.formattingOnly) violations.push(`${tag}: not flagged formatting-only`);
      if (r.claimsRestoration) violations.push(`${tag}: claims restoration`);
    }
    const stageCounts = rows => Object.fromEntries(STAGES.map(stage => [stage, rows.reduce((m, r) => { const s = r.stages?.[stage]?.status ?? 'not_run'; m[s] = (m[s] || 0) + 1; return m; }, {})]));
    const perApp = {};
    for (const id of apps) {
      const q = qualification.apps[id], own = ownership.apps[id];
      const rows = controlRows.filter(r => r.app === id && r.qualifiedSite);
      perApp[id] = {
        originalQualified: q.original.qualified, observations: q.original.observations.length, checks: q.checks,
        profiles: Object.fromEntries(Object.entries(q.profiles).map(([k, v]) => [k, v.status])),
        controls: Object.fromEntries(rows.map(r => [`${r.profile}/${r.control}`, {ok: r.ok, failedAt: r.failedAt, behavior: r.stages.behavior.status,
          renameCoverage: r.stages.restoration.overall?.renameCoverage ?? null, formattingOnly: r.stages.restoration.formattingOnly ?? null,
          mangledBindings: r.stages.restoration.overall?.mangledBindings ?? null}])),
        ownership: {labels: own.labels, firstPartyBytes: own.totals.firstParty, vendorBytes: own.totals.vendor, toolchainBytes: own.totals.toolchain,
          unattributedBytes: own.totals.unattributed, vendorShareOfAttributed: own.vendorShareOfAttributed, mixed: own.mixedAssets.length, unknown: own.unknownAssets, configOnly: own.configOnlyAssets},
        drift: snapshot.apps[id].drift,
      };
    }
    const perProfile = {};
    for (const profile of args.controlsOn) for (const control of ['identity', 'formatter']) {
      const rows = controlRows.filter(r => r.profile === profile && r.control === control && r.qualifiedSite);
      perProfile[`${profile}/${control}`] = {evaluated: rows.length, ok: rows.filter(r => r.ok).length, stages: stageCounts(rows)};
    }
    const ownTotals = Object.values(ownership.apps).reduce((t, a) => { for (const k of Object.keys(a.totals)) t[k] = (t[k] || 0) + a.totals[k]; return t; }, {});
    const summary = {
      schema: PROJECT_SCHEMA, protocol: EVAL_PROTOCOL, harness: HARNESS_VERSION,
      inputMode: {mode: 'assisted', ...INPUT_MODES.assisted, scaffold: ASSISTED_SCAFFOLD},
      qualifyReplays: args.qualifyReplays, modelCalls: 0, contenders: ['identity', 'formatter'], formatter: args.formatter,
      apps: apps.length, profiles: args.profiles, controlsOn: args.controlsOn, profileSettings: PROFILE_SETTINGS,
      qualifiedDenominator: qualification.frozenDenominator,
      originalQualified: apps.filter(id => qualification.apps[id].original.qualified).length,
      profileOutcomes: Object.fromEntries(args.profiles.filter(p => p !== 'original').map(p => [p, apps.reduce((m, id) => { const s = qualification.apps[id].profiles[p]?.status ?? 'not_run'; m[s] = (m[s] || 0) + 1; return m; }, {})])),
      exclusions: qualification.exclusions,
      perProfile, perApp,
      ownership: {totals: ownTotals, vendorShareOfAttributed: (ownTotals.firstParty + ownTotals.vendor) ? ownTotals.vendor / (ownTotals.firstParty + ownTotals.vendor) : null,
        unknownApps: Object.entries(ownership.apps).filter(([, a]) => a.unknownAssets.length).map(([id, a]) => ({app: id, assets: a.unknownAssets})),
        mixedApps: Object.entries(ownership.apps).filter(([, a]) => a.mixedAssets.length).map(([id, a]) => ({app: id, assets: a.mixedAssets.length > 5 ? a.mixedAssets.length : a.mixedAssets})),
        configOnlyApps: Object.entries(ownership.apps).filter(([, a]) => a.configOnlyAssets.length).map(([id]) => id)},
      drift: Object.fromEntries(Object.entries(snapshot.apps).filter(([, s]) => s.drift.length).map(([id, s]) => [id, s.drift])),
      typecheck: {typescript: environment.typescript, applicableToControls: false, note: 'Controls are JS-only; typecheck is not_applicable for them. The TS path is exercised by research/tests/source_project_harness.test.mjs.'},
      harnessViolations: violations, harnessWarnings: warnings, passed: violations.length === 0,
      environment, wallMs: Date.now() - started,
    };
    await writeJson(path.join(args.output, 'summary.json'), summary);
    log(`done in ${Math.round(summary.wallMs / 1000)}s; denominator ${denominator.length}; violations ${violations.length}`);
    if (violations.length) {
      console.error('HARNESS VIOLATIONS (controls must pass behavior on qualified sites and earn zero rename coverage):\n  ' + violations.join('\n  '));
      process.exitCode = 2;
    }
  } finally {
    await browser.close();
    await fs.rm(scratch, {recursive: true, force: true});
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
