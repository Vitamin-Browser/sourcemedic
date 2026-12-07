/**
 * Deterministic de-obfuscation (javascript-obfuscator string arrays, rotated decoders, control-flow
 * flattening) through webcrack in the isolated worker, with a map back to the input.
 */
import * as parser from '@babel/parser';
import traverseModule from '@babel/traverse';
import * as t from '@babel/types';
import generateModule from '@babel/generator';
import { runIsolated } from './isolated_execution.mjs';
import { protectedRenameBindings } from './rename_hazards.mjs';

const traverse = traverseModule.default || traverseModule;
const generate = generateModule.default || generateModule;

const SIMPLE_PROP_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const FN_PROTO_KEYS = new Set([
  'name', 'length', 'prototype', 'arguments', 'caller', 'apply', 'call', 'bind',
  'toString', 'valueOf', 'constructor', 'hasOwnProperty', 'isPrototypeOf',
  'propertyIsEnumerable', 'toLocaleString', '__proto__',
]);

function decodeJsConfuserBase91(alphabet, input) {
  const str = String(input || '');
  const bytes = [];
  let acc = 0;
  let bits = 0;
  let val = -1;
  for (let i = 0; i < str.length; i++) {
    const idx = alphabet.indexOf(str[i]);
    if (idx === -1) continue;
    if (val < 0) {
      val = idx;
    } else {
      val += idx * 91;
      acc |= val << bits;
      bits += (val & 8191) > 88 ? 13 : 14;
      do {
        bytes.push(acc & 255);
        acc >>= 8;
        bits -= 8;
      } while (bits > 7);
      val = -1;
    }
  }
  if (val > -1) bytes.push((acc | (val << bits)) & 255);
  return Buffer.from(bytes).toString('utf8');
}

function numericLiteralValue(node) {
  if (!node) return null;
  if (node.type === 'NumericLiteral') return node.value;
  if (node.type === 'UnaryExpression' && node.operator === '-' && node.argument?.type === 'NumericLiteral') {
    return -node.argument.value;
  }
  return null;
}

function extractBase91DecoderInfo(fnPath) {
  const node = fnPath.node;
  if (!node || !Array.isArray(node.params) || node.params.length !== 1 || node.params[0]?.type !== 'Identifier') {
    return null;
  }
  if (node.body?.type !== 'BlockStatement') return null;
  let alphabet = null;
  let hasBase91Magic = false;
  let utf8HelperName = null;
  fnPath.traverse({
    Function(inner) { inner.skip(); },
    VariableDeclarator(p) {
      if (!alphabet && p.node.init?.type === 'StringLiteral' && p.node.init.value.length === 91) {
        alphabet = p.node.init.value;
      }
    },
    ConditionalExpression(p) {
      const { test, consequent, alternate } = p.node;
      if (
        consequent?.type === 'NumericLiteral' && consequent.value === 13 &&
        alternate?.type === 'NumericLiteral' && alternate.value === 14 &&
        test?.type === 'BinaryExpression' && test.operator === '>' &&
        test.right?.type === 'NumericLiteral' && test.right.value === 88 &&
        test.left?.type === 'BinaryExpression' && test.left.operator === '&' &&
        test.left.right?.type === 'NumericLiteral' && test.left.right.value === 8191
      ) {
        hasBase91Magic = true;
      }
    },
    ReturnStatement(p) {
      const arg = p.node.argument;
      if (arg?.type === 'CallExpression' && arg.callee?.type === 'Identifier' && arg.arguments.length === 1) {
        utf8HelperName = arg.callee.name;
      }
    },
  });
  if (!alphabet || !hasBase91Magic) return null;
  return { alphabet, utf8HelperName };
}

