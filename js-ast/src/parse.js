// Parsing and the name sets every stage shares.
import * as parser from '@babel/parser';
import traverseMod from '@babel/traverse';
import generateMod from '@babel/generator';
import MagicString from 'magic-string';
import { decode, encode } from '@jridgewell/sourcemap-codec';

/**
 * The engine's `@babel/traverse`. Scope objects belong to one copy of it, so a caller comparing its
 * own paths' scopes with `indexScopes`, `collectFreeGlobalsByScope` or `extend`'s scope tables must
 * traverse with this one (a dev-linked or un-deduplicated install has two).
 */
export const traverse = traverseMod.default || traverseMod;
export const generate = generateMod.default || generateMod;

export const PARSE_OPTS = {
  sourceType: 'unambiguous',
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  allowImportExportEverywhere: true,
  allowSuperOutsideMethod: true,
  errorRecovery: true,
  plugins: [
    'jsx', 'typescript', 'classProperties', 'classPrivateProperties',
    'classPrivateMethods', 'optionalChaining', 'nullishCoalescingOperator',
    'topLevelAwait', 'decorators-legacy', 'dynamicImport', 'objectRestSpread',
  ],
};

/**
 * Names a readable binding must never take (keywords, contextual keywords, JS and DOM builtins,
 * common framework globals) and that normalization keeps in bracket form.
 */
export const RESERVED_AND_BUILTINS = new Set([
  // JS keywords & reserved
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete',
  'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if',
  'import', 'in', 'instanceof', 'let', 'new', 'null', 'return', 'static', 'super', 'switch',
  'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
  'await', 'async', 'implements', 'interface', 'package', 'private', 'protected', 'public',
  'arguments', 'eval', 'undefined', 'NaN', 'Infinity', 'of', 'from', 'as', 'get', 'set',
  // Critical browser & JS globals (never shadow)
  'window', 'document', 'globalThis', 'self', 'navigator', 'location', 'history', 'screen',
  'localStorage', 'sessionStorage', 'console', 'alert', 'confirm', 'prompt', 'fetch',
  'XMLHttpRequest', 'WebSocket', 'EventSource', 'URL', 'URLSearchParams', 'Headers', 'Request', 'Response',
  'FormData', 'Blob', 'File', 'FileReader', 'AbortController', 'CustomEvent', 'Event',
  'HTMLElement', 'Element', 'Node', 'NodeList', 'MutationObserver', 'IntersectionObserver', 'ResizeObserver',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame',
  'queueMicrotask', 'atob', 'btoa', 'structuredClone', 'crypto', 'performance', 'Intl',
  'Object', 'Array', 'String', 'Number', 'Boolean', 'Symbol', 'BigInt', 'Function',
  'Math', 'Date', 'RegExp', 'JSON', 'Promise', 'Map', 'Set', 'WeakMap', 'WeakSet',
  'Proxy', 'Reflect', 'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError',
  'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'encodeURI', 'decodeURI', 'encodeURIComponent', 'decodeURIComponent',
  'Uint8Array', 'Int32Array', 'Float32Array', 'Float64Array', 'ArrayBuffer', 'DataView',
  'Audio', 'Image', 'CanvasRenderingContext2D', 'CSS', 'DOMParser', 'Storage',
  'React', 'ReactDOM', 'Vue', 'Preact', 'Svelte', 'Solid', 'Alpine', 'd3', 'Chart', 'THREE', 'L',
  '__webpack_modules__', '__webpack_require__', '__webpack_module_cache__', '__webpack_exports__',
]);

export const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * Host (browser / worker) globals a readable name must never shadow: a local named `location`
 * would silently capture a later `location.reload()` the agent writes inside that function.
 */
