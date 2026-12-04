#!/usr/bin/env node
/**
 * Live Production Website Ingestor via Chrome CDP (Web-Deminify v10).
 *
 * Handles:
 *   - Auth-gated live apps via `--cdp-url http://127.0.0.1:9222` (attach to logged-in browser!)
 *     or `--user-data-dir <profile>`
 *   - Web Workers, Service Workers, Blob URL scripts, & Cross-Origin Iframes (via `Target.setAutoAttach`
 *     + `URL.createObjectURL` / `Worker` preload capture)
 *   - WebAssembly (`.wasm`) binary interception & automatic WABT decompilation (`src/wasm_decompiler.mjs`)
 *   - Closed Shadow DOM inspection (`Element.prototype.attachShadow` weak registry)
 *   - Canvas2D & WebGL telemetry (`fillText`/`strokeText` + WebGL uniform names + live 640x400 PNG screenshot!)
 *   - CSS-in-JS / CSSOM `insertRule` capture
 *   - Focus-On-Demand Widget Probe (`--focus-selector` / `--focus-text`)
 *   - Multi-chunk first-party unbundling + native `.js.map` & vendor library skipping
 */

import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { unbundleMultiChunkSite } from './multi_chunk_unbundler.mjs';
import { decompileWasmBuffer } from './wasm_decompiler.mjs';

const CHROME_BIN = '/usr/bin/google-chrome';

const PRELOAD_SHIM = `
window.__wdm_api_schemas = [];
window.__wdm_shadows = [];
window.__wdm_canvas_text = [];
window.__wdm_webgl_uniforms = [];
window.__wdm_cssom_rules = [];
window.__wdm_blob_scripts = [];
(function() {
  var origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function(input) {
      var url = typeof input === 'string' ? input : (input && input.url ? input.url : '');
      return origFetch.apply(this, arguments).then(function(resp) {
        try {
          if (resp && resp.clone && window.__wdm_api_schemas.length < 12) {
            resp.clone().json().then(function(data) {
              var sample = Array.isArray(data) ? data[0] : data;
              if (sample && typeof sample === 'object') {
                window.__wdm_api_schemas.push({ url: String(url).slice(0, 80), keys: Object.keys(sample).slice(0, 14) });
              }
            }).catch(function() {});
          }
        } catch (e) {}
        return resp;
      });
    };
  }
  try {
    var origAttach = Element.prototype.attachShadow;
    if (typeof origAttach === 'function') {
      Element.prototype.attachShadow = function(init) {
        var root = origAttach.call(this, init);
        try { if (window.__wdm_shadows.length < 40) window.__wdm_shadows.push(root); } catch (e) {}
        return root;
      };
    }
    var origCreateUrl = URL.createObjectURL;
    if (typeof origCreateUrl === 'function') {
      URL.createObjectURL = function(blob) {
        var u = origCreateUrl.apply(this, arguments);
        try {
          if (blob && typeof blob.text === 'function' && window.__wdm_blob_scripts.length < 12) {
            var btype = String(blob.type || '').toLowerCase();
            if (!btype || btype.indexOf('javascript') >= 0 || btype.indexOf('text') >= 0) {
              blob.text().then(function(txt) {
                if (txt && txt.length >= 40 && txt.length <= 250000) {
                  window.__wdm_blob_scripts.push({ url: String(u), code: txt });
                }
              }).catch(function() {});
            }
          }
        } catch (e) {}
        return u;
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
`;

