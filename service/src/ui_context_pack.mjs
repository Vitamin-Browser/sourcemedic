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

const STRIP_STYLE_SCRIPT_RE = /<(?:style|script|noscript|svg)\b[^>]*>[\s\S]*?<\/(?:style|script|noscript|svg)>/gi;

function cleanText(s) {
  return String(s || '')
    .replace(/<[^>]+>/g, ' ')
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
  const markup = rawHtml.replace(STRIP_STYLE_SCRIPT_RE, '');

  // 1. Page title & meta description
  const titleM = markup.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (titleM) {
    const t = cleanText(titleM[1]).slice(0, 80);
    if (t && !/^(?:document|untitled|app|vite|react app)$/i.test(t)) pack.title = t;
  }
  for (const m of markup.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = m[0];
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
  for (const m of markup.matchAll(/<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/gi)) {
    headings.push(m[1]);
  }
  const cleanHeadings = dedupeCap(headings, 6, 65);
  if (cleanHeadings.length) pack.headings = cleanHeadings;

  // 3. Interactive controls
  const controls = [];
  for (const m of markup.matchAll(/<(?:button|label)\b[^>]*>([\s\S]*?)<\/(?:button|label)>/gi)) {
    controls.push(m[1]);
  }
  for (const m of markup.matchAll(/\b(?:aria-label|placeholder|data-testid|title)\s*=\s*(["'])([^"']{2,60})\1/gi)) {
    controls.push(m[2]);
  }
  const cleanControls = dedupeCap(controls, 10, 45);
  if (cleanControls.length) pack.controls = cleanControls;

  // 3b. Off-screen semantic structure: table headers, form fields/enums, nav/tabs/subheadings, and body text excerpt
  const tableCols = [];
  for (const m of markup.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)) tableCols.push(m[1]);
  const cleanTableCols = dedupeCap(tableCols, 12, 36);
  if (cleanTableCols.length) pack.table_columns = cleanTableCols;

  const formFields = [];
  for (const m of markup.matchAll(/<(?:input|select|textarea)\b[^>]*\bname\s*=\s*(["'])([^"']{2,40})\1/gi)) {
    formFields.push(m[2]);
  }
  for (const m of markup.matchAll(/<legend\b[^>]*>([\s\S]*?)<\/legend>/gi)) formFields.push(m[1]);
  const cleanFormFields = dedupeCap(formFields, 12, 36);
  if (cleanFormFields.length) pack.form_fields = cleanFormFields;

  const selectOpts = [];
  for (const m of markup.matchAll(/<option\b[^>]*>([\s\S]*?)<\/option>/gi)) selectOpts.push(m[1]);
  const cleanSelectOpts = dedupeCap(selectOpts, 12, 32);
  if (cleanSelectOpts.length) pack.select_options = cleanSelectOpts;

  const navItems = [];
  for (const m of markup.matchAll(/<nav\b[^>]*>([\s\S]*?)<\/nav>/gi)) {
    for (const a of m[1].matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)) navItems.push(a[1]);
  }
  for (const m of markup.matchAll(/<[a-z0-9-]+\b[^>]*\brole\s*=\s*(["'])(?:tab|menuitem)\1[^>]*>([\s\S]*?)<\/[a-z0-9-]+>/gi)) {
    navItems.push(m[2]);
  }
  for (const m of markup.matchAll(/<h[4-6]\b[^>]*>([\s\S]*?)<\/h[4-6]>/gi)) navItems.push(m[1]);
  const cleanNav = dedupeCap(navItems, 10, 45);
  if (cleanNav.length) pack.nav_and_sections = cleanNav;

  if (!refDom?.text) {
    const bodyM = markup.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
    const bodyRaw = (bodyM ? bodyM[1] : markup).replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, ' ');
    const proseChunks = [];
    for (const m of bodyRaw.matchAll(/<(?:p|figcaption|summary|dt|dd|caption|li)\b[^>]*>([\s\S]*?)<\/(?:p|figcaption|summary|dt|dd|caption|li)>/gi)) {
      proseChunks.push(m[1]);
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
  const codeSrc = jsCode || [...String(html || '').matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).join('\n');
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
