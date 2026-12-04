#!/usr/bin/env node
/**
 * Synthetic Source-Map & Scope-Safe AST Rename Engine (Web-Deminify v5).
 *
 * Strictly separates:
 *   1. Deterministic structural normalization (Babel AST transforms + js-beautify)
 *   2. Lexically scoped symbol extraction (Babel Scope graph + usage snippets)
 *   3. Scope-safe deterministic renaming via `magic-string` (preserving shorthand properties,
 *      checking reserved words / builtins / lexical shadowing / inline HTML handlers)
 *   4. Exact Source Map v3 emission (`hires: true`)
 *
 * Scope: deterministic lexical and property renaming with collision and reflection guards.
 * Static checks assume external code does not reflect on renamed names or source text.
 * Optional isolated runtime exercises supply bounded evidence, not a proof for all inputs.
 *
 * Modes (JSON over stdin -> JSON over stdout):
 *   --mode extract-page   : { html, ref_dom? } -> { normalized_html, js_blocks, css_inventory, ui_context, binding_inventory }
 *   --mode apply-page     : { html, manifest } -> { deminified_html, sourcemaps, stats }
 *   --mode extract-js     : { code } -> { normalized_code, bindings }
 *   --mode apply-js       : { code, manifest, virtual_path? } -> { deminified_code, sourcemap, stats }
 *   --mode batch-extract  : JSONL input file -> JSONL output file (fast parallel/persistent batch)
 */

import * as parser from '@babel/parser';
import traverseMod from '@babel/traverse';
import generateMod from '@babel/generator';
import * as t from '@babel/types';
import MagicString from 'magic-string';
import remapping from '@jridgewell/remapping';
import beautify from 'js-beautify';
import fs from 'node:fs';
import { analyzeClosureShapes, PROTO_AND_RUNTIME_PROPS } from './closure_shape_analyzer.mjs';
import { bisectSafePropRenames, checkRuntimeParity } from './runtime_parity_verifier.mjs';
import { protectedRenameBindings, hasUnresolvedDynamicPropertyAccess } from './rename_hazards.mjs';
import { rewriteReflectionForRecovery } from './reflection_rewriter.mjs';

/** Prepare once before proposing names: rewritten code defines the scope keys.
 * Reflection rewriting is structural, so alpha-equivalence compares this prepared
 * input with the renamed output; runtime checks compare the deployed original.
 */
export function prepareReflectionAwareJs(code, options = {}) {
  const reflection = rewriteReflectionForRecovery(code);
  const normalized = normalizeJs(reflection.code, { sourceMap: true, sourceFileName: 'reflection-rewritten.js' });
  const inventory = extractJsBindings(normalized.code, options);
  return { ...inventory, ok: normalized.ok && inventory.ok, normalized_code: normalized.code,
    norm_sourcemap: normalized.sourcemap ? remapping([normalized.sourcemap, reflection.sourcemap], () => null) : reflection.sourcemap,
    reflection: reflection.certificate, reflection_rewritten: reflection.changed };
}

