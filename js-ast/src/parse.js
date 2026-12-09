// Parsing and the name sets every stage shares.
import * as parser from '@babel/parser';
import traverseMod from '@babel/traverse';
import generateMod from '@babel/generator';
import MagicString from 'magic-string';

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

/**
 * Parse leniently (error recovery, TS + JSX + modern syntax). Recovered errors are kept on
 * `ast.errors`; `applyJsManifest` refuses a rewrite that adds new ones.
 */
export function parseJsSafe(code) {
  return parser.parse(String(code || ''), PARSE_OPTS);
}

/** A per-character map of `src` onto itself. */
export function identityMap(src, source) {
  return new MagicString(src).generateMap({ source, includeContent: true, hires: true });
}