function matchBase91SliceWrapper(fnPath, decoderBindings, stringPoolBindings) {
  const node = fnPath.node;
  if (!node || !Array.isArray(node.params) || node.params.length !== 2) return null;
  if (node.params[0]?.type !== 'Identifier' || node.params[1]?.type !== 'Identifier') return null;
  if (node.body?.type !== 'BlockStatement' || node.body.body.length !== 1) return null;
  const ret = node.body.body[0];
  if (ret?.type !== 'ReturnStatement') return null;
  const call = ret.argument;
  if (call?.type !== 'CallExpression' || call.callee?.type !== 'Identifier' || call.arguments.length !== 1) return null;
  const decBinding = fnPath.scope.getBinding(call.callee.name);
  const decInfo = decBinding ? decoderBindings.get(decBinding) : null;
  if (!decInfo) return null;
  const sliceCall = call.arguments[0];
  if (sliceCall?.type !== 'CallExpression' || sliceCall.arguments.length !== 2) return null;
  const mem = sliceCall.callee;
  if (mem?.type !== 'MemberExpression' || mem.object?.type !== 'Identifier') return null;
  const propOk = (!mem.computed && mem.property?.type === 'Identifier' && mem.property.name === 'slice') ||
    (mem.computed && mem.property?.type === 'StringLiteral' && mem.property.value === 'slice');
  if (!propOk) return null;
  const poolBinding = fnPath.scope.getBinding(mem.object.name);
  const poolStr = poolBinding ? stringPoolBindings.get(poolBinding) : null;
  if (typeof poolStr !== 'string') return null;
  const p0 = node.params[0].name;
  const p1 = node.params[1].name;
  const [a0, a1] = sliceCall.arguments;
  if (a0?.type !== 'Identifier' || a0.name !== p0) return null;
  if (a1?.type !== 'BinaryExpression' || a1.operator !== '+') return null;
  const addOk = (a1.left?.type === 'Identifier' && a1.right?.type === 'Identifier') &&
    ((a1.left.name === p0 && a1.right.name === p1) || (a1.left.name === p1 && a1.right.name === p0));
  if (!addOk) return null;
  return { alphabet: decInfo.alphabet, poolStr, decoderBinding: decBinding, poolBinding };
}