// Fast inline obfuscation detector + lazy dynamic import of webcrack so non-obfuscated
// calls avoid ~350ms webcrack cold-start overhead!
function detectObfuscationFast(code) {
  if (!code || code.length < 200) return false;
  const hexIds = code.match(/_0x[0-9a-f]{4,}/gi) || [];
  if (hexIds.length >= 6) return true;
  if (/\\x[0-9a-f]{2}(?:\\x[0-9a-f]{2}){4,}/i.test(code)) return true;
  if (/\.split\(['"]\|['"]\)\s*;\s*(?:while|for)\s*\(/i.test(code)) return true;
  if (/parseInt\([^)]+\)\s*\/\s*0x[0-9a-f]+/i.test(code)) return true;
  return false;
}

let _lazyDeobf = null;
async function runLazyDeobfuscate(code) {
  if (!_lazyDeobf) {
    const mod = await import('./deobfuscator_unbundler.mjs');
    _lazyDeobf = mod.deobfuscateJs;
  }
  return _lazyDeobf(code);
}

const traverse = traverseMod.default || traverseMod;
const generate = generateMod.default || generateMod;

export const RESERVED_AND_BUILTINS = new Set([
  // JS keywords & reserved
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete',
  'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if',
  'import', 'in', 'instanceof', 'let', 'new', 'null', 'return', 'static', 'super', 'switch',
  'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
  'await', 'async', 'implements', 'interface', 'package', 'private', 'protected', 'public',
  'arguments', 'eval', 'undefined', 'NaN', 'Infinity', 'of', 'from', 'as', 'get', 'set',
  // Critical browser & JS globals (never shadow!)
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

const VALID_JS_ID_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const VALID_CSS_ID_RE = /^[A-Za-z_-][A-Za-z0-9_-]*$/;

export function isMangledJsName(name, kind = '') {
  if (!name || typeof name !== 'string') return false;
  if (RESERVED_AND_BUILTINS.has(name)) return false;
  if (/^_0x[0-9a-f]{3,}$/i.test(name)) return true;
  if (/^__[a-z0-9]{1,3}__$/i.test(name)) return false;
  if (name.startsWith('__WDM_')) return false;
  if (name.length <= 2) return true;
  if (/^[a-z]\d{1,2}$/i.test(name)) return true;
  if (/^_[a-z]\d?$/i.test(name)) return true;
  return false;
}

export function isMangledCssClass(cls) {
  if (!cls || cls.length > 24) return false;
  if (/^(?:c|cls|k|s|m|x)\d{1,3}$/.test(cls)) return true;
  if (/^_[a-z]{1,2}$/.test(cls)) return true;
  if (/^_[0-9a-f]{4,8}$/i.test(cls)) return true;
  if (/^(?:sc|css|svelte|v)-[0-9a-z]{4,10}$/i.test(cls)) return true;
  if (/^[a-z]{1,2}\d{1,2}$/.test(cls) && !/^(?:h[1-6]|p[0-9]|m[0-9]|w[0-9]|col|row|mb|mt|ml|mr|mx|my|pb|pt|pl|pr|px|py|bg|fg|sm|md|lg|xl|2xl)$/.test(cls)) return true;
  return false;
}

export function isMangledId(id) {
  return /^(?:el|e|i|id|_id|n|x)\d{1,3}$/.test(id) || /^_[0-9a-f]{4,8}$/i.test(id);
}

export function isMangledCssVar(v) {
  return /^--(?:v|var|c|t|x|p)\d{1,3}$/.test(v);
}

export function isMangledKeyframe(k) {
  return /^(?:a|kf|k|_k)\d{1,3}$/.test(k);
}

function parseJsSafe(code) {
  const opts = {
    sourceType: 'unambiguous',
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
    errorRecovery: false,
    plugins: ['jsx', 'typescript', 'classProperties', 'optionalChaining', 'nullishCoalescingOperator', 'topLevelAwait', 'decorators-legacy'],
  };
  return parser.parse(code, opts);
}

export function isMangledPropName(name) {
  if (!name || typeof name !== 'string') return false;
  if (RESERVED_AND_BUILTINS.has(name)) return false;
  // Closure Compiler Advanced / Terser --mangle-props / runtime CSS-module hashes
  if (/^_0x[0-9a-f]{3,}$/i.test(name)) return true;
  if (/^_[a-z][0-9a-z]?$/i.test(name)) return true; // _a, _b, _a1
  if (/^[a-z]_$/i.test(name)) return true;           // a_, b_ (Closure convention)
  if (/^\$[a-z][0-9a-z]?$/i.test(name)) return true; // $a, $b1 (Closure convention)
  if (/^_[0-9a-f]{4,8}$/i.test(name)) return true;   // CSS module hash key
  return false;
}

/**
 * Stage 1: Deterministic structural JS normalization (100% behaviorally equivalent).
 * Expands !0 -> true, !1 -> false, void 0 -> undefined, obj["prop"] -> obj.prop,
 * statement-level `a && b()` -> `if (a) { b(); }`, `a ? b() : c()` -> `if (a) { b(); } else { c(); }`,
 * multi-declarator `var a = 1, b = 2;` splitting, 1e3 -> 1000, and comma sequences.
 * When `sourceMap: true`, emits an exact Stage-1 Source Map v3 for `@jridgewell/remapping` chaining!
 */
export function normalizeJs(code, { sourceMap = false, sourceFileName = 'original.min.js' } = {}) {
  if (!code || !code.trim()) return { ok: true, code: code || '', sourcemap: null };
  try {
    const ast = parseJsSafe(code);
    if (protectedRenameBindings(ast).sourceSensitive) {
      return { ok: true, code, sourcemap: sourceMap
        ? new MagicString(code).generateMap({ source: sourceFileName, includeContent: true, hires: true }) : null };
    }
    traverse(ast, {
      UnaryExpression(path) {
        const { operator, argument } = path.node;
        if (operator === '!' && t.isNumericLiteral(argument)) {
          if (argument.value === 0) {
            path.replaceWith(t.booleanLiteral(true));
          } else if (argument.value === 1) {
            path.replaceWith(t.booleanLiteral(false));
          }
        } else if (operator === 'void' && t.isNumericLiteral(argument, { value: 0 })) {
          if (!path.scope.hasBinding('undefined')) {
            path.replaceWith(t.identifier('undefined'));
          }
        }
      },
      MemberExpression(path) {
        // Safe `obj["foo"] -> obj.foo` when key is a valid non-reserved JS identifier!
        if (path.node.computed && t.isStringLiteral(path.node.property)) {
          const prop = path.node.property.value;
          if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(prop) && !RESERVED_AND_BUILTINS.has(prop)) {
            path.node.computed = false;
            path.node.property = t.identifier(prop);
          }
        }
      },
      VariableDeclaration(path) {
        // Split comma-chained `var a = 1, b = 2;` at block/program level (never inside `for (...)`!)
        if (
          path.node.declarations.length >= 2 &&
          (t.isBlockStatement(path.parent) || t.isProgram(path.parent) || t.isSwitchCase(path.parent))
        ) {
          path.replaceWithMultiple(
            path.node.declarations.map((d) => t.variableDeclaration(path.node.kind, [d])),
          );
        }
      },
      ExpressionStatement(path) {
        const inBlock = t.isBlockStatement(path.parent) || t.isProgram(path.parent) || t.isSwitchCase(path.parent);
        if (!inBlock) return;
        const expr = path.node.expression;
        if (t.isSequenceExpression(expr) && expr.expressions.length >= 2) {
          path.replaceWithMultiple(expr.expressions.map((e) => t.expressionStatement(e)));
        } else if (t.isLogicalExpression(expr) && expr.operator === '&&' && !t.isAssignmentExpression(expr.left)) {
          path.replaceWith(t.ifStatement(expr.left, t.blockStatement([t.expressionStatement(expr.right)])));
        } else if (t.isConditionalExpression(expr)) {
          path.replaceWith(
            t.ifStatement(
              expr.test,
              t.blockStatement([t.expressionStatement(expr.consequent)]),
              t.blockStatement([t.expressionStatement(expr.alternate)]),
            ),
          );
        }
      },
      ReturnStatement(path) {
        if (t.isSequenceExpression(path.node.argument)) {
          const exprs = path.node.argument.expressions;
          if (exprs.length >= 2 && (t.isBlockStatement(path.parent) || t.isSwitchCase(path.parent))) {
            const initStmts = exprs.slice(0, -1).map((e) => t.expressionStatement(e));
            const lastRet = t.returnStatement(exprs[exprs.length - 1]);
            path.replaceWithMultiple([...initStmts, lastRet]);
          }
        }
      },
      StringLiteral(path) {
        if (path.node.extra && typeof path.node.extra.raw === 'string' && /\\x[0-9a-f]{2}|\\u[0-9a-f]{4}/i.test(path.node.extra.raw)) {
          delete path.node.extra;
        }
      },
      NumericLiteral(path) {
        // Normalize hex (0x1a -> 26) and integer scientific notation (1e3 -> 1000)
        if (
          path.node.extra &&
          typeof path.node.extra.raw === 'string' &&
          (/^0x[0-9a-f]+$/i.test(path.node.extra.raw) || (/^\d+e\+?\d+$/i.test(path.node.extra.raw) && Number.isSafeInteger(path.node.value)))
        ) {
          delete path.node.extra;
        }
      },
    });
    const genRes = generate(ast, {
      comments: true,
      compact: false,
      concise: false,
      retainLines: false,
      sourceMaps: Boolean(sourceMap),
      sourceFileName,
      jsescOption: { minimal: true },
    }, code);
    if (sourceMap && genRes.map) {
      // Keep Babel's exact line/column layout so Stage-1 Source Map v3 stays 100% coordinate-exact for chaining!
      return { ok: true, code: genRes.code, sourcemap: genRes.map };
    }
    const pretty = beautify.js(genRes.code, {
      indent_size: 2,
      e4x: true,
      space_in_empty_paren: false,
      preserve_newlines: true,
      max_preserve_newlines: 2,
      end_with_newline: false,
    });
    return { ok: true, code: pretty, sourcemap: null };
  } catch (err) {
    try {
      return {
        ok: false,
        error: String(err.message || err).slice(0, 140),
        code: beautify.js(code, { indent_size: 2, preserve_newlines: true, max_preserve_newlines: 2 }),
        sourcemap: null,
      };
    } catch {
      return { ok: false, error: String(err.message || err).slice(0, 140), code, sourcemap: null };
    }
  }
}

/**
 * Deterministic DFS scope numbering so extract & apply ALWAYS agree 100% on scope IDs.
 */
function indexScopes(ast) {
  const scopeToId = new Map();
  const idToScope = new Map();
  let nextId = 0;

  function register(scope) {
    if (!scope || scopeToId.has(scope)) return;
    const id = `s${nextId++}`;
    scopeToId.set(scope, id);
    idToScope.set(id, scope);
  }

  traverse(ast, {
    enter(path) {
      if (path.scope) register(path.scope);
    },
  });
  return { scopeToId, idToScope };
}

function scopeUsesEvalOrWith(scope) {
  let unsafe = false;
  scope.path.traverse({
    WithStatement(p) { unsafe = true; p.stop(); },
    CallExpression(p) {
      if (t.isIdentifier(p.node.callee, { name: 'eval' })) {
        unsafe = true;
        p.stop();
      }
    },
  });
  return unsafe;
}

function collectSnippet(code, binding) {
  const parts = [];
  try {
    const declNode = binding.path.node;
    if (declNode && typeof declNode.start === 'number' && typeof declNode.end === 'number') {
      const s = code.slice(declNode.start, Math.min(declNode.end, declNode.start + 95)).replace(/\s+/g, ' ').trim();
      if (s) parts.push(s);
    }
    for (const ref of (binding.referencePaths || []).slice(0, 2)) {
      const parent = ref.parentPath && ref.parentPath.node ? ref.parentPath.node : ref.node;
      if (parent && typeof parent.start === 'number' && typeof parent.end === 'number') {
        const rs = code.slice(parent.start, Math.min(parent.end, parent.start + 75)).replace(/\s+/g, ' ').trim();
        if (rs && !parts.includes(rs)) parts.push(rs);
      }
    }
  } catch {}
  return parts.join(' | ').slice(0, 170);
}

function extractStatementSnippet(code, nodePath, maxLen = 96) {
  let cur = nodePath;
  let best = nodePath?.node;
  while (cur && cur.node) {
    if (
      t.isStatement(cur.node) ||
      t.isVariableDeclarator(cur.node) ||
      t.isObjectProperty(cur.node) ||
      t.isClassProperty(cur.node) ||
      t.isJSXElement(cur.node)
    ) {
      best = cur.node;
      break;
    }
    cur = cur.parentPath;
  }
  if (!best || typeof best.start !== 'number' || typeof best.end !== 'number') return '';
  const start = best.start;
  const end = Math.min(best.end, start + maxLen);
  return code.slice(start, end).replace(/\s+/g, ' ').trim();
}

function scoreUseSnippet(snip) {
  if (!snip || snip.length < 4) return -1;
  let score = 0;
  if (/["'`][^"'`]{2,}["'`]/.test(snip)) score += 3; // string/template literal (API route, UI label, selector)
  if (/\b(?:fetch|querySelector|getElementById|addEventListener|setState|dispatch|navigate|return|throw)\b/.test(snip)) score += 3;
  if (/\.[a-zA-Z_$][a-zA-Z0-9_$]{2,}/.test(snip)) score += 2; // meaningful property/method name
  if (/[=<>]|=>/.test(snip)) score += 1;
  return score;
}

function collectStructuredFeatures(binding, normalizedCode = '') {
  const calls = new Set();
  const props = new Set();
  const useLines = new Set();
  const scoredUses = [];
  let assignedFrom = null;
  const declLine = binding.identifier?.loc ? binding.identifier.loc.start.line : 0;
  try {
    const decl = binding.path?.node;
    if (t.isVariableDeclarator(decl) && decl.init) {
      if (t.isCallExpression(decl.init)) {
        const c = decl.init.callee;
        if (t.isIdentifier(c)) assignedFrom = c.name;
        else if (t.isMemberExpression(c) && t.isIdentifier(c.property)) assignedFrom = c.property.name;
      } else if (t.isNewExpression(decl.init) && t.isIdentifier(decl.init.callee)) {
        assignedFrom = `new ${decl.init.callee.name}`;
      }
    }
    const allRefs = [...(binding.referencePaths || []), ...(binding.constantViolations || [])];
    for (const ref of allRefs.slice(0, 18)) {
      const rl = ref.node?.loc ? ref.node.loc.start.line : 0;
      if (rl > 0) useLines.add(rl);
      const p = ref.parent;
      if (t.isMemberExpression(p) && p.object === ref.node && !p.computed && t.isIdentifier(p.property)) {
        const pname = '.' + p.property.name;
        if (t.isCallExpression(ref.parentPath?.parent) && ref.parentPath.parent.callee === p) {
          calls.add(pname);
        } else {
          props.add(pname);
        }
      }
      if (normalizedCode && rl !== declLine) {
        const snip = extractStatementSnippet(normalizedCode, ref, 92);
        if (snip) scoredUses.push({ snip, score: scoreUseSnippet(snip) });
      }
    }
  } catch {}
  scoredUses.sort((a, b) => b.score - a.score);
  const topUses = [];
  for (const u of scoredUses) {
    if (!topUses.includes(u.snip)) topUses.push(u.snip);
    if (topUses.length >= 2) break;
  }
  return {
    ...(calls.size ? { calls: [...calls].slice(0, 5) } : {}),
    ...(props.size ? { props: [...props].slice(0, 5) } : {}),
    ...(assignedFrom ? { from: assignedFrom } : {}),
    ...(topUses.length ? { uses: topUses } : {}),
    ...(useLines.size ? { use_lines: [...useLines].sort((a, b) => a - b).slice(0, 8) } : {}),
  };
}

function findEnclosingOwner(nodePath, memberObj = null) {
  // Prefer enclosing class name (for `this._a` or class fields/methods), otherwise receiver identifier!
  let cur = nodePath;
  while (cur && cur.node) {
    if ((t.isClassDeclaration(cur.node) || t.isClassExpression(cur.node)) && cur.node.id?.name) {
      return `class:${cur.node.id.name}`;
    }
    if (t.isVariableDeclarator(cur.parent) && t.isIdentifier(cur.parent.id) && t.isObjectExpression(cur.node)) {
      return `obj:${cur.parent.id.name}`;
    }
    cur = cur.parentPath;
  }
  if (memberObj) {
    if (t.isThisExpression(memberObj)) return 'this';
    if (t.isIdentifier(memberObj)) return memberObj.name;
    if (t.isMemberExpression(memberObj) && t.isIdentifier(memberObj.property)) return memberObj.property.name;
  }
  return null;
}

/**
 * Extract CSS-in-JS, Closed Shadow DOM `<style>`, `clsx`/dynamic class tokens, and dynamic
 * template class prefixes (e.g. `` `c0_${variant}` `` -> prefix `c0_`) directly from JS AST!
 */
export function extractJsStyleInventory(ast, normalizedCode = '') {
  const mangledClasses = new Map();
  const mangledVars = new Map();
  const dynamicPrefixes = new Map();
  const styleSnippets = [];
  let hasShadowDom = false;
  let hasCssInJs = false;

  const scanCssChunk = (cssText, rawSnippet) => {
    if (!cssText || cssText.length < 4) return;
    transformCssSelectors(cssText, (seg) => {
      for (const cm of seg.matchAll(/(?<![0-9])\.([A-Za-z_-][A-Za-z0-9_-]*)/g)) {
        const cls = cm[1];
        if (isMangledCssClass(cls) && !mangledClasses.has(cls)) {
          mangledClasses.set(cls, rawSnippet.slice(0, 120));
        }
        // Detect prefix_variant classes like `.c0_active`, `.sc1_primary`
        const pm = cls.match(/^((?:c|cls|k|s|m|sc|css)\d?_)[A-Za-z0-9-]+$/);
        if (pm && !dynamicPrefixes.has(pm[1])) {
          dynamicPrefixes.set(pm[1], rawSnippet.slice(0, 110));
        }
      }
      return seg;
    });
    for (const vm of cssText.matchAll(/(--[A-Za-z0-9_-]+)/g)) {
      if (isMangledCssVar(vm[1]) && !mangledVars.has(vm[1])) {
        mangledVars.set(vm[1], rawSnippet.slice(0, 100));
      }
    }
  };

  traverse(ast, {
    CallExpression(p) {
      const c = p.node.callee;
      if (t.isMemberExpression(c) && t.isIdentifier(c.property)) {
        const nm = c.property.name;
        if (nm === 'attachShadow') hasShadowDom = true;
        if (nm === 'insertRule' || nm === 'replaceSync') {
          hasCssInJs = true;
          const arg0 = p.node.arguments[0];
          if (t.isStringLiteral(arg0)) {
            scanCssChunk(arg0.value, arg0.value);
            if (styleSnippets.length < 8) styleSnippets.push(arg0.value.replace(/\s+/g, ' ').slice(0, 160));
          }
        }
      }
      // `clsx(...)` / `classnames(...)` / `cx(...)`
      const calleeName = t.isIdentifier(c) ? c.name : '';
      if (/^(?:clsx|classnames|classNames|cx|cn)$/.test(calleeName)) {
        hasCssInJs = true;
        for (const arg of p.node.arguments) {
          if (t.isStringLiteral(arg)) {
            for (const tok of arg.value.split(/\s+/)) {
              if (isMangledCssClass(tok) && !mangledClasses.has(tok)) {
                mangledClasses.set(tok, `${calleeName}("${arg.value.slice(0, 60)}")`);
              }
            }
          }
        }
      }
    },
    TaggedTemplateExpression(p) {
      const tag = p.node.tag;
      const isCssTag =
        (t.isIdentifier(tag) && /^(?:css|createGlobalStyle|keyframes|styled|tw)$/.test(tag.name)) ||
        (t.isMemberExpression(tag) && t.isIdentifier(tag.object) && /^(?:styled|css)$/.test(tag.object.name)) ||
        (t.isCallExpression(tag) && t.isIdentifier(tag.callee, { name: 'styled' }));
      if (isCssTag) {
        hasCssInJs = true;
        const full = p.node.quasi.quasis.map((q) => q.value.raw).join(' ');
        scanCssChunk(full, full.replace(/\s+/g, ' ').trim());
        if (styleSnippets.length < 8) styleSnippets.push(full.replace(/\s+/g, ' ').trim().slice(0, 180));
      }
    },
    TemplateLiteral(p) {
      const full = p.node.quasis.map((q) => q.value.raw).join('${...}');
      // Embedded `<style>...</style>` inside JS / Shadow DOM template literals
      if (/<style\b/i.test(full)) {
        hasShadowDom = true;
        for (const sm of full.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
          scanCssChunk(sm[1], sm[1].replace(/\s+/g, ' ').trim());
          if (styleSnippets.length < 8) styleSnippets.push(sm[1].replace(/\s+/g, ' ').trim().slice(0, 180));
        }
      }
      // Dynamic class prefix concatenations: `` `c0_${status}` `` or `` `class="c0_${variant}"` ``
      for (let i = 0; i < p.node.quasis.length - 1; i++) {
        const raw = p.node.quasis[i].value.raw || '';
        const pm = raw.match(/(?:^|[\s"'=.`])((?:c|cls|k|s|m|sc|css)\d?[-_])$/);
        if (pm && !dynamicPrefixes.has(pm[1])) {
          dynamicPrefixes.set(pm[1], full.replace(/\s+/g, ' ').trim().slice(0, 110));
        }
      }
    },
    BinaryExpression(p) {
      // `"c0_" + variant`
      if (p.node.operator === '+' && t.isStringLiteral(p.node.left)) {
        const pm = p.node.left.value.match(/(?:^|\s)((?:c|cls|k|s|m|sc|css)\d?[-_])$/);
        if (pm && !dynamicPrefixes.has(pm[1])) {
          const snip = normalizedCode && typeof p.node.start === 'number'
            ? normalizedCode.slice(p.node.start, Math.min(p.node.end, p.node.start + 90)).replace(/\s+/g, ' ').trim()
            : p.node.left.value;
          dynamicPrefixes.set(pm[1], snip);
        }
      }
    },
  });

  return {
    mangled_classes: Object.fromEntries(mangledClasses),
    mangled_css_vars: Object.fromEntries(mangledVars),
    dynamic_prefixes: Object.fromEntries(dynamicPrefixes),
    style_snippets: styleSnippets,
    has_shadow_dom: hasShadowDom,
    has_css_in_js: hasCssInJs,
  };
}

/**
 * Stage 2: Extract lexically scoped mangled JS bindings + Closure/Terser polymorphic property groups
 * + embedded CSS-in-JS / Shadow DOM / dynamic class styles from normalized JS.
 */
