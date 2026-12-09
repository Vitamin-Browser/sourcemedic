#!/usr/bin/env node
/**
 * Headless Chromium runtime & DOM behavioral parity checker for Wide Bench & Bench-v2.
 *
 * Replays the app's `index.html` with:
 *   (A) original shipped JS asset(s)
 *   (B) recovered JS from the candidate's Source Map v3 (`sourcesContent`, re-bundled if ESM)
 *
 * Verifies:
 *   1. Zero new `pageerror` or `console.error` compared to the shipped baseline.
 *   2. Matching initial rendered DOM structure (`innerText` + interactive element counts).
 *   3. Matching post-click DOM state transitions across safe visible button probes.
 */
import http from 'node:http';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const serviceReq = createRequire(new URL('../../service/package.json', import.meta.url));
const researchReq = createRequire(new URL('../../research/package.json', import.meta.url));
const esbuild = serviceReq('esbuild');
const { chromium } = researchReq('playwright-core');

const DEFAULT_CHROME = '/home/werg/sourcemedic/research/spa/benchmarks/build-toolchain/chrome-158.0.8127.107/chrome-linux64/chrome';

export async function launchParityBrowser() {
  const executablePath = process.env.SOURCEMEDIC_CHROME_BIN
    || (fsSync.existsSync(DEFAULT_CHROME) ? DEFAULT_CHROME : undefined);
  return chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
}

function rebundleRecoveredMap(outputMap, { preserveSingleEsm = false } = {}) {
  const sources = Array.isArray(outputMap?.sources) ? outputMap.sources : [];
  const contents = Array.isArray(outputMap?.sourcesContent) ? outputMap.sourcesContent : [];
  const nonEmpty = contents.filter((c) => typeof c === 'string' && c.trim().length > 0);
  if (!nonEmpty.length) return null;

  const hasEsm = nonEmpty.some((c) => /^\s*(?:import|export)\b/m.test(c));
  if (!hasEsm) {
    return nonEmpty.length === 1 ? nonEmpty[0] : nonEmpty.join('\n;\n');
  }
  if (preserveSingleEsm && nonEmpty.length === 1) {
    return nonEmpty[0];
  }

  const norm = (p) => String(p || '').replace(/^webpack:\/\/[^/]*\//, '').replace(/^\.\//, '').replace(/^\/+/, '');
  const tmpDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'sm-chrome-esm-'));
  try {
    const written = [];
    for (let i = 0; i < contents.length; i++) {
      const c = contents[i];
      if (typeof c !== 'string' || !c.trim()) continue;
      let rel = norm(sources[i] || `src/file_${i}.js`).replace(/\.\.\//g, '');
      if (!/\.[cm]?[jt]sx?$/i.test(rel)) rel += '.js';
      const full = path.join(tmpDir, rel);
      fsSync.mkdirSync(path.dirname(full), { recursive: true });
      fsSync.writeFileSync(full, c, 'utf8');
      written.push({ rel, full });
    }
    if (!written.length) return null;
    const entry = written.find((w) => /(?:^|\/)(?:main|index|app|entry)\.[cm]?[jt]sx?$/i.test(w.rel)) || written[0];
    const res = esbuild.buildSync({
      entryPoints: [entry.full],
      bundle: true,
      format: 'iife',
      platform: 'browser',
      write: false,
      logLevel: 'silent',
    });
    return res.outputFiles?.[0]?.text || null;
  } catch {
    return null;
  } finally {
    fsSync.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function rewriteHtmlForSingleAsset(html, assetName) {
  const text = String(html || '');
  if (!text.trim()) {
    return `<!doctype html><html><body><div id="app"></div><script src="/${assetName}"></script></body></html>`;
  }
  const escaped = assetName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`<script\\b[^>]*\\bsrc=["'][^"']*${escaped}["']`, 'i').test(text)) {
    return text;
  }
  const stripped = text.replace(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>\s*<\/script>/gi, '');
  if (/<\/body>/i.test(stripped)) {
    return stripped.replace(/<\/body>/i, `<script src="/${assetName}"></script></body>`);
  }
  return `${stripped}\n<script src="/${assetName}"></script>`;
}

