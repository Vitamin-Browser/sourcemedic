import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createNamingGrader, summarizeNaming } from './naming.mjs';
import {
  PROFILES, PROTOCOLS, caseLabels, describeManifest, effectiveRun, parseArguments,
  requestBody, requestSummary, resolveBenchmark, resolveConfiguration,
} from './config.mjs';

const usage = 'Usage: run.mjs build|qualify DIRECTORY, or evaluate DIRECTORY REPORT [--config csp-off|csp-on]';
const { positional, configurationName, configurationSource } = parseArguments(process.argv.slice(2), process.env);
const [command, destination, report] = positional;
if (!destination || !['build', 'qualify', 'evaluate'].includes(command) || (command === 'evaluate' && !report)
    || positional.length > (command === 'evaluate' ? 3 : 2)) {
  throw new Error(usage);
}
if (command !== 'evaluate' && process.argv.slice(2).some(arg => arg === '--config' || arg.startsWith('--config='))) {
  throw new Error('--config applies to evaluate only');
}
const adapterPath = process.env.SOURCEMEDIC_BENCHMARK_ADAPTER;
if (!adapterPath) throw new Error('Set SOURCEMEDIC_BENCHMARK_ADAPTER to a local fixture adapter module');
const adapterUrl = pathToFileURL(path.resolve(adapterPath));
const adapterModule = await import(adapterUrl);
const { fixtures, sites, serveSite, graderFiles = [] } = adapterModule;
const benchmark = resolveBenchmark(adapterModule.benchmark);
const require = createRequire(adapterUrl);
const { minify } = require('terser');
const { transform } = require('esbuild');
const obfuscator = require('javascript-obfuscator');
const { chromium } = require('playwright-core');
const namingGrader = createNamingGrader(adapterUrl);
if (!Array.isArray(fixtures) || !fixtures.length || typeof sites !== 'string' || typeof serveSite !== 'function') {
  throw new Error('Fixture adapter must export fixtures, sites and serveSite');
}
const families = fixtures.map(fixture => fixture.id);
if (new Set(families).size !== families.length || families.some(id => !/^[a-z0-9][a-z0-9-]*$/.test(id))) {
  throw new Error('Fixture family IDs must be unique lowercase path segments');
}