export function extractJsBindings(normalizedCode, { inlineHandlerNames = new Set(), includeAll = false, minPropRefs = 2, closureMode = false } = {}) {
  try {
    const ast = parseJsSafe(normalizedCode);
    const { scopeToId, idToScope } = indexScopes(ast);
    const unsafeScopes = new Set();
    for (const [sid, sc] of idToScope.entries()) {
      if (scopeUsesEvalOrWith(sc)) unsafeScopes.add(sid);
    }

    const protectedBindings = protectedRenameBindings(ast);
    const bindings = [];
    const seenDeclStarts = new Set();
    for (const [sid, scope] of idToScope.entries()) {
      if (unsafeScopes.has(sid)) continue;
      const isRoot = sid === 's0';
      const parentScopeId = scope.parent ? (scopeToId.get(scope.parent) || null) : null;
      const scopeNames = Object.keys(scope.bindings);
      const takenInScope = scopeNames.filter((n) => !isMangledJsName(n)).slice(0, 8);
      for (const [name, binding] of Object.entries(scope.bindings)) {
        if (protectedBindings.has(binding)) continue;
        if (isRoot && inlineHandlerNames.has(name)) continue;
        if ((name === 'i' || name === 'j' || name === 'k') && binding.path.parentPath && t.isForStatement(binding.path.parentPath.parentPath?.node)) {
          continue;
        }
        if (!includeAll && !isMangledJsName(name, binding.kind)) continue;
        if (!binding.identifier || typeof binding.identifier.start !== 'number') continue;
        // Skip duplicate inner self-binding of `class f {}` / named function expressions pointing to the same declaration span!
        if (seenDeclStarts.has(binding.identifier.start)) continue;
        seenDeclStarts.add(binding.identifier.start);
        const line = binding.identifier.loc ? binding.identifier.loc.start.line : 0;
        const feats = collectStructuredFeatures(binding, normalizedCode);
        bindings.push({
          key: `${sid}:${name}`,
          scope_id: sid,
          parent_scope: parentScopeId,
          scope_size: scopeNames.length,
          ...(takenInScope.length ? { taken_in_scope: takenInScope } : {}),
          name,
          kind: binding.kind,
          line,
          refs: (binding.referencePaths || []).length,
          ...feats,
          snippet: collectSnippet(normalizedCode, binding),
        });
      }
    }

    // Reference-derived capture edges distinguish legal lexical shadowing from
    // an actual change in which declaration a reference resolves to. This graph
    // is for the solver, not a heuristic ancestor-depth approximation.
    const extractedByBinding = new Map();
    const recordsByKey = new Map(bindings.map(record => [record.key, record]));
    for (const [sid, scope] of idToScope.entries()) {
      for (const [name, binding] of Object.entries(scope.bindings)) {
        const key = `${sid}:${name}`;
        if (recordsByKey.has(key)) extractedByBinding.set(binding, recordsByKey.get(key));
      }
    }
    const conflicts = new Map(bindings.map(record => [record.key, new Set()]));
    const forbidden = new Map(bindings.map(record => [record.key, new Set(record.forbidden_names || [])]));
    const freeGlobals = collectFreeGlobalsByScope(ast);
    for (const [binding, record] of extractedByBinding) {
      for (const name of freeGlobals.get(binding.scope) || []) forbidden.get(record.key).add(name);
      for (const other of Object.values(binding.scope.bindings)) {
        if (other !== binding && !extractedByBinding.has(other)) forbidden.get(record.key).add(other.identifier.name);
      }
    }
    // Include unselected declarations: their names are fixed and must remain
    // forbidden when a selected declaration could capture their references.
    const allBindings = new Set([...idToScope.values()].flatMap(scope => Object.values(scope.bindings)));
    for (const outer of allBindings) {
      const outerRecord = extractedByBinding.get(outer);
      for (const reference of [...(outer.referencePaths || []), ...(outer.constantViolations || [])]) {
        let scope = reference.scope;
        while (scope && scope !== outer.scope) {
          for (const inner of Object.values(scope.bindings)) {
            if (inner === outer) continue;
            const innerRecord = extractedByBinding.get(inner);
            if (outerRecord && innerRecord) {
              conflicts.get(outerRecord.key).add(innerRecord.key);
              conflicts.get(innerRecord.key).add(outerRecord.key);
            } else if (outerRecord) forbidden.get(outerRecord.key).add(inner.identifier.name);
            else if (innerRecord) forbidden.get(innerRecord.key).add(outer.identifier.name);
          }
          scope = scope.parent;
        }
      }
    }
    for (const record of bindings) {
      record.capture_graph_version = 'lexical-references-v1';
      record.capture_conflicts = [...conflicts.get(record.key)].sort();
      record.forbidden_names = [...forbidden.get(record.key)].sort();
    }

    // Whole-file Closure ADVANCED & Terser `--mangle-props` shape/polymorphic property analyzer!
    const shapeRes = analyzeClosureShapes(ast, normalizedCode, { forceClosureMode: closureMode });
    const mangledProps = shapeRes.propGroups
      .filter((g) => g.sites.length >= minPropRefs || g.sites.some((s) => s.isDecl))
      .map((g) => {
        const uses = [];
        const lines = new Set();
        let firstSnip = '';
        for (const s of g.sites) {
          if (s.line > 0) lines.add(s.line);
          const snip = extractStatementSnippet(normalizedCode, s.path, 92)
            || (typeof s.start === 'number'
              ? normalizedCode.slice(Math.max(0, s.start - 20), Math.min(normalizedCode.length, s.end + 45)).replace(/\s+/g, ' ').trim()
              : '');
          if (!firstSnip && snip) firstSnip = snip;
          if (snip && !uses.some((u) => u.snip === snip) && uses.length < 8) {
            uses.push({ snip, score: scoreUseSnippet(snip) + (s.isDecl ? 2 : 0) });
          }
        }
        const sortedUses = [...uses].sort((a, b) => b.score - a.score).map((u) => u.snip).slice(0, 3);
        const ownerStr = g.owners.slice(0, 2).join(', ');
        const relOwners = g.relatedOwners || g.owners || [];
        const existProps = g.existingOnRelatedOwners ? [...g.existingOnRelatedOwners].slice(0, 80) : [];
        return {
          name: g.key,
          prop: g.propName,
          ...(g.polymorphic ? { polymorphic: true } : {}),
          ...(g.wire_tainted ? { wire_tainted: true } : {}),
          refs: g.sites.length,
          ...(ownerStr ? { owner: ownerStr } : {}),
          ...(g.owners.length ? { owners: g.owners.slice(0, 6) } : {}),
          ...(relOwners.length ? { related_owners: relOwners.slice(0, 10) } : {}),
          ...(existProps.length ? { existing_props: existProps } : {}),
          ...(g.siblings.length ? { siblings: g.siblings.slice(0, 6) } : {}),
          snippet: firstSnip,
          ...(sortedUses.length > 1 ? { uses: sortedUses } : {}),
          ...(lines.size ? { lines: [...lines].sort((a, b) => a - b).slice(0, 8) } : {}),
        };
      })
      .slice(0, 64);

    const ambiguousSites = shapeRes.ambiguousSites.slice(0, 24).map((a) => ({
      site_id: a.site_id,
      prop: a.prop,
      line: a.line,
      snippet: a.snippet,
      candidates: a.candidates,
    }));

    const jsStyles = extractJsStyleInventory(ast, normalizedCode);

    return {
      ok: true,
      bindings,
      mangled_props: mangledProps,
      ambiguous_sites: ambiguousSites,
      closure_mode: Boolean(shapeRes.closureInfo?.isClosure),
      js_styles: jsStyles,
      scope_count: idToScope.size,
    };
  } catch (err) {
    return {
      ok: false,
      error: String(err.message || err).slice(0, 140),
      bindings: [],
      mangled_props: [],
      ambiguous_sites: [],
      closure_mode: false,
      js_styles: { mangled_classes: {}, mangled_css_vars: {}, dynamic_prefixes: {}, style_snippets: [], has_shadow_dom: false, has_css_in_js: false },
      scope_count: 0,
    };
  }
}

function isBindingReferencedInScopeSubtree(outerBinding, targetScope) {
  if (!outerBinding) return false;
  for (const rp of [...(outerBinding.referencePaths || []), ...(outerBinding.constantViolations || [])]) {
    let cur = rp.scope;
    while (cur) {
      if (cur === targetScope) return true;
      cur = cur.parent;
    }
  }
  return false;
}

function collectFreeGlobalsByScope(ast) {
  // Exact per-scope subtree free/unbound identifier map!
  // Babel's `scope.globals` is ONLY populated on the root Program scope, NOT inner function/block scopes.
  // Propagating every unbound read/write/update up `scope.parent` gives exact free-global collision detection
  // for EVERY lexical scope without over-blocking sibling scopes that don't touch that global.
  const freeByScope = new Map();
  const addFree = (sc, name) => {
    let cur = sc;
    while (cur) {
      let s = freeByScope.get(cur);
      if (!s) {
        s = new Set();
        freeByScope.set(cur, s);
      }
      s.add(name);
      cur = cur.parent;
    }
  };
  traverse(ast, {
    ReferencedIdentifier(p) {
      const name = p.node.name;
      if (!p.scope.hasBinding(name)) {
        addFree(p.scope, name);
      }
    },
    AssignmentExpression(p) {
      const walkLhs = (lhs) => {
        if (!lhs) return;
        if (t.isIdentifier(lhs)) {
          if (!p.scope.hasBinding(lhs.name)) addFree(p.scope, lhs.name);
        } else if (t.isArrayPattern(lhs)) {
          lhs.elements.forEach(walkLhs);
        } else if (t.isObjectPattern(lhs)) {
          lhs.properties.forEach((pr) => walkLhs(t.isObjectProperty(pr) ? pr.value : pr.argument));
        } else if (t.isAssignmentPattern(lhs)) {
          walkLhs(lhs.left);
        }
      };
      walkLhs(p.node.left);
    },
    UpdateExpression(p) {
      if (t.isIdentifier(p.node.argument) && !p.scope.hasBinding(p.node.argument.name)) {
        addFree(p.scope, p.node.argument.name);
      }
    },
  });
  return freeByScope;
}

function collectForbiddenNamesForBinding(scope, binding, plannedInScope, plannedBindingByScope, freeGlobalsByScope = null) {
  const forb = new Set([...plannedInScope]);
  for (const n of Object.keys(scope.bindings || {})) {
    if (n !== binding.identifier?.name) forb.add(n);
  }
  const freeInSubtree = freeGlobalsByScope ? freeGlobalsByScope.get(scope) : null;
  if (freeInSubtree) {
    for (const g of freeInSubtree) forb.add(g);
  }
  if (plannedBindingByScope) {
    let anc = scope.parent;
    while (anc) {
      const ancMap = plannedBindingByScope.get(anc);
      if (ancMap) {
        for (const [nm, ancB] of ancMap.entries()) {
          if (isBindingReferencedInScopeSubtree(ancB, scope)) forb.add(nm);
        }
      }
      anc = anc.parent;
    }
  }
  for (const rp of [...(binding.referencePaths || []), ...(binding.constantViolations || [])]) {
    let cur = rp.scope;
    while (cur && cur !== scope) {
      for (const n of Object.keys(cur.bindings || {})) forb.add(n);
      if (plannedBindingByScope && plannedBindingByScope.has(cur)) {
        for (const nm of plannedBindingByScope.get(cur).keys()) forb.add(nm);
      }
      cur = cur.parent;
    }
  }
  return [...forb].filter((n) => !RESERVED_AND_BUILTINS.has(n)).slice(0, 30);
}

/**
 * Check if renaming `binding` in `scope` to `newName` is 100% lexically safe
 * (no collision with bindings in same scope, child scopes where referenced, referenced outer bindings,
 * or free/unbound globals referenced anywhere in `scope`'s subtree).
 */
function isScopeSafeRename(scope, binding, newName, plannedInScope, plannedBindingByScope = null, freeGlobalsByScope = null) {
  if (!VALID_JS_ID_RE.test(newName)) return { safe: false, reason: 'invalid_id' };
  if (RESERVED_AND_BUILTINS.has(newName)) return { safe: false, reason: 'reserved_or_builtin' };
  if (plannedInScope.has(newName)) return { safe: false, reason: 'duplicate_in_scope' };
  if (scope.hasOwnBinding(newName) && newName !== binding.identifier.name) {
    return { safe: false, reason: 'own_binding_collision' };
  }
  // Exact subtree free-global check (catches free globals inside inner function/block scopes & closures!)
  const freeInSubtree = freeGlobalsByScope ? freeGlobalsByScope.get(scope) : null;
  if (freeInSubtree && freeInSubtree.has(newName)) {
    return { safe: false, reason: 'global_shadow_collision' };
  }
  if (scope.globals && Object.prototype.hasOwnProperty.call(scope.globals, newName)) {
    return { safe: false, reason: 'global_shadow_collision' };
  }
  // Exact ancestor planned-name check: ONLY block if that ancestor binding is actually referenced inside `scope`!
  if (plannedBindingByScope) {
    let anc = scope.parent;
    while (anc) {
      const ancMap = plannedBindingByScope.get(anc);
      if (ancMap && ancMap.has(newName)) {
        const ancB = ancMap.get(newName);
        if (isBindingReferencedInScopeSubtree(ancB, scope)) {
          return { safe: false, reason: 'ancestor_planned_shadow_collision' };
        }
      }
      anc = anc.parent;
    }
  }
  // Check original outer bindings referenced inside this scope
  if (scope.hasBinding(newName) && !scope.hasOwnBinding(newName)) {
    const outerB = scope.getBinding(newName);
    if (isBindingReferencedInScopeSubtree(outerB, scope)) {
      return { safe: false, reason: 'outer_ref_shadow_collision' };
    }
  }
  // Check child scopes where `binding` is referenced (don't get captured by a child binding named `newName`)
  for (const rp of [...(binding.referencePaths || []), ...(binding.constantViolations || [])]) {
    let cur = rp.scope;
    while (cur && cur !== scope) {
      if (cur.hasOwnBinding(newName)) return { safe: false, reason: 'child_capture_collision' };
      if (plannedBindingByScope) {
        const chMap = plannedBindingByScope.get(cur);
        if (chMap && chMap.has(newName)) return { safe: false, reason: 'child_planned_capture_collision' };
      }
      cur = cur.parent;
    }
  }
  return { safe: true, reason: 'ok' };
}