export const BROWSER_GLOBALS = new Set([
  'window', 'self', 'top', 'parent', 'frames', 'globalThis', 'document', 'location', 'history',
  'navigator', 'screen', 'console', 'fetch', 'localStorage', 'sessionStorage', 'indexedDB',
  'caches', 'crypto', 'performance', 'origin', 'name', 'status', 'event', 'external', 'opener',
  'alert', 'confirm', 'prompt', 'print', 'open', 'close', 'stop', 'focus', 'blur', 'postMessage',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame',
  'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback', 'queueMicrotask',
  'structuredClone', 'atob', 'btoa', 'getComputedStyle', 'matchMedia', 'scroll', 'scrollTo',
  'scrollBy', 'innerWidth', 'innerHeight', 'outerWidth', 'outerHeight', 'scrollX', 'scrollY',
  'pageXOffset', 'pageYOffset', 'devicePixelRatio', 'customElements', 'visualViewport',
  'XMLHttpRequest', 'WebSocket', 'EventSource', 'Worker', 'SharedWorker', 'Image', 'Audio',
  'Option', 'URL', 'URLSearchParams', 'Blob', 'File', 'FileReader', 'FormData', 'Headers',
  'Request', 'Response', 'AbortController', 'AbortSignal', 'Event', 'CustomEvent',
  'EventTarget', 'MutationObserver', 'IntersectionObserver', 'ResizeObserver', 'TextEncoder',
  'TextDecoder', 'Node', 'Element', 'HTMLElement', 'Document', 'Window', 'module', 'exports',
  'require', 'process', 'global', 'importScripts', 'chrome', 'browser', 'cookieStore',
  'arguments', 'undefined', 'NaN', 'Infinity', 'eval',
]);

const PLAIN_OPTS = { ...PARSE_OPTS, plugins: PARSE_OPTS.plugins.filter((name) => name !== 'typescript') };

/**
 * Parse leniently (error recovery, TS + JSX + modern syntax). Recovered errors are kept on
 * `ast.errors`; `applyJsManifest` refuses a rewrite that adds new ones. Valid JavaScript is read as
 * JavaScript: the TypeScript grammar takes the comparisons `a < b, c > (d)` for a generic call.
 */
export function parseJsSafe(code, { tokens = false } = {}) {
  const src = String(code || '');
  try {
    const ast = parser.parse(src, { ...PLAIN_OPTS, tokens });
    if (!ast.errors?.length) return ast;
  } catch { /* not plain JavaScript */ }
  return parser.parse(src, { ...PARSE_OPTS, tokens });
}

// JavaScript also ends a line at a lone CR, U+2028 and U+2029, and so do the parser's positions
// (and browsers'); Babel's printer and MagicString count `\n` only.
const LINE_END = /\r\n|[\n\r\u2028\u2029]/g;

/** `[text, terminator]` of each line of `code`, as JavaScript counts lines. */
export function splitJsLines(code) {
  const out = [];
  let at = 0;
  for (const m of code.matchAll(LINE_END)) {
    out.push([code.slice(at, m.index), m[0]]);
    at = m.index + m[0].length;
  }
  out.push([code.slice(at), '']);
  return out;
}

/**
 * Converter of zero-based `[line, column]` counted with `\n` only into JavaScript's; null when
 * the two agree everywhere in `code`.
 */
export function jsLineMapper(code) {
  if (!/[\u2028\u2029]|\r(?!\n)/.test(code)) return null;
  const starts = []; // per `\n` line: [JavaScript line, start column] of the lines inside it
  let line = 0;
  for (const text of code.split('\n')) {
    const inner = [[line, 0]];
    for (const m of text.matchAll(/[\u2028\u2029]|\r(?!$)/g)) inner.push([++line, m.index + 1]);
    starts.push(inner);
    line++;
  }
  return (at, column) => {
    const inner = starts[at] || [[line, 0]];
    let i = inner.length - 1;
    while (i > 0 && inner[i][1] > column) i--;
    return [inner[i][0], column - inner[i][1]];
  };
}

/** Decoded `mappings` of `code` whose generated positions count `\n` lines, in JavaScript lines. */
export function toJsLines(mappings, code) {
  const convert = jsLineMapper(code);
  if (!convert) return mappings;
  const out = [];
  mappings.forEach((segments, at) => {
    for (const segment of segments) {
      const [line, column] = convert(at, segment[0]);
      while (out.length <= line) out.push([]);
      out[line].push([column, ...segment.slice(1)]);
    }
  });
  return out;
}


/** A per-character map of `src` onto itself. */
export function identityMap(src, source) {
  const map = new MagicString(src).generateMap({ source, includeContent: true, hires: true });
  if (jsLineMapper(src)) {
    map.mappings = encode(toJsLines(decode(map.mappings), src)
      .map((segments, line) => segments.map(([column, from]) => [column, from, line, column])));
  }
  return map;
}