const profiles = Object.keys(benchmark.compilerProfiles);
const hash = data => createHash('sha256').update(data).digest('hex');
const stripMap = code => code.replace(/^\/\/[#@]\s*sourceMappingURL=.*$/gm, '');

async function runnerHash() {
  const sources = await Promise.all([import.meta.url, new URL('./naming.mjs', import.meta.url),
    new URL('./config.mjs', import.meta.url)]
    .map(file => fs.readFile(fileURLToPath(file))));
  return hash(JSON.stringify(sources.map(hash)));
}

async function adapterHash() {
  const sources = await Promise.all([adapterUrl, ...graderFiles].map(file => fs.readFile(file)));
  return hash(JSON.stringify(sources.map(hash)));
}

function benchmarkRecord() {
  return {
    metadataSource: benchmark.metadataSource, wave: benchmark.wave, split: benchmark.split,
    protocol: benchmark.protocol, inputMode: benchmark.inputMode, compilerProfiles: benchmark.compilerProfiles,
    settings: benchmark.settings,
  };
}

async function adapterIdentity() {
  return { name: path.basename(adapterUrl.pathname), sha256: await adapterHash(), graderFiles: graderFiles.length };
}

async function inventory(directory) {
  const entries = await fs.readdir(directory, { recursive: true, withFileTypes: true });
  const result = {};
  const files = entries.filter(entry => entry.isFile())
    .map(entry => path.relative(directory, path.join(entry.parentPath, entry.name))).sort();
  for (const file of files) result[file] = hash(await fs.readFile(path.join(directory, file)));
  return result;
}

async function buildArtifact(profile, filename, source, mangleTopLevel) {
  const settings = PROFILES[profile];
  if (profile === 'obfuscated') {
    const result = obfuscator.obfuscate(source, {
      ...settings.obfuscator, identifiersPrefix: filename.replace(/\W/g, '_') + '_',
      sourceMapFileName: filename + '.map',
    });
    return { code: stripMap(result.getObfuscatedCode()), map: result.getSourceMap() };
  }
  const compiled = profile === 'compiled'
    ? await transform(source, { ...settings.esbuild, sourcefile: filename })
    : { code: source, map: undefined };
  const output = await minify({ [filename]: compiled.code }, {
    compress: settings.terser.compress, mangle: { toplevel: mangleTopLevel },
    sourceMap: { content: compiled.map, filename },
  });
  return { code: stripMap(output.code), map: output.map };
}

async function build(out) {
  await fs.mkdir(out);
  const versions = Object.fromEntries(['terser', 'esbuild', 'javascript-obfuscator', 'playwright-core', '@babel/parser', '@babel/traverse', '@jridgewell/trace-mapping']
    .map(name => [name, require(name + '/package.json').version]));
  const cases = [];
  for (const fixture of fixtures) {
    const src = path.join(sites, fixture.id);
    const original = path.join(out, 'grader', fixture.id, 'original');
    await fs.cp(src, original, { recursive: true });
    const sourceHashes = await inventory(original);
    const assets = Object.keys(sourceHashes).filter(name => name.endsWith('.js'));
    for (const profile of profiles) {
      const id = fixture.id + '-' + profile;
      const input = path.join(out, 'inputs', id);
      const maps = path.join(out, 'grader', fixture.id, profile);
      await fs.cp(original, input, { recursive: true, filter: file => !file.endsWith('.map') });
      await fs.mkdir(maps, { recursive: true });
      for (const filename of assets) {
        const source = await fs.readFile(path.join(original, filename), 'utf8');
        const result = await buildArtifact(profile, filename, source, assets.length === 1);
        await fs.writeFile(path.join(input, filename), result.code);
        await fs.writeFile(path.join(maps, filename + '.map'), result.map);
        const oracle = namingGrader.oracle(result.code, source, result.map);
        await fs.writeFile(path.join(maps, filename + '.oracle.json'), JSON.stringify(oracle));
      }
      cases.push({
        id, family: fixture.id, profile, ...caseLabels(fixture, benchmark),
        origin: fixture.origin,
        sourceHashes, assets, inputHashes: await inventory(input), mapHashes: await inventory(maps),
      });
    }
  }
  const graderHashes = {
    runner: await runnerHash(),
    fixtures: hash(JSON.stringify(fixtures)),
    adapter: await adapterHash(),
  };
  const run = {
    benchmark: benchmarkRecord(),
    adapter: await adapterIdentity(),
    runnerSha256: graderHashes.runner,
    node: process.version,
  };
  if (benchmark.metadataSource === 'undeclared') {
    process.stderr.write('Adapter exports no `benchmark` metadata: wave and split are recorded as null.\n');
  }
  await fs.writeFile(path.join(out, 'manifest.json'),
    JSON.stringify({ schema: 2, versions, graderHashes, run, cases }, null, 2) + '\n');
}

async function replay(browser, fixture, directory) {
  const host = await serveSite(directory, 'index.html', { offline: true });
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', response => {
    if (response.status() >= 400 && ['document', 'script', 'xhr', 'fetch'].includes(response.request().resourceType()))
      errors.push(`HTTP ${response.status()} for ${new URL(response.url()).pathname}`);
  });
  const localOrigin = new URL(host.url).origin;
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    return url.origin === localOrigin || ['data:', 'blob:'].includes(url.protocol)
      ? route.continue() : route.abort();
  });
  const read = (check) => page.locator(check.observe).first().evaluate(
    (element, attribute) => attribute ? element.getAttribute(attribute) : element.innerText.trim(),
    check.attribute ?? null);
  const observations = [];
  try {
    page.setDefaultTimeout(benchmark.settings.browserActionTimeoutMs);
    page.setDefaultNavigationTimeout(benchmark.settings.browserNavigationTimeoutMs);
    await page.goto(host.url);
    await page.locator(fixture.ready).first().waitFor();
    for (const check of [fixture, ...(fixture.checks ?? [])]) {
      const before = await read(check);
      if (check.reload) {
        await page.reload();
        await page.locator(fixture.ready).first().waitFor();
      } else {
        await page.locator(check.action).first().click();
      }
      await page.waitForFunction(({ selector, attribute, before, same }) => {
        const element = document.querySelector(selector);
        if (!element) return false;
        const observed = attribute ? element.getAttribute(attribute) : element.innerText.trim();
        return same ? observed === before : observed !== before;
      }, { selector: check.observe, attribute: check.attribute, before, same: Boolean(check.reload) });
      observations.push({ before, after: await read(check) });
    }
    return { observations, errors };
  } finally {
    await context.close();
    await host.close();
  }
}