const LIVE_UI_PROBE = `(() => {
  const els = document.body ? document.body.querySelectorAll('*') : [];
  const ax = [];
  const seenAx = new Set();
  const comps = new Set();
  const pushAx = (role, label) => {
    const clean = String(label || '').replace(/\\s+/g, ' ').trim().slice(0, 48);
    if (clean.length < 2) return;
    const p = role + ':' + clean;
    if (seenAx.has(p) || ax.length >= 28) return;
    seenAx.add(p);
    ax.push(p);
  };
  const inspectEl = (el, prefix) => {
    const t = el.tagName.toLowerCase();
    if (t === 'script' || t === 'style') return;
    if (ax.length < 28) {
      const role = (el.getAttribute('role') || '').toLowerCase();
      const aria = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('data-testid') || '';
      if (t === 'button' || role === 'button') pushAx(prefix + 'button', aria || el.innerText || el.textContent);
      else if (t === 'a' || role === 'link') pushAx(prefix + 'link', aria || el.innerText || el.textContent);
      else if (t === 'input' || t === 'textarea' || t === 'select') pushAx(prefix + (el.type || t), aria || el.name || el.id);
      else if (t === 'h1' || t === 'h2' || t === 'h3' || role === 'heading') pushAx(prefix + 'heading', aria || el.innerText || el.textContent);
      else if (t === 'canvas') pushAx(prefix + 'canvas', aria || el.id || (el.width + 'x' + el.height));
      else if (aria) pushAx(prefix + t, aria);
    }
  };
  for (let i = 0; i < els.length; i++) {
    const el = els[i];
    inspectEl(el, '');
    if (comps.size < 14 && i < 250) {
      try {
        for (const k of Object.keys(el)) {
          if (k.startsWith('__reactFiber$')) {
            let f = el[k];
            for (let d = 0; d < 6 && f; d++, f = f.return) {
              const nm = f.type && (f.type.displayName || f.type.name);
              if (nm && nm.length >= 3 && /^[A-Z]/.test(nm)) comps.add(nm);
            }
          } else if (k === '__vueParentComponent' && el[k] && el[k].type) {
            const nm = el[k].type.name || el[k].type.__name;
            if (nm && nm.length >= 3) comps.add(nm);
          }
        }
      } catch {}
    }
  }
  const shadowTexts = [];
  for (const sr of (Array.isArray(window.__wdm_shadows) ? window.__wdm_shadows : [])) {
    try {
      const sEls = sr.querySelectorAll ? sr.querySelectorAll('*') : [];
      for (let j = 0; j < sEls.length; j++) inspectEl(sEls[j], 'shadow_');
      const st = String(sr.textContent || '').replace(/\\s+/g, ' ').trim();
      if (st) shadowTexts.push(st.slice(0, 300));
    } catch {}
  }
  const inlineScripts = [...document.querySelectorAll('script:not([src])')]
    .filter((s) => !s.type || ['text/javascript', 'application/javascript', 'module'].includes(s.type.toLowerCase()))
    .map((s, idx) => ({ filename: 'inline_' + idx + '.js', code: s.textContent || '' }))
    .filter((x) => x.code.trim().length >= 80);
  const hasCanvas = document.querySelectorAll('canvas').length > 0;
  return {
    title: document.title || '',
    text: ((document.body?.innerText || '') + ' ' + shadowTexts.join(' ')).replace(/\\s+/g, ' ').trim().slice(0, 4000),
    ax_controls: ax,
    api_schemas: Array.isArray(window.__wdm_api_schemas) ? window.__wdm_api_schemas.slice(0, 12) : [],
    component_hints: [...comps].slice(0, 14),
    canvas_text: Array.isArray(window.__wdm_canvas_text) ? window.__wdm_canvas_text.slice(0, 24) : [],
    webgl_uniforms: Array.isArray(window.__wdm_webgl_uniforms) ? window.__wdm_webgl_uniforms.slice(0, 20) : [],
    cssom_rules: Array.isArray(window.__wdm_cssom_rules) ? window.__wdm_cssom_rules.slice(0, 20) : [],
    closed_shadow_count: Array.isArray(window.__wdm_shadows) ? window.__wdm_shadows.length : 0,
    has_canvas: hasCanvas,
    blob_scripts: Array.isArray(window.__wdm_blob_scripts) ? window.__wdm_blob_scripts.slice(0, 12) : [],
    inline_scripts: inlineScripts,
  };
})()`;

class SimpleCDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(timer);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.events) fn(msg);
      }
    });
  }
  onEvent(fn) { this.events.push(fn); }
  send(method, params = {}, sessionId = undefined, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      this.ws.send(JSON.stringify(payload));
    });
  }
}

async function resolveBrowserWs({ cdpUrl = '', userDataDir = '' } = {}) {
  if (cdpUrl) {
    if (cdpUrl.startsWith('ws://') || cdpUrl.startsWith('wss://')) {
      return { wsUrl: cdpUrl, cleanup: () => {} };
    }
    const verUrl = new URL('/json/version', cdpUrl).toString();
    const resp = await fetch(verUrl, { signal: AbortSignal.timeout(5000) });
    const info = await resp.json();
    if (!info.webSocketDebuggerUrl) throw new Error(`No webSocketDebuggerUrl at ${verUrl}`);
    return { wsUrl: info.webSocketDebuggerUrl, cleanup: () => {} };
  }
  const ownProfile = !userDataDir;
  const profileDir = userDataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'wdm-live-'));
  const chromeArgs = [
    '--headless=new', '--disable-gpu', '--disable-dev-shm-usage',
    '--remote-debugging-port=0', `--user-data-dir=${profileDir}`, 'about:blank',
  ];
  if (process.env.WEB_DEMINIFY_CHROME_NO_SANDBOX === '1') {
    chromeArgs.splice(1, 0, '--no-sandbox');
  }
  const proc = spawn(CHROME_BIN, chromeArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('Chrome startup timeout')), 15000);
    proc.stderr.on('data', (d) => {
      buf += d.toString();
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
  });
  return {
    wsUrl,
    cleanup: () => {
      try { proc.kill('SIGKILL'); } catch {}
      if (ownProfile) {
        try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
      }
    },
  };
}

