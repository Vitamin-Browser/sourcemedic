/**
 * DOM, HTML, & JSX Event-Listener Trigger Graph + Multimodal UI Context Binder (service/src/).
 *
 * Links compiled JS/JSX functions directly to the exact DOM elements, HTML markup, and UI events
 * that invoke them (compiled/rendered evidence ONLY — never authored source):
 *   1. Parses page HTML (`html`) into an element inventory keyed by `#id`, `.class`, `[data-testid]`,
 *      tag name, visible text, `aria-label`, `placeholder`, `title`, and inline `on*="..."` handlers.
 *   2. Scans compiled JS/JSX AST to trace:
 *        - `document.getElementById('x')`, `document.querySelector('...')`, `document.createElement('button')`
 *          variable aliases (including `.id`, `.className`, `.textContent`, `.innerText`, `.setAttribute`)
 *        - `el.addEventListener('click', fn)` and arrow wrappers `el.addEventListener('click', e => fn(e))`
 *        - `el.onclick = fn` / `form.onsubmit = (e) => fn(e)` property assignments
 *        - Compiled JSX calls (`jsx`, `jsxs`, `jsxDEV`, `_jsx`, `_jsxs`, `createElement`, `h`):
 *            `jsx("button", { onClick: fn, "aria-label": "Save", children: "Save Changes" })`
 *        - Source JSX elements: `<button id="save" onClick={fn}>Save Changes</button>`
 *   3. Joins JS DOM selectors against the HTML element inventory + `buildDisplayContextPack()`
 *      and attaches optional multimodal screenshot metadata (`screenshotPath` / `screenshotDataUrl`)
 *      so every function/cluster knows BOTH the overall page UI AND the exact buttons/forms/events
 *      that trigger it!
 */
import {parse} from '@babel/parser';
import traverseModule from '@babel/traverse';
import {replaceElements, stripTags} from './html_scan.mjs';
import {buildDisplayContextPack} from './ui_context_pack.mjs';

const traverse = traverseModule.default || traverseModule;

const EVENT_PROP_RE = /^on([A-Z][A-Za-z0-9]*|[a-z]{3,})$/;
const GENERATED_ID_RE = /^(?::r|radix-|headlessui-|react-|ember\d|mui-)|\d{4,}/i;
const JSX_FACTORY_NAMES = new Set(['jsx', 'jsxs', 'jsxDEV', '_jsx', '_jsxs', '_jsxDEV', 'createElement', 'h']);

function stableElementSelector(el) {
  if (!el) return null;
  if (el.id && !GENERATED_ID_RE.test(el.id)) return `#${el.id}`;
  if (el.testId) return `[data-testid="${el.testId}"]`;
  if (el.ariaLabel) return `${el.tag || '*'}[aria-label="${el.ariaLabel}"]`;
  if (el.href && el.href !== '#' && el.href !== '/' && !/^javascript:/i.test(el.href) && el.href.length <= 120) {
    return `a[href$="${el.href}"]`;
  }
  return el.tag || null;
}
const DOM_QUERY_METHODS = new Set(['getElementById', 'querySelector', 'querySelectorAll', 'getElementsByClassName', 'getElementsByTagName']);
const IGNORE_CALLBACK_METHODS = new Set([
  'preventDefault', 'stopPropagation', 'stopImmediatePropagation', 'log', 'warn', 'error',
  'closest', 'matches', 'querySelector', 'querySelectorAll', 'getElementById', 'getElementsByClassName',
  'setAttribute', 'getAttribute', 'removeAttribute', 'hasAttribute', 'appendChild', 'removeChild',
  'insertBefore', 'append', 'prepend', 'remove', 'replaceChildren', 'focus', 'blur', 'click', 'reset', 'submit',
  'add', 'delete', 'toggle', 'contains', 'has', 'get', 'set', 'clear', 'push', 'pop', 'shift', 'unshift',
  'slice', 'splice', 'map', 'filter', 'reduce', 'forEach', 'find', 'findIndex', 'some', 'every', 'includes',
  'indexOf', 'join', 'split', 'trim', 'replace', 'toLowerCase', 'toUpperCase', 'startsWith', 'endsWith',
  'keys', 'values', 'entries', 'assign', 'stringify', 'parse', 'now', 'max', 'min', 'floor', 'ceil', 'round',
  'addEventListener', 'removeEventListener', 'dispatchEvent', 'setItem', 'getItem', 'removeItem',
]);

function cleanText(s) {
  return stripTags(String(s || '')).replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
}