function sameObservations(a, b) {
  return JSON.stringify(a.observations) === JSON.stringify(b.observations);
}

async function loadCorpus(out) {
  const manifestBytes = await fs.readFile(path.join(out, 'manifest.json'));
  const manifest = JSON.parse(manifestBytes);
  const { cases, graderHashes } = manifest;
  if (graderHashes.runner !== await runnerHash() ||
      graderHashes.fixtures !== hash(JSON.stringify(fixtures)) ||
      graderHashes.adapter !== await adapterHash()) {
    throw new Error('Benchmark runner or fixtures changed. Rebuild the corpus.');
  }
  if (!describeManifest(manifest).legacy
      && JSON.stringify(manifest.run.benchmark) !== JSON.stringify(benchmarkRecord())) {
    throw new Error('Adapter benchmark settings changed. Rebuild the corpus.');
  }
  for (const item of cases) {
    for (const [directory, expected] of [
      [path.join(out, 'inputs', item.id), item.inputHashes],
      [path.join(out, 'grader', item.family, 'original'), item.sourceHashes],
      [path.join(out, 'grader', item.family, item.profile), item.mapHashes],
    ]) {
      if (JSON.stringify(await inventory(directory)) !== JSON.stringify(expected)) {
        throw new Error(`Benchmark artifact changed: ${directory}`);
      }
    }
  }
  return { cases, manifestBytes, manifest };
}

async function qualify(out) {
  const { cases, manifestBytes } = await loadCorpus(out);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  const results = [];
  const originals = new Map();
  try {
    for (const item of cases) {
      const fixture = fixtures.find(f => f.id === item.family);
      try {
        if (!originals.has(item.family)) {
          originals.set(item.family, replay(browser, fixture, path.join(out, 'grader', item.family, 'original')));
        }
        const original = await originals.get(item.family);
        const input = await replay(browser, fixture, path.join(out, 'inputs', item.id));
        results.push({ id: item.id, passed: !original.errors.length && !input.errors.length &&
          sameObservations(original, input), original, input });
      } catch (error) {
        results.push({ id: item.id, passed: false, error: error.message });
      }
    }
    await fs.writeFile(path.join(out, 'qualification.json'),
      JSON.stringify({ browser: browser.version(), manifestSha256: hash(manifestBytes), results }, null, 2) + '\n');
  } finally {
    await browser.close();
  }
  process.stdout.write(`${results.filter(r => r.passed).length}/${results.length} variants passed browser qualification\n`);
  if (results.some(r => !r.passed)) process.exitCode = 1;
}