function collectBindingIdNodes(binding) {
  const nodes = [];
  const seen = new Set();
  const addNode = (node, role, parentNode = null) => {
    if (!node || typeof node.start !== 'number' || typeof node.end !== 'number') return;
    if (seen.has(node.start)) return;
    seen.add(node.start);
    nodes.push({ node, role, parentNode });
  };

  // Declaration identifier(s) — find exact AST parent of `binding.identifier` (handles destructuring & defaults!)
  if (binding.identifier) {
    let declRole = 'decl';
    let declParent = binding.path.parent || null;
    if (t.isImportSpecifier(binding.path.node)) {
      if (binding.path.node.imported && binding.path.node.local && binding.path.node.imported.start === binding.path.node.local.start) {
        declRole = 'import_shorthand';
      }
    } else {
      // Locate exact NodePath of `binding.identifier` inside `binding.path` (fast: only walks the declarator/param!)
      const targetStart = binding.identifier.start;
      const checkNodePath = (np) => {
        if (!np || !np.node || np.node.start !== targetStart) return;
        const p = np.parent;
        const gp = np.parentPath && np.parentPath.parent;
        declParent = p;
        if (t.isObjectProperty(p) && p.shorthand && p.value === np.node) {
          declRole = 'shorthand_decl';
        } else if (
          t.isAssignmentPattern(p) &&
          p.left === np.node &&
          t.isObjectProperty(gp) &&
          gp.shorthand &&
          gp.value === p
        ) {
          declRole = 'shorthand_decl';
        }
      };
      if (binding.path.node === binding.identifier) {
        checkNodePath(binding.path);
      } else {
        try {
          binding.path.traverse({
            Identifier(np) {
              if (np.node === binding.identifier) {
                checkNodePath(np);
                np.stop();
              }
            },
          });
        } catch {}
      }
    }
    addNode(binding.identifier, declRole, declParent);
  }

  // Reference paths (including JSXIdentifier `<A />` and `</A>`!)
  for (const rp of binding.referencePaths || []) {
    if (!t.isIdentifier(rp.node) && !t.isJSXIdentifier(rp.node)) continue;
    let role = 'ref';
    if (t.isObjectProperty(rp.parent) && rp.parent.shorthand && rp.parent.value === rp.node) {
      role = 'shorthand_ref';
    } else if (t.isExportSpecifier(rp.parent) && rp.parent.local === rp.node && rp.parent.exported.start === rp.node.start) {
      role = 'export_shorthand';
    }
    addNode(rp.node, role, rp.parent);
  }

  // Constant violations (assignments, updates, destructuring assignments including `{ a = 1 } = obj`)
  for (const cv of binding.constantViolations || []) {
    if (t.isAssignmentExpression(cv.node)) {
      const collectLhs = (lhs, parent, grandParent = null) => {
        if (t.isIdentifier(lhs) && lhs.name === binding.identifier.name) {
          const isShort = (t.isObjectProperty(parent) && parent.shorthand) ||
            (t.isAssignmentPattern(parent) && parent.left === lhs && t.isObjectProperty(grandParent) && grandParent.shorthand && grandParent.value === parent);
          addNode(lhs, isShort ? 'shorthand_decl' : 'assign', parent);
        } else if (t.isArrayPattern(lhs)) {
          for (const el of lhs.elements) if (el) collectLhs(el, lhs, parent);
        } else if (t.isObjectPattern(lhs)) {
          for (const prop of lhs.properties) {
            if (t.isObjectProperty(prop)) collectLhs(prop.value, prop, lhs);
            else if (t.isRestElement(prop)) collectLhs(prop.argument, prop, lhs);
          }
        } else if (t.isAssignmentPattern(lhs)) {
          collectLhs(lhs.left, lhs, parent);
        }
      };
      collectLhs(cv.node.left, cv.node, null);
    } else if (t.isUpdateExpression(cv.node) && t.isIdentifier(cv.node.argument, { name: binding.identifier.name })) {
      addNode(cv.node.argument, 'update', cv.node);
    } else if (t.isVariableDeclarator(cv.node) && t.isIdentifier(cv.node.id, { name: binding.identifier.name })) {
      addNode(cv.node.id, 'decl', cv.node);
    }
  }
  return nodes;
}

/**
 * Stage 4: Scope-safe deterministic AST rename via `magic-string` + exact Source Map v3 emission.
 */
export function injectJsDocAnnotations(code, typesMap = {}) {
  /**
   * Optional lightweight JSDoc type annotation injector (Web-Deminify v9 — Pillar 4).
   * Inserts clean `/** @param {Type} name ... @returns {Type} *\/` blocks immediately before
   * matching FunctionDeclaration / exported variable function declarations, strictly verified
   * with `parseJsSafe` so runtime behavior and AST validity are 100% preserved!
   */
  if (!code || !typesMap || typeof typesMap !== 'object' || !Object.keys(typesMap).length) {
    return { ok: true, code, injected: 0 };
  }
  try {
    const ast = parseJsSafe(code);
    const ms = new MagicString(code);
    const touched = new Set();
    let injected = 0;

    const formatDoc = (spec, indent = '') => {
      if (!spec || typeof spec !== 'object') return null;
      const lines = [];
      const params = spec.params && typeof spec.params === 'object' ? spec.params : {};
      for (const [pname, ptype] of Object.entries(params)) {
        const cleanP = String(pname).replace(/[^A-Za-z0-9_$]/g, '');
        const cleanT = String(ptype || 'any').replace(/\*\/|\r|\n/g, '').trim().slice(0, 64);
        if (cleanP && cleanT) lines.push(`${indent} * @param {${cleanT}} ${cleanP}`);
      }
      if (spec.returns) {
        const cleanR = String(spec.returns).replace(/\*\/|\r|\n/g, '').trim().slice(0, 64);
        if (cleanR) lines.push(`${indent} * @returns {${cleanR}}`);
      }
      if (!lines.length) return null;
      return `${indent}/**\n${lines.join('\n')}\n${indent} */\n`;
    };

    const insertBeforeNode = (targetNode, fnName) => {
      if (!targetNode || typeof targetNode.start !== 'number' || touched.has(targetNode.start)) return;
      const spec = typesMap[fnName];
      if (!spec) return;
      // Preserve leading indentation of the line containing `targetNode.start`
      const lineStart = code.lastIndexOf('\n', targetNode.start - 1) + 1;
      const indentM = code.slice(lineStart, targetNode.start).match(/^[ \t]*/);
      const indent = indentM ? indentM[0] : '';
      const doc = formatDoc(spec, indent);
      if (!doc) return;
      touched.add(targetNode.start);
      ms.prependLeft(targetNode.start, doc.slice(indent.length));
      injected++;
    };

    traverse(ast, {
      FunctionDeclaration(p) {
        if (p.node.id && t.isIdentifier(p.node.id)) {
          const anchor = t.isExportNamedDeclaration(p.parent) || t.isExportDefaultDeclaration(p.parent) ? p.parent : p.node;
          insertBeforeNode(anchor, p.node.id.name);
        }
      },
      VariableDeclaration(p) {
        if (p.node.declarations.length === 1) {
          const d = p.node.declarations[0];
          if (t.isIdentifier(d.id) && (t.isArrowFunctionExpression(d.init) || t.isFunctionExpression(d.init))) {
            const anchor = t.isExportNamedDeclaration(p.parent) ? p.parent : p.node;
            insertBeforeNode(anchor, d.id.name);
          }
        }
      },
    });

    const out = ms.toString();
    parseJsSafe(out);
    return { ok: true, code: out, injected };
  } catch {
    return { ok: false, code, injected: 0 };
  }
}

