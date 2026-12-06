/**
 * Scope-aware asset index. Parse a shipped chunk once, then classify every
 * free reference of any set of supplied compiled spans by binding identity.
 *
 * Categories are kept apart on purpose. A name is never "fixed" by adding it
 * to a broad allowlist: ambient names are only the ECMAScript builtins, the
 * browser/Node globals listed below, and everything else is reported as an
 * unknown runtime dependency.
 *
 * Inputs are compiled evidence only. No source map or authored text is read.
 */
import {parse} from '@babel/parser';
import traverseModule from '@babel/traverse';
const traverse = traverseModule.default || traverseModule;

const words = text => new Set(text.split(/\s+/).filter(Boolean));
export const ES_BUILTINS = words(`undefined NaN Infinity globalThis Object Function Array String Number Boolean Symbol BigInt Math JSON Reflect Proxy
 Date RegExp Error EvalError RangeError ReferenceError SyntaxError TypeError URIError AggregateError Promise Map Set WeakMap WeakSet WeakRef
 FinalizationRegistry ArrayBuffer SharedArrayBuffer DataView Int8Array Uint8Array Uint8ClampedArray Int16Array Uint16Array Int32Array Uint32Array
 Float32Array Float64Array BigInt64Array BigUint64Array Atomics Intl WebAssembly parseInt parseFloat isNaN isFinite encodeURI encodeURIComponent
 decodeURI decodeURIComponent escape unescape eval arguments`);
export const BROWSER_GLOBALS = words(`window self document navigator location history screen console localStorage sessionStorage indexedDB caches
 fetch Request Response Headers URL URLSearchParams FormData Blob File FileReader FileList ReadableStream WritableStream TransformStream
 TextEncoder TextDecoder AbortController AbortSignal Event EventTarget CustomEvent MessageEvent MessageChannel MessagePort BroadcastChannel
 KeyboardEvent MouseEvent PointerEvent TouchEvent WheelEvent InputEvent FocusEvent ClipboardEvent DragEvent ErrorEvent ProgressEvent StorageEvent
 Node Element HTMLElement HTMLInputElement HTMLTextAreaElement HTMLSelectElement HTMLImageElement HTMLCanvasElement HTMLVideoElement HTMLAudioElement
 HTMLIFrameElement HTMLAnchorElement HTMLButtonElement HTMLFormElement HTMLTemplateElement SVGElement SVGSVGElement ShadowRoot DocumentFragment
 Document Text Comment Range Selection DOMParser XMLSerializer XMLHttpRequest WebSocket EventSource Worker SharedWorker ServiceWorker Notification
 MutationObserver ResizeObserver IntersectionObserver PerformanceObserver performance Image Audio Option
 requestAnimationFrame cancelAnimationFrame requestIdleCallback cancelIdleCallback setTimeout clearTimeout setInterval clearInterval queueMicrotask
 structuredClone atob btoa crypto matchMedia getComputedStyle getSelection alert confirm prompt open close postMessage addEventListener removeEventListener
 dispatchEvent scrollTo scrollBy innerWidth innerHeight devicePixelRatio visualViewport customElements trustedTypes createImageBitmap ImageData ImageBitmap
 OffscreenCanvas CanvasRenderingContext2D Path2D DOMRect DOMMatrix DOMException DOMTokenList DOMStringMap CSS CSSStyleSheet CSSStyleDeclaration
 Intl AudioContext webkitAudioContext MediaRecorder MediaStream MediaSource RTCPeerConnection RTCSessionDescription RTCIceCandidate speechSynthesis
 SpeechSynthesisUtterance Clipboard ClipboardItem BeforeInstallPromptEvent IDBKeyRange IDBDatabase IDBRequest IDBTransaction Storage LockManager
 reportError WebGLRenderingContext WebGL2RenderingContext Touch TouchList PerformanceNavigationTiming ReportingObserver PromiseRejectionEvent
 isSecureContext origin name length parent top frames opener status closed`);
export const NODE_GLOBALS = words('process Buffer global require module exports __dirname __filename setImmediate clearImmediate');

const SCOPE_KINDS = Object.freeze({program: 'program', function: 'function', block: 'block'});

function scopeKind(binding) {
  const path = binding.scope.path;
  if (path.isProgram()) return SCOPE_KINDS.program;
  if (path.isFunction()) return SCOPE_KINDS.function;
  return SCOPE_KINDS.block;
}

const lower = (xs, value) => { let l = 0, r = xs.length; while (l < r) { const m = (l + r) >> 1; if (xs[m].start < value) l = m + 1; else r = m; } return l; };

/**
 * Parse `code` once and return an analyzer. Throws on parse failure or when the
 * asset exceeds `maxBytes`, so callers can record a distinct reason.
 */