function parseHtmlAttrs(attrStr) {
  const attrs = {};
  for (const m of String(attrStr || '').matchAll(/([A-Za-z_:][A-Za-z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    const key = m[1].toLowerCase();
    const val = m[2] ?? m[3] ?? m[4] ?? '';
    attrs[key] = val;
  }
  return attrs;
}

/**
 * Parse rendered/static HTML into a lightweight element inventory for selector matching and inline `on*` extraction.
 * Scans every opening tag independently so nested elements (e.g. `<button>` inside `<form>`) are all indexed!
 */
export function parseHtmlElements(html = '') {
  const markup = replaceElements(String(html || ''), 'style|script');
  const elements = [];
  const byId = new Map();
  const byClass = new Map();
  const byTestId = new Map();
  const byTag = new Map();

  const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
  const SKIP_TAGS = new Set(['html', 'head', 'body', 'meta', 'link', 'br', 'hr']);

  // Match every opening tag `<tag ...>` without swallowing nested children
  const lastTagEnd = markup.lastIndexOf('>');
  const openTagRe = /<([A-Za-z][A-Za-z0-9-]*)(\s[^>]*?)?(\/?)>/g;
  let m;
  while (openTagRe.lastIndex <= lastTagEnd && (m = openTagRe.exec(markup)) !== null) {
    const tag = (m[1] || '').toLowerCase();
    if (!tag || SKIP_TAGS.has(tag)) continue;
    const attrStr = m[2] || '';
    const selfClosing = m[3] === '/' || VOID_TAGS.has(tag);

    let innerText = '';
    if (!selfClosing) {
      // Capture text up to the matching closing `</tag>` (bounded to 400 chars to stay fast on containers)
      const afterPos = openTagRe.lastIndex;
      const closeRe = new RegExp(`</${tag}\\s*>`, 'i');
      const slice = markup.slice(afterPos, afterPos + 400);
      const cm = closeRe.exec(slice);
      if (cm) {
        innerText = cleanText(slice.slice(0, cm.index)).slice(0, 100);
      } else {
        const nextTagIdx = slice.indexOf('<');
        innerText = cleanText(nextTagIdx >= 0 ? slice.slice(0, nextTagIdx) : slice).slice(0, 100);
      }
    }

    const attrs = parseHtmlAttrs(attrStr);

    const inlineEvents = [];
    for (const [k, v] of Object.entries(attrs)) {
      if (k.startsWith('on') && k.length >= 4 && v) {
        // Extract called function names from inline handler like `h1(event)` or `return a2(this)`
        const called = [];
        for (const cm of v.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g)) {
          if (!['if', 'for', 'while', 'switch', 'return', 'typeof', 'void', 'new'].includes(cm[1])) {
            called.push(cm[1]);
          }
        }
        inlineEvents.push({event: k.slice(2), expr: v.slice(0, 120), handlers: [...new Set(called)]});
      }
    }

    const classes = attrs.class ? attrs.class.split(/\s+/).filter(Boolean) : [];
    const rec = {
      tag,
      id: attrs.id || null,
      classes,
      role: attrs.role || null,
      type: attrs.type || null,
      name: attrs.name || null,
      ariaLabel: attrs['aria-label'] || null,
      placeholder: attrs.placeholder || null,
      testId: attrs['data-testid'] || attrs['data-test'] || null,
      title: attrs.title || null,
      href: attrs.href || null,
      text: innerText || null,
      inlineEvents,
    };

    // Only keep informative elements (interactive, named, or having inline events/id/testid)
    const isInteractive = ['button', 'input', 'form', 'select', 'textarea', 'a', 'dialog', 'canvas', 'details', 'summary'].includes(tag);
    if (!isInteractive && !rec.id && !rec.testId && !rec.ariaLabel && !rec.role && !inlineEvents.length && !classes.length) {
      continue;
    }

    elements.push(rec);
    if (rec.id) byId.set(rec.id, rec);
    if (rec.testId) byTestId.set(rec.testId, rec);
    for (const cls of classes) {
      const list = byClass.get(cls) || [];
      list.push(rec);
      byClass.set(cls, list);
    }
    const tlist = byTag.get(tag) || [];
    tlist.push(rec);
    byTag.set(tag, tlist);
  }

  return {elements, byId, byClass, byTestId, byTag};
}

/** Resolve a CSS selector or getElementById argument against the parsed HTML inventory. */
function matchHtmlSelector(inv, selector, queryMethod = 'querySelector') {
  if (!inv || !selector) return null;
  const s = String(selector).trim();
  if (!s) return null;
  if (queryMethod === 'getElementById') {
    return inv.byId.get(s.replace(/^#/, '')) || null;
  }
  if (queryMethod === 'getElementsByClassName') {
    return (inv.byClass.get(s.replace(/^\./, '')) || [])[0] || null;
  }
  if (queryMethod === 'getElementsByTagName') {
    return (inv.byTag.get(s.toLowerCase()) || [])[0] || null;
  }
  // Exact `#id`
  const idM = s.match(/#([A-Za-z0-9_-]+)/);
  if (idM && inv.byId.has(idM[1])) return inv.byId.get(idM[1]);
  // `[data-testid="..."]`
  const tidM = s.match(/\[data-testid\s*=\s*["']?([^"'\]]+)["']?\]/i);
  if (tidM && inv.byTestId.has(tidM[1])) return inv.byTestId.get(tidM[1]);
  // `.class`
  const clsM = s.match(/\.([A-Za-z0-9_-]+)/);
  if (clsM && inv.byClass.has(clsM[1])) return inv.byClass.get(clsM[1])[0];
  // `tag[type="..."]` or bare `tag`
  const tagM = s.match(/^([A-Za-z][A-Za-z0-9-]*)/);
  if (tagM && inv.byTag.has(tagM[1].toLowerCase())) {
    const candidates = inv.byTag.get(tagM[1].toLowerCase());
    const typeM = s.match(/\[type\s*=\s*["']?([^"'\]]+)["']?\]/i);
    if (typeM) {
      const hit = candidates.find(el => el.type === typeM[1]);
      if (hit) return hit;
    }
    return candidates[0];
  }
  return null;
}

function formatElementSummary(el) {
  if (!el) return null;
  const parts = [`<${el.tag || 'element'}`];
  if (el.id) parts.push(` id="${el.id}"`);
  if (el.type) parts.push(` type="${el.type}"`);
  if (el.classes?.length) parts.push(` class="${el.classes.slice(0, 3).join(' ')}"`);
  if (el.ariaLabel) parts.push(` aria-label="${el.ariaLabel}"`);
  if (el.placeholder) parts.push(` placeholder="${el.placeholder}"`);
  if (el.testId) parts.push(` data-testid="${el.testId}"`);
  if (el.role) parts.push(` role="${el.role}"`);
  parts.push('>');
  if (el.text) parts.push(`${el.text.slice(0, 60)}</${el.tag || 'element'}>`);
  return parts.join('');
}

function getStringLiteral(node) {
  if (!node) return null;
  if (node.type === 'StringLiteral') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis.map(q => q.value.cooked ?? q.value.raw).join('');
  }
  return null;
}

/** Extract static text children from a compiled JSX props/args node or JSXElement children. */
function extractStaticText(node, depth = 0) {
  if (!node || depth > 4) return [];
  const s = getStringLiteral(node);
  if (s && s.trim()) return [s.trim()];
  if (node.type === 'JSXText') {
    const t = node.value.replace(/\s+/g, ' ').trim();
    return t ? [t] : [];
  }
  if (node.type === 'JSXExpressionContainer') return extractStaticText(node.expression, depth + 1);
  if (node.type === 'ArrayExpression') {
    const out = [];
    for (const el of node.elements || []) out.push(...extractStaticText(el, depth + 1));
    return out;
  }
  if (node.type === 'CallExpression' && isJsxFactoryCall(node)) {
    const out = [];
    const propsArg = node.arguments[1];
    if (propsArg?.type === 'ObjectExpression') {
      for (const p of propsArg.properties || []) {
        if (p.type === 'ObjectProperty' && getPropKey(p) === 'children') {
          out.push(...extractStaticText(p.value, depth + 1));
        }
      }
    }
    for (let i = 2; i < node.arguments.length; i++) {
      out.push(...extractStaticText(node.arguments[i], depth + 1));
    }
    return out;
  }
  if (node.type === 'JSXElement' || node.type === 'JSXFragment') {
    const out = [];
    for (const ch of node.children || []) out.push(...extractStaticText(ch, depth + 1));
    return out;
  }
  return [];
}

function getPropKey(prop) {
  if (!prop || prop.computed) return null;
  if (prop.key?.type === 'Identifier') return prop.key.name;
  if (prop.key?.type === 'StringLiteral') return prop.key.value;
  return null;
}

function isJsxFactoryCall(callNode) {
  if (!callNode || callNode.type !== 'CallExpression') return false;
  const c = callNode.callee;
  if (c.type === 'Identifier') return JSX_FACTORY_NAMES.has(c.name);
  if (c.type === 'MemberExpression' && !c.computed && c.property?.type === 'Identifier') {
    return JSX_FACTORY_NAMES.has(c.property.name);
  }
  return false;
}

/**
 * Given a handler AST node (either an Identifier `fn`, MemberExpression `obj.fn`, `fn.bind(...)`,
 * or wrapper arrow/function `e => fn(e)`), return the list of handler bindings it invokes!
 */
function extractHandlerTargets(handlerNode) {
  if (!handlerNode) return [];
  if (handlerNode.type === 'Identifier') {
    return [{symbol: handlerNode.name, direct: true}];
  }
  if (handlerNode.type === 'MemberExpression' && !handlerNode.computed && handlerNode.property?.type === 'Identifier') {
    const obj = handlerNode.object.type === 'Identifier' ? handlerNode.object.name : null;
    return [{symbol: handlerNode.property.name, owner: obj, direct: true}];
  }
  // `fn.bind(null, x)`
  if (
    handlerNode.type === 'CallExpression' &&
    handlerNode.callee.type === 'MemberExpression' &&
    handlerNode.callee.property?.name === 'bind' &&
    handlerNode.callee.object?.type === 'Identifier'
  ) {
    return [{symbol: handlerNode.callee.object.name, direct: true}];
  }
  // Inline arrow/function wrapper: `(e) => { e.preventDefault(); handleSave(id); }`
  if (handlerNode.type === 'ArrowFunctionExpression' || handlerNode.type === 'FunctionExpression') {
    const targets = [];
    const seen = new Set();
    const walk = (n) => {
      if (!n || typeof n !== 'object') return;
      if (n.type === 'CallExpression') {
        if (n.callee?.type === 'Identifier' && !seen.has(n.callee.name)) {
          seen.add(n.callee.name);
          targets.push({symbol: n.callee.name, direct: false});
        } else if (
          n.callee?.type === 'MemberExpression' &&
          !n.callee.computed &&
          n.callee.property?.type === 'Identifier' &&
          !IGNORE_CALLBACK_METHODS.has(n.callee.property.name)
        ) {
          const obj = n.callee.object?.type === 'Identifier' ? n.callee.object.name : null;
          const key = `${obj || ''}.${n.callee.property.name}`;
          if (!seen.has(key)) {
            seen.add(key);
            targets.push({symbol: n.callee.property.name, owner: obj, direct: false});
          }
        }
      }
      for (const [k, v] of Object.entries(n)) {
        if (k === 'loc' || k === 'start' || k === 'end' || k === 'tokens') continue;
        if (Array.isArray(v)) for (const item of v) walk(item);
        else if (v && typeof v === 'object' && v.type) walk(v);
      }
    };
    walk(handlerNode.body);
    return targets.slice(0, 6);
  }
  return [];
}

function compactHtmlOutline(html, maxChars = 650) {
  if (!html) return '';
  const clean = replaceElements(String(html), 'style|script');
  const tags = [];
  for (const m of clean.matchAll(/<(?:h[1-3]|nav|main|header|footer|form|button|input|select|canvas|section|dialog|a)\b[^>]{0,120}>[^<]{0,60}/gi)) {
    tags.push(m[0].replace(/\s+/g, ' ').trim());
    if (tags.length >= 20) break;
  }
  return tags.join(' | ').slice(0, maxChars);
}

export class DomEventGraph {
  /**
   * @param {object} [opts]
   * @param {string} [opts.html]
   * @param {object|null} [opts.refDom] - optional live Chrome CDP telemetry (`ax_controls`, `text`, `api_schemas`, etc.)
   * @param {object|null} [opts.uiContext] - optional extra DisplayContextPack fields
   * @param {string|null} [opts.screenshotPath]
   * @param {string|null} [opts.screenshotDataUrl]
   */
  constructor({
    html = '',
    refDom = null,
    uiContext = null,
    screenshotPath = null,
    screenshotDataUrl = null,
  } = {}) {
    this.html = String(html || '');
    this.refDom = refDom || null;
    this.htmlInventory = parseHtmlElements(this.html);
    /** @type {Map<string, object[]>} symbolName -> trigger records */
    this.triggersBySymbol = new Map();
    /** @type {object[]} */
    this.allTriggers = [];
    /** Names declared by the indexed scripts; triggers for other names (built-ins) are not evidence. */
    this.declaredSymbols = new Set();
    /** How many scopes declare each name; a name declared twice cannot identify one function. */
    this.declarationCounts = new Map();

    this.screenshot = (screenshotPath || screenshotDataUrl)
      ? {
          present: true,
          path: screenshotPath || null,
          data_url: screenshotDataUrl || null,
          mime_type: screenshotDataUrl?.startsWith('data:image/jpeg') ? 'image/jpeg' : 'image/png',
        }
      : {present: false, path: null, data_url: null, mime_type: null};

    this._rawUiContext = uiContext || null;
    this.displayContext = this._buildPageUiContext('');

    // Index inline HTML `onclick="..."` handlers immediately
    for (const el of this.htmlInventory.elements) {
      for (const ev of el.inlineEvents) {
        for (const sym of ev.handlers) {
          this._recordTrigger(sym, {
            source: 'html_inline_attr',
            event: ev.event,
            direct: true,
            element: formatElementSummary(el),
            tag: el.tag,
            selector: stableElementSelector(el),
            label: el.ariaLabel || el.text || el.placeholder || el.title || null,
            raw_expr: ev.expr,
          });
        }
      }
    }
  }

  _buildPageUiContext(jsCode = '') {
    const base = buildDisplayContextPack(this.html, this.refDom, jsCode);
    const { ui_strings: fileUiStrings, ...pageBase } = base;
    const merged = { ...pageBase, ...(this._rawUiContext || {}) };
    const outline = compactHtmlOutline(this.html);
    if (outline && !merged.rendered_outline) merged.rendered_outline = outline;
    if (this.screenshot.present) merged.has_live_screenshot = true;
    // Place per-file `ui_strings` last so every page-level field stays bit-for-bit identical
    // across all files on the page for KV prefix caching.
    if (fileUiStrings && fileUiStrings.length) merged.ui_strings = fileUiStrings;
    return merged;
  }

  _recordTrigger(symbol, record) {
    if (!symbol) return;
    let list = this.triggersBySymbol.get(symbol);
    if (!list) { list = []; this.triggersBySymbol.set(symbol, list); }
    const dedupeKey = `${record.source}|${record.event}|${record.element}|${record.selector}|${record.direct}`;
    if (list.some(r => `${r.source}|${r.event}|${r.element}|${r.selector}|${r.direct}` === dedupeKey)) {
      return;
    }
    const entry = {symbol, ...record};
    list.push(entry);
    this.allTriggers.push(entry);
  }

  /**
   * Index all DOM listeners, property handlers, and JSX/createElement event bindings across a JS/TS/JSX file map.
   */
  indexFiles(files) {
    const combinedJs = Object.values(files || {}).join('\n');
    this.displayContext = this._buildPageUiContext(combinedJs);

    for (const [file, code] of Object.entries(files || {})) {
      this._indexJsFile(file, String(code || ''));
    }
    return this;
  }

  _resolveDomExpr(node, varElements) {
    if (!node) return null;
    if (node.type === 'Identifier') {
      if (node.name === 'window' || node.name === 'document') {
        return {tag: node.name, selector: node.name, element: `<${node.name}>`, label: null};
      }
      return varElements.get(node.name) || {tag: null, selector: node.name, element: null, label: null};
    }
    if (node.type === 'MemberExpression' && !node.computed && node.property?.type === 'Identifier') {
      if (node.object?.type === 'Identifier' && node.object.name === 'document') {
        return {tag: node.property.name, selector: `document.${node.property.name}`, element: `<${node.property.name}>`, label: null};
      }
    }
    if (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression' && !node.callee.computed) {
      const meth = node.callee.property?.name;
      const arg0 = getStringLiteral(node.arguments?.[0]);
      if (meth && DOM_QUERY_METHODS.has(meth) && arg0) {
        const matched = matchHtmlSelector(this.htmlInventory, arg0, meth);
        return {
          tag: matched?.tag || null,
          selector: meth === 'getElementById' ? `#${arg0}` : arg0,
          element: matched ? formatElementSummary(matched) : `${meth}("${arg0}")`,
          label: matched ? (matched.ariaLabel || matched.text || matched.placeholder || matched.title) : null,
        };
      }
      if (meth === 'createElement' && arg0) {
        return {tag: arg0.toLowerCase(), selector: arg0.toLowerCase(), element: `<${arg0.toLowerCase()}>`, label: null, synthetic: {tag: arg0.toLowerCase(), classes: []}};
      }
    }
    return null;
  }

  _indexJsFile(file, code) {
    let ast;
    try {
      ast = parse(code, {sourceType: 'unambiguous', errorRecovery: true, plugins: ['jsx', 'typescript']});
    } catch {
      return;
    }

    // Track local variable bindings pointing to DOM elements (`const btn = document.querySelector('#buy')`)
    /** @type {Map<string, object>} */
    // Element variables are keyed by binding, so `e` in one function never resolves to the element
    // another function stored in its own `e`.
    const elementsByBinding = new Map();
    const bindingKey = (path, name) => path.scope.getBinding(name) || `global:${name}`;
    const scoped = (path) => ({
      get: (name) => elementsByBinding.get(bindingKey(path, name)),
      set: (name, value) => elementsByBinding.set(bindingKey(path, name), value),
    });
    const self = this;

    traverse(ast, {
      Scopable(p) {
        if (p.isBlockStatement() && p.parentPath?.isFunction()) return; // the function scope already counted
        for (const name of Object.keys(p.scope.bindings)) {
          self.declaredSymbols.add(name);
          self.declarationCounts.set(name, (self.declarationCounts.get(name) || 0) + 1);
        }
      },
    });

    // Pass 1: track DOM element variable definitions & mutations (id, className, textContent, setAttribute)
    traverse(ast, {
      VariableDeclarator(p) {
        if (p.node.id?.type !== 'Identifier' || !p.node.init) return;
        const resolved = self._resolveDomExpr(p.node.init, scoped(p));
        if (resolved && (resolved.element || resolved.tag)) {
          scoped(p).set(p.node.id.name, resolved);
        }
      },
      ForOfStatement(p) {
        const left = p.node.left;
        const varName = left?.type === 'VariableDeclaration' && left.declarations?.[0]?.id?.type === 'Identifier'
          ? left.declarations[0].id.name
          : (left?.type === 'Identifier' ? left.name : null);
        if (!varName) return;
        const resolved = self._resolveDomExpr(p.node.right, scoped(p));
        if (resolved && (resolved.element || resolved.tag)) {
          scoped(p).set(varName, resolved);
        }
      },
      AssignmentExpression(p) {
        if (p.node.left?.type === 'Identifier') {
          const resolved = self._resolveDomExpr(p.node.right, scoped(p));
          if (resolved && (resolved.element || resolved.tag)) {
            scoped(p).set(p.node.left.name, resolved);
          }
          return;
        }
        // Track mutations on created elements: `btn.textContent = "Save"`, `btn.id = "save-btn"`
        if (p.node.left?.type === 'MemberExpression' && !p.node.left.computed && p.node.left.object?.type === 'Identifier') {
          const rec = scoped(p).get(p.node.left.object.name);
          const prop = p.node.left.property?.name;
          const val = getStringLiteral(p.node.right);
          if (rec?.synthetic && prop && val) {
            if (prop === 'id') rec.synthetic.id = val;
            else if (prop === 'className') rec.synthetic.classes = val.split(/\s+/).filter(Boolean);
            else if (prop === 'textContent' || prop === 'innerText') { rec.synthetic.text = val; rec.label = val; }
            else if (prop === 'type') rec.synthetic.type = val;
            else if (prop === 'placeholder') { rec.synthetic.placeholder = val; rec.label ||= val; }
            else if (prop === 'title') { rec.synthetic.title = val; rec.label ||= val; }
            rec.element = formatElementSummary(rec.synthetic);
          }
        }
      },
      CallExpression(p) {
        const c = p.node.callee;
        if (c?.type === 'MemberExpression' && !c.computed && c.property?.name === 'forEach') {
          const resolved = self._resolveDomExpr(c.object, scoped(p));
          const cb = p.node.arguments?.[0];
          const param0 = (cb?.type === 'ArrowFunctionExpression' || cb?.type === 'FunctionExpression') ? cb.params?.[0] : null;
          if (resolved && (resolved.element || resolved.tag) && param0?.type === 'Identifier') {
            scoped(p.get('arguments.0')).set(param0.name, resolved);
          }
        }
        if (c?.type === 'MemberExpression' && !c.computed && c.property?.name === 'setAttribute' && c.object?.type === 'Identifier') {
          const rec = scoped(p).get(c.object.name);
          const k = getStringLiteral(p.node.arguments?.[0])?.toLowerCase();
          const v = getStringLiteral(p.node.arguments?.[1]);
          if (rec?.synthetic && k && v) {
            if (k === 'aria-label') { rec.synthetic.ariaLabel = v; rec.label = v; }
            else if (k === 'data-testid') rec.synthetic.testId = v;
            else if (k === 'id') rec.synthetic.id = v;
            else if (k === 'role') rec.synthetic.role = v;
            rec.element = formatElementSummary(rec.synthetic);
          }
        }
      },
    });

    // Pass 2: extract all event listener bindings, DOM `on*` assignments, compiled JSX calls, and JSX elements
    traverse(ast, {
      CallExpression(p) {
        const c = p.node.callee;

        // A. `target.addEventListener('click', handler)`
        if (c?.type === 'MemberExpression' && !c.computed && c.property?.name === 'addEventListener') {
          const evName = getStringLiteral(p.node.arguments?.[0]);
          const handlerNode = p.node.arguments?.[1];
          if (evName && handlerNode) {
            const domInfo = self._resolveDomExpr(c.object, scoped(p)) || {tag: null, selector: null, element: null, label: null};
            for (const t of extractHandlerTargets(handlerNode)) {
              self._recordTrigger(t.symbol, {
                source: 'addEventListener',
                file,
                event: evName,
                direct: t.direct,
                tag: domInfo.tag,
                selector: domInfo.selector,
                element: domInfo.element,
                label: domInfo.label,
              });
            }
          }
          return;
        }

        // B. Compiled JSX factory calls: `jsx("button", { onClick: fn, children: "Delete" })`
        if (isJsxFactoryCall(p.node)) {
          const tagArg = p.node.arguments?.[0];
          const propsArg = p.node.arguments?.[1];
          const tagName = getStringLiteral(tagArg) || (tagArg?.type === 'Identifier' ? tagArg.name : null);
          if (!propsArg || propsArg.type !== 'ObjectExpression') return;

          const elMeta = {tag: tagName || 'component', classes: []};
          const eventProps = [];
          const textParts = [];

          for (const prop of propsArg.properties || []) {
            if (prop.type !== 'ObjectProperty') continue;
            const k = getPropKey(prop);
            if (!k) continue;
            if (EVENT_PROP_RE.test(k)) {
              eventProps.push({propName: k, event: k.slice(2).toLowerCase(), value: prop.value});
            } else if (k === 'id') elMeta.id = getStringLiteral(prop.value);
            else if (k === 'className' || k === 'class') {
              const cls = getStringLiteral(prop.value);
              if (cls) elMeta.classes = cls.split(/\s+/).filter(Boolean);
            } else if (k === 'aria-label') elMeta.ariaLabel = getStringLiteral(prop.value);
            else if (k === 'placeholder') elMeta.placeholder = getStringLiteral(prop.value);
            else if (k === 'data-testid') elMeta.testId = getStringLiteral(prop.value);
            else if (k === 'title') elMeta.title = getStringLiteral(prop.value);
            else if (k === 'type') elMeta.type = getStringLiteral(prop.value);
            else if (k === 'role') elMeta.role = getStringLiteral(prop.value);
            else if (k === 'children') textParts.push(...extractStaticText(prop.value));
          }
          for (let i = 2; i < p.node.arguments.length; i++) {
            textParts.push(...extractStaticText(p.node.arguments[i]));
          }
          if (textParts.length) elMeta.text = textParts.join(' ').slice(0, 80);

          if (eventProps.length) {
            const elemSummary = formatElementSummary(elMeta);
            const label = elMeta.ariaLabel || elMeta.text || elMeta.placeholder || elMeta.title || null;
            for (const ep of eventProps) {
              for (const t of extractHandlerTargets(ep.value)) {
                self._recordTrigger(t.symbol, {
                  source: 'compiled_jsx_prop',
                  file,
                  event: ep.event,
                  prop: ep.propName,
                  direct: t.direct,
                  tag: elMeta.tag,
                  selector: stableElementSelector(elMeta),
                  element: elemSummary,
                  label,
                });
              }
            }
          }
        }
      },

      // C. DOM property event assignments: `btn.onclick = fn` / `form.onsubmit = (e) => handle(e)`
      AssignmentExpression(p) {
        const l = p.node.left;
        if (l?.type !== 'MemberExpression' || l.computed || l.property?.type !== 'Identifier') return;
        const propName = l.property.name;
        if (!/^on[a-z]{3,}$/.test(propName)) return;
        const domInfo = self._resolveDomExpr(l.object, scoped(p)) || {tag: null, selector: null, element: null, label: null};
        for (const t of extractHandlerTargets(p.node.right)) {
          self._recordTrigger(t.symbol, {
            source: 'dom_prop_assignment',
            file,
            event: propName.slice(2),
            direct: t.direct,
            tag: domInfo.tag,
            selector: domInfo.selector,
            element: domInfo.element,
            label: domInfo.label,
          });
        }
      },

      // D. Source JSX elements: `<button id="buy" onClick={fn}>Checkout</button>`
      JSXOpeningElement(p) {
        const tagName = p.node.name?.type === 'JSXIdentifier' ? p.node.name.name : null;
        if (!tagName) return;
        const elMeta = {tag: tagName, classes: []};
        const eventProps = [];

        for (const attr of p.node.attributes || []) {
          if (attr.type !== 'JSXAttribute' || attr.name?.type !== 'JSXIdentifier') continue;
          const k = attr.name.name;
          const v = attr.value;
          const strVal = v?.type === 'StringLiteral' ? v.value
            : (v?.type === 'JSXExpressionContainer' ? getStringLiteral(v.expression) : null);

          if (EVENT_PROP_RE.test(k) && v?.type === 'JSXExpressionContainer') {
            eventProps.push({propName: k, event: k.slice(2).toLowerCase(), value: v.expression});
          } else if (k === 'id' && strVal) elMeta.id = strVal;
          else if ((k === 'className' || k === 'class') && strVal) elMeta.classes = strVal.split(/\s+/).filter(Boolean);
          else if (k === 'aria-label' && strVal) elMeta.ariaLabel = strVal;
          else if (k === 'placeholder' && strVal) elMeta.placeholder = strVal;
          else if (k === 'data-testid' && strVal) elMeta.testId = strVal;
          else if (k === 'title' && strVal) elMeta.title = strVal;
          else if (k === 'type' && strVal) elMeta.type = strVal;
          else if (k === 'role' && strVal) elMeta.role = strVal;
        }
        if (!eventProps.length) return;

        const parentEl = p.parent;
        if (parentEl?.type === 'JSXElement') {
          const textParts = extractStaticText(parentEl);
          if (textParts.length) elMeta.text = textParts.join(' ').slice(0, 80);
        }
        const elemSummary = formatElementSummary(elMeta);
        const label = elMeta.ariaLabel || elMeta.text || elMeta.placeholder || elMeta.title || null;
        for (const ep of eventProps) {
          for (const t of extractHandlerTargets(ep.value)) {
            self._recordTrigger(t.symbol, {
              source: 'jsx_attribute',
              file,
              event: ep.event,
              prop: ep.propName,
              direct: t.direct,
              tag: elMeta.tag,
              selector: stableElementSelector(elMeta),
              element: elemSummary,
              label,
            });
          }
        }
      },
    });
  }

  /** Return all DOM/JSX/HTML event triggers bound to `symbolName`. */
  /**
   * Prompt-ready triggers: `{symbol: ["click on \"Save\" <button id=\"save\">", ...]}` for symbols the
   * indexed scripts declare, with a resolved element, most-triggered first.
   */
  compactTriggers({maxSymbols = 40, perSymbol = 3} = {}) {
    const out = {};
    const ranked = [...this.triggersBySymbol.entries()]
      .filter(([symbol]) => this.declaredSymbols.has(symbol) && this.declarationCounts.get(symbol) === 1)
      .map(([symbol, list]) => [symbol, list.filter(t => t.element || t.selector)])
      .filter(([, list]) => list.length)
      .sort((a, b) => b[1].length - a[1].length);
    for (const [symbol, list] of ranked.slice(0, maxSymbols)) {
      out[symbol] = list.slice(0, perSymbol).map(t =>
        `${t.event} on ${t.label ? JSON.stringify(String(t.label).slice(0, 40)) + ' ' : ''}${String(t.element || t.selector).slice(0, 100)}`);
    }
    return out;
  }

  triggersForSymbol(symbolName) {
    return this.triggersBySymbol.get(symbolName) || [];
  }

  hasTriggers(symbolName) {
    return (this.triggersBySymbol.get(symbolName)?.length || 0) > 0;
  }

  /** Return the multimodal page-level App Context Header (DisplayContextPack + screenshot metadata). */
  getAppContextHeader() {
    return {
      ui_context: this.displayContext,
      screenshot: this.screenshot,
    };
  }

  stats() {
    const bySource = {};
    for (const t of this.allTriggers) bySource[t.source] = (bySource[t.source] || 0) + 1;
    return {
      html_elements_indexed: this.htmlInventory.elements.length,
      total_triggers: this.allTriggers.length,
      triggered_symbols: this.triggersBySymbol.size,
      by_source: bySource,
      has_screenshot: this.screenshot.present,
      has_ui_context: Object.keys(this.displayContext || {}).length > 0,
    };
  }

  toJSON() {
    return {
      stats: this.stats(),
      app_context_header: this.getAppContextHeader(),
      triggers_by_symbol: Object.fromEntries(this.triggersBySymbol.entries()),
    };
  }
}