export async function ingestLiveUrl(url, {
  waitMs = 1500,
  focusSelector = '',
  focusText = '',
  cdpUrl = '',
  userDataDir = '',
  screenshotOut = '',
  captureScreenshot = false,
  exploreLazy = false,
  exploreSteps = 5,
} = {}) {
  const chrome = await resolveBrowserWs({ cdpUrl, userDataDir });
  const ws = new WebSocket(chrome.wsUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  const cdp = new SimpleCDP(ws);

  try {
    const tgt = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const att = await cdp.send('Target.attachToTarget', { targetId: tgt.targetId, flatten: true });
    const sid = att.sessionId;
    await Promise.all([
      cdp.send('Page.enable', {}, sid),
      cdp.send('Runtime.enable', {}, sid),
      cdp.send('Network.enable', {}, sid),
      cdp.send('Emulation.setDeviceMetricsOverride', { width: 640, height: 400, deviceScaleFactor: 1, mobile: false }, sid).catch(() => {}),
      cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sid).catch(() => {}),
    ]);
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: PRELOAD_SHIM }, sid);

    const activeSessions = new Set([sid]);
    const scriptResponses = [];
    const wasmResponses = [];
    const attachedTargets = [];

    cdp.onEvent((msg) => {
      // Automatically capture Web Workers, Service Workers, & OOPIFs!
      if (msg.method === 'Target.attachedToTarget' && msg.params?.sessionId) {
        const childSid = msg.params.sessionId;
        const info = msg.params.targetInfo || {};
        activeSessions.add(childSid);
        attachedTargets.push({ type: info.type || 'unknown', url: info.url || '' });
        cdp.send('Network.enable', {}, childSid).catch(() => {});
        cdp.send('Runtime.runIfWaitingForDebugger', {}, childSid).catch(() => {});
        return;
      }
      if (activeSessions.has(msg.sessionId) && msg.method === 'Network.responseReceived') {
        const { requestId, response, type } = msg.params || {};
        const respUrl = String(response?.url || '');
        const ct = String(response?.headers?.['content-type'] || response?.headers?.['Content-Type'] || '').toLowerCase();
        if (ct.includes('application/wasm') || /\.wasm(\?|$)/i.test(respUrl)) {
          wasmResponses.push({ requestId, sessionId: msg.sessionId, url: respUrl });
        } else if (type === 'Script' || ct.includes('javascript') || /\.m?js(\?|$)/i.test(respUrl)) {
          scriptResponses.push({
            requestId,
            sessionId: msg.sessionId,
            url: respUrl,
            sourceMapHeader: response.headers?.sourcemap || response.headers?.SourceMap || response.headers?.['x-sourcemap'] || null,
          });
        }
      }
    });

    await cdp.send('Page.navigate', { url }, sid, 25000);
    await new Promise((r) => setTimeout(r, waitMs));

    // Optional Interactive Multi-Route Lazy-Chunk Crawler (`--explore-lazy`):
    // Safely clicks visible tabs, buttons, accordions, and same-origin SPA triggers (never external/destructive links!)
    // so dynamic `import()` chunks, modal components, lazy `.wasm` binaries, and API schemas load before unbundling!
    const exploredActions = [];
    if (exploreLazy && exploreSteps > 0) {
      const clickProbe = (stepIdx) => `(() => {
        const denyRe = /\\b(?:logout|log out|sign out|delete|remove account|buy now|pay now|checkout|destroy)\\b/i;
        const roots = [document, ...(Array.isArray(window.__wdm_shadows) ? window.__wdm_shadows : [])];
        const clicked = (window.__wdm_clicked_set ||= new Set());
        const isVis = (el) => {
          if (!el || !el.getBoundingClientRect) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        for (const rt of roots) {
          const cands = rt.querySelectorAll ? [...rt.querySelectorAll('button:not([disabled]), [role="tab"], [role="button"], summary, a[href^="#"], a[data-route]')] : [];
          for (const el of cands) {
            if (!isVis(el)) continue;
            const txt = String(el.innerText || el.textContent || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
            if (!txt || denyRe.test(txt)) continue;
            const sig = el.tagName + ':' + (el.id || '') + ':' + txt.slice(0, 40);
            if (clicked.has(sig)) continue;
            clicked.add(sig);
            try {
              if (el.type === 'submit' && el.closest?.('form')) {
                el.closest('form').addEventListener('submit', (e) => e.preventDefault(), { once: true });
              }
              el.click();
              return { clicked: true, step: ${stepIdx}, label: txt.slice(0, 48), tag: el.tagName.toLowerCase() };
            } catch (e) {
              return { clicked: false, error: String(e).slice(0, 80) };
            }
          }
        }
        return { clicked: false };
      })()`;
      for (let st = 0; st < exploreSteps; st++) {
        try {
          const evRes = await cdp.send('Runtime.evaluate', { expression: clickProbe(st), returnByValue: true }, sid, 4000);
          const info = evRes?.result?.value || {};
          if (!info.clicked) break;
          exploredActions.push(info);
          await new Promise((r) => setTimeout(r, 450));
        } catch {
          break;
        }
      }
    }

    const uiRes = await cdp.send('Runtime.evaluate', { expression: LIVE_UI_PROBE, returnByValue: true }, sid, 12000);
    const liveUi = uiRes?.result?.value || {};

    // Capture live PNG screenshot for Canvas/WebGL multimodal vision grounding!
    let screenshotPath = null;
    if (screenshotOut || captureScreenshot || liveUi.has_canvas) {
      try {
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sid, 8000);
        if (shot?.data && screenshotOut) {
          fs.mkdirSync(path.dirname(path.resolve(screenshotOut)), { recursive: true });
          fs.writeFileSync(screenshotOut, Buffer.from(shot.data, 'base64'));
          screenshotPath = path.resolve(screenshotOut);
        }
      } catch {}
    }

    // Focus-On-Demand Widget Probe (`--focus-selector` or `--focus-text`, including inside Closed Shadow DOM!)
    let focusContext = null;
    if (focusSelector || focusText) {
      const focusProbe = `(() => {
        const sel = ${JSON.stringify(focusSelector || '')};
        const txt = ${JSON.stringify((focusText || '').toLowerCase())};
        const roots = [document, ...(Array.isArray(window.__wdm_shadows) ? window.__wdm_shadows : [])];
        let target = null;
        if (sel) {
          for (const rt of roots) { try { target = rt.querySelector(sel); if (target) break; } catch {} }
        }
        if (!target && txt) {
          for (const rt of roots) {
            const all = rt.querySelectorAll ? [...rt.querySelectorAll('button,a,input,select,textarea,h1,h2,h3,section,form,div')] : [];
            target = all.find((el) => {
              const label = ((el.innerText || el.textContent || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.id || '')).toLowerCase();
              return label.includes(txt);
            }) || null;
            if (target) break;
          }
        }
        if (!target) return null;
        const container = target.closest?.('form,section,main,article,[role="dialog"]') || target.parentElement || target;
        const comps = new Set();
        const ids = [];
        const classes = [];
        for (const el of [target, container, ...(container.querySelectorAll ? [...container.querySelectorAll('*')].slice(0, 30) : [])]) {
          if (el.id) ids.push(el.id);
          if (el.className && typeof el.className === 'string') classes.push(...el.className.split(/\\s+/).filter(Boolean).slice(0, 4));
          try {
            for (const k of Object.keys(el)) {
              if (k.startsWith('__reactFiber$')) {
                let f = el[k];
                for (let d = 0; d < 8 && f; d++, f = f.return) {
                  const nm = f.type && (f.type.displayName || f.type.name);
                  if (nm && nm.length >= 3 && /^[A-Z]/.test(nm)) comps.add(nm);
                }
              }
            }
          } catch {}
        }
        return {
          tag: target.tagName.toLowerCase(),
          id: target.id || '',
          text: String(target.innerText || target.textContent || '').trim().slice(0, 120),
          aria_label: target.getAttribute('aria-label') || '',
          nearby_ids: [...new Set(ids)].slice(0, 12),
          nearby_classes: [...new Set(classes)].slice(0, 12),
          component_stack: [...comps].slice(0, 8),
          widget_text: String(container.innerText || container.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 320),
        };
      })()`;
      try {
        const fRes = await cdp.send('Runtime.evaluate', { expression: focusProbe, returnByValue: true }, sid, 4000);
        focusContext = fRes?.result?.value || null;
      } catch {}
    }

    const assets = [];
    for (const sr of scriptResponses) {
      try {
        const bodyRes = await cdp.send('Network.getResponseBody', { requestId: sr.requestId }, sr.sessionId, 8000);
        const code = bodyRes.base64Encoded ? Buffer.from(bodyRes.body, 'base64').toString('utf8') : String(bodyRes.body || '');
        if (code.trim().length < 60) continue;

        let nativeMap = null;
        let mapRef = sr.sourceMapHeader;
        if (!mapRef) {
          const mm = code.match(/\/\/[#@]\s*sourceMappingURL=([^\s]+)/);
          if (mm) mapRef = mm[1].trim();
        }
        if (mapRef) {
          if (mapRef.startsWith('data:application/json;base64,')) {
            nativeMap = Buffer.from(mapRef.slice('data:application/json;base64,'.length), 'base64').toString('utf8');
          } else {
            try {
              const mapUrl = new URL(mapRef, sr.url).toString();
              const resp = await fetch(mapUrl, { signal: AbortSignal.timeout(5000) });
              if (resp.ok) nativeMap = await resp.text();
            } catch {}
          }
        }
        assets.push({
          url: sr.url,
          filename: path.posix.basename(new URL(sr.url).pathname) || 'script.js',
          code,
          native_sourcemap: nativeMap,
        });
      } catch {}
    }

    for (const inl of liveUi.inline_scripts || []) {
      assets.push({ url: `${url}#${inl.filename}`, filename: inl.filename, code: inl.code, native_sourcemap: null });
    }
    for (let bi = 0; bi < (liveUi.blob_scripts || []).length; bi++) {
      const bs = liveUi.blob_scripts[bi];
      assets.push({ url: bs.url || `${url}#blob_worker_${bi}.js`, filename: `blob_worker_${bi}.js`, code: bs.code, native_sourcemap: null });
    }

    // Automatically capture & decompile all `.wasm` binaries!
    const wasmModules = [];
    for (const wr of wasmResponses) {
      try {
        const bodyRes = await cdp.send('Network.getResponseBody', { requestId: wr.requestId }, wr.sessionId, 8000);
        const buf = bodyRes.base64Encoded ? Buffer.from(bodyRes.body, 'base64') : Buffer.from(String(bodyRes.body || ''), 'binary');
        if (buf.length >= 8) {
          const fname = path.posix.basename(new URL(wr.url).pathname) || 'module.wasm';
          const dec = decompileWasmBuffer(buf, { filename: fname });
          wasmModules.push({ url: wr.url, sha256: createHash('sha256').update(buf).digest('hex'), ...dec });
        }
      } catch {}
    }

    const unbundled = await unbundleMultiChunkSite(assets, liveUi);
    return {
      ok: true,
      url,
      live_ui: {
        title: liveUi.title || '',
        ax_controls: liveUi.ax_controls || [],
        api_schemas: liveUi.api_schemas || [],
        component_hints: liveUi.component_hints || [],
        canvas_text: liveUi.canvas_text || [],
        webgl_uniforms: liveUi.webgl_uniforms || [],
        cssom_rules: liveUi.cssom_rules || [],
        closed_shadow_count: liveUi.closed_shadow_count || 0,
        has_canvas: Boolean(liveUi.has_canvas),
        text: String(liveUi.text || '').slice(0, 600),
      },
      screenshot_path: screenshotPath,
      attached_targets: attachedTargets,
      explored_actions: exploredActions,
      wasm_modules: wasmModules,
      focus_context: focusContext,
      ...unbundled,
    };
  } finally {
    try { ws.close(); } catch {}
    chrome.cleanup();
  }
}