async function evaluate(out, reportDirectory) {
  const endpoint = process.env.SOURCEMEDIC_URL;
  const model = process.env.SOURCEMEDIC_MODEL_LABEL;
  const runtime = process.env.SOURCEMEDIC_RUNTIME_COMMIT;
  if (!endpoint || !model || !runtime) {
    throw new Error('Set SOURCEMEDIC_URL, SOURCEMEDIC_MODEL_LABEL and SOURCEMEDIC_RUNTIME_COMMIT');
  }
  const { cases, manifestBytes, manifest } = await loadCorpus(out);
  const qualificationBytes = await fs.readFile(path.join(out, 'qualification.json'));
  const qualification = JSON.parse(qualificationBytes);
  if (qualification.manifestSha256 !== hash(manifestBytes)
      || qualification.results.map(row => row.id).join() !== cases.map(row => row.id).join()
      || qualification.results.some(row => !row.passed)) {
    throw new Error('Qualify the complete corpus before running model comparisons');
  }
  const configuration = resolveConfiguration(configurationName, configurationSource);
  const run = effectiveRun(benchmark, configuration, {
    adapter: await adapterIdentity(), runnerSha256: manifest.graderHashes.runner, node: process.version,
  });
  await fs.mkdir(reportDirectory);
  await fs.writeFile(path.join(reportDirectory, 'run-manifest.json'), JSON.stringify({
    schema: 1, run, manifestSha256: hash(manifestBytes), model, runtime,
  }, null, 2) + '\n');
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  const results = [];
  try {
    if (browser.version() !== qualification.browser) throw new Error('Browser differs from qualification');
    for (const item of cases) {
      const fixture = fixtures.find(f => f.id === item.family);
      const input = path.join(out, 'inputs', item.id);
      const candidate = path.join(reportDirectory, 'pages', item.id);
      const responses = [];
      const row = { id: item.id, family: item.family, profile: item.profile, responses };
      try {
        let page = null;
        try { page = { html: await fs.readFile(path.join(input, 'index.html'), 'utf8') }; } catch { /* no html shell */ }
        for (const [index, filename] of item.assets.entries()) {
          const code = await fs.readFile(path.join(input, filename), 'utf8');
          const response = await fetch(new URL(PROTOCOLS[benchmark.protocol].path, endpoint), {
            method: 'POST',
            redirect: 'error',
            headers: { 'Content-Type': 'application/json',
              ...(process.env.SOURCEMEDIC_API_KEY ? { Authorization: 'Bearer ' + process.env.SOURCEMEDIC_API_KEY } : {}) },
            body: requestBody(code, index, run, page),
            signal: AbortSignal.timeout(run.settings.requestTimeoutMs),
          });
          responses.push({ filename, http: response.status, result: await response.json() });
        }
        row.verified = responses.every(({ http, result }) => http === 200 &&
          result.schema_version === PROTOCOLS[benchmark.protocol].schemaVersion && result.ok === true &&
          result.source_map?.version === 3 && Array.isArray(result.source_map?.sourcesContent));
        if (row.verified) {
          await fs.cp(input, candidate, { recursive: true });
          for (const { filename, result } of responses) {
            const recoveredCode = (result.source_map.sourcesContent || []).filter(Boolean).join('\n\n');
            await fs.writeFile(path.join(candidate, filename), stripMap(recoveredCode));
          }
          row.browser = await replay(browser, fixture, candidate);
          const { original } = qualification.results.find(result => result.id === item.id);
          row.browserParity = !row.browser.errors.length &&
            sameObservations(row.browser, original);
        }
      } catch (error) {
        row.error = error.message;
      }
      const names = [];
      for (const filename of item.assets) {
        const reference = JSON.parse(await fs.readFile(
          path.join(out, 'grader', item.family, item.profile, filename + '.oracle.json'), 'utf8'));
        const original = await fs.readFile(path.join(input, filename), 'utf8');
        const result = row.verified ? responses.find(asset => asset.filename === filename)?.result : undefined;
        names.push({ filename, ...namingGrader.grade(reference, original, result) });
      }
      row.naming = summarizeNaming(names);
      row.bindingDetails = names;
      results.push(row);
      await fs.appendFile(path.join(reportDirectory, 'results.jsonl'), JSON.stringify(row) + '\n');
    }
    const familyNaming = Object.fromEntries(families.map(family => [family,
      summarizeNaming(results.filter(row => row.family === family).flatMap(row => row.bindingDetails))]));
    const average = key => {
      const values = Object.values(familyNaming).map(row => row[key]).filter(value => value !== null);
      return values.length ? values.reduce((total, value) => total + value, 0) / values.length : null;
    };
    const naming = {
      totals: summarizeNaming(results.flatMap(row => row.bindingDetails)),
      byFamily: familyNaming,
      byProfile: Object.fromEntries(profiles.map(profile => [profile,
        summarizeNaming(results.filter(row => row.profile === profile).flatMap(row => row.bindingDetails))])),
      familyMacro: Object.fromEntries(['renameCoverage', 'exactMatch', 'subtokenF1'].map(key => [key, average(key)])),
    };
    const report = { model, runtime, naming, browser: browser.version(), manifestSha256: hash(manifestBytes),
      qualificationSha256: hash(qualificationBytes), request: requestSummary(run),
      cases: results.length, verified: results.filter(row => row.verified).length,
      browserPassed: results.filter(row => row.browserParity).length,
      errors: results.filter(row => row.error).length,
      configuration: run.configuration, track: run.track, experiment: run.experiment,
      sourceProjectResult: run.sourceProjectResult, label: run.label, run };
    await fs.writeFile(path.join(reportDirectory, 'summary.json'), JSON.stringify(report, null, 2) + '\n');
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } finally {
    await browser.close();
  }
}

const out = path.resolve(destination);
if (command === 'build') await build(out);
else if (command === 'qualify') await qualify(out);
else await evaluate(out, path.resolve(report));
