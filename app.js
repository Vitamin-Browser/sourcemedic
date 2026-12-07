// Map a whole web app: collect its shipped scripts (from a build directory or a live URL), ask the
// service for a source map per script, and write the maps, annotated copies and recovered sources.
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const SCRIPT_FILE = /\.(?:m|c)?js$/i;
const SKIP_DIRS = new Set(['node_modules', '.git', '.sourcemedic']);

/** The last `sourceMappingURL` comment of a script, or null. */
export function sourceMappingURL(code) {
  const matches = [...String(code).matchAll(/\/\/[#@]\s*sourceMappingURL=([^\s'"]+)\s*$/gm)];
  return matches.length ? matches[matches.length - 1][1] : null;
}

function decodeDataUrl(url) {
  const match = /^data:[^,]*?(;base64)?,(.*)$/s.exec(url);
  if (!match) return null;
  return match[1] ? Buffer.from(match[2], 'base64').toString('utf8') : decodeURIComponent(match[2]);
}

/** A relative path that stays inside its root: no empty, `.` or `..` segments, no drive letters. */
export function safeRelative(value) {
  const parts = String(value).replace(/\\/g, '/').split('/')
    .map((part) => part.replace(/[\x00-\x1f<>:"|?*]/g, '_'))
    .filter((part) => part && part !== '.' && part !== '..');
  return parts.join('/') || 'index';
}

/** Scripts under a build directory, with the native map each one points to or sits next to. */
export async function collectFromDirectory(root, { maxAssets = 500 } = {}) {
  const assets = [];
  const skipped = [];
  async function walk(dir) {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) await walk(full);
      } else if (entry.isFile() && SCRIPT_FILE.test(entry.name)) {
        if (assets.length >= maxAssets) { skipped.push({ path: path.relative(root, full), reason: 'max_assets' }); continue; }
        const code = await readFile(full, 'utf8');
        const asset = { path: path.relative(root, full).split(path.sep).join('/'), code };
        const url = sourceMappingURL(code);
        let mapText = null;
        if (url?.startsWith('data:')) mapText = decodeDataUrl(url);
        else {
          const candidates = [url && !/^[a-z][a-z0-9+.-]*:/i.test(url) ? path.resolve(dir, decodeURIComponent(url)) : null, full + '.map'];
          for (const candidate of candidates.filter(Boolean)) {
            if (!candidate.startsWith(path.resolve(root) + path.sep)) continue;
            try { mapText = await readFile(candidate, 'utf8'); break; } catch { /* not shipped */ }
          }
        }
        if (mapText) asset.sourcemap = mapText;
        assets.push(asset);
      }
    }
  }
  if (!(await stat(root)).isDirectory()) throw new TypeError(`${root} is not a directory`);
  await walk(root);
  let page;
  try { page = { html: await readFile(path.join(root, 'index.html'), 'utf8') }; } catch { /* no page shell */ }
  let screenshotDataUrl;
  for (const [name, mime] of [['screenshot.png', 'image/png'], ['screenshot.jpg', 'image/jpeg'], ['screenshot.jpeg', 'image/jpeg'], ['screenshot.webp', 'image/webp']]) {
    try {
      const buf = await readFile(path.join(root, name));
      if (buf.length > 0 && buf.length <= 1_100_000) {
        screenshotDataUrl = `data:${mime};base64,${buf.toString('base64')}`;
        break;
      }
    } catch { /* no screenshot file */ }
  }
  return { assets, skipped, ...(page ? { page } : {}), ...(screenshotDataUrl ? { screenshotDataUrl } : {}) };
}

function scriptUrlsInHtml(html, base) {
  const urls = [];
  let inline = 0;
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    const src = /\bsrc\s*=\s*["']?([^"'\s>]+)/i.exec(match[1])?.[1];
    if (src) urls.push(new URL(src, base).href);
    else if (match[2].trim() && !/type\s*=\s*["']?(?:application\/(?:ld\+)?json|importmap|text\/(?:template|html))/i.test(match[1])) inline++;
  }
  for (const match of html.matchAll(/<link\b([^>]*)>/gi)) {
    const rel = /\brel\s*=\s*["']?([^"'>]+)/i.exec(match[1])?.[1] || '';
    const as = /\bas\s*=\s*["']?([^"'\s>]+)/i.exec(match[1])?.[1] || '';
    const href = /\bhref\s*=\s*["']?([^"'\s>]+)/i.exec(match[1])?.[1];
    if (href && (/\bmodulepreload\b/i.test(rel) || (/\bpreload\b/i.test(rel) && as === 'script'))) urls.push(new URL(href, base).href);
  }
  return { urls, inline };
}

/** Relative and same-origin module specifiers that appear as string literals in import syntax. */
export function moduleImports(code, base) {
  const out = new Set();
  const patterns = [/\bimport\s*\(\s*["'`]([^"'`$]+)["'`]\s*\)/g, /\b(?:import|export)\b[^"'`;()]*?\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*["']([^"']+)["']/g];
  for (const pattern of patterns) {
    for (const match of String(code).matchAll(pattern)) {
      const spec = match[1];
      if (!/^(?:\.{1,2}\/|\/|https?:)/.test(spec)) continue;
      try {
        const url = new URL(spec, base);
        if (url.origin === new URL(base).origin) out.add(url.href);
      } catch { /* not a URL */ }
    }
  }
  return [...out];
}

/**
 * Scripts a page loads statically: `<script src>`, module preloads and the static or literal
 * dynamic imports of those scripts, same origin only. Chunks loaded through computed URLs (most
 * webpack runtimes) need a browser capture instead.
 */
export async function collectFromUrl(pageUrl, { fetch: send = globalThis.fetch, maxAssets = 200 } = {}) {
  const page = await send(pageUrl, { redirect: 'follow' });
  if (!page.ok) throw new Error(`GET ${pageUrl}: HTTP ${page.status}`);
  const base = page.url || pageUrl;
  const origin = new URL(base).origin;
  const type = page.headers.get('content-type') || '';
  const body = await page.text();
  const queue = [];
  let inline = 0;
  if (/javascript|ecmascript/i.test(type) || SCRIPT_FILE.test(new URL(base).pathname)) queue.push({ url: base, code: body, headers: page.headers });
  else {
    const found = scriptUrlsInHtml(body, base);
    inline = found.inline;
    for (const url of found.urls) queue.push({ url });
  }
  const seen = new Set(queue.map((item) => item.url));
  const assets = [];
  const skipped = [];
  const usedPaths = new Set();
  while (queue.length) {
    const item = queue.shift();
    if (new URL(item.url).origin !== origin) { skipped.push({ url: item.url, reason: 'cross_origin' }); continue; }
    if (assets.length >= maxAssets) { skipped.push({ url: item.url, reason: 'max_assets' }); continue; }
    let code = item.code;
    let headers = item.headers;
    if (code === undefined) {
      const response = await send(item.url, { redirect: 'follow' });
      if (!response.ok) { skipped.push({ url: item.url, reason: `http_${response.status}` }); continue; }
      code = await response.text();
      headers = response.headers;
    }
    let assetPath = safeRelative(decodeURIComponent(new URL(item.url).pathname));
    if (!SCRIPT_FILE.test(assetPath)) assetPath += '.js';
    for (let n = 2; usedPaths.has(assetPath); n++) assetPath = assetPath.replace(/(\.[a-z]+)$/i, `-${n}$1`);
    usedPaths.add(assetPath);
    const asset = { path: assetPath, url: item.url, code };
    const mapUrl = headers?.get?.('sourcemap') || headers?.get?.('x-sourcemap') || sourceMappingURL(code);
    if (mapUrl?.startsWith('data:')) asset.sourcemap = decodeDataUrl(mapUrl);
    else if (mapUrl) {
      try {
        const resolved = new URL(mapUrl, item.url);
        if (resolved.origin === origin) {
          const response = await send(resolved.href, { redirect: 'follow' });
          if (response.ok) asset.sourcemap = await response.text();
        }
      } catch { /* a missing or unreachable map leaves the asset to recovery */ }
    }
    assets.push(asset);
    for (const url of moduleImports(code, item.url)) if (!seen.has(url)) { seen.add(url); queue.push({ url }); }
  }
  const pageContext = /html/i.test(type) ? { html: body, url: base } : undefined;
  return { assets, skipped, inline_scripts: inline, ...(pageContext ? { page: pageContext } : {}) };
}

/** Ask the service for a map per asset, `concurrency` at a time; `page` ({html, url}) is naming evidence. */
// Content hashes bundlers put in file names (`app.3f9a1c2e.js`, `chunk-7QK2ZD5M.js`) change every
// deploy; a script is matched to its previous build by path without them.
const unhashed = (p) => p.replace(/[.-](?=[A-Za-z0-9_]*\d)(?=[A-Za-z0-9_]*[A-Za-z])[A-Za-z0-9_]{6,}(?=\.[cm]?js$)/, '');

/**
 * The recovered maps of an earlier `writeMapOutput` run, for `mapAssets({ prior })`: SourceMedic
 * reuses the previous recovery of every unit a script did not change, which keeps names stable
 * across deploys and skips the model for unchanged code.
 */
export async function loadPriorOutput(dir) {
  const report = JSON.parse(await readFile(path.join(dir, 'sourcemedic-report.json'), 'utf8'));
  const byPath = new Map();
  for (const entry of report.assets || []) {
    if (entry.origin !== 'recovered' || typeof entry.path !== 'string') continue;
    try {
      const code = await readFile(path.join(dir, safeRelative(entry.path)), 'utf8');
      const sourceMap = JSON.parse(await readFile(path.join(dir, safeRelative(entry.path) + '.map'), 'utf8'));
      const prior = { code, source_map: sourceMap };
      byPath.set(entry.path, prior);
      if (!byPath.has(unhashed(entry.path))) byPath.set(unhashed(entry.path), prior);
    } catch { /* that script's output is gone */ }
  }
  return { find: (p) => byPath.get(p) || byPath.get(unhashed(p)) || null, size: byPath.size };
}

/**
 * Map every asset. With a client that maps apps (`client.mapApp`) the assets go in one request, so
 * keys and exports shared between scripts are restored across them; a service that does not take
 * app requests (HTTP 400) gets one request per asset, `concurrency` at a time.
 */
export async function mapAssets(client, assets, { concurrency = 2, options = {}, page, onResult, prior, app = true } = {}) {
  if (app && typeof client.mapApp === 'function' && assets.length > 1) {
    // Parity options belong to each asset; the rest are shared.
    const { verifyParity, parityHarness, functionProbes, ...shared } = options;
    const perAsset = Object.fromEntries(Object.entries({ verifyParity, parityHarness, functionProbes }).filter(([, v]) => v !== undefined));
    const request = assets.map((asset) => {
      const previous = prior?.find(asset.path);
      return { code: asset.code, filename: asset.path, ...(asset.sourcemap ? { sourcemap: asset.sourcemap } : {}),
        ...(previous ? { prior: previous } : {}), ...perAsset };
    });
    try {
      const results = (await client.mapApp({ ...shared, ...(page ? { page } : {}), assets: request }))
        .map((r, i) => (r.ok ? r : { ...r, filename: r.filename ?? assets[i].path }));
      results.forEach((r, i) => onResult?.(assets[i], r, i));
      return results;
    } catch (error) {
      if (error.status !== 400) return assets.map((asset, i) => {
        const r = { ok: false, filename: asset.path, error: error.message, code: error.code };
        onResult?.(asset, r, i);
        return r;
      });
    }
  }
  const results = new Array(assets.length);
  let next = 0;
  async function worker() {
    while (next < assets.length) {
      const index = next++;
      const asset = assets[index];
      try {
        const previous = prior?.find(asset.path);
        results[index] = await client.map({ ...options, ...(page ? { page } : {}), code: asset.code, filename: asset.path,
          ...(asset.sourcemap ? { sourcemap: asset.sourcemap } : {}), ...(previous ? { prior: previous } : {}) });
      } catch (error) {
        results[index] = { ok: false, filename: asset.path, error: error.message, code: error.code };
      }
      onResult?.(asset, results[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, assets.length)) }, worker));
  return results;
}

function withMapComment(code, mapName) {
  const comment = `//# sourceMappingURL=${encodeURI(mapName)}`;
  const existing = /\/\/[#@]\s*sourceMappingURL=[^\s'"]+\s*$/m;
  // The comment sits after the last mapped line, so the map stays exact for the annotated copy.
  if (existing.test(code)) return code.replace(/\/\/[#@]\s*sourceMappingURL=[^\s'"]+(\s*)$/, comment + '$1');
  return code + (code.endsWith('\n') ? '' : '\n') + comment + '\n';
}

async function writeInside(root, relative, content) {
  const target = path.resolve(root, relative);
  if (!target.startsWith(path.resolve(root) + path.sep)) throw new Error(`Refusing to write outside ${root}: ${relative}`);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
  return target;
}

/**
 * Write `<asset>` (annotated with its sourceMappingURL), `<asset>.map`, the map's sources under
 * `sources/<asset>/` and `sourcemedic-report.json`.
 */
export async function writeMapOutput(outDir, assets, results, extra = {}) {
  await mkdir(outDir, { recursive: true });
  const report = { schema_version: 'sourcemedic.app-map.v1', ...extra, assets: [] };
  for (const [index, asset] of assets.entries()) {
    const result = results[index];
    const entry = { path: asset.path, ...(asset.url ? { url: asset.url } : {}), native_map_shipped: Boolean(asset.sourcemap) };
    if (result?.ok) {
      const mapName = path.posix.basename(asset.path) + '.map';
      await writeInside(outDir, asset.path, withMapComment(asset.code, mapName));
      await writeInside(outDir, asset.path + '.map', JSON.stringify({ ...result.source_map, file: path.posix.basename(asset.path) }));
      const sources = result.source_map.sources || [];
      for (const [i, source] of sources.entries()) {
        const content = result.source_map.sourcesContent?.[i];
        if (typeof content === 'string') await writeInside(outDir, `sources/${asset.path}/${safeRelative(source.replace(/^[a-z][a-z0-9+.-]*:\/\/\/?/i, ''))}`, content);
      }
      Object.assign(entry, { origin: result.origin, sources: sources.length,
        coverage: result.report?.coverage ?? null, identifier_coverage: result.report?.identifier_coverage ?? null,
        attempts: (result.attempts || []).map((a) => ({ origin: a.origin, error: a.error })) });
    } else {
      Object.assign(entry, { origin: null, error: result?.error || 'not_mapped' });
    }
    report.assets.push(entry);
  }
  const counts = {};
  for (const entry of report.assets) counts[entry.origin ?? 'failed'] = (counts[entry.origin ?? 'failed'] || 0) + 1;
  report.summary = counts;
  await writeInside(outDir, 'sourcemedic-report.json', JSON.stringify(report, null, 2) + '\n');
  return report;
}