export function applyJsManifest(normalizedCode, bindingsMap = {}, {
  virtualPath = 'src/module.js',
  inlineHandlerNames = new Set(),
  recordCollisions = true,
  propRenames = {},
  siteResolutions = {},
  cssRenames = {},
  cssPrefixes = {},
  closureMode = false,
  verifyRuntimeParity = false,
  parityHarness = '',
  parityFunctionProbes = [],
  normSourceMap = null,
  forbiddenRootNames = new Set(),
  crossChunkGlobalRenames = null,
  jsdocTypes = null,
} = {}) {
  if (verifyRuntimeParity && Object.keys(propRenames || {}).length === 0) {
    const result = applyJsManifest(normalizedCode, bindingsMap, {
      virtualPath, inlineHandlerNames, recordCollisions, propRenames, siteResolutions,
      cssRenames, cssPrefixes, closureMode, verifyRuntimeParity: false, normSourceMap,
      forbiddenRootNames, crossChunkGlobalRenames, jsdocTypes,
    });
    const parity = result.ok ? checkRuntimeParity(normalizedCode, result.code, { harness: parityHarness, functionProbes: parityFunctionProbes }) : null;
    result.stats.runtime_parity_verified = parity?.identical === true;
    result.stats.runtime_parity = parity;
    if (!parity?.identical) return { ...result, ok: false, code: normalizedCode, sourcemap: null, error: 'runtime_parity_not_verified' };
    return result;
  }
  if (verifyRuntimeParity && Object.keys(propRenames || {}).length > 0) {
    const bisected = bisectSafePropRenames(
      normalizedCode,
      propRenames,
      (subPropMap) => applyJsManifest(normalizedCode, bindingsMap, {
        virtualPath,
        inlineHandlerNames,
        recordCollisions,
        propRenames: subPropMap,
        siteResolutions,
        cssRenames,
        cssPrefixes,
        closureMode,
        verifyRuntimeParity: false,
        normSourceMap,
        forbiddenRootNames,
        crossChunkGlobalRenames,
        jsdocTypes,
      }),
      { harness: parityHarness, functionProbes: parityFunctionProbes },
    );
    if (bisected.appliedResult) {
      bisected.appliedResult.ok = bisected.ok && bisected.parity?.identical === true;
      bisected.appliedResult.stats.runtime_parity = bisected.parity;
      if (!bisected.appliedResult.ok) { bisected.appliedResult.code = normalizedCode; bisected.appliedResult.sourcemap = null; bisected.appliedResult.error = 'runtime_parity_not_verified'; }
      bisected.appliedResult.stats.runtime_parity_verified = Boolean(bisected.parity?.identical);
      bisected.appliedResult.stats.parity_reverted_props = bisected.revertedKeys || [];
      bisected.appliedResult.stats.parity_checks = bisected.checks || 0;
      return bisected.appliedResult;
    }
  }
  const stats = {
    requested: Object.keys(bindingsMap || {}).length,
    applied: 0,
    props_applied: 0,
    collisions: 0,
    invalid_names: 0,
    skipped: 0,
    syntax_verified: false,
    sourcemap_chained: false,
    applied_map: {},
    applied_prop_map: {},
    collision_details: [],
  };
  if (!normalizedCode || !normalizedCode.trim()) {
    stats.syntax_verified = true;
    return { ok: true, code: normalizedCode || '', sourcemap: null, stats };
  }

  let ast;
  try {
    ast = parseJsSafe(normalizedCode);
  } catch (err) {
    return { ok: false, error: `parse_error: ${err.message}`, code: normalizedCode, sourcemap: null, stats };
  }

  const { scopeToId, idToScope } = indexScopes(ast);
  const freeGlobalsByScope = collectFreeGlobalsByScope(ast);
  const protectedBindings = protectedRenameBindings(ast);
  if (protectedBindings.sourceSensitive) {
    stats.syntax_verified = true;
    stats.skipped = stats.requested;
    stats.noop_reason = 'observed_function_source';
    return { ok: true, code: normalizedCode,
      sourcemap: new MagicString(normalizedCode).generateMap({ source: 'original.min.js', includeContent: true, hires: true }), stats };
  }
  const unsafeScopes = new Set();
  for (const [sid, sc] of idToScope.entries()) {
    if (scopeUsesEvalOrWith(sc)) unsafeScopes.add(sid);
  }

  // Support both scoped keys ("s2:e") AND bare fallback keys ("e")
  const scopedLookup = new Map();
  const bareLookup = new Map();
  for (const [rawKey, rawVal] of Object.entries(bindingsMap || {})) {
    const val = String(rawVal || '').trim();
    if (!val) continue;
    if (rawKey.includes(':')) scopedLookup.set(rawKey, val);
    else bareLookup.set(rawKey, val);
  }

  const ms = new MagicString(normalizedCode);
  const plannedBindingByScope = new Map(); // Babel Scope -> Map<chosenName, Binding>
  const shorthandOverwrites = new Map(); // startOffset -> { origKey, valName }

  for (const [sid, scope] of idToScope.entries()) {
    if (unsafeScopes.has(sid)) continue;
    const isRoot = sid === 's0';
    const parentScopeId = scope.parent ? (scopeToId.get(scope.parent) || null) : null;
    const plannedInScope = new Set();
    const plannedMap = new Map();
    plannedBindingByScope.set(scope, plannedMap);

    for (const [origName, binding] of Object.entries(scope.bindings)) {
      if (isRoot && inlineHandlerNames.has(origName)) continue;
      const scopedKey = `${sid}:${origName}`;
      let proposed = scopedLookup.get(scopedKey) ?? (isRoot ? bareLookup.get(origName) : undefined);
      if (!proposed) continue;
      if (protectedBindings.has(binding) && proposed !== origName) {
        stats.skipped++;
        (stats.reflection_excluded_bindings ||= []).push(scopedKey);
        continue;
      }
      if (proposed === origName) {
        (stats.kept_map ||= {})[scopedKey] = origName;
        plannedInScope.add(origName);
        plannedMap.set(origName, binding);
        continue;
      }

      if (!VALID_JS_ID_RE.test(proposed) || RESERVED_AND_BUILTINS.has(proposed)) {
        stats.invalid_names++;
        if (recordCollisions && stats.collision_details.length < 40) {
          stats.collision_details.push({
            key: scopedKey,
            orig_name: origName,
            attempted_name: proposed,
            reason: 'invalid_or_reserved',
            parent_scope: parentScopeId,
            kind: binding.kind,
            snippet: collectSnippet(normalizedCode, binding),
            forbidden_names: collectForbiddenNamesForBinding(scope, binding, plannedInScope, plannedBindingByScope, freeGlobalsByScope),
          });
        }
        continue;
      }

      let check = isScopeSafeRename(scope, binding, proposed, plannedInScope, plannedBindingByScope, freeGlobalsByScope);
      if (check.safe && isRoot && forbiddenRootNames && forbiddenRootNames.has(proposed)) {
        check = { safe: false, reason: 'cross_chunk_root_collision' };
      }
      if (!check.safe) {
        stats.collisions++;
        if (recordCollisions && stats.collision_details.length < 40) {
          stats.collision_details.push({
            key: scopedKey,
            orig_name: origName,
            attempted_name: proposed,
            reason: check.reason,
            parent_scope: parentScopeId,
            kind: binding.kind,
            snippet: collectSnippet(normalizedCode, binding),
            forbidden_names: collectForbiddenNamesForBinding(scope, binding, plannedInScope, plannedBindingByScope, freeGlobalsByScope),
          });
        }
        // Deterministic safe disambiguation so runtime equivalence is NEVER broken
        let fixed = null;
        for (let suf = 2; suf <= 39; suf++) {
          const cand = `${proposed}${suf}`;
          const cRes = isScopeSafeRename(scope, binding, cand, plannedInScope, plannedBindingByScope, freeGlobalsByScope);
          if (cRes.safe && !(isRoot && forbiddenRootNames && forbiddenRootNames.has(cand))) {
            fixed = cand;
            break;
          }
        }
        if (!fixed) {
          stats.skipped++;
          continue;
        }
        proposed = fixed;
      }

      const nodes = collectBindingIdNodes(binding);
      if (!nodes.length) {
        stats.skipped++;
        continue;
      }

      // Apply exact span overwrites via magic-string!
      let okEdit = true;
      for (const { node, role } of nodes) {
        try {
          if (role === 'shorthand_ref' || role === 'shorthand_decl') {
            ms.overwrite(node.start, node.end, `${origName}: ${proposed}`);
            shorthandOverwrites.set(node.start, { origKey: origName, valName: proposed });
          } else if (role === 'export_shorthand') {
            ms.overwrite(node.start, node.end, `${proposed} as ${origName}`);
          } else if (role === 'import_shorthand') {
            ms.overwrite(node.start, node.end, `${origName} as ${proposed}`);
          } else {
            ms.overwrite(node.start, node.end, proposed);
          }
        } catch {
          okEdit = false;
        }
      }
      if (okEdit) {
        plannedInScope.add(proposed);
        plannedMap.set(proposed, binding);
        stats.applied++;
        stats.applied_map[scopedKey] = proposed;
      }
    }
  }

  // Optional cross-chunk free-global sync for flat Rollup/Vite/esbuild bundles:
  // If `chunk_0` renamed top-level `s0:e -> renderCart`, update unbound references to `e` in `chunk_1`!
  if (crossChunkGlobalRenames && typeof crossChunkGlobalRenames === 'object' && Object.keys(crossChunkGlobalRenames).length > 0) {
    const touchedGlobalSpans = new Set();
    const rewriteUnboundId = (idNode, scope, parentNode = null) => {
      if (!idNode || !t.isIdentifier(idNode) || typeof idNode.start !== 'number') return;
      if (touchedGlobalSpans.has(idNode.start)) return;
      const next = crossChunkGlobalRenames[idNode.name];
      if (!next || next === idNode.name || !VALID_JS_ID_RE.test(next) || RESERVED_AND_BUILTINS.has(next)) return;
      if (scope.hasBinding(idNode.name)) return;
      // Don't get captured by an inner binding already named `next` in this scope chain!
      if (scope.hasBinding(next)) return;
      if (plannedBindingByScope) {
        let cur = scope;
        while (cur) {
          const pm = plannedBindingByScope.get(cur);
          if (pm && pm.has(next)) return;
          cur = cur.parent;
        }
      }
      touchedGlobalSpans.add(idNode.start);
      try {
        if (parentNode && t.isObjectProperty(parentNode) && parentNode.shorthand && parentNode.value === idNode) {
          ms.overwrite(idNode.start, idNode.end, `${idNode.name}: ${next}`);
        } else {
          ms.overwrite(idNode.start, idNode.end, next);
        }
      } catch {}
    };
    traverse(ast, {
      ReferencedIdentifier(p) {
        rewriteUnboundId(p.node, p.scope, p.parent);
      },
      AssignmentExpression(p) {
        if (t.isIdentifier(p.node.left)) rewriteUnboundId(p.node.left, p.scope, p.node);
      },
      UpdateExpression(p) {
        if (t.isIdentifier(p.node.argument)) rewriteUnboundId(p.node.argument, p.scope, p.node);
      },
    });
  }

  // Non-blocking per-owner polymorphic property renaming (Closure ADVANCED + Terser `--mangle-props`):
  // - Supports BOTH flat keys (`_a`, `a`) AND polymorphic owner-qualified keys (`User.a`, `Order.a`)!
  // - Checks existing-key collisions strictly PER OWNER (never globally blocking across unrelated classes)!
  // - Desugars shorthand `{ a }` -> `{ email: a }` (and `{ email: userEmail }` if binding also renamed)!
  // - Consistently rewrites computed string keys (`o["a"]`, `{"a": 1}`, `"a" in o`)!
  // - Applies model-guided `siteResolutions` (`{"site_0:a@L84": "Order.a"}`) on ambiguous sites!
  const rawPropEntries = Object.entries(propRenames || {});
  if (rawPropEntries.length > 0) {
    const shapeRes = analyzeClosureShapes(ast, normalizedCode, { forceClosureMode: closureMode });
    // Build per-owner planned property sets to guarantee intra-owner bijectivity without over-blocking!
    const plannedByOwner = new Map();
    const getOwnerPlanned = (o) => {
      let s = plannedByOwner.get(o);
      if (!s) {
        s = new Set([...(shapeRes.existingPropsByOwner.get(o) || []), ...PROTO_AND_RUNTIME_PROPS]);
        plannedByOwner.set(o, s);
      }
      return s;
    };
    const globalUnownedPlanned = new Set([...PROTO_AND_RUNTIME_PROPS]);
    // Collect unowned existing props only for unowned fallback checks
    for (const s of shapeRes.sites) {
      if (!s.owners.length) globalUnownedPlanned.add(s.propName);
    }

    // Soundness guard: if a polymorphic property `propName` has ANY statically-ambiguous site NOT resolved
    // by `siteResolutions`, NEVER rename `*.propName` (leaving `c.u(0)` dangling while `x.prototype.u` is renamed
    // would break runtime parity!). Allow renaming ONLY when all ambiguous sites are resolved OR all groups
    // of `propName` unanimously map to the exact same new name (safe monomorphic collapse).
    const unresolvedAmbigProps = new Set();
    const ambigSitesByProp = new Map();
    for (const amb of shapeRes.ambiguousSites) {
      const chosen = (siteResolutions && typeof siteResolutions === 'object') ? siteResolutions[amb.site_id] : null;
      if (!chosen || !amb.candidates.includes(chosen)) {
        unresolvedAmbigProps.add(amb.prop);
        (ambigSitesByProp.get(amb.prop) || ambigSitesByProp.set(amb.prop, []).get(amb.prop)).push(amb.site);
      }
    }

    const dynamicPropertyHazard = hasUnresolvedDynamicPropertyAccess(ast) || protectedBindings.nameSensitive;
    if (dynamicPropertyHazard) stats.property_renames_excluded = protectedBindings.nameSensitive ? "name_reflection" : "unresolved_dynamic_receiver";
    const groupKeyToNewName = new Map();
    for (const g of shapeRes.propGroups) {
      // Never rename external wire-protocol JSON keys flowing from `JSON.parse()` / `JSON.stringify()` / `res.json()` / `localStorage`!
      if (g.wire_tainted || dynamicPropertyHazard) continue;
      // Exact polymorphic key (`User.a`) takes precedence over flat fallback (`a`)
      const rawCand = Object.prototype.hasOwnProperty.call(propRenames, g.key)
        ? propRenames[g.key]
        : (Object.prototype.hasOwnProperty.call(propRenames, g.propName) ? propRenames[g.propName] : undefined);
      if (rawCand === undefined) continue;
      const val = String(rawCand || '').trim();
      if (val === g.propName) (stats.kept_prop_map ||= {})[g.key] = val;
      if (!val || !VALID_JS_ID_RE.test(val) || RESERVED_AND_BUILTINS.has(val) || val === g.propName) {
        continue;
      }
      // If `g` is polymorphic with dangling unresolved sites, skip unless ALL groups of `g.propName` agree on `val`
      if (g.polymorphic && unresolvedAmbigProps.has(g.propName)) {
        const siblingGroups = shapeRes.propGroups.filter((sg) => sg.propName === g.propName);
        const allAgree = siblingGroups.every((sg) => {
          const sv = Object.prototype.hasOwnProperty.call(propRenames, sg.key)
            ? propRenames[sg.key]
            : propRenames[sg.propName];
          return String(sv || '').trim() === val;
        });
        if (!allAgree) {
          continue;
        }
      }
      // Check collision across ALL owners in THIS equivalence class AND its transitive inheritance chain!
      const checkOwners = (g.relatedOwners && g.relatedOwners.length) ? g.relatedOwners : g.owners;
      let collides = false;
      let collidedSet = globalUnownedPlanned;
      if (checkOwners.length > 0) {
        for (const o of checkOwners) {
          if (getOwnerPlanned(o).has(val)) {
            collides = true;
            collidedSet = getOwnerPlanned(o);
            break;
          }
        }
      } else {
        if (globalUnownedPlanned.has(val)) collides = true;
      }
      if (collides) {
        stats.collisions++;
        stats.collision_details.push({
          kind: 'prop',
          key: g.key,
          prop: g.propName,
          proposed: val,
          reason: 'prop_owner_collision',
          owners: checkOwners.slice(0, 6),
          forbidden_names: [...collidedSet].slice(0, 24),
        });
        continue;
      }
      if (checkOwners.length > 0) {
        for (const o of checkOwners) getOwnerPlanned(o).add(val);
      } else {
        globalUnownedPlanned.add(val);
      }
      groupKeyToNewName.set(g.key, val);
    }

    // Apply model-guided resolutions for statically-ambiguous polymorphic sites!
    const extraSitesByGroup = new Map();
    if (siteResolutions && typeof siteResolutions === 'object') {
      for (const amb of shapeRes.ambiguousSites) {
        const chosenGroup = siteResolutions[amb.site_id];
        if (chosenGroup && groupKeyToNewName.has(chosenGroup)) {
          (extraSitesByGroup.get(chosenGroup) || extraSitesByGroup.set(chosenGroup, []).get(chosenGroup)).push(amb.site);
        }
      }
    }

    const touchedPropSpans = new Set();
    const applyPropSite = (site, nextName, groupKey) => {
      if (!site || typeof site.start !== 'number' || touchedPropSpans.has(site.start)) return;
      touchedPropSpans.add(site.start);
      try {
        if (site.kind === 'computed_str' || site.kind === 'obj_str_prop' || site.kind === 'in_str') {
          ms.overwrite(site.start, site.end, JSON.stringify(nextName));
        } else if (site.kind === 'obj_prop' && site.shorthand) {
          // Lossless shorthand desugaring, coordinated with any binding rename at the same span!
          const prevBind = shorthandOverwrites.get(site.start);
          const rhsVal = prevBind ? prevBind.valName : site.propName;
          ms.overwrite(site.start, site.end, `${nextName}: ${rhsVal}`);
        } else {
          ms.overwrite(site.start, site.end, nextName);
        }
        stats.props_applied++;
        stats.applied_prop_map[groupKey] = nextName;
        // An unresolved site can be rewritten by unanimous owner-group agreement.
        // Keep its own authorization in the returned manifest so it round-trips.
        const siteGroupKey = shapeRes.siteToGroupKey.get(site) || site.propName;
        if (siteGroupKey !== groupKey) stats.applied_prop_map[siteGroupKey] = nextName;
      } catch {}
    };

    for (const g of shapeRes.propGroups) {
      const nextName = groupKeyToNewName.get(g.key);
      if (!nextName) continue;
      for (const s of g.sites) applyPropSite(s, nextName, g.key);
      for (const s of extraSitesByGroup.get(g.key) || []) applyPropSite(s, nextName, g.key);
      // If all polymorphic groups of `g.propName` unanimously agreed on `nextName`, also rewrite any remaining unresolved sites safely!
      if (g.polymorphic && unresolvedAmbigProps.has(g.propName)) {
        for (const s of ambigSitesByProp.get(g.propName) || []) applyPropSite(s, nextName, g.key);
      }
    }
  }

  let outCode = ms.toString();
  // Optional JS-embedded CSS-in-JS / Closed Shadow DOM / dynamic class prefix rewriting!
  if ((cssRenames && Object.keys(cssRenames).length > 0) || (cssPrefixes && Object.keys(cssPrefixes).length > 0)) {
    outCode = applyCssRenamesToJsStrings(outCode, cssRenames || {}, {}, {}, cssPrefixes || {});
  }
  // Verify renamed AST parses cleanly (100% safety net — rollback to normalizedCode if anything unexpected)
  try {
    parseJsSafe(outCode);
    stats.syntax_verified = true;
  } catch (err) {
    stats.syntax_verified = false;
    return {
      ok: false,
      error: `post_rename_syntax_error: ${err.message}`,
      code: normalizedCode,
      sourcemap: null,
      stats,
    };
  }

  if (jsdocTypes && typeof jsdocTypes === 'object' && Object.keys(jsdocTypes).length > 0) {
    const docRes = injectJsDocAnnotations(outCode, jsdocTypes);
    if (docRes.ok && docRes.injected > 0) {
      outCode = docRes.code;
      stats.jsdoc_injected = docRes.injected;
    }
  }

  const renameMap = ms.generateMap({
    source: normSourceMap ? 'normalized.js' : virtualPath,
    file: virtualPath,
    includeContent: true,
    hires: true,
  });

  // Chain Stage-1 (`original.min.js -> normalized.js`) with Stage-4 (`normalized.js -> renamed.js`)
  // via `@jridgewell/remapping` so live Chrome DevTools stack traces map directly from raw minified bytes!
  let finalMap = renameMap;
  if (normSourceMap) {
    try {
      const chained = remapping([renameMap, normSourceMap], () => null);
      if (chained && chained.mappings) {
        finalMap = chained;
        stats.sourcemap_chained = true;
      }
    } catch {}
  }

  return { ok: true, code: outCode, sourcemap: finalMap, stats };
}

// === HTML / CSS / Multi-Script Page Helpers ===

