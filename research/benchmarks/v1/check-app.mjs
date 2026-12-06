/**
 * Check one v1 synthetic app the way benchmarks/v0/run.mjs will: build the
 * minified, compiled and obfuscated variants of every shipped .js file, replay
 * the app's fixture in Chromium against the original and each variant, and
 * require identical observations with no page errors or failed requests.
 *
 * Usage: node research/benchmarks/v1/check-app.mjs APP_ID [--original-only]
 */
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serveSite } from '../host.mjs';

const require = createRequire(import.meta.url);
const { minify } = require('terser');
const { transform } = require('esbuild');
const obfuscator = require('javascript-obfuscator');
const { chromium } = require('playwright-core');

const [id, flag] = process.argv.slice(2);
if (!id || !/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error('Usage: check-app.mjs APP_ID [--original-only]');
const fixturesRoot = path.resolve(process.env.SOURCEMEDIC_V1_FIXTURES ||
  path.join(fileURLToPath(new URL('../fixtures/v1', import.meta.url))));
const site = path.join(fixturesRoot, 'sites', id);
const fixture = JSON.parse(await fs.readFile(path.join(fixturesRoot, 'apps', id, 'fixture.json'), 'utf8'));
const stripMap = code => code.replace(/^\/\/[#@]\s*sourceMappingURL=.*$/gm, '');

function validateFixture() {
  const problems = [];
  if (fixture.id !== id) problems.push(`fixture.id must be "${id}"`);
  for (const key of ['ready', 'action', 'observe']) if (typeof fixture[key] !== 'string') problems.push(`missing ${key}`);
  const checks = fixture.checks ?? [];
  if (!checks.some(c => c.reload)) problems.push('needs a check with reload: true (state persisted across reload)');
  if (!checks.some(c => c.action)) problems.push('needs a check with a second click action');
  if (problems.length) throw new Error('fixture.json: ' + problems.join('; '));
}

async function buildArtifact(profile, filename, source, mangleTopLevel) {
  if (profile === 'obfuscated') {
    const result = obfuscator.obfuscate(source, {
      seed: 104729, compact: true, stringArray: true, stringArrayThreshold: 0.6,
      renameGlobals: false, identifiersPrefix: filename.replace(/\W/g, '_') + '_',
    });
    return result.getObfuscatedCode();
  }
  const compiled = profile === 'compiled'
    ? await transform(source, { loader: 'js', target: 'es2015', sourcefile: filename })
    : { code: source };
  const output = await minify({ [filename]: compiled.code }, { compress: true, mangle: { toplevel: mangleTopLevel } });
  return stripMap(output.code);
}

async function inventory(directory) {
  const entries = await fs.readdir(directory, { recursive: true, withFileTypes: true });
  return entries.filter(e => e.isFile()).map(e => path.relative(directory, path.join(e.parentPath, e.name))).sort();
}

async function replay(browser, directory) {
  const host = await serveSite(directory, 'index.html', { offline: true });
  const context = await browser.newContext({ serviceWorkers: 'block' });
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
      await page.waitForFunction(({ selector, attribute, before, same }) => {
        const element = document.querySelector(selector);
        if (!element) return false;
        const observed = attribute ? element.getAttribute(attribute) : element.innerText.trim();
        return same ? observed === before : observed !== before;
      }, { selector: check.observe, attribute: check.attribute, before, same: Boolean(check.reload) });
      observations.push({ before: before.slice(0, 200), after: (await read(check)).slice(0, 200) });
    }
  } catch (error) {
    errors.push(`replay at ${stage}: ` + error.message.split('\n')[0]);
  } finally {
    await context.close();
    await host.close();
  }
  return { observations, errors };
}

validateFixture();
const files = await inventory(site);
if (!files.includes('index.html')) throw new Error(`${site}/index.html is missing; run the app build first`);
const assets = files.filter(f => f.endsWith('.js'));
const sizes = {};
for (const file of assets) {
  const text = await fs.readFile(path.join(site, file), 'utf8');
  sizes[file] = { bytes: text.length, lines: text.split('\n').length };
  if (/^\/\/[#@]\s*sourceMappingURL=/m.test(text)) console.warn(`warning: ${file} references a source map`);
}
const forbidden = files.filter(f => f.endsWith('.map') || f.endsWith('.mjs') || f.includes('node_modules'));
if (forbidden.length) throw new Error('site must not ship: ' + forbidden.join(', '));
console.log('assets:', JSON.stringify(sizes));

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const scratch = await fs.mkdtemp(path.join(os.tmpdir(), `check-${id}-`));
let failed = false;
try {
  const original = await replay(browser, site);
  console.log('original:', JSON.stringify(original));
  if (original.errors.length || original.observations.length !== 1 + (fixture.checks?.length ?? 0)) failed = true;
  if (flag !== '--original-only') {
    for (const profile of ['minified', 'compiled', 'obfuscated']) {
      const dir = path.join(scratch, profile);
      await fs.cp(site, dir, { recursive: true });
      try {
        for (const file of assets) {
          const source = await fs.readFile(path.join(site, file), 'utf8');
          await fs.writeFile(path.join(dir, file), await buildArtifact(profile, file, source, assets.length === 1));
        }
      } catch (error) {
        console.log(`${profile}: BUILD FAILED: ${error.message.split('\n')[0]}`);
        failed = true;
        continue;
      }
      const result = await replay(browser, dir);
      const same = JSON.stringify(result.observations) === JSON.stringify(original.observations);
      console.log(`${profile}: ${same && !result.errors.length ? 'PASS' : 'FAIL'}`, JSON.stringify(result));
      if (!same || result.errors.length) failed = true;
    }
  }
} finally {
  await browser.close();
  await fs.rm(scratch, { recursive: true, force: true });
}
console.log(failed ? 'RESULT: FAIL' : 'RESULT: PASS');
if (failed) process.exitCode = 1;
