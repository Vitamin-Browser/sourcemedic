#!/usr/bin/env node
/**
 * High-throughput persistent headless Chrome CDP pool for web-deminify.
 * Uses Node 22 built-in WebSocket + Chrome DevTools Protocol (flatten sessions)
 * to render PNG screenshots AND inspect DOM/JS runtime errors in ~40-80ms/page.
 *
 * Usage (batch mode):
 *   node src/chrome_cdp.mjs --input jobs.jsonl --output results.jsonl --concurrency 8
 *
 * Each input JSONL line:
 *   { "id": "...", "html": "...", "out_png": "/abs/path.png" | null, "width": 640, "height": 480 }
 *
 * Each output JSONL line:
 *   { "id": "...", "ok": true, "errors": [...], "text": "...", "tags": {...}, "el_count": N, "scroll_h": H, "png_ok": true }
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const CHROME_BIN = '/usr/bin/google-chrome';

const DETERMINISTIC_SHIM = `
window.__wdm_errors = [];
window.__wdm_api_schemas = [];
window.__wdm_shadows = [];
window.__wdm_canvas_text = [];
window.__wdm_webgl_uniforms = [];
window.__wdm_cssom_rules = [];
window.addEventListener('error', function(e) {
  window.__wdm_errors.push(String(e.message || e.error || 'error'));
});
window.addEventListener('unhandledrejection', function(e) {
  window.__wdm_errors.push(String(e.reason || 'rejection'));
});
window.alert = window.confirm = window.prompt = function() {};
(function() {
  try {
    var origAttach = Element.prototype.attachShadow;
    if (typeof origAttach === 'function') {
      Element.prototype.attachShadow = function(init) {
        var root = origAttach.call(this, init);
        try { if (window.__wdm_shadows.length < 40) window.__wdm_shadows.push(root); } catch (e) {}
        return root;
      };
    }
    var c2d = window.CanvasRenderingContext2D && window.CanvasRenderingContext2D.prototype;
    if (c2d) {
      ['fillText', 'strokeText'].forEach(function(fn) {
        var orig = c2d[fn];
        if (typeof orig === 'function') {
          c2d[fn] = function(txt) {
            try {
              var s = String(txt || '').trim();
              if (s && window.__wdm_canvas_text.length < 40 && window.__wdm_canvas_text.indexOf(s) < 0) {
                window.__wdm_canvas_text.push(s.slice(0, 64));
              }
            } catch (e) {}
            return orig.apply(this, arguments);
          };
        }
      });
    }
    ['WebGLRenderingContext', 'WebGL2RenderingContext'].forEach(function(cls) {
      var proto = window[cls] && window[cls].prototype;
      if (proto && typeof proto.getUniformLocation === 'function') {
        var origU = proto.getUniformLocation;
        proto.getUniformLocation = function(prog, name) {
          try {
            var n = String(name || '').trim();
            if (n && window.__wdm_webgl_uniforms.length < 30 && window.__wdm_webgl_uniforms.indexOf(n) < 0) {
              window.__wdm_webgl_uniforms.push(n.slice(0, 48));
            }
          } catch (e) {}
          return origU.apply(this, arguments);
        };
      }
    });
    if (window.CSSStyleSheet && window.CSSStyleSheet.prototype && typeof window.CSSStyleSheet.prototype.insertRule === 'function') {
      var origIns = window.CSSStyleSheet.prototype.insertRule;
      window.CSSStyleSheet.prototype.insertRule = function(rule) {
        try {
          if (window.__wdm_cssom_rules.length < 40) window.__wdm_cssom_rules.push(String(rule || '').slice(0, 140));
        } catch (e) {}
        return origIns.apply(this, arguments);
      };
    }
  } catch (e) {}
})();
(function() {
  var origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function(input, init) {
      var url = typeof input === 'string' ? input : (input && input.url ? input.url : '');
      return origFetch.apply(this, arguments).then(function(resp) {
        try {
          if (resp && resp.clone && window.__wdm_api_schemas.length < 8) {
            resp.clone().json().then(function(data) {
              var sample = Array.isArray(data) ? data[0] : data;
              if (sample && typeof sample === 'object') {
                window.__wdm_api_schemas.push({ url: String(url).slice(0, 60), keys: Object.keys(sample).slice(0, 12) });
              }
            }).catch(function() {});
          }
        } catch (e) {}
        return resp;
      });
    };
  }
})();
Math.random = (function() {
  var s = 123456789;
  return function() {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
})();
(function() {
  var F = 1781524800000, OD = Date;
  function FD() {
    if (arguments.length === 0) return new OD(F);
    return new (Function.prototype.bind.apply(OD, [null].concat(Array.prototype.slice.call(arguments))))();
  }
  FD.UTC = OD.UTC;
  FD.parse = OD.parse;
  FD.now = function() { return F; };
  FD.prototype = OD.prototype;
  window.Date = FD;
})();
`;

const DOM_PROBE_EXPR = `(() => {
  const tags = {};
  const els = document.body ? document.body.querySelectorAll('*') : [];
  const compHints = new Set();
  const axControls = [];
  const seenAx = new Set();
  const pushAx = (role, label) => {
    const clean = String(label || '').replace(/\\s+/g, ' ').trim().slice(0, 48);
    if (clean.length < 2) return;
    const pair = role + ':' + clean;
    if (seenAx.has(pair) || axControls.length >= 20) return;
    seenAx.add(pair);
    axControls.push(pair);
  };
  for (let i = 0; i < els.length; i++) {
    const el = els[i];
    const t = el.tagName.toLowerCase();
    if (t === 'script' || t === 'style') continue;
    tags[t] = (tags[t] || 0) + 1;
    // Live rendered interactive / landmark accessibility snapshot
    if (axControls.length < 20) {
      const role = (el.getAttribute('role') || '').toLowerCase();
      const aria = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('data-testid') || '';
      if (t === 'button' || role === 'button') pushAx('button', aria || el.innerText);
      else if (t === 'a' || role === 'link') pushAx('link', aria || el.innerText);
      else if (t === 'input' || t === 'textarea' || t === 'select') pushAx(el.type || t, aria || el.name || el.id || (el.labels && el.labels[0] && el.labels[0].innerText));
      else if (t === 'h1' || t === 'h2' || t === 'h3' || role === 'heading') pushAx('heading', aria || el.innerText);
      else if (role === 'tab' || role === 'menuitem' || role === 'dialog' || role === 'checkbox' || role === 'switch') pushAx(role, aria || el.innerText);
      else if (aria) pushAx(t, aria);
    }
    // Read-only React Fiber / Vue component name discovery (never mutates!)
    if (compHints.size < 12 && i < 200) {
      try {
        for (const k of Object.keys(el)) {
          if (k.startsWith('__reactFiber$')) {
            let f = el[k];
            for (let d = 0; d < 6 && f; d++, f = f.return) {
              const nm = f.type && (f.type.displayName || f.type.name);
              if (nm && nm.length >= 3 && /^[A-Z]/.test(nm)) compHints.add(nm);
            }
          } else if (k === '__vueParentComponent' && el[k] && el[k].type) {
            const nm = el[k].type.name || el[k].type.__name;
            if (nm && nm.length >= 3) compHints.add(nm);
          }
        }
      } catch (e) {}
    }
  }
  const txt = (document.body && document.body.innerText ? document.body.innerText : '').replace(/\\s+/g, ' ').trim();
  const shadowTexts = [];
  for (const sr of (Array.isArray(window.__wdm_shadows) ? window.__wdm_shadows : [])) {
    try {
      const sEls = sr.querySelectorAll ? sr.querySelectorAll('*') : [];
      for (let j = 0; j < sEls.length && axControls.length < 28; j++) {
        const sel = sEls[j];
        const st = sel.tagName.toLowerCase();
        if (st === 'style' || st === 'script') continue;
        if (st === 'button' || st === 'input' || st === 'a' || st === 'h1' || st === 'h2' || st === 'h3') {
          pushAx('shadow_' + st, sel.getAttribute('aria-label') || sel.textContent);
        }
      }
      const stxt = String(sr.textContent || '').replace(/\\s+/g, ' ').trim();
      if (stxt) shadowTexts.push(stxt.slice(0, 300));
    } catch {}
  }
  const combinedText = shadowTexts.length ? (txt + ' ' + shadowTexts.join(' ')).trim() : txt;
  return {
    ok: true,
    errors: Array.isArray(window.__wdm_errors) ? window.__wdm_errors.slice(0, 10) : [],
    text: combinedText.slice(0, 20000),
    tags,
    el_count: els.length,
    scroll_h: document.documentElement ? document.documentElement.scrollHeight : 0,
    ax_controls: axControls,
    api_schemas: Array.isArray(window.__wdm_api_schemas) ? window.__wdm_api_schemas.slice(0, 8) : [],
    component_hints: Array.from(compHints).slice(0, 12),
    canvas_text: Array.isArray(window.__wdm_canvas_text) ? window.__wdm_canvas_text.slice(0, 24) : [],
    webgl_uniforms: Array.isArray(window.__wdm_webgl_uniforms) ? window.__wdm_webgl_uniforms.slice(0, 20) : [],
    cssom_rules: Array.isArray(window.__wdm_cssom_rules) ? window.__wdm_cssom_rules.slice(0, 20) : [],
    closed_shadow_count: Array.isArray(window.__wdm_shadows) ? window.__wdm_shadows.length : 0,
  };
})()`;

const INTERACT_PROBE_EXPR = `(() => {
  const errStart = Array.isArray(window.__wdm_errors) ? window.__wdm_errors.length : 0;
  let actions = 0;
  const maxActions = 5;
  const isVisible = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const candidates = document.querySelectorAll('button:not([disabled]), [role="tab"], [role="button"], summary, input[type="checkbox"]:not([disabled]), input[type="radio"]:not([disabled]), input[type="text"]:not([disabled])');
  for (const el of candidates) {
    if (actions >= maxActions) break;
    if (!isVisible(el)) continue;
    const tag = el.tagName.toLowerCase();
    try {
      if (tag === 'input' && el.type === 'text') {
        el.focus();
        el.value = 'test';
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        actions += 1;
      } else {
        if (el.type === 'submit' && el.closest('form')) {
          el.closest('form').addEventListener('submit', (e) => e.preventDefault(), { once: true });
        }
        el.click();
        actions += 1;
      }
    } catch (e) {
      if (Array.isArray(window.__wdm_errors)) window.__wdm_errors.push(String(e));
    }
  }
  return { actions, errStart };
})()`;

const POST_INTERACT_EXPR = `(errStart) => {
  const allErrs = Array.isArray(window.__wdm_errors) ? window.__wdm_errors : [];
  const txt = (document.body && document.body.innerText ? document.body.innerText : '').replace(/\\s+/g, ' ').trim();
  const els = document.body ? document.body.querySelectorAll('*') : [];
  return {
    interact_errors: allErrs.slice(errStart, errStart + 10),
    post_text: txt.slice(0, 20000),
    post_el_count: els.length,
  };
}`;

class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.ws = null;
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', (err) => reject(err));
      ws.addEventListener('message', (evt) => {
        let msg;
        try {
          msg = JSON.parse(typeof evt.data === 'string' ? evt.data : evt.data.toString());
        } catch {
          return;
        }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej, timer } = this.pending.get(msg.id);
          clearTimeout(timer);
          this.pending.delete(msg.id);
          if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
          else res(msg.result || {});
        }
      });
      ws.addEventListener('close', () => {
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.rej(new Error('CDP websocket closed'));
        }
        this.pending.clear();
      });
    });
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = 15000) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  close() {
    try {
      this.ws?.close();
    } catch {}
  }
}

async function launchChrome() {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wdm_cdp_'));
  const chromeArgs = [
    '--headless=new',
    '--remote-debugging-port=0',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--metrics-recording-only',
    '--no-first-run',
    '--force-device-scale-factor=1',
    '--font-render-hinting=none',
    '--hide-scrollbars',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ];
  if (process.env.WEB_DEMINIFY_CHROME_NO_SANDBOX === '1') {
    chromeArgs.splice(2, 0, '--no-sandbox');
  }
  const proc = spawn(
    CHROME_BIN,
    chromeArgs,
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );

  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('Chrome startup timeout')), 20000);
    proc.stderr.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code}): ${buf.slice(-300)}`));
    });
  });

  const cleanup = () => {
    try { proc.kill('SIGKILL'); } catch {}
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  };
  return { proc, wsUrl, cleanup };
}

function injectHeadShim(html) {
  const tag = `<script>${DETERMINISTIC_SHIM}</script>`;
  const m = html.match(/<head\b[^>]*>/i);
  if (m) {
    const pos = m.index + m[0].length;
    return html.slice(0, pos) + tag + html.slice(pos);
  }
  return tag + html;
}

async function renderJob(cdp, job, baseUrl, htmlMap) {
  const width = job.width || 640;
  const height = job.height || 480;
  let ctxId = null;
  let targetId = null;
  const key = encodeURIComponent(String(job.id));
  htmlMap.set(key, injectHeadShim(String(job.html || '')));
  try {
    const ctx = await cdp.send('Target.createBrowserContext', { disposeOnDetach: true }, undefined, 10000);
    ctxId = ctx.browserContextId;
    const tgt = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId: ctxId }, undefined, 10000);
    targetId = tgt.targetId;
    const att = await cdp.send('Target.attachToTarget', { targetId, flatten: true }, undefined, 10000);
    const sid = att.sessionId;

    await Promise.all([
      cdp.send('Page.enable', {}, sid, 10000),
      cdp.send('Runtime.enable', {}, sid, 10000),
      cdp.send('Network.enable', {}, sid, 10000),
      cdp.send('Network.setBlockedURLs', { urls: ['https://*'] }, sid, 10000),
      cdp.send('Emulation.setDeviceMetricsOverride', {
        width, height, deviceScaleFactor: 1, mobile: false,
      }, sid, 10000),
    ]);

    await cdp.send('Page.navigate', { url: `${baseUrl}/${key}` }, sid, 12000);

    // Wait briefly for DOMContentLoaded + layout + inline scripts
    await new Promise((r) => setTimeout(r, job.wait_ms || 120));

    const evalRes = await cdp.send('Runtime.evaluate', {
      expression: DOM_PROBE_EXPR,
      returnByValue: true,
      awaitPromise: false,
    }, sid, 10000);

    const dom = (evalRes && evalRes.result && evalRes.result.value) || {
      ok: false, errors: ['eval_failed'], text: '', tags: {}, el_count: 0, scroll_h: 0,
    };

    let pngOk = false;
    if (job.out_png) {
      const shot = await cdp.send('Page.captureScreenshot', {
        format: 'png',
        clip: { x: 0, y: 0, width, height, scale: 1 },
      }, sid, 12000);
      if (shot && shot.data) {
        fs.mkdirSync(path.dirname(job.out_png), { recursive: true });
        fs.writeFileSync(job.out_png, Buffer.from(shot.data, 'base64'));
        pngOk = true;
      }
    }

    let interactInfo = {};
    if (job.interact && dom.ok) {
      const actRes = await cdp.send('Runtime.evaluate', {
        expression: INTERACT_PROBE_EXPR,
        returnByValue: true,
        awaitPromise: false,
      }, sid, 8000);
      const actVal = (actRes && actRes.result && actRes.result.value) || { actions: 0, errStart: 0 };
      if (actVal.actions > 0) {
        await new Promise((r) => setTimeout(r, 80));
      }
      const postRes = await cdp.send('Runtime.evaluate', {
        expression: `(${POST_INTERACT_EXPR})(${Number(actVal.errStart) || 0})`,
        returnByValue: true,
        awaitPromise: false,
      }, sid, 8000);
      const postVal = (postRes && postRes.result && postRes.result.value) || {};
      interactInfo = {
        interact_actions: actVal.actions || 0,
        interact_errors: postVal.interact_errors || [],
        post_text: postVal.post_text || dom.text || '',
        post_el_count: postVal.post_el_count || dom.el_count || 0,
      };
    }

    return { id: job.id, ...dom, ...interactInfo, png_ok: pngOk };
  } catch (err) {
    return {
      id: job.id,
      ok: false,
      errors: [String(err.message || err)],
      text: '',
      tags: {},
      el_count: 0,
      scroll_h: 0,
      png_ok: false,
    };
  } finally {
    htmlMap.delete(key);
    if (targetId) {
      try { await cdp.send('Target.closeTarget', { targetId }, undefined, 4000); } catch {}
    }
    if (ctxId) {
      try { await cdp.send('Target.disposeBrowserContext', { browserContextId: ctxId }, undefined, 4000); } catch {}
    }
  }
}

async function main() {
  const args = process.argv.slice(2);
  let inputPath = null;
  let outputPath = null;
  let concurrency = 8;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--input') inputPath = args[++i];
    else if (args[i] === '--output') outputPath = args[++i];
    else if (args[i] === '--concurrency') concurrency = Math.max(1, parseInt(args[++i], 10) || 8);
  }
  if (!inputPath || !outputPath) {
    console.error('Usage: node chrome_cdp.mjs --input jobs.jsonl --output results.jsonl [--concurrency 8]');
    process.exit(2);
  }

  const lines = fs.readFileSync(inputPath, 'utf8').split('\n').filter((l) => l.trim());
  const jobs = lines.map((l) => JSON.parse(l));
  const outStream = fs.createWriteStream(outputPath, { flags: 'w', encoding: 'utf8' });

  const VENDOR_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'vendor');
  const htmlMap = new Map();
  const server = http.createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0];
    if (reqPath.startsWith('/vendor/')) {
      const fname = path.basename(reqPath);
      const fpath = path.join(VENDOR_DIR, fname);
      if (fs.existsSync(fpath)) {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(fs.readFileSync(fpath));
        return;
      }
    }
    const key = reqPath.slice(1);
    if (htmlMap.has(key)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(htmlMap.get(key));
    } else {
      res.writeHead(204);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  // Restart Chrome cleanly every 400 jobs so memory stays tiny and rock-solid
  const CHUNK_SIZE = 400;
  try {
    for (let offset = 0; offset < jobs.length; offset += CHUNK_SIZE) {
      const chunk = jobs.slice(offset, offset + CHUNK_SIZE);
      const chrome = await launchChrome();
      const cdp = new CDPClient(chrome.wsUrl);
      try {
        await cdp.connect();
        let idx = 0;
        const workers = Array.from({ length: Math.min(concurrency, chunk.length) }, async () => {
          while (idx < chunk.length) {
            const cur = chunk[idx++];
            const res = await renderJob(cdp, cur, baseUrl, htmlMap);
            outStream.write(JSON.stringify(res) + '\n');
          }
        });
        await Promise.all(workers);
      } finally {
        cdp.close();
        chrome.cleanup();
      }
    }
  } finally {
    server.close();
    outStream.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