async function startEphemeralServer(filesMap) {
  const server = http.createServer((req, res) => {
    const urlPath = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    const key = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    const hit = filesMap.get(key) ?? filesMap.get(key.split('/').pop());
    if (hit == null) {
      res.writeHead(204);
      res.end();
      return;
    }
    const ct = key.endsWith('.html')
      ? 'text/html; charset=utf-8'
      : key.endsWith('.css')
        ? 'text/css; charset=utf-8'
        : key.endsWith('.json')
          ? 'application/json; charset=utf-8'
          : 'application/javascript; charset=utf-8';
    res.writeHead(200, { 'Content-Type': ct });
    res.end(hit);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function runPageProbe(browser, filesMap, { timeoutMs = 6000 } = {}) {
  const srv = await startEphemeralServer(filesMap);
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(`pageerror:${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error:${msg.text()}`);
  });
  await context.route('**/*', (route) => {
    const url = route.request().url();
    if (url.startsWith(srv.url) || url.startsWith('data:') || url.startsWith('blob:')) return route.continue();
    return route.abort();
  });

  const snapshot = () => page.evaluate(() => {
    const body = document.body;
    const text = (body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 2000);
    const counts = {
      buttons: document.querySelectorAll('button').length,
      inputs: document.querySelectorAll('input,select,textarea').length,
      canvas: document.querySelectorAll('canvas').length,
      svg: document.querySelectorAll('svg').length,
      tables: document.querySelectorAll('table,tr').length,
      nodes: document.querySelectorAll('*').length,
    };
    return { text, counts };
  });

  try {
    page.setDefaultTimeout(timeoutMs);
    await page.goto(srv.url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(200);
    const initial = await snapshot();

    // Probe up to 2 safe visible buttons and capture DOM snapshots after each click
    const postClicks = [];
    const btnCount = await page.locator('button:visible:not([disabled])').count().catch(() => 0);
    const toClick = Math.min(2, btnCount);
    for (let i = 0; i < toClick; i++) {
      try {
        await page.locator('button:visible:not([disabled])').nth(i).click({ timeout: 1500 });
        await page.waitForTimeout(100);
        postClicks.push(await snapshot());
      } catch {
        break;
      }
    }
    return { ok: errors.length === 0, errors, initial, postClicks };
  } catch (err) {
    errors.push(`probe_error:${err.message}`);
    return { ok: false, errors, initial: null, postClicks: [] };
  } finally {
    await context.close().catch(() => {});
    await srv.close().catch(() => {});
  }
}

/**
 * Compare shipped vs recovered execution in Headless Chromium.
 * Supports both single-asset (`assetName`, `shippedCode`, `outputMap`) and multi-asset
 * (`shippedAssets: {name: code}`, `recoveredAssets: {name: outputMap}`).
 */
export async function checkChromeParity({
  browser,
  html,
  assetName = null,
  shippedCode = null,
  outputMap = null,
  shippedAssets = null,
  recoveredMaps = null,
  extraFiles = null,
}) {
  if (!browser) return { ok: false, reason: 'no_browser', shipped_errors: 0, recovered_errors: 0 };

  const baseFiles = new Map(Object.entries(extraFiles || {}));
  const shippedFiles = new Map(baseFiles);
  const recoveredFiles = new Map(baseFiles);

  if (shippedAssets && recoveredMaps) {
    const isHtmlEsm = /<script\b[^>]*\btype=["']module["']/i.test(String(html || ''));
    shippedFiles.set('index.html', html || '<!doctype html><html><body></body></html>');
    recoveredFiles.set('index.html', html || '<!doctype html><html><body></body></html>');
    for (const [name, code] of Object.entries(shippedAssets)) {
      shippedFiles.set(name.replace(/^\/+/, ''), code);
      const recMap = recoveredMaps[name];
      const recJs = recMap ? rebundleRecoveredMap(recMap, { preserveSingleEsm: isHtmlEsm }) : null;
      if (!recJs) {
        return {
          ok: false,
          reason: `rebundle_failed:${name}`,
          shipped_errors: 0,
          recovered_errors: 1,
          dom_initial_match: false,
          dom_interaction_match: false,
        };
      }
      recoveredFiles.set(name.replace(/^\/+/, ''), recJs);
    }
  } else {
    const cleanName = String(assetName || 'app.js').replace(/^\/+/, '');
    const pageHtml = rewriteHtmlForSingleAsset(html, cleanName);
    const recJs = outputMap ? rebundleRecoveredMap(outputMap) : null;
    if (!recJs) {
      return {
        ok: false,
        reason: 'rebundle_failed',
        shipped_errors: 0,
        recovered_errors: 1,
        dom_initial_match: false,
        dom_interaction_match: false,
      };
    }
    shippedFiles.set('index.html', pageHtml);
    shippedFiles.set(cleanName, shippedCode);
    recoveredFiles.set('index.html', pageHtml);
    recoveredFiles.set(cleanName, recJs);
  }

  const shipped = await runPageProbe(browser, shippedFiles);
  const recovered = await runPageProbe(browser, recoveredFiles);

  const sameSnap = (a, b) => {
    if (!a || !b) return false;
    return a.text === b.text && JSON.stringify(a.counts) === JSON.stringify(b.counts);
  };
  const domInitialMatch = sameSnap(shipped.initial, recovered.initial);
  const domInteractionMatch = shipped.postClicks.length === recovered.postClicks.length
    && shipped.postClicks.every((s, idx) => sameSnap(s, recovered.postClicks[idx]));
  const shippedErrSet = new Set(shipped.errors);
  const newRecoveredErrors = recovered.errors.filter((e) => !shippedErrSet.has(e));
  const noNewErrors = newRecoveredErrors.length === 0;
  const ok = Boolean(noNewErrors && domInitialMatch && domInteractionMatch);

  return {
    ok,
    reason: ok
      ? 'ok'
      : !noNewErrors
        ? `recovered_errors:${newRecoveredErrors.slice(0, 2).join('; ')}`
        : !domInitialMatch
          ? 'dom_initial_mismatch'
          : 'dom_interaction_mismatch',
    shipped_errors: shipped.errors.length,
    recovered_errors: recovered.errors.length,
    shipped_error_samples: shipped.errors.slice(0, 3),
    recovered_error_samples: recovered.errors.slice(0, 3),
    dom_initial_match: domInitialMatch,
    dom_interaction_match: domInteractionMatch,
    clicks_probed: shipped.postClicks.length,
  };
}