export function indexAsset(code, {maxBytes = 12 * 1024 * 1024} = {}) {
  if (Buffer.byteLength(code) > maxBytes) throw Error('asset_index_bound');
  let ast;
  try { ast = parse(code, {sourceType: 'unambiguous', allowReturnOutsideFunction: true}); }
  catch (error) { throw Error('asset_parse_failed:' + String(error.message).split('\n')[0].slice(0, 120)); }
  const references = [], importBindings = new Map();
  for (const statement of ast.program.body) {
    if (statement.type !== 'ImportDeclaration') continue;
    for (const specifier of statement.specifiers) importBindings.set(specifier.local.name, {
      source: statement.source.value,
      imported: specifier.type === 'ImportSpecifier' ? (specifier.imported.name ?? specifier.imported.value) : specifier.type === 'ImportDefaultSpecifier' ? 'default' : '*',
    });
  }
  traverse(ast, {
    ReferencedIdentifier(path) {
      const name = path.node.name, binding = path.scope.getBinding(name);
      references.push({
        start: path.node.start, end: path.node.end, name,
        binding: binding ? {
          kind: binding.kind, scope: scopeKind(binding), declaredAt: binding.identifier.start,
          isImport: binding.kind === 'module', declarationType: binding.path.node.type,
        } : null,
      });
    },
  });
  references.sort((a, b) => a.start - b.start);

  /** Classify every reference inside `spans` (non-overlapping [start,end) ranges of `code`). */
  function analyze(spans) {
    const inSpan = offset => spans.some(s => offset >= s.start && offset < s.end);
    const counts = {resolvedInSupplied: 0, importInterface: 0, omittedLocal: 0, builtin: 0, browser: 0, node: 0, unknownGlobal: 0};
    const omitted = new Map(), imports = new Map(), unknown = new Map(), ambient = new Map();
    const seen = new Set(), referencedDeclarations = new Set();
    for (const span of spans) for (let i = lower(references, span.start); i < references.length && references[i].start < span.end; i++) {
      const reference = references[i];
      if (seen.has(reference.start)) continue; seen.add(reference.start);
      const {binding, name} = reference;
      if (binding) referencedDeclarations.add(binding.declaredAt);
      if (!binding) {
        if (ES_BUILTINS.has(name)) { counts.builtin++; ambient.set(name, 'builtin'); }
        else if (BROWSER_GLOBALS.has(name)) { counts.browser++; ambient.set(name, 'browser'); }
        else if (NODE_GLOBALS.has(name)) { counts.node++; ambient.set(name, 'node'); }
        else { counts.unknownGlobal++; unknown.set(name, (unknown.get(name) || 0) + 1); }
        continue;
      }
      if (inSpan(binding.declaredAt)) { counts.resolvedInSupplied++; continue; }
      if (binding.isImport) {
        counts.importInterface++;
        const info = importBindings.get(name);
        imports.set(name, info ?? {source: null, imported: null});
        continue;
      }
      counts.omittedLocal++;
      const key = binding.declaredAt;
      const entry = omitted.get(key) ?? {name, kind: binding.kind, scope: binding.scope, declarationType: binding.declarationType, references: 0};
      entry.references++; omitted.set(key, entry);
    }
    return {
      counts, referencedDeclarations,
      omittedLocal: [...omitted.values()],
      imports: [...imports].map(([local, info]) => ({local, ...info})),
      unknownGlobals: [...unknown].map(([name, references]) => ({name, references})),
      ambient: [...ambient].map(([name, category]) => ({name, category})),
    };
  }
  return {analyze, references, referenceCount: references.length, importBindings};
}

/**
 * Disposition for one supplied context, from its free-reference analysis and
 * the dependency-closure result. Reasons are mechanical, never read from authored text.
 *
 *   supported_local          every non-ambient reference is supplied or an import interface
 *   linkable                 omitted local definitions exist, their closure fits the budget, and no runtime name is left unknown
 *   staged_graph             omitted definitions exist but the closure exceeds the budget or asset bound
 *   needs_interface          unknown runtime names remain, with or without a closure (declare an interface or defer)
 *   uncertain                scope/alignment could not be established
 */
export function disposition({analysis, closure, problems = []}) {
  if (problems.length) return {disposition: 'uncertain', reasons: problems};
  const ambient = name => ES_BUILTINS.has(name) || BROWSER_GLOBALS.has(name) || NODE_GLOBALS.has(name);
  const reasons = [];
  const closureUnknown = (closure?.ok ? closure.unboundGlobals ?? [] : []).filter(name => !ambient(name));
  if (analysis.omittedLocal.length) reasons.push(closure?.ok ? 'omitted_local_definitions_resolved_by_closure' : (closure?.reason || 'closure_unavailable'));
  if (analysis.unknownGlobals.length) reasons.push('unknown_runtime_names');
  if (closureUnknown.length) reasons.push('closure_has_unknown_runtime_names');
  if (analysis.omittedLocal.length && !closure?.ok) return {disposition: 'staged_graph', reasons};
  // A context is complete only when no runtime name is left without a definition or a declared
  // interface. Unknown names are never absorbed into an ambient allowlist.
  if (analysis.unknownGlobals.length || closureUnknown.length) return {disposition: 'needs_interface', reasons};
  return {disposition: analysis.omittedLocal.length ? 'linkable' : 'supported_local', reasons};
}
