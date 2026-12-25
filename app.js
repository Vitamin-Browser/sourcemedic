// Map a whole web app: collect its shipped scripts (from a build directory or a live URL), ask the
// service for a source map per script, and write the maps, annotated copies and recovered sources.
import { spawn } from 'node:child_process';
import { accessSync, constants as fsConstants, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
export { extractSources } from './index.js';

const SCRIPT_FILE = /\.(?:m|c)?js$/i;
const SKIP_DIRS = new Set(['node_modules', '.git', '.sourcemedic']);
const NON_JS_SCRIPT_TYPE = /\btype\s*=\s*["']?(?:application\/(?:ld\+)?json|importmap|speculationrules|text\/(?:template|html|plain)|x-shader\/)/i;
const NOMODULE_ATTR = /\bnomodule(?:\s*=|\s|$)/i;
const MIN_INLINE_SCRIPT_CHARS = 20;

const WESTERN_CP1252 = new Map(
  [...new TextDecoder('windows-1252').decode(Uint8Array.from({ length: 256 }, (_, i) => i))].map((c, i) => [c, i]),
);

/**
 * Recover original UTF-8 bytes when a browser or server misdecoded charset-less text as
 * Windows-1252 (e.g. `·` -> `Â·`). Leaves responses with explicit `charset=` or non-mojibake intact.
 */
export function recoverMojibakeBytes(bytes, contentType = '') {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  if (/charset/i.test(String(contentType || '')) || !/^text\/|javascript|json|xml/i.test(String(contentType || '')) || !buf.some((b) => b > 127)) {
    return buf;
  }
  try {
    const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const text = strict.decode(buf);
    const sent = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      const byte = code < 128 ? code : WESTERN_CP1252.get(text[i]);
      if (byte === undefined) return buf;
      sent[i] = byte;
    }
    strict.decode(sent);
    return sent;
  } catch {
    return buf;
  }
}

function decodeCleanText(bytes, contentType = '') {
  return new TextDecoder('utf-8').decode(recoverMojibakeBytes(bytes, contentType));
}

const BOOT_CRITICAL_RE = /(?:^|\/)flags-[a-f0-9]+\.js(?:$|[?#])|secsdk_runtime_bundler|webmssdk/i;
const CRUFT_SCRIPT_HOST_RE = /(?:^|\.)(?:google-analytics\.com|googletagmanager\.com|googletagservices\.com|googleadservices\.com|googlesyndication\.com|doubleclick\.net|facebook\.net|hotjar\.com|fullstory\.com|clarity\.ms|newrelic\.com|nr-data\.net|datadoghq\.com|sentry(?:-cdn)?\.io|segment\.(?:com|io)|mixpanel\.com|amplitude\.com|quantserve\.com|scorecardresearch\.com|criteo\.(?:com|net)|taboola\.com|outbrain\.com|cookielaw\.org|cookiebot\.com|onetrust\.com|osano\.com|trustarc\.com|didomi\.io|usercentrics\.eu|iubenda\.com|sourcepoint\.com|intercom(?:cdn)?\.(?:io|com)|hs-scripts\.com|hs-analytics\.net|cloudflareinsights\.com|polyfill\.io|optimizely\.com|launchdarkly\.com|statsig\.com|tinypass\.com|piano\.io|recaptcha\.net|hcaptcha\.com)$/i;
const CRUFT_SCRIPT_PATH_RE = /(?:^|\/)(?:gtag\/js|gtm\.js|ga\.js|analytics\.js|fbevents\.js|hotjar-\d+\.js|clarity\.js|adsbygoogle|prebid(?:\.min)?\.js|gpt\.js|pubads_impl|cdn-cgi\/rum|polyfill(?:\.min)?\.js|otsdkstub[^/]*|consent-banner[^/]*|cookie-banner[^/]*|gtm-snippet[^/]*|onetrust[^/]*|optanon[^/]*)(?:$|[/?#])/i;
const INLINE_CRUFT_RE = /(?:\bgtag\s*\(|\bGoogleAnalyticsObject\b|\b_gaq\b|\bfbq\s*\(|\bgoogletag\.(?:cmd|defineSlot|display|pubads)|\bOneTrust\b|\bOptanon\b|otSDKStub|\bCookiebot\b|__tcfapi|didomiOnReady|usercentrics)/i;
const INLINE_APP_RE = /\b(?:querySelector(?:All)?|getElementById|customElements|ReactDOM|webpackJsonp|__NEXT_DATA__|localStorage|sessionStorage)\b/;

/** True when a script URL is a tracker, ad, consent, or legacy polyfill asset not worth source-map recovery. */
export function isCruftScriptUrl(rawUrl, pageUrl = '') {
  try {
    const u = new URL(String(rawUrl || ''), pageUrl || undefined);
    if (BOOT_CRITICAL_RE.test(u.href)) return false;
    if (CRUFT_SCRIPT_HOST_RE.test(u.hostname)) return true;
    return CRUFT_SCRIPT_PATH_RE.test(u.pathname);
  } catch {
    return false;
  }
}

/** True when an inline `<script>` body is only a small tracker/consent bootstrap. */
export function isCruftInlineScript(code) {
  const text = String(code || '').trim();
  if (!text || text.length > 3000) return false;
  if (INLINE_APP_RE.test(text)) return false;
  return INLINE_CRUFT_RE.test(text);
}

/** True when captured HTML looks like a WAF/bot-verification challenge rather than real page content. */
export function isBotChallengeHtml(html, status = 200) {
  const text = String(html || '');
  const visible = text
    .replace(/<(script|style|title|svg)\b[\s\S]*?<\/\1\s*>|<!--[\s\S]*?-->|<[^>]*>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if ([202, 403, 429, 503].includes(Number(status)) && /<script/i.test(text) && visible.length <= 600) return true;
  return visible.length <= 400
    && /(?:cf-browser-verification|challenges\.cloudflare\.com\/turnstile|__cf_chl_|_cf_chl_opt|awswaf\.com|captcha-delivery\.com|datadome|just a moment\.\.\.)/i.test(text);
}

/** Lightweight pre-document runtime hook that attributes live listeners & timers to originating script URLs. */
const CAPTURE_HOOKS_SCRIPT = `(function(){
  if (globalThis.__sm_hooks) return;
  const hooks = [];
  const seen = new Set();
  Object.defineProperty(globalThis, '__sm_hooks', { value: hooks });
  const scriptOf = () => {
    const cur = document.currentScript;
    if (cur && cur.tagName === 'SCRIPT') return cur.src || location.href;
    for (const line of String(new Error().stack || '').split('\\n')) {
      if (/__sm_hooks/.test(line)) continue;
      const m = /((?:https?|blob):[^)\\s]+):\\d+:\\d+/.exec(line);
      if (m) return m[1];
    }
    return '';
  };
  const note = (kind, type, target) => {
    if (hooks.length >= 250) return;
    const script = scriptOf();
    if (!script) return;
    const tag = target && target.tagName ? String(target.tagName).toLowerCase() : (target === window ? 'window' : target === document ? 'document' : '');
    const key = kind + '|' + (type || '') + '|' + tag + '|' + script;
    if (seen.has(key)) return;
    seen.add(key);
    hooks.push({ kind, script, ...(type ? { type } : {}), ...(tag ? { target: tag } : {}) });
  };
  const origAdd = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function(type, listener, options) {
    try { note('listen', String(type || ''), this); } catch {}
    return origAdd.call(this, type, listener, options);
  };
  const origTimeout = window.setTimeout.bind(window);
  const origInterval = window.setInterval.bind(window);
  window.setTimeout = function(fn, delay) {
    try { note('timeout'); } catch {}
    return origTimeout.apply(window, arguments);
  };
  window.setInterval = function(fn, delay) {
    try { note('interval'); } catch {}
    return origInterval.apply(window, arguments);
  };
})();`;

/** The last `sourceMappingURL` comment of a script, or null. */
export function sourceMappingURL(code) {
  const matches = [...String(code).matchAll(/\/\/[#@]\s*sourceMappingURL=([^\s'"]+)\s*$/gm)];
  return matches.length ? matches[matches.length - 1][1] : null;
}

// A `%` that starts no escape is kept as it is.
function decodeUri(text) {
  try { return decodeURIComponent(text); } catch { return text; }
}

function decodeDataUrl(url) {
  const match = /^data:[^,]*?(;base64)?,(.*)$/s.exec(url);
  if (!match) return null;
  return match[1] ? Buffer.from(match[2], 'base64').toString('utf8') : decodeUri(match[2]);
}

/** A relative path that stays inside its root: no empty, `.` or `..` segments, no drive letters. */
export function safeRelative(value) {
  const parts = String(value).replace(/\\/g, '/').split('/')
    .map((part) => part.replace(/[\x00-\x1f<>:"|?*]/g, '_'))
    .filter((part) => part && part !== '.' && part !== '..');
  return parts.join('/') || 'index';
}

/** `[element, attributes, body]` of each `<script>`, in one pass: a single pattern would rescan the
 * rest of a hostile page from every tag that is not closed. */
function* scriptElements(html) {
  const open = /<script\b/gi;
  const close = /<\/script\s*>/gi;
  for (let m; (m = open.exec(html));) {
    const gt = html.indexOf('>', open.lastIndex);
    if (gt < 0) return;
    close.lastIndex = gt + 1;
    const end = close.exec(html);
    if (!end) return;
    yield [html.slice(m.index, close.lastIndex), html.slice(open.lastIndex, gt), html.slice(gt + 1, end.index)];
    open.lastIndex = close.lastIndex;
  }
}

/** Extract executable inline `<script>` blocks from HTML as virtual assets (`__inline_0.js`, ...). */
export function extractInlineScripts(html, { minChars = MIN_INLINE_SCRIPT_CHARS, skipCruft = false } = {}) {
  const out = [];
  let idx = 0;
  for (const match of scriptElements(String(html || ''))) {
    const attrs = match[1] || '';
    const src = /\bsrc\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1];
    if (src) continue;
    if (NON_JS_SCRIPT_TYPE.test(attrs) || NOMODULE_ATTR.test(attrs)) continue;
    const code = (match[2] || '').trim();
    if (code.length < minChars) continue;
    if (skipCruft && isCruftInlineScript(code)) continue;
    out.push({ path: `__inline_${idx}.js`, code, inline: true, inlineIndex: idx });
    idx++;
  }
  return out;
}

/** Scripts under a build directory, with the native map each one points to or sits next to. */
export async function collectFromDirectory(root, { maxAssets = Infinity, includeInline = true } = {}) {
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
          const candidates = [url && !/^[a-z][a-z0-9+.-]*:/i.test(url) ? path.resolve(dir, decodeUri(url)) : null, full + '.map'];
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
  let inlineNotMapped = 0;
  try {
    const html = await readFile(path.join(root, 'index.html'), 'utf8');
    page = { html };
    const inlineAssets = extractInlineScripts(html);
    if (includeInline) {
      for (const ia of inlineAssets) {
        if (assets.length >= maxAssets) { skipped.push({ path: ia.path, reason: 'max_assets' }); continue; }
        assets.push(ia);
      }
    } else {
      inlineNotMapped = inlineAssets.length;
    }
  } catch { /* no page shell */ }
  let screenshotDataUrl;
  for (const [name, mime] of [['screenshot.png', 'image/png'], ['screenshot.jpg', 'image/jpeg'], ['screenshot.jpeg', 'image/jpeg'], ['screenshot.webp', 'image/webp']]) {
    try {
      const buf = await readFile(path.join(root, name));
      if (buf.length > 0) {
        screenshotDataUrl = `data:${mime};base64,${buf.toString('base64')}`;
        break;
      }
    } catch { /* no screenshot file */ }
  }
  return {
    assets,
    skipped,
    ...(inlineNotMapped ? { inline_scripts: inlineNotMapped } : {}),
    ...(page ? { page } : {}),
    ...(screenshotDataUrl ? { screenshotDataUrl } : {}),
  };
}

function scriptUrlsInHtml(html, base) {
  const urls = [];
  let inline = 0;
  const resolve = (raw, against) => {
    try { return new URL(raw.replace(/&amp;/gi, '&'), against).href; } catch { return null; }
  };
  const baseHref = /<base\b[^>]*?\bhref\s*=\s*["']?([^"'\s>]+)/i.exec(html)?.[1];
  if (baseHref) base = resolve(baseHref, base) || base;
  const add = (raw) => { const url = resolve(raw, base); if (url) urls.push(url); };
  for (const match of scriptElements(html)) {
    const attrs = match[1] || '';
    if (NOMODULE_ATTR.test(attrs)) continue;
    if (/\btype\s*=\s*["']?importmap["']?/i.test(attrs)) {
      try {
        const parsed = JSON.parse(match[2] || '{}');
        if (parsed && typeof parsed.imports === 'object') {
          for (const target of Object.values(parsed.imports)) {
            if (typeof target === 'string') add(target);
          }
        }
      } catch { /* ignore malformed importmap */ }
      continue;
    }
    const src = /\bsrc\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1];
    if (src) add(src);
    else if (match[2].trim().length >= MIN_INLINE_SCRIPT_CHARS && !NON_JS_SCRIPT_TYPE.test(attrs)) inline++;
  }
  for (const match of html.matchAll(/<link\b([^>]*)>/gi)) {
    const rel = /\brel\s*=\s*["']?([^"'>]+)/i.exec(match[1])?.[1] || '';
    const as = /\bas\s*=\s*["']?([^"'\s>]+)/i.exec(match[1])?.[1] || '';
    const href = /\bhref\s*=\s*["']?([^"'\s>]+)/i.exec(match[1])?.[1];
    if (href && (/\bmodulepreload\b/i.test(rel) || (/\bpreload\b/i.test(rel) && as === 'script'))) add(href);
  }
  return { urls, inline };
}

/** Locate an installed Chromium / Google Chrome executable, or null if none is found. */
export function findBrowserBinary() {
  const candidates = [];
  if (process.env.SOURCEMEDIC_BROWSER) candidates.push(process.env.SOURCEMEDIC_BROWSER);
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const names = process.platform === 'win32'
    ? ['chrome.exe', 'msedge.exe', 'chromium.exe']
    : ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable'];
  for (const dir of pathDirs) {
    for (const name of names) candidates.push(path.join(dir, name));
  }
  if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium');
  }
  for (const candidate of candidates) {
    try {
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch { /* not executable */ }
  }
  return null;
}

function summarizeJsonSchema(text) {
  try {
    const parsed = JSON.parse(text);
    const sample = Array.isArray(parsed) ? parsed[0] : parsed;
    if (sample && typeof sample === 'object' && !Array.isArray(sample)) {
      const keys = Object.keys(sample).slice(0, 16);
      if (keys.length) return { shape: Array.isArray(parsed) ? 'array' : 'object', keys };
    }
  } catch { /* not JSON */ }
  return null;
}

/**
 * Capture a live URL with a headless Chromium/Chrome browser via pure-Node CDP (zero extra deps):
 * collects dynamically loaded same-origin scripts, rendered DOM HTML, visible text, intercepted
 * same-origin JSON API key schemas (`page.ref_dom.api_schemas`), and a 640x400 JPEG screenshot.
 */
export async function collectFromUrlBrowser(pageUrl, {
  browserPath = findBrowserBinary(),
  maxAssets = Infinity,
  includeInline = true,
  skipCruft = false,
  timeoutMs = 20_000,
  waitAfterLoadMs = 900,
} = {}) {
  if (!browserPath) throw new Error('No Chromium/Chrome binary found (set SOURCEMEDIC_BROWSER or pass --no-browser)');
  if (typeof globalThis.WebSocket !== 'function') throw new Error('WebSocket global unavailable (requires Node.js 22+)');

  // A throwaway profile: Chrome 136+ refuses remote debugging on the default profile, and a fresh
  // one avoids first-run work and lock contention with the user's own browser.
  const profileDir = mkdtempSync(path.join(tmpdir(), 'sourcemedic-browser-'));
  let child;
  const launch = (extraArgs) => new Promise((resolve, reject) => {
    child = spawn(browserPath, [
      '--headless=new',
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-extensions',
      '--remote-debugging-port=0',
      '--window-size=1280,800',
      ...extraArgs,
      'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    let buf = '';
    // Cold starts on CI runners can take well over 10s; allow the whole capture budget.
    const timer = setTimeout(() => reject(new Error(`Headless browser startup timed out after ${timeoutMs}ms`)), timeoutMs);
    const onData = (chunk) => {
      buf += chunk.toString('utf8');
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        child.stderr.off('data', onData);
        child.stderr.resume();
        resolve(m[1]);
      }
    };
    child.stderr.on('data', onData);
    // 'close' and not 'exit': by then all of stderr has been read.
    child.once('close', (code) => {
      clearTimeout(timer);
      reject(Object.assign(new Error(`Headless browser exited early (code ${code})`), { noSandbox: /sandbox/i.test(buf) }));
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  let ws;
  try {
    // Chrome cannot sandbox itself as root or in most containers, and says so as it exits.
    const wsBase = await launch([]).catch((error) => {
      if (!error.noSandbox) throw error;
      return launch(['--no-sandbox']);
    });

    const dbgOrigin = wsBase.replace(/^ws:/, 'http:').replace(/\/devtools\/.*$/, '');
    const targets = await (await globalThis.fetch(`${dbgOrigin}/json/list`)).json();
    const pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (!pageTarget) throw new Error('No CDP page target available');

    ws = new globalThis.WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket connection timed out')), 5000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', (ev) => { clearTimeout(timer); reject(new Error(ev?.message || 'CDP WebSocket error')); }, { once: true });
    });

    let nextId = 1;
    const pending = new Map();
    const listeners = new Map();
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || 'CDP error'));
        else resolve(msg.result);
      } else if (msg.method) {
        const list = listeners.get(msg.method);
        if (list) for (const fn of list) fn(msg.params);
      }
    });

    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, Math.min(timeoutMs, 15_000));
      pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
    const onEvent = (method, fn) => {
      if (!listeners.has(method)) listeners.set(method, []);
      listeners.get(method).push(fn);
    };

    const scriptRequests = new Map(); // requestId -> { url, headers }
    const jsonRequests = new Map();   // requestId -> { url }
    const finished = new Set();

    onEvent('Network.responseReceived', (p) => {
      const resp = p?.response;
      if (!resp?.url || resp.status >= 400) return;
      const mime = String(resp.mimeType || '').toLowerCase();
      if (p.type === 'Script' || /javascript|ecmascript/.test(mime)) {
        scriptRequests.set(p.requestId, { url: resp.url, headers: resp.headers || {} });
      } else if (/json/.test(mime)) {
        jsonRequests.set(p.requestId, { url: resp.url });
      }
    });
    onEvent('Network.loadingFinished', (p) => {
      if (p?.requestId) finished.add(p.requestId);
    });

    let loadFired;
    const loadPromise = new Promise((resolve) => { loadFired = resolve; });
    onEvent('Page.loadEventFired', () => loadFired());

    await cdp('Network.enable');
    await cdp('Page.enable');
    await cdp('Runtime.enable');
    await cdp('Page.addScriptToEvaluateOnNewDocument', { source: CAPTURE_HOOKS_SCRIPT }).catch(() => {});
    await cdp('Page.navigate', { url: pageUrl });
    await Promise.race([loadPromise, new Promise((r) => setTimeout(r, Math.max(2000, timeoutMs - 3000)))]);
    if (waitAfterLoadMs > 0) await new Promise((r) => setTimeout(r, waitAfterLoadMs));

    const evalRes = await cdp('Runtime.evaluate', {
      expression: 'JSON.stringify({ url: location.href, html: document.documentElement.outerHTML, text: (document.body && document.body.innerText ? document.body.innerText.slice(0, 1200) : ""), hooks: Array.isArray(globalThis.__sm_hooks) ? globalThis.__sm_hooks.slice(0, 120) : [] })',
      returnByValue: true,
    });
    const pageInfo = JSON.parse(evalRes?.result?.value || '{}');
    const finalUrl = pageInfo.url || pageUrl;
    const origin = new URL(finalUrl).origin;
    const html = String(pageInfo.html || '');
    const visibleText = String(pageInfo.text || '').trim();
    const runtimeHooks = Array.isArray(pageInfo.hooks) ? pageInfo.hooks : [];

    let screenshotDataUrl;
    try {
      const shot = await cdp('Page.captureScreenshot', {
        format: 'jpeg',
        quality: 72,
        clip: { x: 0, y: 0, width: 1280, height: 800, scale: 0.5 },
      });
      if (shot?.data) screenshotDataUrl = `data:image/jpeg;base64,${shot.data}`;
    } catch { /* screenshot is best-effort */ }

    const assets = [];
    const skipped = [];
    const usedPaths = new Set();
    const seenUrls = new Set();
    for (const [reqId, info] of scriptRequests.entries()) {
      if (seenUrls.has(info.url)) continue;
      seenUrls.add(info.url);
      let parsedUrl;
      try { parsedUrl = new URL(info.url); } catch { continue; }
      if (parsedUrl.origin !== origin) { skipped.push({ url: info.url, reason: 'cross_origin' }); continue; }
      if (skipCruft && isCruftScriptUrl(info.url, finalUrl)) { skipped.push({ url: info.url, reason: 'cruft' }); continue; }
      if (assets.length >= maxAssets) { skipped.push({ url: info.url, reason: 'max_assets' }); continue; }
      if (!finished.has(reqId)) continue;
      let code;
      try {
        const bodyRes = await cdp('Network.getResponseBody', { requestId: reqId });
        const ct = Object.entries(info.headers || {}).find(([k]) => k.toLowerCase() === 'content-type')?.[1] || 'application/javascript';
        const rawBytes = bodyRes.base64Encoded ? Buffer.from(bodyRes.body || '', 'base64') : Buffer.from(String(bodyRes.body || ''), 'utf8');
        code = decodeCleanText(rawBytes, ct);
      } catch {
        skipped.push({ url: info.url, reason: 'body_unavailable' });
        continue;
      }
      if (!code.trim()) continue;
      let assetPath = safeRelative(decodeUri(parsedUrl.pathname));
      if (!SCRIPT_FILE.test(assetPath)) assetPath += '.js';
      for (let n = 2; usedPaths.has(assetPath); n++) assetPath = assetPath.replace(/(\.[a-z]+)$/i, `-${n}$1`);
      usedPaths.add(assetPath);
      const asset = { path: assetPath, url: info.url, code };
      const hdrMap = Object.fromEntries(Object.entries(info.headers).map(([k, v]) => [k.toLowerCase(), v]));
      const mapUrl = hdrMap.sourcemap || hdrMap['x-sourcemap'] || sourceMappingURL(code);
      if (mapUrl?.startsWith('data:')) asset.sourcemap = decodeDataUrl(mapUrl);
      else if (mapUrl) {
        try {
          const resolved = new URL(mapUrl, info.url);
          if (resolved.origin === origin) {
            const resp = await globalThis.fetch(resolved.href, { redirect: 'follow' });
            if (resp.ok) asset.sourcemap = await resp.text();
          }
        } catch { /* missing map leaves asset to recovery */ }
      }
      assets.push(asset);
    }

    // Extract intercepted same-origin JSON API key schemas (for ref_dom.api_schemas)
    const apiSchemas = [];
    for (const [reqId, info] of jsonRequests.entries()) {
      if (apiSchemas.length >= 8) break;
      try {
        const u = new URL(info.url);
        if (u.origin !== origin || !finished.has(reqId)) continue;
        const bodyRes = await cdp('Network.getResponseBody', { requestId: reqId });
        const raw = bodyRes.base64Encoded ? Buffer.from(bodyRes.body || '', 'base64').toString('utf8') : String(bodyRes.body || '');
        const schema = summarizeJsonSchema(raw);
        if (schema) apiSchemas.push({ endpoint: u.pathname, ...schema });
      } catch { /* ignore unreadable API bodies */ }
    }

    let inlineNotMapped = 0;
    const inlineAssets = extractInlineScripts(html, { skipCruft });
    if (includeInline) {
      for (const ia of inlineAssets) {
        if (assets.length >= maxAssets) { skipped.push({ path: ia.path, reason: 'max_assets' }); continue; }
        assets.push(ia);
      }
    } else {
      inlineNotMapped = inlineAssets.length;
    }

    const refDom = {};
    if (visibleText) refDom.text = visibleText;
    if (apiSchemas.length) refDom.api_schemas = apiSchemas;
    if (runtimeHooks.length) refDom.runtime_hooks = runtimeHooks;
    const botChallenge = isBotChallengeHtml(html);
    const pageContext = {
      html,
      url: finalUrl,
      ...(botChallenge ? { bot_challenge: true } : {}),
      ...(Object.keys(refDom).length ? { ref_dom: refDom } : {}),
    };
    return {
      assets,
      skipped,
      capture: 'browser',
      ...(inlineNotMapped ? { inline_scripts: inlineNotMapped } : {}),
      page: pageContext,
      ...(screenshotDataUrl ? { screenshotDataUrl } : {}),
    };
  } finally {
    try { ws?.close(); } catch { /* ignore */ }
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise((resolve) => { child.once('exit', resolve); setTimeout(resolve, 3000).unref?.(); });
    }
    try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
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
 * Scripts a page loads. By default (`browser: 'auto'`), uses a headless Chromium/Chrome browser
 * when installed (and no custom `fetch` is provided) to capture dynamically loaded chunks,
 * rendered DOM, intercepted JSON API schemas, and a viewport screenshot; falls back cleanly to
 * static HTTP fetch (`<script src>`, module preloads, literal imports, inline scripts).
 */
export async function collectFromUrl(pageUrl, {
  fetch: customFetch,
  maxAssets = Infinity,
  browser = 'auto',
  includeInline = true,
  skipCruft = false,
  timeoutMs,
  waitAfterLoadMs,
} = {}) {
  const isDirectScript = SCRIPT_FILE.test(new URL(pageUrl).pathname);
  let browserError = null;
  if (!customFetch && !isDirectScript && browser !== false) {
    const browserPath = typeof browser === 'string' && browser !== 'auto' ? browser : findBrowserBinary();
    if (browser === true || browserPath) {
      try {
        return await collectFromUrlBrowser(pageUrl, {
          browserPath,
          maxAssets,
          includeInline,
          skipCruft,
          ...(timeoutMs ? { timeoutMs } : {}),
          ...(waitAfterLoadMs !== undefined ? { waitAfterLoadMs } : {}),
        });
      } catch (err) {
        if (browser === true) throw err;
        // Fall back cleanly to static HTTP fetch in `auto` mode, but say why.
        browserError = String(err?.message || err);
      }
    }
  }
  const send = customFetch || globalThis.fetch;
  const page = await send(pageUrl, { redirect: 'follow' });
  if (!page.ok) throw new Error(`GET ${pageUrl}: HTTP ${page.status}`);
  const base = page.url || pageUrl;
  const origin = new URL(base).origin;
  const type = page.headers.get('content-type') || '';
  const body = typeof page.arrayBuffer === 'function'
    ? decodeCleanText(new Uint8Array(await page.arrayBuffer()), type || 'text/html')
    : await page.text();
  const queue = [];
  let inlineNotMapped = 0;
  let inlineAssets = [];
  if (/javascript|ecmascript/i.test(type) || SCRIPT_FILE.test(new URL(base).pathname)) queue.push({ url: base, code: body, headers: page.headers });
  else {
    const found = scriptUrlsInHtml(body, base);
    for (const url of found.urls) queue.push({ url });
    if (includeInline) inlineAssets = extractInlineScripts(body, { skipCruft });
    else inlineNotMapped = found.inline;
  }
  const seen = new Set(queue.map((item) => item.url));
  const assets = [];
  const skipped = [];
  const usedPaths = new Set();
  while (queue.length) {
    const item = queue.shift();
    if (new URL(item.url).origin !== origin) { skipped.push({ url: item.url, reason: 'cross_origin' }); continue; }
    if (skipCruft && isCruftScriptUrl(item.url, base)) { skipped.push({ url: item.url, reason: 'cruft' }); continue; }
    if (assets.length >= maxAssets) { skipped.push({ url: item.url, reason: 'max_assets' }); continue; }
    let code = item.code;
    let headers = item.headers;
    if (code === undefined) {
      const response = await send(item.url, { redirect: 'follow' });
      if (!response.ok) { skipped.push({ url: item.url, reason: `http_${response.status}` }); continue; }
      const rct = response.headers?.get?.('content-type') || 'application/javascript';
      code = typeof response.arrayBuffer === 'function'
        ? decodeCleanText(new Uint8Array(await response.arrayBuffer()), rct)
        : await response.text();
      headers = response.headers;
    }
    let assetPath = safeRelative(decodeUri(new URL(item.url).pathname));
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
  for (const ia of inlineAssets) {
    if (assets.length >= maxAssets) { skipped.push({ path: ia.path, reason: 'max_assets' }); continue; }
    assets.push(ia);
  }
  const pageContext = /html/i.test(type) ? { html: body, url: base } : undefined;
  return {
    assets,
    skipped,
    capture: 'fetch',
    ...(browserError ? { browser_error: browserError } : {}),
    ...(inlineNotMapped ? { inline_scripts: inlineNotMapped } : {}),
    ...(pageContext ? { page: pageContext } : {}),
  };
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


// A 400 is only "this service maps one asset per request" when it says so: an older service refuses the
// `assets` field, an older gateway finds no `code`, and an older service capped the asset count. Any
// other 400 is a real error in the request and is reported, not retried per asset.
const WHOLE_PAGE_UNSUPPORTED_400 = /^(?:unknown map option: (?:.*, )?assets\b|missing_source\b|at most \d+ assets per request)/;

/** Why a whole-page request should be retried one asset at a time, or null when it should not. */
function wholePageFallback(error) {
  if (error?.status === 413) return 'payload_too_large';
  if (error?.status === 404 || error?.status === 405) return 'whole_page_unsupported';
  if (error?.status === 400 && WHOLE_PAGE_UNSUPPORTED_400.test(String(error.message || ''))) return 'whole_page_unsupported';
  return null;
}

/**
 * Map every asset. With a client that maps apps (`client.mapApp`) the assets go in one request, so
 * keys and exports shared between scripts are restored across them. When that request cannot be made
 * (larger than `maxAppBytes`, a 413, or a service without whole-page support) the assets are mapped one
 * request each, `concurrency` at a time, and the fallback is reported: the returned array and every
 * result carry `wholePage: false`, `fallbackReason` and `fallbackDetail`. A whole-page request that
 * went through has `wholePage: true` on the array.
 */
export async function mapAssets(client, assets, {
  concurrency = 2,
  options = {},
  page,
  screenshotDataUrl,
  onResult,
  prior,
  app = true,
  signal,
  headers,
  // No client-side cap by default: the service knows its own limit and answers 413 (reported fallback).
  maxAppBytes = Infinity,
} = {}) {
  const findPrior = (assetPath) => (typeof prior === 'function' ? prior(assetPath) : prior?.find?.(assetPath)) || null;
  const reqOpts = { ...(signal ? { signal } : {}), ...(headers ? { headers } : {}) };
  const mergedOptions = { ...options, ...(screenshotDataUrl ? { screenshotDataUrl } : {}) };
  let fallback = null;

  if (app && typeof client.mapApp === 'function' && assets.length > 1) {
    if (signal?.aborted) throw signal.reason;
    // Parity options belong to each asset; the rest are shared.
    const { verifyParity, parityHarness, functionProbes, ...shared } = mergedOptions;
    const perAsset = Object.fromEntries(Object.entries({ verifyParity, parityHarness, functionProbes }).filter(([, v]) => v !== undefined));
    const request = assets.map((asset) => {
      const previous = findPrior(asset.path);
      return { code: asset.code, filename: asset.path, ...(asset.sourcemap ? { sourcemap: asset.sourcemap } : {}),
        ...(asset.modulePlan ? { modulePlan: asset.modulePlan } : {}),
        ...(asset.priorityModuleId ? { priorityModuleId: asset.priorityModuleId } : {}),
        ...(previous ? { prior: previous } : {}), ...perAsset };
    });
    const appPayload = { ...shared, ...(page ? { page } : {}), assets: request };
    const estBytes = Buffer.byteLength(JSON.stringify(appPayload), 'utf8');
    if (estBytes > maxAppBytes) {
      fallback = { reason: 'exceeds_max_app_bytes',
        detail: `The whole page is ${estBytes} bytes, over maxAppBytes (${maxAppBytes}); mapped one asset per request instead. ` +
          'Raise or drop maxAppBytes to send the whole page.' };
    } else {
      try {
        const results = (await client.mapApp(appPayload, reqOpts))
          .map((r, i) => (r.ok ? r : { ...r, filename: r.filename ?? assets[i].path }));
        results.forEach((r, i) => onResult?.(assets[i], r, i));
        return Object.assign(results, { wholePage: true });
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        const reason = wholePageFallback(error);
        if (!reason) {
          const failed = assets.map((asset, i) => {
            const r = { ok: false, filename: asset.path, error: error.message, code: error.code };
            onResult?.(asset, r, i);
            return r;
          });
          return Object.assign(failed, { wholePage: false });
        }
        fallback = { reason, detail: `The service refused the whole-page request (HTTP ${error.status}: ${error.message}); ` +
          'mapped one asset per request instead, without whole-page context.' };
      }
    }
  }
  const surfaced = fallback ? { wholePage: false, fallbackReason: fallback.reason, fallbackDetail: fallback.detail } : null;
  const results = new Array(assets.length);
  let next = 0;
  async function worker() {
    while (next < assets.length) {
      if (signal?.aborted) throw signal.reason;
      const index = next++;
      const asset = assets[index];
      try {
        const previous = findPrior(asset.path);
        results[index] = await client.map({ ...mergedOptions, ...(page ? { page } : {}), code: asset.code, filename: asset.path,
          ...(asset.sourcemap ? { sourcemap: asset.sourcemap } : {}),
          ...(asset.modulePlan ? { modulePlan: asset.modulePlan } : {}),
          ...(asset.priorityModuleId ? { priorityModuleId: asset.priorityModuleId } : {}),
          ...(previous ? { prior: previous } : {}) }, reqOpts);
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        results[index] = { ok: false, filename: asset.path, error: error.message, code: error.code };
      }
      if (surfaced) results[index] = { ...results[index], ...surfaced };
      onResult?.(asset, results[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, assets.length)) }, worker));
  return Object.assign(results, surfaced || { wholePage: assets.length <= 1 });
}

function withMapComment(code, mapName) {
  const comment = `//# sourceMappingURL=${encodeURI(mapName)}`;
  // The comment sits after the last mapped line, so the map stays exact for the annotated copy.
  const last = /\/\/[#@]\s*sourceMappingURL=[^\s'"]+(\s*)$/.exec(code);
  if (last) return code.slice(0, last.index) + comment + last[1];
  return code + (code.endsWith('\n') ? '' : '\n') + comment + '\n';
}

/**
 * `safeRelative`, a different path each time: `../a.js` and `a.js` are two sources, and a source
 * cannot be a file where another needs a directory. Names differing only in case count as equal.
 */
function distinctPaths() {
  const files = new Set();
  const dirs = new Set();
  return (value) => {
    const wanted = safeRelative(value);
    for (let n = 1; ; n++) {
      const parts = wanted.split('/');
      if (n > 1) {
        // Beside the file or directory in the way.
        const at = parts.findIndex((_, i) => files.has(parts.slice(0, i + 1).join('/').toLowerCase()));
        const i = at < 0 ? parts.length - 1 : at;
        parts[i] = parts[i].replace(/(\.[^.]*)?$/, (ext) => `-${n}${ext}`);
      }
      const key = parts.join('/').toLowerCase();
      const parents = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/').toLowerCase());
      if (files.has(key) || dirs.has(key) || parents.some((p) => files.has(p))) continue;
      files.add(key);
      for (const p of parents) dirs.add(p);
      return parts.join('/');
    }
  };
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
 * `sources/<asset>/`, optional Chrome/Firefox DevTools Local Overrides under `devtools-overrides/`,
 * and `sourcemedic-report.json`.
 */
export async function writeMapOutput(outDir, assets, results, extra = {}) {
  await mkdir(outDir, { recursive: true });
  const { devtoolsOverrides, ...reportExtra } = extra;
  const emitOverrides = devtoolsOverrides === false
    ? false
    : Boolean(devtoolsOverrides) || assets.some((a) => Boolean(a.url));
  const overridesOrigin = typeof devtoolsOverrides === 'string' && /^https?:\/\//i.test(devtoolsOverrides)
    ? new URL(devtoolsOverrides).host
    : null;
  let overridesWritten = 0;

  const report = { schema_version: 'sourcemedic.app-map.v1', ...reportExtra, assets: [] };
  for (const [index, asset] of assets.entries()) {
    const result = results[index];
    const entry = {
      path: asset.path,
      ...(asset.url ? { url: asset.url } : {}),
      ...(asset.inline ? { inline: true } : {}),
      native_map_shipped: Boolean(asset.sourcemap),
    };
    if (result?.ok) {
      const mapName = path.posix.basename(asset.path) + '.map';
      const mapObj = { ...result.source_map, file: path.posix.basename(asset.path) };
      const mapJson = JSON.stringify(mapObj);
      await writeInside(outDir, asset.path, withMapComment(asset.code, mapName));
      await writeInside(outDir, asset.path + '.map', mapJson);
      const sources = result.source_map.sources || [];
      const pathOf = distinctPaths();
      for (const [i, source] of sources.entries()) {
        const content = result.source_map.sourcesContent?.[i];
        if (typeof content === 'string') await writeInside(outDir, `sources/${asset.path}/${pathOf(String(source ?? `source_${i}.js`).replace(/^[a-z][a-z0-9+.-]*:\/\/\/?/i, ''))}`, content);
      }
      if (emitOverrides && !asset.inline) {
        let host = overridesOrigin;
        let urlPath = asset.path;
        if (asset.url) {
          try {
            const parsed = new URL(asset.url);
            host = parsed.host;
            urlPath = safeRelative(decodeUri(parsed.pathname));
          } catch { /* fall back to overridesOrigin/asset.path */ }
        }
        if (host && urlPath) {
          const safeHost = host.replace(/[^a-zA-Z0-9._:-]/g, '_');
          const dataMapUrl = `data:application/json;charset=utf-8;base64,${Buffer.from(mapJson, 'utf8').toString('base64')}`;
          await writeInside(outDir, `devtools-overrides/${safeHost}/${urlPath}`, withMapComment(asset.code, dataMapUrl));
          overridesWritten++;
        }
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
  if (overridesWritten > 0) report.devtools_overrides_dir = 'devtools-overrides';
  await writeInside(outDir, 'sourcemedic-report.json', JSON.stringify(report, null, 2) + '\n');
  return report;
}