function isJsConfuserRuntimeDecl(binding) {
  const p = binding?.path;
  if (!p) return false;
  const code = generate(p.node, { compact: true, comments: false }).code;
  if (/globalThis.*return\s+this|new\s+Function\(["']return this["']\)/.test(code)) return true;
  if (/TextDecoder/.test(code) && /Uint8Array|Buffer|fromCodePoint/.test(code)) return true;
  if (/fromCodePoint/.test(code) && /fromCharCode/.test(code) && /223/.test(code) && /239/.test(code)) return true;
  if (/^(?:__globalObject|__TextDecoder|__Uint8Array|__Buffer|__String|__Array|utf8ArrayToStr)$/.test(binding.identifier.name)) {
    return true;
  }
  return false;
}

function isEffectivelyConstant(binding, declPath) {
  if (!binding) return false;
  if (binding.constant) return true;
  return (binding.constantViolations || []).every((v) => v === declPath);
}

export function detectJsConfuser(code) {
  return Boolean(code && /&\s*8191\s*\)\s*>\s*88\s*\?\s*13\s*:\s*14/.test(code));
}

/**
 * Pure, zero-execution AST lifter for `js-confuser` base-91 string concealing + opaque predicates
 * + runtime scaffolding cleanup, with exact Babel source map output back to the shipped input.
 */
export function deobfuscateJsConfuser(code, { withMap = false, sourceFileName = 'input.js' } = {}) {
  const src = String(code || '');
  if (!detectJsConfuser(src)) {
    return { ok: true, code: src, deobfuscated: false, orig_len: src.length, out_len: src.length };
  }
  let ast;
  try {
    ast = parseSafe(src);
  } catch (err) {
    return { ok: true, code: src, deobfuscated: false, error: String(err?.message || err).slice(0, 120), orig_len: src.length, out_len: src.length };
  }

  const stringPoolBindings = new Map(); // Binding -> string
  const decoderBindings = new Map(); // Binding -> { alphabet, utf8HelperName }
  const sliceWrappers = new Map(); // Binding -> { alphabet, poolStr, decoderBinding, poolBinding }
  const scaffoldingBindings = new Set();
  const emptyOpaqueFns = new Set();
  let programPath = null;

  traverse(ast, {
    Program(path) {
      programPath = path;
      for (const [, b] of Object.entries(path.scope.bindings || {})) {
        if (b.constant && b.path.isFunctionDeclaration() && b.path.node.body?.body?.length === 0) {
          emptyOpaqueFns.add(b);
        }
        if (isJsConfuserRuntimeDecl(b)) {
          scaffoldingBindings.add(b);
        }
      }
    },
    VariableDeclarator(path) {
      const { id, init } = path.node;
      if (id?.type !== 'Identifier') return;
      const b = path.scope.getBinding(id.name);
      if (!b || !b.constant) return;
      if (init?.type === 'StringLiteral' && init.value.length >= 20) {
        stringPoolBindings.set(b, init.value);
      } else if (init?.type === 'FunctionExpression') {
        const info = extractBase91DecoderInfo(path.get('init'));
        if (info) {
          decoderBindings.set(b, info);
          scaffoldingBindings.add(b);
          if (info.utf8HelperName) {
            const ub = path.scope.getBinding(info.utf8HelperName);
            if (ub) scaffoldingBindings.add(ub);
          }
        }
      }
    },
    FunctionDeclaration(path) {
      if (!path.node.id) return;
      const b = path.scope.parent?.getBinding(path.node.id.name) ?? path.scope.getBinding(path.node.id.name);
      if (!isEffectivelyConstant(b, path)) return;
      const info = extractBase91DecoderInfo(path);
      if (info) {
        decoderBindings.set(b, info);
        scaffoldingBindings.add(b);
        if (info.utf8HelperName) {
          const ub = path.scope.getBinding(info.utf8HelperName);
          if (ub) scaffoldingBindings.add(ub);
        }
      }
    },
  });

  if (decoderBindings.size === 0) {
    return { ok: true, code: src, deobfuscated: false, orig_len: src.length, out_len: src.length };
  }

  // Second pass: discover 2-arg slice wrappers referencing any base-91 decoder + string pool.
  traverse(ast, {
    FunctionDeclaration(path) {
      if (!path.node.id) return;
      const b = path.scope.parent?.getBinding(path.node.id.name) ?? path.scope.getBinding(path.node.id.name);
      if (!isEffectivelyConstant(b, path)) return;
      const wrap = matchBase91SliceWrapper(path, decoderBindings, stringPoolBindings);
      if (wrap) {
        sliceWrappers.set(b, wrap);
        scaffoldingBindings.add(b);
        scaffoldingBindings.add(wrap.poolBinding);
      }
    },
    VariableDeclarator(path) {
      const { id, init } = path.node;
      if (id?.type !== 'Identifier' || init?.type !== 'FunctionExpression') return;
      const b = path.scope.getBinding(id.name);
      if (!b || !b.constant) return;
      const wrap = matchBase91SliceWrapper(path.get('init'), decoderBindings, stringPoolBindings);
      if (wrap) {
        sliceWrappers.set(b, wrap);
        scaffoldingBindings.add(b);
        scaffoldingBindings.add(wrap.poolBinding);
      }
    },
  });

  // Third pass: inline decoded base-91 string calls.
  let decodedCalls = 0;
  traverse(ast, {
    CallExpression(path) {
      const callee = path.node.callee;
      if (callee?.type !== 'Identifier') return;
      const b = path.scope.getBinding(callee.name);
      if (!b) return;
      const wrap = sliceWrappers.get(b);
      if (wrap && path.node.arguments.length === 2) {
        const start = numericLiteralValue(path.node.arguments[0]);
        const len = numericLiteralValue(path.node.arguments[1]);
        if (start != null && len != null && start >= 0 && len >= 0 && start + len <= wrap.poolStr.length) {
          const decoded = decodeJsConfuserBase91(wrap.alphabet, wrap.poolStr.slice(start, start + len));
          const lit = t.stringLiteral(decoded);
          lit.loc = path.node.loc;
          path.replaceWith(lit);
          decodedCalls++;
          return;
        }
      }
      const dec = decoderBindings.get(b);
      if (dec && path.node.arguments.length === 1 && path.node.arguments[0]?.type === 'StringLiteral') {
        const decoded = decodeJsConfuserBase91(dec.alphabet, path.node.arguments[0].value);
        const lit = t.stringLiteral(decoded);
        lit.loc = path.node.loc;
        path.replaceWith(lit);
        decodedCalls++;
      }
    },
  });

  if (decodedCalls === 0) {
    return { ok: true, code: src, deobfuscated: false, orig_len: src.length, out_len: src.length };
  }

  // Fourth pass: normalize computed identifier properties & fold empty-fn opaque predicates.
  const mutatedEmptyFns = new Set();
  traverse(ast, {
    AssignmentExpression(path) {
      const l = path.node.left;
      if (l?.type === 'MemberExpression' && l.object?.type === 'Identifier') {
        const b = path.scope.getBinding(l.object.name);
        if (b && emptyOpaqueFns.has(b)) mutatedEmptyFns.add(b);
      }
    },
  });
  for (const b of mutatedEmptyFns) emptyOpaqueFns.delete(b);

  traverse(ast, {
    MemberExpression(path) {
      if (path.node.computed && path.node.property?.type === 'StringLiteral' && SIMPLE_PROP_RE.test(path.node.property.value)) {
        const id = t.identifier(path.node.property.value);
        id.loc = path.node.property.loc;
        path.node.property = id;
        path.node.computed = false;
      }
    },
    ObjectProperty(path) {
      if (path.node.computed && path.node.key?.type === 'StringLiteral' && SIMPLE_PROP_RE.test(path.node.key.value) && path.node.key.value !== '__proto__') {
        const id = t.identifier(path.node.key.value);
        id.loc = path.node.key.loc;
        path.node.key = id;
        path.node.computed = false;
      }
    },
    UnaryExpression(path) {
      if (path.node.operator !== '!') return;
      const arg = path.node.argument;
      if (arg?.type === 'BinaryExpression' && arg.operator === 'in' &&
          arg.left?.type === 'StringLiteral' && arg.right?.type === 'Identifier' &&
          !FN_PROTO_KEYS.has(arg.left.value)) {
        const b = path.scope.getBinding(arg.right.name);
        if (b && emptyOpaqueFns.has(b)) {
          scaffoldingBindings.add(b);
          path.replaceWith(t.booleanLiteral(true));
        }
      }
    },
  });

  // Fold constant `true && expr` and `if (true) { ... } else { ... }` created by opaque predicate removal.
  traverse(ast, {
    LogicalExpression(path) {
      if (path.node.operator === '&&' && path.node.left?.type === 'BooleanLiteral' && path.node.left.value === true) {
        path.replaceWith(path.node.right);
      }
    },
    IfStatement(path) {
      if (path.node.test?.type === 'BooleanLiteral' && path.node.test.value === true) {
        if (path.node.consequent?.type === 'BlockStatement' && path.parentPath?.isBlockStatement()) {
          path.replaceWithMultiple(path.node.consequent.body);
        } else {
          path.replaceWith(path.node.consequent);
        }
      }
    },
  });

  // Fifth pass: prune dead js-confuser runtime/decoder bindings (fixpoint by AST node identity,
  // because opaque-predicate `if (true)` unwrapping can replace parent NodePaths).
  const scaffoldingNodes = new Set([...scaffoldingBindings].map((b) => b.path?.node).filter(Boolean));
  for (let round = 0; round < 12 && programPath; round++) {
    programPath.scope.crawl();
    let removed = 0;
    traverse(ast, {
      'FunctionDeclaration|VariableDeclarator'(declPath) {
        if (!scaffoldingNodes.has(declPath.node)) return;
        const idName = declPath.isFunctionDeclaration()
          ? declPath.node.id?.name
          : (declPath.node.id?.type === 'Identifier' ? declPath.node.id.name : null);
        if (!idName) return;
        const lookupScope = declPath.isFunctionDeclaration() ? (declPath.scope.parent || declPath.scope) : declPath.scope;
        const b = lookupScope.getBinding(idName);
        if (!b || b.referencePaths.length === 0) {
          scaffoldingNodes.delete(declPath.node);
          declPath.remove();
          removed++;
        }
      },
    });
    if (!removed) break;
  }

  try {
    const gen = generate(ast, {
      compact: false,
      comments: false,
      sourceMaps: Boolean(withMap),
      sourceFileName,
      jsescOption: { minimal: true },
    });
    const out = String(gen.code || '').trim();
    if (!out || !parseSafe(out)) {
      return { ok: true, code: src, deobfuscated: false, orig_len: src.length, out_len: src.length };
    }
    const outMap = withMap && gen.map && String(gen.code) === out
      ? { ...gen.map, file: undefined, sourcesContent: [src] }
      : (withMap && gen.map ? { ...gen.map, file: undefined, sourcesContent: [src] } : null);
    return {
      ok: true,
      code: gen.code,
      map: outMap,
      deobfuscated: true,
      decoded_strings: decodedCalls,
      lifter: 'js_confuser_base91',
      orig_len: src.length,
      out_len: gen.code.length,
    };
  } catch (err) {
    return { ok: true, code: src, deobfuscated: false, error: String(err?.message || err).slice(0, 120), orig_len: src.length, out_len: src.length };
  }
}

const PARSE_OPTS = {
  sourceType: 'unambiguous',
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  errorRecovery: false,
  plugins: [
    'jsx', 'typescript', 'classProperties', 'optionalChaining',
    'nullishCoalescingOperator', 'topLevelAwait', 'decorators-legacy',
  ],
};

function parseSafe(code) {
  return parser.parse(code, PARSE_OPTS);
}

/**
 * Fast heuristic detector for javascript-obfuscator / js-confuser / packer / string-array / CFF obfuscation.
 */
export function detectObfuscation(code) {
  if (!code || code.length < 200) return false;
  const hexIds = code.match(/_0x[0-9a-f]{4,}/gi) || [];
  if (hexIds.length >= 6) return true;
  if (/\\x[0-9a-f]{2}(?:\\x[0-9a-f]{2}){4,}/i.test(code)) return true;
  if (/\\u00[0-9a-f]{2}(?:\\u00[0-9a-f]{2}){4,}/i.test(code)) return true;
  if (/\.split\(['"]\|['"]\)\s*;\s*(?:while|for)\s*\(/i.test(code)) return true;
  if (/parseInt\([^)]+\)\s*\/\s*0x[0-9a-f]+/i.test(code)) return true;
  // String-array rotator IIFE even when identifier names use mangled / non-_0x style
  if (/while\s*\(\s*(?:!!\s*\[\s*\]|true|1)\s*\)\s*\{[\s\S]{0,400}\bparseInt\([\s\S]{0,400}\[['"]push['"]\]|\bpush\([^)]*\.shift\(\)/.test(code)
      && /\[['"]shift['"]\]|\.shift\(\)/.test(code)) return true;
  // js-confuser base-91 string concealing decoder (`& 8191) > 88 ? 13 : 14`)
  if (/&\s*8191\s*\)\s*>\s*88\s*\?\s*13\s*:\s*14/.test(code)) return true;
  // Dean Edwards packer: eval(function(p,a,c,k,e,d){...})
  if (/\beval\s*\(\s*function\s*\(\s*p\s*,\s*a\s*,\s*c\s*,\s*k\s*,\s*e\s*,/.test(code)) return true;
  return false;
}

/**
 * Deterministic de-obfuscation via `webcrack` with strict AST parse verification.
 * Returns { ok, code, deobfuscated, orig_len, out_len }.
 */
export async function deobfuscateJs(code, { force = false, timeoutMs = 8000, withMap = false, sourceFileName = 'input.js' } = {}) {
  const src = String(code || '');
  if (!src.trim()) return { ok: true, code: src, deobfuscated: false, orig_len: 0, out_len: 0 };
  const looksObfuscated = detectObfuscation(src);
  if (!force && !looksObfuscated) {
    return { ok: true, code: src, deobfuscated: false, orig_len: src.length, out_len: src.length };
  }
  // Only block forced deobfuscation before webcrack when the input is NOT obfuscated scaffolding:
  // javascript-obfuscator's selfDefending/CFF/RC4 scaffolding uses `.toString()` / computed properties
  // that look source-sensitive before webcrack removes the wrapper, then vanish cleanly afterward.
  if (!looksObfuscated) {
    try {
      if (protectedRenameBindings(parseSafe(src)).sourceSensitive) {
        return { ok: true, code: src, deobfuscated: false, preserved_source_reflection: true };
      }
    } catch { /* Invalid code is handled by the normal parse/extraction error path. */ }
  }
  if (detectJsConfuser(src)) {
    const lifted = deobfuscateJsConfuser(src, { withMap, sourceFileName });
    if (lifted.deobfuscated) return lifted;
  }
  try {
    const res = runIsolated('webcrack', { code: src, options: {
      jsx: false, unpack: false, deobfuscate: true, unminify: true, mangle: false,
    }, withMap, sourceFileName }, { timeoutMs });
    const out = String(res?.code || '').trim();
    if (!out || out.length < Math.min(40, src.length * 0.1)) {
      return { ok: true, code: src, deobfuscated: false, orig_len: src.length, out_len: src.length };
    }
    // Verify AST validity before accepting, and preserve genuine user source reflection if untouched obfuscation wasn't simplified.
    const outAst = parseSafe(out);
    if (out === src || (!outAst)) {
      return { ok: true, code: src, deobfuscated: false, orig_len: src.length, out_len: src.length };
    }
    const outMap = withMap && res?.map && String(res.code) === out
      ? { ...res.map, file: undefined, sourcesContent: [src] }
      : null;
    return {
      ok: true,
      code: out,
      // Deobfuscated code (generated) -> input (source), when requested.
      map: outMap,
      deobfuscated: true,
      orig_len: src.length,
      out_len: out.length,
    };
  } catch (err) {
    return {
      ok: true,
      code: src,
      deobfuscated: false,
      error: String(err?.message || err).slice(0, 120),
      orig_len: src.length,
      out_len: src.length,
    };
  }
}