if (process.argv[1] && process.argv[1].endsWith('live_site_ingestor.mjs')) {
  const args = process.argv.slice(2);
  let url = '';
  let waitMs = 1500;
  let outFile = '';
  let focusSelector = '';
  let focusText = '';
  let cdpUrl = '';
  let userDataDir = '';
  let screenshotOut = '';
  let exploreLazy = false;
  let exploreSteps = 5;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--url') url = args[++i];
    else if (args[i] === '--wait-ms') waitMs = parseInt(args[++i], 10) || 1500;
    else if (args[i] === '--out') outFile = args[++i];
    else if (args[i] === '--focus-selector') focusSelector = args[++i];
    else if (args[i] === '--focus-text') focusText = args[++i];
    else if (args[i] === '--cdp-url') cdpUrl = args[++i];
    else if (args[i] === '--user-data-dir') userDataDir = args[++i];
    else if (args[i] === '--screenshot-out') screenshotOut = args[++i];
    else if (args[i] === '--explore-lazy') exploreLazy = true;
    else if (args[i] === '--explore-steps') exploreSteps = parseInt(args[++i], 10) || 5;
  }
  if (!url) {
    console.error('Usage: node src/live_site_ingestor.mjs --url <url> [--wait-ms 1500] [--explore-lazy] [--explore-steps 5] [--cdp-url http://127.0.0.1:9222] [--user-data-dir dir] [--screenshot-out shot.png] [--focus-selector sel] [--focus-text txt] [--out file.json]');
    process.exit(2);
  }
  ingestLiveUrl(url, { waitMs, focusSelector, focusText, cdpUrl, userDataDir, screenshotOut, exploreLazy, exploreSteps }).then((res) => {
    const txt = JSON.stringify(res, null, 2);
    if (outFile) fs.writeFileSync(outFile, txt, 'utf8');
    else process.stdout.write(txt);
  }).catch((err) => {
    process.stderr.write(String(err?.stack || err) + '\n');
    process.exit(1);
  });
}