const STYLE_TAG_RE = /(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi;
const SCRIPT_TAG_RE = /(<script\b([^>]*)>)([\s\S]*?)(<\/script>)/gi;

function extractInlineHandlerNames(html) {
  const names = new Set();
  const re = /\bon[a-z]+\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const body = m[1] ?? m[2] ?? '';
    for (const idm of body.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) {
      names.add(idm[1]);
    }
  }
  return names;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Walk CSS text tracking comments, strings, and selector vs declaration-block segments.
 * Calls `onSelector(segmentText, startOffset)` ONLY for selector segments (outside `{ ... }` declaration bodies,
 * including rules nested inside `@media` / `@supports` / `@layer` blocks) and returns transformed CSS if
 * `transformSelector` returns a string.
 */
function transformCssSelectors(css, transformSelector) {
  let out = '';
  let i = 0;
  const n = css.length;
  // Stack of block kinds: 'at' (@media/@supports/@layer/@container/@document -> contains nested rules)
  // vs 'rule' (declaration block -> contains property: value;)
  const blockStack = [];
  let segStart = 0;

  const isInSelectorContext = () => blockStack.length === 0 || blockStack[blockStack.length - 1] === 'at';
  const flushSeg = (endIdx, isSelector) => {
    const seg = css.slice(segStart, endIdx);
    if (seg) {
      out += isSelector ? transformSelector(seg, segStart) : seg;
    }
    segStart = endIdx;
  };

  while (i < n) {
    const ch = css[i];
    // Comments
    if (ch === '/' && css[i + 1] === '*') {
      flushSeg(i, isInSelectorContext());
      const close = css.indexOf('*/', i + 2);
      const end = close < 0 ? n : close + 2;
      out += css.slice(i, end);
      i = end;
      segStart = i;
      continue;
    }
    // Strings
    if (ch === '"' || ch === "'") {
      flushSeg(i, isInSelectorContext());
      let j = i + 1;
      while (j < n) {
        if (css[j] === '\\') { j += 2; continue; }
        if (css[j] === ch) { j++; break; }
        j++;
      }
      out += css.slice(i, j);
      i = j;
      segStart = i;
      continue;
    }
    if (ch === '{') {
      const prelude = css.slice(segStart, i);
      const trimmed = prelude.trim();
      const isAtContainer = /^@(?:media|supports|layer|container|document|scope)\b/i.test(trimmed);
      const isKeyframes = /^@(?:-\w+-)?keyframes\b/i.test(trimmed);
      flushSeg(i, isInSelectorContext() && !isAtContainer && !isKeyframes);
      out += '{';
      blockStack.push(isAtContainer ? 'at' : 'rule');
      i++;
      segStart = i;
      continue;
    }
    if (ch === '}') {
      flushSeg(i, false);
      out += '}';
      if (blockStack.length) blockStack.pop();
      i++;
      segStart = i;
      continue;
    }
    i++;
  }
  flushSeg(n, isInSelectorContext());
  return out;
}

function extractCssInventoryFromPage(html) {
  const classes = new Map();
  const ids = new Map();
  const cssVars = new Map();
  const keyframes = new Map();
  const allExistingClasses = new Set();
  const allExistingIds = new Set();

  // Scan <style> blocks (selector-aware so `div.c0`, `button.c0:hover`, `.c0.c1` ALL match without touching `0.5em`!)
  for (const m of html.matchAll(STYLE_TAG_RE)) {
    const css = m[2] || '';
    transformCssSelectors(css, (seg, offset) => {
      for (const cm of seg.matchAll(/(?<![0-9])\.([A-Za-z_-][A-Za-z0-9_-]*)/g)) {
        const cls = cm[1];
        allExistingClasses.add(cls);
        if (isMangledCssClass(cls) && !classes.has(cls)) {
          const idx = offset + (cm.index || 0);
          classes.set(cls, css.slice(Math.max(0, idx - 15), Math.min(css.length, idx + 90)).replace(/\s+/g, ' ').trim());
        }
      }
      for (const im of seg.matchAll(/#([A-Za-z_-][A-Za-z0-9_-]*)(?![0-9A-Za-z_-])/g)) {
        const id = im[1];
        if (/^[0-9a-f]{3,8}$/i.test(id)) continue;
        allExistingIds.add(id);
        if (isMangledId(id) && !ids.has(id)) {
          const idx = offset + (im.index || 0);
          ids.set(id, css.slice(Math.max(0, idx - 15), Math.min(css.length, idx + 90)).replace(/\s+/g, ' ').trim());
        }
      }
      return seg;
    });
    for (const vm of css.matchAll(/(--[A-Za-z0-9_-]+)/g)) {
      const v = vm[1];
      if (isMangledCssVar(v) && !cssVars.has(v)) {
        const idx = vm.index || 0;
        cssVars.set(v, css.slice(Math.max(0, idx - 10), Math.min(css.length, idx + 70)).replace(/\s+/g, ' ').trim());
      }
    }
    for (const km of css.matchAll(/@(?:-\w+-)?keyframes\s+([A-Za-z_-][A-Za-z0-9_-]*)/gi)) {
      const k = km[1];
      if (isMangledKeyframe(k) && !keyframes.has(k)) {
        const idx = km.index || 0;
        keyframes.set(k, css.slice(idx, Math.min(css.length, idx + 85)).replace(/\s+/g, ' ').trim());
      }
    }
  }

  // Scan HTML class="..." / class=foo and id="..." / id=foo attributes (excluding style/script bodies)
  const stripped = html.replace(STYLE_TAG_RE, '').replace(SCRIPT_TAG_RE, '');
  for (const m of stripped.matchAll(/\bclass\s*=\s*(?:(["'])([^"']*)\1|([^\s"'=<>`]+))/gi)) {
    const rawVal = m[2] ?? m[3] ?? '';
    for (const tok of rawVal.split(/\s+/)) {
      if (!tok) continue;
      allExistingClasses.add(tok);
      if (isMangledCssClass(tok) && !classes.has(tok)) {
        const idx = m.index || 0;
        classes.set(tok, stripped.slice(Math.max(0, idx - 25), Math.min(stripped.length, idx + 75)).replace(/\s+/g, ' ').trim());
      }
    }
  }
  for (const m of stripped.matchAll(/\bid\s*=\s*(?:(["'])([^"']*)\1|([^\s"'=<>`]+))/gi)) {
    const tok = (m[2] ?? m[3] ?? '').trim();
    if (!tok) continue;
    allExistingIds.add(tok);
    if (isMangledId(tok) && !ids.has(tok)) {
      const idx = m.index || 0;
      ids.set(tok, stripped.slice(Math.max(0, idx - 25), Math.min(stripped.length, idx + 75)).replace(/\s+/g, ' ').trim());
    }
  }

  return {
    mangled_classes: Object.fromEntries(classes),
    mangled_ids: Object.fromEntries(ids),
    mangled_css_vars: Object.fromEntries(cssVars),
    mangled_keyframes: Object.fromEntries(keyframes),
    existing_classes: [...allExistingClasses],
    existing_ids: [...allExistingIds],
  };
}

function buildBijectiveCssMap(rawMap, allowedKeys, existingNames, prefix, isVar = false) {
  const allowedSet = new Set(allowedKeys);
  const used = new Set(existingNames);
  // Allow reusing a name if it's being renamed away? Safer: never collide with ANY existing name not in allowedKeys
  for (const k of allowedSet) used.delete(k);

  const clean = {};
  for (const [k, v] of Object.entries(rawMap || {})) {
    if (!allowedSet.has(k)) continue;
    let val = String(v || '').trim();
    if (!val) continue;
    if (isVar) {
      if (!val.startsWith('--')) val = '--' + val.replace(/^-+/, '');
      val = val.replace(/[^A-Za-z0-9_-]/g, '-');
    } else {
      val = val.replace(/^\.+|^#+/, '').replace(/[^A-Za-z0-9_-]/g, '-');
      if (!VALID_CSS_ID_RE.test(val)) continue;
    }
    if (val === k) continue;
    let cand = val;
    let suf = 2;
    while (used.has(cand)) {
      cand = `${val}-${suf++}`;
    }
    used.add(cand);
    clean[k] = cand;
  }
  return clean;
}

function applyCssRenamesToCss(css, clsMap, idMap, varMap, kfMap, prefixMap = {}) {
  let out = css;
  if (Object.keys(varMap).length) {
    const pat = new RegExp(`(${Object.keys(varMap).sort((a, b) => b.length - a.length).map(escapeRegExp).join('|')})(?![A-Za-z0-9_-])`, 'g');
    out = out.replace(pat, (_, k) => varMap[k] || k);
  }
  const hasCls = Object.keys(clsMap).length > 0;
  const hasId = Object.keys(idMap).length > 0;
  const hasPfx = Object.keys(prefixMap || {}).length > 0;
  if (hasCls || hasId || hasPfx) {
    const clsPat = hasCls
      ? new RegExp(`(?<![0-9])\\.(${Object.keys(clsMap).sort((a, b) => b.length - a.length).map(escapeRegExp).join('|')})(?![A-Za-z0-9_-])`, 'g')
      : null;
    const pfxPat = hasPfx
      ? new RegExp(`(?<![0-9])\\.(${Object.keys(prefixMap).sort((a, b) => b.length - a.length).map(escapeRegExp).join('|')})([A-Za-z0-9_-]+)`, 'g')
      : null;
    const idPat = hasId
      ? new RegExp(`#(${Object.keys(idMap).sort((a, b) => b.length - a.length).map(escapeRegExp).join('|')})(?![A-Za-z0-9_-])`, 'g')
      : null;
    out = transformCssSelectors(out, (seg) => {
      let s = seg;
      if (clsPat) s = s.replace(clsPat, (_, k) => '.' + (clsMap[k] || k));
      if (pfxPat) s = s.replace(pfxPat, (_, pfx, rest) => '.' + (prefixMap[pfx] || pfx) + rest);
      if (idPat) s = s.replace(idPat, (_, k) => '#' + (idMap[k] || k));
      return s;
    });
  }
  if (Object.keys(kfMap).length) {
    const pat = new RegExp(`(?<![A-Za-z0-9_-])(${Object.keys(kfMap).sort((a, b) => b.length - a.length).map(escapeRegExp).join('|')})(?![A-Za-z0-9_-])`, 'g');
    out = out.replace(pat, (_, k) => kfMap[k] || k);
  }
  return beautify.css(out, { indent_size: 2, selector_separator_newline: true, newline_between_rules: true });
}

function applyCssRenamesToJsStrings(jsCode, clsMap, idMap, varMap, prefixMap = {}) {
  // AST-safe string & template literal rewriting (handles static CSS classes, CSS-in-JS tagged templates,
  // Closed Shadow DOM `<style>...</style>` + HTML templates, `clsx(...)`, `insertRule`, and dynamic class prefixes!)
  const hasCls = Object.keys(clsMap || {}).length > 0;
  const hasId = Object.keys(idMap || {}).length > 0;
  const hasVar = Object.keys(varMap || {}).length > 0;
  const hasPfx = Object.keys(prefixMap || {}).length > 0;
  if (!hasCls && !hasId && !hasVar && !hasPfx) return jsCode;

  const clsDotRe = hasCls ? new RegExp(`(?<![0-9])\\.(${Object.keys(clsMap).sort((a, b) => b.length - a.length).map(escapeRegExp).join('|')})(?![A-Za-z0-9_-])`, 'g') : null;
  const pfxDotRe = hasPfx ? new RegExp(`(?<![0-9])\\.(${Object.keys(prefixMap).sort((a, b) => b.length - a.length).map(escapeRegExp).join('|')})([A-Za-z0-9_-]+)`, 'g') : null;
  const pfxTokRe = hasPfx ? new RegExp(`(^|[\\s"'=\`])(${Object.keys(prefixMap).sort((a, b) => b.length - a.length).map(escapeRegExp).join('|')})(?=[A-Za-z0-9_-]|$)`, 'g') : null;
  const idHashRe = hasId ? new RegExp(`#(${Object.keys(idMap).sort((a, b) => b.length - a.length).map(escapeRegExp).join('|')})(?![A-Za-z0-9_-])`, 'g') : null;
  const varRe = hasVar ? new RegExp(`(${Object.keys(varMap).sort((a, b) => b.length - a.length).map(escapeRegExp).join('|')})(?![A-Za-z0-9_-])`, 'g') : null;

  function rewriteStringContent(val, isIdCall, isClassContext, isCssTemplate = false) {
    let s = val;
    if (varRe && s.includes('--')) {
      s = s.replace(varRe, (_, k) => varMap[k] || k);
    }
    if (hasId) {
      if (isIdCall && Object.prototype.hasOwnProperty.call(idMap, s)) {
        return idMap[s];
      }
      if (idHashRe && s.includes('#')) {
        s = s.replace(idHashRe, (_, k) => '#' + (idMap[k] || k));
      }
    }
    // Rewrite embedded `<style>...</style>` inside JS / Closed Shadow DOM templates cleanly via transformCssSelectors!
    if (/<style\b/i.test(s) && (hasCls || hasId || hasPfx || hasVar)) {
      s = s.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (_, open, cssBody, close) => {
        const updatedCss = transformCssSelectors(cssBody, (seg) => {
          let sg = seg;
          if (clsDotRe) sg = sg.replace(clsDotRe, (__, k) => '.' + (clsMap[k] || k));
          if (pfxDotRe) sg = sg.replace(pfxDotRe, (__, pfx, rest) => '.' + (prefixMap[pfx] || pfx) + rest);
          if (idHashRe) sg = sg.replace(idHashRe, (__, k) => '#' + (idMap[k] || k));
          return sg;
        });
        return `${open}${updatedCss}${close}`;
      });
    } else if (isCssTemplate && (hasCls || hasId || hasPfx)) {
      s = transformCssSelectors(s, (seg) => {
        let sg = seg;
        if (clsDotRe) sg = sg.replace(clsDotRe, (__, k) => '.' + (clsMap[k] || k));
        if (pfxDotRe) sg = sg.replace(pfxDotRe, (__, pfx, rest) => '.' + (prefixMap[pfx] || pfx) + rest);
        if (idHashRe) sg = sg.replace(idHashRe, (__, k) => '#' + (idMap[k] || k));
        return sg;
      });
    }
    if (hasCls || hasPfx) {
      if (hasCls && Object.prototype.hasOwnProperty.call(clsMap, s)) {
        return clsMap[s];
      }
      if (hasPfx && Object.prototype.hasOwnProperty.call(prefixMap, s)) {
        return prefixMap[s];
      }
      if (clsDotRe && s.includes('.')) {
        s = s.replace(clsDotRe, (_, k) => '.' + (clsMap[k] || k));
      }
      if (pfxDotRe && s.includes('.')) {
        s = s.replace(pfxDotRe, (_, pfx, rest) => '.' + (prefixMap[pfx] || pfx) + rest);
      }
      // Space-separated class names in className / classList / clsx / class="..." inside template strings
      if (isClassContext && /\s/.test(s)) {
        s = s.split(/(\s+)/).map((tok) => {
          if (hasCls && Object.prototype.hasOwnProperty.call(clsMap, tok)) return clsMap[tok];
          if (hasPfx) {
            for (const [pfx, npfx] of Object.entries(prefixMap)) {
              if (tok.startsWith(pfx)) return npfx + tok.slice(pfx.length);
            }
          }
          return tok;
        }).join('');
      }
      if (hasPfx && isClassContext && pfxTokRe) {
        s = s.replace(pfxTokRe, (_, lead, pfx) => lead + (prefixMap[pfx] || pfx));
      }
      // Inline HTML inside JS template literals: class="c0 c1" or class="c0_${v}" or id="el0"
      if (s.includes('class=') || s.includes('id=')) {
        s = s.replace(/\bclass\s*=\s*(["'])([^"']*)\1/gi, (_, q, inner) => {
          const updated = inner.split(/\s+/).map((tok) => {
            if (hasCls && clsMap[tok]) return clsMap[tok];
            if (hasPfx) {
              for (const [pfx, npfx] of Object.entries(prefixMap)) {
                if (tok.startsWith(pfx)) return npfx + tok.slice(pfx.length);
              }
            }
            return tok;
          }).join(' ');
          return `class=${q}${updated}${q}`;
        });
        // Handles unclosed `class="sc-9a2f c0_` right before `${variant}"` inside template quasis!
        s = s.replace(/(\bclass\s*=\s*["'])([^"'`]+)$/gi, (_, lead, inner) => {
          const updated = inner.split(/(\s+)/).map((tok) => {
            if (!tok || /^\s+$/.test(tok)) return tok;
            if (hasCls && clsMap[tok]) return clsMap[tok];
            if (hasPfx) {
              for (const [pfx, npfx] of Object.entries(prefixMap)) {
                if (tok === pfx || tok.startsWith(pfx)) return npfx + tok.slice(pfx.length);
              }
            }
            return tok;
          }).join('');
          return lead + updated;
        });
        if (hasId) {
          s = s.replace(/\bid\s*=\s*(["'])([^"']*)\1/gi, (_, q, inner) =>
            `id=${q}${idMap[inner.trim()] || inner}${q}`
          );
        }
      }
    }
    return s;
  }

  try {
    const ast = parseJsSafe(jsCode);
    const ms = new MagicString(jsCode);
    traverse(ast, {
      StringLiteral(path) {
        const val = path.node.value;
        if (!val || typeof path.node.start !== 'number') return;
        const p = path.parent;
        const isIdCall = t.isCallExpression(p) && t.isMemberExpression(p.callee) &&
          t.isIdentifier(p.callee.property, { name: 'getElementById' });
        const isInsertRule = t.isCallExpression(p) && t.isMemberExpression(p.callee) &&
          t.isIdentifier(p.callee.property) && (p.callee.property.name === 'insertRule' || p.callee.property.name === 'replaceSync');
        const isClsx = t.isCallExpression(p) && t.isIdentifier(p.callee) && /^(?:clsx|classnames|classNames|cx|cn)$/.test(p.callee.name);
        const isClassConcat = t.isBinaryExpression(p) && p.operator === '+' && p.left === path.node;
        const isClassCtx = (
          isClsx || isClassConcat ||
          (t.isAssignmentExpression(p) && t.isMemberExpression(p.left) && t.isIdentifier(p.left.property, { name: 'className' })) ||
          (t.isObjectProperty(p) && ((t.isIdentifier(p.key) && (p.key.name === 'class' || p.key.name === 'className')) || (t.isStringLiteral(p.key) && (p.key.value === 'class' || p.key.value === 'className')))) ||
          (t.isCallExpression(p) && t.isMemberExpression(p.callee) && t.isIdentifier(p.callee.property) && ['add', 'remove', 'toggle', 'contains', 'replace', 'getElementsByClassName', 'setAttribute'].includes(p.callee.property.name))
        );
        const next = rewriteStringContent(val, isIdCall, isClassCtx, isInsertRule);
        if (next !== val) {
          ms.overwrite(path.node.start, path.node.end, JSON.stringify(next));
        }
      },
      TemplateElement(path) {
        const raw = path.node.value?.raw;
        if (!raw || typeof path.node.start !== 'number') return;
        const tplParent = path.parentPath?.parent;
        const isCssTag = t.isTaggedTemplateExpression(tplParent) && (
          (t.isIdentifier(tplParent.tag) && /^(?:css|createGlobalStyle|keyframes|styled|tw)$/.test(tplParent.tag.name)) ||
          (t.isMemberExpression(tplParent.tag) && t.isIdentifier(tplParent.tag.object) && /^(?:styled|css)$/.test(tplParent.tag.object.name))
        );
        const isClassCtx = raw.includes('class=') || (hasPfx && Object.keys(prefixMap).some((pfx) => raw.endsWith(pfx)));
        const next = rewriteStringContent(raw, false, isClassCtx, isCssTag);
        if (next !== raw) {
          ms.overwrite(path.node.start, path.node.end, next);
        }
      },
    });
    const out = ms.toString();
    parseJsSafe(out);
    return out;
  } catch {
    return jsCode;
  }
}

function applyCssRenamesToHtmlMarkup(htmlPart, clsMap, idMap, varMap) {
  let out = htmlPart;
  if (Object.keys(clsMap).length) {
    out = out.replace(/\bclass\s*=\s*(?:(["'])([^"']*)\1|([^\s"'=<>`]+))/gi, (_, q, quoted, bare) => {
      const inner = quoted ?? bare ?? '';
      const quote = q || '"';
      const replaced = inner.split(/\s+/).filter(Boolean).map((tok) => clsMap[tok] || tok).join(' ');
      return `class=${quote}${replaced}${quote}`;
    });
  }
  if (Object.keys(idMap).length) {
    out = out.replace(/\b(id|for|aria-controls|aria-labelledby|aria-describedby)\s*=\s*(?:(["'])([^"']+)\2|([^\s"'=<>`]+))/gi, (_, attr, q, quoted, bare) => {
      const inner = quoted ?? bare ?? '';
      const quote = q || '"';
      const replaced = inner.split(/\s+/).map((tok) => idMap[tok] || tok).join(' ');
      return `${attr}=${quote}${replaced}${quote}`;
    });
  }
  if (Object.keys(varMap).length) {
    const pat = new RegExp(`(${Object.keys(varMap).sort((a, b) => b.length - a.length).map(escapeRegExp).join('|')})(?![A-Za-z0-9_-])`, 'g');
    out = out.replace(/\bstyle\s*=\s*(["'])([^"']*)\1/gi, (_, q, inner) => `style=${q}${inner.replace(pat, (__, k) => varMap[k] || k)}${q}`);
  }
  return out;
}

function isClassicScriptAttrs(attrs = '') {
  const typeM = String(attrs || '').match(/\btype\s*=\s*["']?([^"'\s>]+)/i);
  return !typeM || typeM[1].toLowerCase() !== 'module';
}

/**
 * Identify top-level global bindings shared across multiple classic `<script>` blocks
 * (either referenced as a free global by another classic script, or declared in multiple classic scripts).
 * Protecting these root names guarantees renaming script 0 NEVER breaks references in script 1!
 */
function collectCrossScriptSharedGlobals(scripts = []) {
  const classic = scripts.filter((s) => s.isClassic);
  if (classic.length < 2) return new Set();
  const perScriptDecls = [];
  const perScriptFree = [];
  for (const sc of classic) {
    const decls = new Set();
    const free = new Set();
    try {
      const ast = parseJsSafe(sc.code);
      const { idToScope } = indexScopes(ast);
      const rootScope = idToScope.get('s0');
      if (rootScope) {
        for (const n of Object.keys(rootScope.bindings || {})) decls.add(n);
      }
      const freeByScope = collectFreeGlobalsByScope(ast);
      const rootFree = rootScope ? freeByScope.get(rootScope) : null;
      if (rootFree) {
        for (const g of rootFree) free.add(g);
      }
    } catch {}
    perScriptDecls.push(decls);
    perScriptFree.push(free);
  }
  const shared = new Set();
  for (let i = 0; i < classic.length; i++) {
    for (const d of perScriptDecls[i]) {
      for (let j = 0; j < classic.length; j++) {
        if (i === j) continue;
        if (perScriptFree[j].has(d) || perScriptDecls[j].has(d)) {
          shared.add(d);
          break;
        }
      }
    }
  }
  return shared;
}

/**
 * Full-page deterministic extraction: normalizes CSS/JS/HTML and extracts all mangled symbols.
 */
export function extractPage(minHtml) {
  const inlineHandlerNames = extractInlineHandlerNames(minHtml);
  const cssInv = extractCssInventoryFromPage(minHtml);

  const styleBlocks = [];
  const scriptBlocks = [];
  let work = minHtml;

  // Placeholder-replace <script> BEFORE <style> so `<style>...</style>` inside JS/Shadow DOM strings
  // is NEVER mangled by HTML-level style extraction!
  work = work.replace(SCRIPT_TAG_RE, (full, open, attrs, body, close) => {
    const isExternal = /\bsrc\s*=/i.test(attrs || '');
    const typeM = (attrs || '').match(/\btype\s*=\s*["']?([^"'\s>]+)/i);
    const isJs = !typeM || ['text/javascript', 'application/javascript', 'module'].includes(typeM[1].toLowerCase());
    if (isExternal || !isJs || !body.trim()) return full;
    const idx = scriptBlocks.length;
    const norm = normalizeJs(body);
    scriptBlocks.push({
      idx,
      open,
      attrs: attrs || '',
      isClassic: isClassicScriptAttrs(attrs || ''),
      raw: body,
      code: norm.code,
      normalized: norm.code,
      close,
      bindings: [],
      norm_ok: norm.ok,
    });
    return `<!--__WDM_SCRIPT_${idx}__-->`;
  });

  work = work.replace(STYLE_TAG_RE, (full, open, body, close) => {
    const idx = styleBlocks.length;
    const prettyCss = beautify.css(body, { indent_size: 2, selector_separator_newline: true, newline_between_rules: true });
    styleBlocks.push({ idx, open, raw: body, normalized: prettyCss, close });
    return `<!--__WDM_STYLE_${idx}__-->`;
  });

  const crossScriptGlobals = collectCrossScriptSharedGlobals(scriptBlocks);
  const protectedRootNames = new Set([...inlineHandlerNames, ...crossScriptGlobals]);
  const allMangledProps = [];
  const allAmbiguousSites = [];
  const allDynamicPrefixes = {};
  const allStyleSnippets = [];
  let anyClosureMode = false;
  let anyShadowDom = false;
  let anyCssInJs = false;
  for (const sc of scriptBlocks) {
    const ext = extractJsBindings(sc.normalized, { inlineHandlerNames: sc.isClassic ? protectedRootNames : inlineHandlerNames });
    sc.bindings = ext.bindings || [];
    if (ext.closure_mode) anyClosureMode = true;
    for (const mp of ext.mangled_props || []) allMangledProps.push(mp);
    for (const amb of ext.ambiguous_sites || []) allAmbiguousSites.push(amb);
    const jst = ext.js_styles || {};
    if (jst.has_shadow_dom) anyShadowDom = true;
    if (jst.has_css_in_js) anyCssInJs = true;
    for (const [k, v] of Object.entries(jst.mangled_classes || {})) {
      if (!cssInv.mangled_classes[k]) cssInv.mangled_classes[k] = v;
    }
    for (const [k, v] of Object.entries(jst.mangled_css_vars || {})) {
      if (!cssInv.mangled_css_vars[k]) cssInv.mangled_css_vars[k] = v;
    }
    for (const [k, v] of Object.entries(jst.dynamic_prefixes || {})) {
      if (!allDynamicPrefixes[k]) allDynamicPrefixes[k] = v;
    }
    for (const sn of jst.style_snippets || []) {
      if (allStyleSnippets.length < 10 && !allStyleSnippets.includes(sn)) allStyleSnippets.push(sn);
    }
  }

  // Format HTML shell cleanly (preserving <pre>/<code>/<textarea>)
  const prettyHtmlShell = beautify.html(work, {
    indent_size: 2,
    preserve_newlines: false,
    wrap_line_length: 0,
    unformatted: ['code', 'pre', 'textarea', 'span', 'a', 'strong', 'em', 'b', 'i'],
    content_unformatted: ['pre', 'code', 'textarea'],
  });

  let normalizedHtml = prettyHtmlShell;
  for (const sb of styleBlocks) {
    normalizedHtml = normalizedHtml.replace(`<!--__WDM_STYLE_${sb.idx}__-->`, () => `${sb.open}\n${sb.normalized}\n${sb.close}`);
  }
  for (const sc of scriptBlocks) {
    normalizedHtml = normalizedHtml.replace(`<!--__WDM_SCRIPT_${sc.idx}__-->`, () => `${sc.open}\n${sc.normalized}\n${sc.close}`);
  }

  // Flatten bindings with script prefix if multiple inline scripts exist
  const multiScript = scriptBlocks.length > 1;
  const allBindings = [];
  for (const sc of scriptBlocks) {
    for (const b of sc.bindings) {
      allBindings.push({
        ...b,
        script_idx: sc.idx,
        key: multiScript ? `js${sc.idx}:${b.key}` : b.key,
      });
    }
  }

  return {
    ok: true,
    normalized_html: normalizedHtml,
    css_inventory: {
      classes: cssInv.mangled_classes,
      ids: cssInv.mangled_ids,
      css_vars: cssInv.mangled_css_vars,
      keyframes: cssInv.mangled_keyframes,
      dynamic_prefixes: allDynamicPrefixes,
      style_snippets: allStyleSnippets,
      has_shadow_dom: anyShadowDom,
      has_css_in_js: anyCssInJs,
    },
    js_bindings: allBindings,
    mangled_props: allMangledProps.slice(0, 64),
    ambiguous_sites: allAmbiguousSites.slice(0, 24),
    closure_mode: anyClosureMode,
    script_count: scriptBlocks.length,
    style_count: styleBlocks.length,
    inline_handler_names: [...inlineHandlerNames],
    cross_script_globals: [...crossScriptGlobals],
  };
}

/**
 * Full-page scope-safe deterministic application of a JSON rename manifest + Source Map v3 emission!
 */
export function applyPageManifest(minHtml, manifest = {}) {
  const inlineHandlerNames = extractInlineHandlerNames(minHtml);
  const cssInv = extractCssInventoryFromPage(minHtml);

  // Also scan JS blocks for embedded CSS-in-JS / Closed Shadow DOM classes & dynamic prefixes
  // so `manifest.classes` and `manifest.css_prefixes` are accepted for JS-embedded styles too!
  const jsCssClasses = new Set();
  const jsCssVars = new Set();
  const jsDynamicPrefixes = new Set();
  for (const m of String(minHtml || '').matchAll(SCRIPT_TAG_RE)) {
    const [, , attrs, body] = m;
    if (/\bsrc\s*=/i.test(attrs || '') || !body?.trim()) continue;
    try {
      const ext = extractJsBindings(normalizeJs(body).code, { inlineHandlerNames });
      const jst = ext.js_styles || {};
      for (const k of Object.keys(jst.mangled_classes || {})) jsCssClasses.add(k);
      for (const k of Object.keys(jst.mangled_css_vars || {})) jsCssVars.add(k);
      for (const k of Object.keys(jst.dynamic_prefixes || {})) jsDynamicPrefixes.add(k);
    } catch {}
  }

  const allowedClasses = [...new Set([...Object.keys(cssInv.mangled_classes), ...jsCssClasses])];
  const allowedVars = [...new Set([...Object.keys(cssInv.mangled_css_vars), ...jsCssVars])];
  const clsMap = buildBijectiveCssMap(manifest.classes || {}, allowedClasses, cssInv.existing_classes, 'cls', false);
  const idMap = buildBijectiveCssMap(manifest.ids || {}, Object.keys(cssInv.mangled_ids), cssInv.existing_ids, 'el', false);
  const varMap = buildBijectiveCssMap(manifest.css_vars || {}, allowedVars, [], '--var', true);
  const kfMap = buildBijectiveCssMap(manifest.keyframes || {}, Object.keys(cssInv.mangled_keyframes), [], 'anim', false);
  const prefixMap = {};
  for (const [pk, pv] of Object.entries(manifest.css_prefixes || {})) {
    const cleanP = String(pk || '').trim();
    const cleanV = String(pv || '').trim().replace(/[^A-Za-z0-9_-]/g, '');
    if (cleanP && cleanV && cleanV !== cleanP && (jsDynamicPrefixes.has(cleanP) || cleanP.endsWith('_') || cleanP.endsWith('-'))) {
      prefixMap[cleanP] = cleanV.endsWith('_') || cleanV.endsWith('-') ? cleanV : `${cleanV}${cleanP.slice(-1)}`;
    }
  }

  const styleBlocks = [];
  const scriptBlocks = [];
  let work = minHtml;

  // Placeholder-replace <script> BEFORE <style> so Shadow DOM `<style>` inside JS strings stays intact!
  work = work.replace(SCRIPT_TAG_RE, (full, open, attrs, body, close) => {
    const isExternal = /\bsrc\s*=/i.test(attrs || '');
    const typeM = (attrs || '').match(/\btype\s*=\s*["']?([^"'\s>]+)/i);
    const isJs = !typeM || ['text/javascript', 'application/javascript', 'module'].includes(typeM[1].toLowerCase());
    if (isExternal || !isJs || !body.trim()) return full;
    const idx = scriptBlocks.length;
    const norm = normalizeJs(body, { sourceMap: true });
    scriptBlocks.push({ idx, open, attrs: attrs || '', isClassic: isClassicScriptAttrs(attrs || ''), body, norm, code: norm.code, close });
    return `<!--__WDM_SCRIPT_${idx}__-->`;
  });

  work = work.replace(STYLE_TAG_RE, (full, open, body, close) => {
    const idx = styleBlocks.length;
    const renamedCss = applyCssRenamesToCss(body, clsMap, idMap, varMap, kfMap, prefixMap);
    styleBlocks.push({ idx, open, code: renamedCss, close });
    return `<!--__WDM_STYLE_${idx}__-->`;
  });

  const crossScriptGlobals = collectCrossScriptSharedGlobals(scriptBlocks);
  const protectedRootNames = new Set([...inlineHandlerNames, ...crossScriptGlobals]);

  // Apply CSS/ID/var renames to HTML markup shell, then format HTML
  const renamedHtmlShell = applyCssRenamesToHtmlMarkup(work, clsMap, idMap, varMap);
  const prettyHtmlShell = beautify.html(renamedHtmlShell, {
    indent_size: 2,
    preserve_newlines: false,
    wrap_line_length: 0,
    unformatted: ['code', 'pre', 'textarea', 'span', 'a', 'strong', 'em', 'b', 'i'],
    content_unformatted: ['pre', 'code', 'textarea'],
  });

  // Apply deterministic normalization + CSS string renames + scope-safe AST binding renames per script
  const multiScript = scriptBlocks.length > 1;
  const rawBindings = manifest.bindings || {};
  const sourcemaps = [];
  const allCollisionDetails = [];
  let totalApplied = 0;
  let totalCollisions = 0;
  let totalInvalid = 0;

  let finalHtml = prettyHtmlShell;
  for (const sb of styleBlocks) {
    finalHtml = finalHtml.replace(`<!--__WDM_STYLE_${sb.idx}__-->`, () => `${sb.open}\n${sb.code}\n${sb.close}`);
  }

  for (const sc of scriptBlocks) {
    const norm = sc.norm;
    // Extract script-specific bindings
    const scBindings = {};
    for (const [k, v] of Object.entries(rawBindings)) {
      if (multiScript && k.startsWith(`js${sc.idx}:`)) {
        scBindings[k.slice(`js${sc.idx}:`.length)] = v;
      } else if (!multiScript || !/^js\d+:/.test(k)) {
        scBindings[k] = v;
      }
    }
    const vpath = manifest.virtualPath || `src/script_${sc.idx}.js`;
    const applied = applyJsManifest(norm.code, scBindings, {
      virtualPath: vpath,
      inlineHandlerNames: sc.isClassic ? protectedRootNames : inlineHandlerNames,
      propRenames: manifest.prop_renames || {},
      siteResolutions: manifest.site_resolutions || {},
      closureMode: Boolean(manifest.closure_mode),
      normSourceMap: norm.sourcemap || null,
    });
    const withCssStrings = applyCssRenamesToJsStrings(applied.code, clsMap, idMap, varMap, prefixMap);
    totalApplied += applied.stats.applied;
    totalCollisions += applied.stats.collisions;
    totalInvalid += applied.stats.invalid_names;
    for (const cd of applied.stats.collision_details || []) {
      allCollisionDetails.push({
        ...cd,
        key: multiScript ? `js${sc.idx}:${cd.key}` : cd.key,
      });
    }
    if (applied.sourcemap) sourcemaps.push({ script_idx: sc.idx, virtualPath: vpath, map: applied.sourcemap });
    finalHtml = finalHtml.replace(`<!--__WDM_SCRIPT_${sc.idx}__-->`, () => `${sc.open}\n${withCssStrings}\n${sc.close}`);
  }

  return {
    ok: true,
    deminified_html: finalHtml,
    sourcemaps,
    stats: {
      virtualPath: manifest.virtualPath || 'src/index.html',
      js_bindings_applied: totalApplied,
      js_collisions: totalCollisions,
      js_invalid_names: totalInvalid,
      collision_details: allCollisionDetails.slice(0, 40),
      css_classes_applied: Object.keys(clsMap).length,
      ids_applied: Object.keys(idMap).length,
      css_vars_applied: Object.keys(varMap).length,
      keyframes_applied: Object.keys(kfMap).length,
    },
  };
}

/**
 * Deterministic de-obfuscation pre-pass over all inline JS scripts in an HTML page.
 * Ensures `extractPageAsync` and `applyPageManifestAsync` operate on identical unfolded code!
 */
export async function preDeobfuscateHtml(minHtml) {
  const matches = [...String(minHtml || '').matchAll(SCRIPT_TAG_RE)];
  if (!matches.length) return { html: minHtml, deobfuscated_scripts: 0 };
  let out = '';
  let lastIdx = 0;
  let deobfCount = 0;
  for (const m of matches) {
    const [full, open, attrs, body, close] = m;
    out += minHtml.slice(lastIdx, m.index);
    lastIdx = m.index + full.length;
    const isExternal = /\bsrc\s*=/i.test(attrs || '');
    const typeM = (attrs || '').match(/\btype\s*=\s*["']?([^"'\s>]+)/i);
    const isJs = !typeM || ['text/javascript', 'application/javascript', 'module'].includes(typeM[1].toLowerCase());
    if (!isExternal && isJs && body && detectObfuscationFast(body)) {
      const res = await runLazyDeobfuscate(body);
      if (res.deobfuscated) {
        deobfCount++;
        out += `${open}\n${res.code}\n${close}`;
        continue;
      }
    }
    out += full;
  }
  out += minHtml.slice(lastIdx);
  return { html: out, deobfuscated_scripts: deobfCount };
}

// === CLI entry point ===
if (process.argv[1] && process.argv[1].endsWith('ast_rename_engine.mjs')) {
  const args = process.argv.slice(2);
  let mode = 'extract-page';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--mode') mode = args[++i];
  }
  const raw = fs.readFileSync(0, 'utf8');
  const req = raw.trim() ? JSON.parse(raw) : {};
  const useDeobf = req.deobfuscate !== false;
  (async () => {
    let res;
    if (mode === 'extract-page') {
      const prep = useDeobf ? await preDeobfuscateHtml(req.html || '') : { html: req.html || '', deobfuscated_scripts: 0 };
      res = extractPage(prep.html);
      res.deobfuscated_scripts = prep.deobfuscated_scripts;
    } else if (mode === 'apply-page') {
      const prep = useDeobf ? await preDeobfuscateHtml(req.html || '') : { html: req.html || '', deobfuscated_scripts: 0 };
      res = applyPageManifest(prep.html, req.manifest || {});
      res.stats.deobfuscated_scripts = prep.deobfuscated_scripts;
    } else if (mode === 'extract-js') {
      let srcCode = req.code || '';
      let deobf = false;
      if (useDeobf && !req.rewrite_reflection && detectObfuscationFast(srcCode)) {
        const d = await runLazyDeobfuscate(srcCode);
        srcCode = d.code;
        deobf = d.deobfuscated;
      }
      if (req.rewrite_reflection) {
        res = prepareReflectionAwareJs(srcCode, { includeAll: Boolean(req.include_all), closureMode: Boolean(req.closure_mode), minPropRefs: req.min_prop_refs ?? 2 });
        res.deobfuscated = deobf;
        process.stdout.write(JSON.stringify(res));
        return;
      }
      const norm = normalizeJs(srcCode);
      const ext = extractJsBindings(norm.code, { includeAll: Boolean(req.include_all), closureMode: Boolean(req.closure_mode), minPropRefs: req.min_prop_refs ?? 2 });
      res = {
        ok: norm.ok && ext.ok,
        normalized_code: norm.code,
        bindings: ext.bindings,
        mangled_props: ext.mangled_props,
        ambiguous_sites: ext.ambiguous_sites,
        closure_mode: ext.closure_mode,
        js_styles: ext.js_styles,
        scope_count: ext.scope_count,
        deobfuscated: deobf,
      };
    } else if (mode === 'apply-js') {
      let srcCode = req.code || '';
      let deobf = false;
      if (!req.already_normalized && useDeobf && detectObfuscationFast(srcCode)) {
        const d = await runLazyDeobfuscate(srcCode);
        srcCode = d.code;
        deobf = d.deobfuscated;
      }
      const norm = req.already_normalized ? { ok: true, code: srcCode } : normalizeJs(srcCode);
      const applied = applyJsManifest(norm.code, (req.manifest && req.manifest.bindings) || req.bindings || {}, {
        virtualPath: (req.manifest && req.manifest.virtualPath) || req.virtual_path || 'src/module.js',
        propRenames: (req.manifest && req.manifest.prop_renames) || req.prop_renames || {},
        siteResolutions: (req.manifest && req.manifest.site_resolutions) || req.site_resolutions || {},
        cssRenames: (req.manifest && req.manifest.classes) || req.classes || {},
        cssPrefixes: (req.manifest && req.manifest.css_prefixes) || req.css_prefixes || {},
        closureMode: Boolean(req.closure_mode || (req.manifest && req.manifest.closure_mode)),
        verifyRuntimeParity: Boolean(req.verify_parity),
        parityHarness: req.parity_harness || '',
      });
      applied.stats.deobfuscated = deobf;
      res = applied;
    } else {
      res = { ok: false, error: `Unknown mode: ${mode}` };
    }
    process.stdout.write(JSON.stringify(res));
  })().catch((err) => {
    process.stdout.write(JSON.stringify({ ok: false, error: String(err?.message || err) }));
    process.exit(1);
  });
}
