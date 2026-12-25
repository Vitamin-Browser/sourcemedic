#!/usr/bin/env node
/**
 * UI-Conditioned Display Context Pack Extractor (Web-Deminify v6).
 *
 * Produces a tight, high-signal Display Context Pack combining:
 *   - Page <title> and visible headings (h1-h3)
 *   - Interactive UI controls (button labels, inputs, aria-labels, data-testids)
 *   - Live Chrome CDP signals:
 *       * rendered visible text & post-click UI text (`ref_dom.text`, `ref_dom.post_text`)
 *       * live Accessibility Tree `(role:name)` pairs (`ref_dom.ax_controls`)
 *       * intercepted fetch/XHR JSON response key schemas (`ref_dom.api_schemas`)
 *       * read-only React Fiber / Vue component name hints (`ref_dom.component_hints`)
 *   - JS string-literal UI anchors + route/API path anchors
 */

import fs from 'node:fs';
import { replaceElements, scanElements, scanTags, stripTags } from './html_scan.mjs';

const NOT_TEXT = 'style|script|noscript|svg';
const CRUFT_CONTAINER_ATTR_RE = /\b(?:id|class|data-testid|data-module|data-component|aria-label)\s*=\s*(["'])[^"']*(?:onetrust|cookiebot|cookie-banner|consent-banner|cookie-consent|didomi|usercentrics|qc-cmp2|sp_message_container|iubenda-cs|osano-cm|adsbygoogle|ad-slot|ad-unit|cookie banner)[^"']*\1/i;
const CRUFT_CONTROL_TEXT_RE = /^(?:accept all(?: cookies)?|reject all(?: cookies)?|cookie settings|manage cookies|privacy preferences|we value your privacy|strictly necessary cookies)$/i;

/** Remove top-level cookie/consent/ad overlay blocks so consent copy doesn't pollute the UI context pack. */
function stripCruftOverlays(markup) {
  let out = replaceElements(markup, 'ghcc-consent|cookie-consent|ytd-consent-bump-renderer|ytd-consent-bump-v2-lightbox|ytm-consent-bump-renderer', ' ');
  const isCruftOverlay = (attrs) => CRUFT_CONTAINER_ATTR_RE.test(attrs) && !/\brole\s*=\s*(["'])main\1/i.test(attrs);
  let res = '';
  let at = 0;
  for (const el of scanElements(out, 'div|section|aside|dialog', { accept: isCruftOverlay })) {
    res += out.slice(at, el.start) + ' ';
    at = el.end;
  }
  return res + out.slice(at);
}

function cleanText(s) {
  return stripTags(String(s || ''))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function dedupeCap(arr, maxItems, maxItemLen = 60) {
  const out = [];
  const seen = new Set();
  for (const raw of arr) {
    const s = cleanText(raw).slice(0, maxItemLen);
    if (!s || s.length < 2) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function buildDisplayContextPack(html = '', refDom = null, jsCode = '') {
  const pack = {};
  const rawHtml = String(html || '');
  const markup = stripCruftOverlays(replaceElements(rawHtml, NOT_TEXT));

  // 1. Page title & meta description
  const [titleM] = scanElements(markup, 'title');
  if (titleM) {
    const t = cleanText(titleM.body).slice(0, 80);
    if (t && !/^(?:document|untitled|app|vite|react app)$/i.test(t)) pack.title = t;
  }
  for (const { attrs: tag } of scanTags(markup, 'meta')) {
    if (!/\b(?:name|property)\s*=\s*(["'])(?:description|og:description)\1/i.test(tag)) continue;
    const cm = tag.match(/\bcontent\s*=\s*(["'])([\s\S]*?)\1/i);
    if (cm) {
      const desc = cleanText(cm[2]).slice(0, 160);
      if (desc && desc.length >= 6) {
        pack.meta_description = desc;
        break;
      }
    }
  }

  // 2. Headings h1-h3
  const headings = [];
  for (const m of scanElements(markup, 'h[1-3]')) {
    headings.push(m.body);
  }
  const cleanHeadings = dedupeCap(headings, 6, 65);
  if (cleanHeadings.length) pack.headings = cleanHeadings;

  // 3. Interactive controls
  const controls = [];
  for (const m of scanElements(markup, 'button|label')) {
    const t = cleanText(m.body);
    if (!CRUFT_CONTROL_TEXT_RE.test(t)) controls.push(t);
  }
  for (const m of markup.matchAll(/\b(?:aria-label|placeholder|data-testid|title)\s*=\s*(["'])([^"']{2,60})\1/gi)) {
    const t = cleanText(m[2]);
    if (!CRUFT_CONTROL_TEXT_RE.test(t)) controls.push(t);
  }
  const cleanControls = dedupeCap(controls, 10, 45);
  if (cleanControls.length) pack.controls = cleanControls;

  // 3b. Off-screen semantic structure: table headers, form fields/enums, nav/tabs/subheadings, and body text excerpt
  const tableCols = [];
  for (const m of scanElements(markup, 'th')) tableCols.push(m.body);
  const cleanTableCols = dedupeCap(tableCols, 12, 36);
  if (cleanTableCols.length) pack.table_columns = cleanTableCols;

  const formFields = [];
  for (const { attrs } of scanTags(markup, 'input|select|textarea')) {
    const name = /^[^>]*\bname\s*=\s*(["'])([^"']{2,40})\1/i.exec(attrs);
    if (name) formFields.push(name[2]);
  }
  for (const m of scanElements(markup, 'legend')) formFields.push(m.body);
  const cleanFormFields = dedupeCap(formFields, 12, 36);
  if (cleanFormFields.length) pack.form_fields = cleanFormFields;

  const selectOpts = [];
  for (const m of scanElements(markup, 'option')) selectOpts.push(m.body);
  const cleanSelectOpts = dedupeCap(selectOpts, 12, 32);
  if (cleanSelectOpts.length) pack.select_options = cleanSelectOpts;

  const navItems = [];
  for (const m of scanElements(markup, 'nav')) {
    for (const a of scanElements(m.body, 'a')) navItems.push(a.body);
  }
  const isTab = (attrs) => /\brole\s*=\s*(["'])(?:tab|menuitem)\1/i.test(attrs);
  for (const m of scanElements(markup, '[a-z0-9-]+', { accept: isTab })) navItems.push(m.body);
  for (const m of scanElements(markup, 'h[4-6]')) navItems.push(m.body);
  const cleanNav = dedupeCap(navItems, 10, 45);
  if (cleanNav.length) pack.nav_and_sections = cleanNav;

  if (!refDom?.text) {
    const [bodyM] = scanElements(markup, 'body');
    const bodyRaw = replaceElements(bodyM ? bodyM.body : markup, 'title', ' ');
    const proseChunks = [];
    for (const m of scanElements(bodyRaw, 'p|figcaption|summary|dt|dd|caption|li')) {
      proseChunks.push(m.body);
    }
    const cleanProse = dedupeCap(proseChunks, 8, 90);
    const excerpt = (cleanProse.length ? cleanProse.join(' · ') : cleanText(bodyRaw)).slice(0, 280).trim();
    if (excerpt && excerpt.length >= 12) pack.page_text_excerpt = excerpt;
  }

  // 4. Live Chrome CDP telemetry (rendered text, Accessibility Tree, API JSON schemas, component hints)
  if (refDom && typeof refDom === 'object') {
    const rendered = cleanText(refDom.text || '');
    if (rendered) {
      pack.rendered_ui_text = rendered.slice(0, 320);
    }
    const postText = cleanText(refDom.post_text || '');
    if (postText && postText !== rendered) {
      pack.post_click_ui_text = postText.slice(0, 160);
    }
    if (Array.isArray(refDom.ax_controls) && refDom.ax_controls.length) {
      pack.ax_controls = refDom.ax_controls.slice(0, 16);
    }
    if (Array.isArray(refDom.api_schemas) && refDom.api_schemas.length) {
      pack.api_schemas = refDom.api_schemas.slice(0, 5);
    }
    if (Array.isArray(refDom.component_hints) && refDom.component_hints.length) {
      pack.component_hints = refDom.component_hints.slice(0, 10);
    }
    if (Array.isArray(refDom.runtime_hooks) && refDom.runtime_hooks.length) {
      const hookHints = [];
      const seenHooks = new Set();
      for (const h of refDom.runtime_hooks) {
        if (!h || typeof h !== 'object' || !h.script) continue;
        let scriptName = String(h.script);
        try { scriptName = new URL(scriptName).pathname.split('/').pop() || scriptName; } catch {}
        const desc = h.kind === 'listen'
          ? `${h.type || 'event'}@${h.target || 'el'}->${scriptName}`
          : `${h.kind}->${scriptName}`;
        if (seenHooks.has(desc)) continue;
        seenHooks.add(desc);
        hookHints.push(desc.slice(0, 64));
        if (hookHints.length >= 12) break;
      }
      if (hookHints.length) pack.runtime_event_hooks = hookHints;
    }
    if (refDom.tags && typeof refDom.tags === 'object') {
      const topTags = Object.entries(refDom.tags)
        .filter(([k, v]) => v > 0 && ['button', 'input', 'form', 'table', 'canvas', 'svg', 'nav', 'header', 'footer', 'dialog', 'select', 'textarea', 'ul', 'li'].includes(k))
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([k, v]) => `${k}:${v}`);
      if (topTags.length) pack.dom_landmarks = topTags;
    }
  }

  // 5. JS string-literal UI anchors + API routes
  const codeSrc = jsCode || [...scanElements(rawHtml, 'script', { accept: (attrs) => !/\bsrc=/i.test(attrs) })].map((m) => m.body).join('\n');
  if (codeSrc) {
    const uiStrings = [];
    for (const sm of codeSrc.matchAll(/(["'])([A-Za-z/][A-Za-z0-9 _.,!?/:+-]{2,48})\1/g)) {
      const s = sm[2].trim();
      if (/^(?:https?:|data:|application\/|text\/|utf-8|px|rem|em|rgba?|hsl|flex|grid|none|auto|block|inline|solid|pointer|hidden|relative|absolute|fixed|center|left|right|top|bottom|click|change|input|submit|keydown|keyup|mousedown|mousemove|mouseup|load|DOMContentLoaded|div|span|button|class|style|href|src|type|value|true|false|null|undefined|object|function|string|number)$/i.test(s)) {
        continue;
      }
      if (/^[a-z0-9_-]{1,3}$/i.test(s)) continue;
      if (/[A-Z]/.test(s) || /\s/.test(s) || s.startsWith('/api/') || s.startsWith('/v1/') || s.startsWith('#')) {
        uiStrings.push(s);
      }
    }
    const cleanUi = dedupeCap(uiStrings, 16, 48);
    if (cleanUi.length) pack.ui_strings = cleanUi;
  }

  return pack;
}

if (process.argv[1] && process.argv[1].endsWith('ui_context_pack.mjs')) {
  const raw = fs.readFileSync(0, 'utf8');
  const req = raw.trim() ? JSON.parse(raw) : {};
  const pack = buildDisplayContextPack(req.html || '', req.ref_dom || null, req.code || '');
  process.stdout.write(JSON.stringify(pack));
}
