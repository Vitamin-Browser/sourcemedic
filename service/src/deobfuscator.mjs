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

function propKeyName(node, computed = false) {
  if (!node) return null;
  if (!computed && node.type === 'Identifier') return node.name;
  if (node.type === 'StringLiteral') return node.value;
  if (node.type === 'NumericLiteral') return String(node.value);
  return null;
}

/**
 * Unfold `js-confuser` switch-based calculator proxy functions:
 *   function calc(op, a, b) { switch (op) { case "k": return a / b; ... } }
 * replacing `calc("k", x, y)` -> `x / y` and marking `calc` for pruning.
 */
function unfoldJsConfuserCalculators(ast, scaffoldingBindings) {
  let folded = 0;
  const calcMap = new Map(); // Binding -> Map<string, { kind: 'binary'|'unary'|'logical', operator, leftIdx, rightIdx }>

  const inspectCalc = (fnPath, binding) => {
    if (!binding || !isEffectivelyConstant(binding, fnPath)) return;
    const params = fnPath.node.params || [];
    if (params.length < 2 || params.length > 4 || !params.every((p) => p.type === 'Identifier')) return;
    const body = fnPath.node.body?.body;
    if (!Array.isArray(body) || body.length !== 1 || body[0].type !== 'SwitchStatement') return;
    const sw = body[0];
    if (sw.discriminant?.type !== 'Identifier' || sw.discriminant.name !== params[0].name) return;
    const paramIndex = new Map(params.map((p, idx) => [p.name, idx]));
    const cases = new Map();
    for (const c of sw.cases || []) {
      if (!c.test || c.test.type !== 'StringLiteral') return;
      const stmts = (c.consequent || []).filter((s) => s.type !== 'BreakStatement');
      if (stmts.length !== 1 || stmts[0].type !== 'ReturnStatement' || !stmts[0].argument) return;
      const ret = stmts[0].argument;
      if ((ret.type === 'BinaryExpression' || ret.type === 'LogicalExpression') &&
          ret.left?.type === 'Identifier' && ret.right?.type === 'Identifier' &&
          paramIndex.has(ret.left.name) && paramIndex.has(ret.right.name)) {
        cases.set(c.test.value, {
          kind: ret.type === 'LogicalExpression' ? 'logical' : 'binary',
          operator: ret.operator,
          leftIdx: paramIndex.get(ret.left.name),
          rightIdx: paramIndex.get(ret.right.name),
        });
      } else if (ret.type === 'UnaryExpression' && ret.argument?.type === 'Identifier' && paramIndex.has(ret.argument.name)) {
        cases.set(c.test.value, {
          kind: 'unary',
          operator: ret.operator,
          argIdx: paramIndex.get(ret.argument.name),
        });
      } else {
        return;
      }
    }
    if (cases.size > 0) {
      calcMap.set(binding, cases);
      scaffoldingBindings.add(binding);
    }
  };

  traverse(ast, {
    FunctionDeclaration(path) {
      if (!path.node.id) return;
      const b = path.scope.parent?.getBinding(path.node.id.name) ?? path.scope.getBinding(path.node.id.name);
      inspectCalc(path, b);
    },
    VariableDeclarator(path) {
      if (path.node.id?.type !== 'Identifier' || path.node.init?.type !== 'FunctionExpression') return;
      const b = path.scope.getBinding(path.node.id.name);
      inspectCalc(path.get('init'), b);
    },
  });

  if (calcMap.size === 0) return 0;

  traverse(ast, {
    CallExpression(path) {
      if (path.node.callee?.type !== 'Identifier') return;
      const b = path.scope.getBinding(path.node.callee.name);
      const cases = b ? calcMap.get(b) : null;
      if (!cases) return;
      const a0 = path.node.arguments?.[0];
      if (!a0 || a0.type !== 'StringLiteral') return;
      const spec = cases.get(a0.value);
      if (!spec) return;
      if (spec.kind === 'unary') {
        const arg = path.node.arguments[spec.argIdx];
        if (!arg || arg.type === 'SpreadElement') return;
        const rep = t.unaryExpression(spec.operator, arg);
        rep.loc = path.node.loc;
        path.replaceWith(rep);
        folded++;
      } else {
        const left = path.node.arguments[spec.leftIdx];
        const right = path.node.arguments[spec.rightIdx];
        if (!left || !right || left.type === 'SpreadElement' || right.type === 'SpreadElement') return;
        const rep = spec.kind === 'logical'
          ? t.logicalExpression(spec.operator, left, right)
          : t.binaryExpression(spec.operator, left, right);
        rep.loc = path.node.loc;
        path.replaceWith(rep);
        folded++;
      }
    },
  });
  return folded;
}

/**
 * Unfold `js-confuser` function dispatcher (`dispatcher` transform):
 *   var cache = Object.create(null);
 *   var argsVar;
 *   function disp(key, mode, wrap, lenMap = {}) {
 *     var res;
 *     var table = { k1: function() { var [a, b] = argsVar; ... }, ... };
 *     if (mode === EMPTY) argsVar = [];
 *     if (mode === FN) { ... } else { res = table[key](); }
 *     if (wrap === WRAP) return { PROP: res }; else return res;
 *   }
 * Hoists each handler into a standalone top-level function with recovered parameters and
 * rewrites `(argsVar = [...], disp("k1"))` / `new disp("k1", ..., WRAP).PROP` -> `k1(...)`.
 */
function unfoldJsConfuserDispatchers(ast, programPath, scaffoldingBindings) {
  if (!programPath) return 0;
  programPath.scope.crawl();
  let unfolded = 0;

  const candidates = [];
  for (const stmtPath of programPath.get('body')) {
    if (!stmtPath.isFunctionDeclaration() || !stmtPath.node.id?.name) continue;
    const params = stmtPath.node.params || [];
    if (params.length < 2 || params.length > 4) continue;
    const keyParam = params[0]?.type === 'Identifier' ? params[0].name : null;
    const modeParam = params[1]?.type === 'Identifier' ? params[1].name : null;
    const wrapParam = params[2]?.type === 'Identifier' ? params[2].name : null;
    const lenParamNode = params[3] || null;
    const lenParamName = lenParamNode?.type === 'Identifier'
      ? lenParamNode.name
      : (lenParamNode?.type === 'AssignmentPattern' && lenParamNode.left?.type === 'Identifier' ? lenParamNode.left.name : null);
    const lenParamDefault = lenParamNode?.type === 'AssignmentPattern' ? lenParamNode.right : null;
    if (!keyParam || !modeParam) continue;

    const dispBinding = programPath.scope.getBinding(stmtPath.node.id.name);
    if (!dispBinding || !isEffectivelyConstant(dispBinding, stmtPath)) continue;

    const bodyPaths = stmtPath.get('body.body');
    let tableVarName = null;
    let tableObjPath = null;
    let argsVarName = null;
    let cacheVarName = null;
    let setLenFnName = null;
    let emptyModeStr = null;
    let fnModeStr = null;
    let wrapModeStr = null;
    let wrapPropName = null;
    let hasTableCall = false;

    for (const bp of bodyPaths) {
      if (bp.isVariableDeclaration()) {
        for (const decl of bp.get('declarations')) {
          if (decl.node.id?.type === 'Identifier' && decl.node.init?.type === 'ObjectExpression') {
            const props = decl.node.init.properties || [];
            if (props.length >= 1 && props.every((pr) => pr.type === 'ObjectProperty' && pr.value?.type === 'FunctionExpression')) {
              tableVarName = decl.node.id.name;
              tableObjPath = decl.get('init');
            }
          }
        }
      } else if (bp.isIfStatement()) {
        const test = bp.node.test;
        if (test?.type === 'BinaryExpression' && (test.operator === '===' || test.operator === '==') &&
            test.left?.type === 'Identifier' && test.right?.type === 'StringLiteral') {
          const lhs = test.left.name;
          const rhs = test.right.value;
          if (lhs === modeParam) {
            const cons = bp.node.consequent?.type === 'BlockStatement' ? bp.node.consequent.body : [bp.node.consequent];
            if (cons.length === 1 && cons[0]?.type === 'ExpressionStatement' &&
                cons[0].expression?.type === 'AssignmentExpression' &&
                cons[0].expression.left?.type === 'Identifier' &&
                cons[0].expression.right?.type === 'ArrayExpression' &&
                cons[0].expression.right.elements.length === 0) {
              emptyModeStr = rhs;
              argsVarName = cons[0].expression.left.name;
            } else if (bp.node.alternate) {
              fnModeStr = rhs;
              // Detect `cacheObj[keyParam]` and optional `setLen(fn, len)` inside `FN_MODE`
              bp.get('consequent').traverse({
                MemberExpression(mp) {
                  if (!cacheVarName && mp.node.computed && mp.node.object?.type === 'Identifier' &&
                      mp.node.property?.type === 'Identifier' && mp.node.property.name === keyParam) {
                    const cb = programPath.scope.getBinding(mp.node.object.name);
                    if (cb && cb.path.isVariableDeclarator()) cacheVarName = mp.node.object.name;
                  }
                },
                CallExpression(cp) {
                  if (!setLenFnName && cp.node.callee?.type === 'Identifier' && cp.node.arguments.length === 2) {
                    const sb = programPath.scope.getBinding(cp.node.callee.name);
                    if (sb && sb.path.isFunctionDeclaration()) setLenFnName = cp.node.callee.name;
                  }
                },
              });
              // Confirm alternate invokes `tableVarName[keyParam]()`
              bp.get('alternate').traverse({
                CallExpression(cp) {
                  const c = cp.node.callee;
                  if (c?.type === 'MemberExpression' && c.computed &&
                      c.object?.type === 'Identifier' && c.object.name === tableVarName &&
                      c.property?.type === 'Identifier' && c.property.name === keyParam) {
                    hasTableCall = true;
                  }
                },
              });
            }
          } else if (wrapParam && lhs === wrapParam) {
            const cons = bp.node.consequent?.type === 'BlockStatement' ? bp.node.consequent.body : [bp.node.consequent];
            if (cons.length === 1 && cons[0]?.type === 'ReturnStatement' &&
                cons[0].argument?.type === 'ObjectExpression' &&
                cons[0].argument.properties.length === 1 &&
                cons[0].argument.properties[0].type === 'ObjectProperty') {
              const pr = cons[0].argument.properties[0];
              const pk = propKeyName(pr.key, pr.computed);
              if (pk) {
                wrapModeStr = rhs;
                wrapPropName = pk;
              }
            }
          }
        }
      }
    }

    if (!tableObjPath || !hasTableCall) continue;
    candidates.push({
      stmtPath,
      dispName: stmtPath.node.id.name,
      keyParam,
      modeParam,
      wrapParam,
      lenParamName,
      lenParamDefault,
      tableObjPath,
      argsVarName,
      cacheVarName,
      setLenFnName,
      emptyModeStr,
      fnModeStr,
      wrapModeStr,
      wrapPropName,
    });
  }

  for (const cand of candidates) {
    const {
      stmtPath, dispName, keyParam, modeParam, wrapParam, lenParamName, lenParamDefault,
      tableObjPath, argsVarName, cacheVarName, setLenFnName,
      fnModeStr, wrapModeStr, wrapPropName,
    } = cand;
    programPath.scope.crawl();
    const dispBinding = programPath.scope.getBinding(dispName);
    if (!dispBinding) continue;
    const argsBinding = argsVarName ? programPath.scope.getBinding(argsVarName) : null;
    const cacheBinding = cacheVarName ? programPath.scope.getBinding(cacheVarName) : null;
    const setLenBinding = setLenFnName ? programPath.scope.getBinding(setLenFnName) : null;

    // Map every handler key -> ObjectProperty path
    const handlers = new Map();
    let handlersOk = true;
    for (const propPath of tableObjPath.get('properties')) {
      if (!propPath.isObjectProperty()) { handlersOk = false; break; }
      const k = propKeyName(propPath.node.key, propPath.node.computed);
      const fnPath = propPath.get('value');
      if (!k || !fnPath.isFunctionExpression() || fnPath.node.params.length > 0) {
        handlersOk = false;
        break;
      }
      handlers.set(k, fnPath);
    }
    if (!handlersOk || handlers.size === 0) continue;

    // Verify every reference to `dispBinding` is a valid constant-key call or `new disp(...)`
    const callSites = [];
    let allSitesSafe = true;
    const dispRefs = [...(dispBinding.referencePaths || [])];
    for (const refPath of dispRefs) {
      const parent = refPath.parentPath;
      if (!parent || (!parent.isCallExpression() && !parent.isNewExpression()) || parent.get('callee') !== refPath) {
        allSitesSafe = false;
        break;
      }
      const args = parent.node.arguments || [];
      if (args.length < 1 || args.length > 3 || args[0]?.type !== 'StringLiteral' || !handlers.has(args[0].value)) {
        allSitesSafe = false;
        break;
      }
      const key = args[0].value;
      const modeArg = args[1]?.type === 'StringLiteral' ? args[1].value : null;
      const wrapArg = args[2]?.type === 'StringLiteral' ? args[2].value : null;
      const isFnRef = Boolean(fnModeStr && modeArg === fnModeStr);
      const isWrapped = Boolean(wrapModeStr && wrapPropName && wrapArg === wrapModeStr);

      let replaceTarget = parent;
      if (isWrapped) {
        const gp = parent.parentPath;
        if (!gp || !gp.isMemberExpression() || gp.get('object') !== parent ||
            propKeyName(gp.node.property, gp.node.computed) !== wrapPropName) {
          allSitesSafe = false;
          break;
        }
        replaceTarget = gp;
      } else if (parent.isNewExpression()) {
        allSitesSafe = false;
        break;
      }
      callSites.push({ key, isFnRef, replaceTarget });
    }
    if (!allSitesSafe) continue;

    // Inspect each handler: check leading `var [p0, ...] = argsVar;` and check outer disp param references
    const dispInnerBindings = new Set(
      [keyParam, modeParam, wrapParam]
        .map((nm) => (nm ? stmtPath.scope.getBinding(nm) : null))
        .filter(Boolean)
    );
    const lenParamBinding = lenParamName ? stmtPath.scope.getBinding(lenParamName) : null;
    const handlerPlans = new Map();
    for (const [k, fnPath] of handlers.entries()) {
      const stmts = fnPath.get('body.body');
      let extractedParams = [];
      let stripFirstStmt = false;
      let readsDispParam = false;
      let readsLenParam = false;
      let badArgsUse = false;

      let stripStmtIdx = -1;
      if (argsBinding) {
        for (let si = 0; si < stmts.length; si++) {
          const st = stmts[si];
          if (st.isVariableDeclaration() && st.node.declarations.length === 1) {
            const d0 = st.get('declarations.0');
            const init0 = d0.get('init');
            if (d0.node.id?.type === 'ArrayPattern' && init0.isIdentifier() &&
                init0.scope.getBinding(init0.node.name) === argsBinding) {
              const elems = d0.node.id.elements || [];
              if (elems.every((el) => el && el.type !== 'SpreadElement')) {
                extractedParams = elems.map((el) => t.cloneNode(el, true));
                stripStmtIdx = si;
                break;
              }
            }
          }
        }
      }

      fnPath.traverse({
        ReferencedIdentifier(idPath) {
          const b = idPath.scope.getBinding(idPath.node.name);
          if (!b) return;
          if (dispInnerBindings.has(b)) readsDispParam = true;
          if (lenParamBinding && b === lenParamBinding) readsLenParam = true;
          if (argsBinding && b === argsBinding) {
            if (!(stripStmtIdx >= 0 && idPath.isDescendant(stmts[stripStmtIdx]))) {
              badArgsUse = true;
            }
          }
        },
      });
      if (readsDispParam || badArgsUse) {
        handlersOk = false;
        break;
      }
      if (readsLenParam && !lenParamDefault) {
        handlersOk = false;
        break;
      }
      handlerPlans.set(k, { fnPath, extractedParams, stripStmtIdx, needsLenDefault: readsLenParam });
    }
    if (!handlersOk) continue;

    // Pick unique, clean function names in program scope for each hoisted handler
    const usedNames = new Set(Object.keys(programPath.scope.bindings || {}));
    const hoistedNames = new Map();
    for (const k of handlers.keys()) {
      let base = SIMPLE_PROP_RE.test(k) ? k : `_fn_${k.replace(/[^A-Za-z0-9_$]/g, '_')}`;
      if (/^(?:break|case|catch|class|const|continue|debugger|default|delete|do|else|enum|export|extends|false|finally|for|function|if|import|in|instanceof|new|null|return|super|switch|this|throw|true|try|typeof|var|void|while|with|yield|let|static|implements|interface|package|private|protected|public)$/.test(base)) {
        base = `_fn_${base}`;
      }
      let candName = base;
      let idx = 1;
      while (usedNames.has(candName)) {
        candName = `${base}_${idx++}`;
      }
      usedNames.add(candName);
      hoistedNames.set(k, candName);
    }

    // Rewrite every call site FIRST (including calls nested inside the handlers themselves!)
    for (const site of callSites) {
      const targetName = hoistedNames.get(site.key);
      const repPath = site.replaceTarget;
      if (!repPath || !repPath.node) continue;
      if (site.isFnRef) {
        const idNode = t.identifier(targetName);
        idNode.loc = repPath.node.loc;
        repPath.replaceWith(idNode);
        continue;
      }
      // Check if immediately preceded in a SequenceExpression by `argsVar = [a, b, ...]`
      let callArgs = [];
      const seqParent = repPath.parentPath;
      if (argsBinding && seqParent?.isSequenceExpression()) {
        const exprPaths = seqParent.get('expressions');
        const pos = exprPaths.indexOf(repPath);
        if (pos > 0) {
          const prev = exprPaths[pos - 1];
          if (prev.isAssignmentExpression() && prev.node.operator === '=' &&
              prev.node.left?.type === 'Identifier' &&
              prev.scope.getBinding(prev.node.left.name) === argsBinding &&
              prev.node.right?.type === 'ArrayExpression') {
            callArgs = (prev.node.right.elements || []).map((el) => el ? t.cloneNode(el, true) : t.identifier('undefined'));
            const callNode = t.callExpression(t.identifier(targetName), callArgs);
            callNode.loc = repPath.node.loc;
            if (exprPaths.length === 2) {
              seqParent.replaceWith(callNode);
            } else {
              repPath.replaceWith(callNode);
              prev.remove();
            }
            continue;
          }
        }
      }
      const callNode = t.callExpression(t.identifier(targetName), callArgs);
      callNode.loc = repPath.node.loc;
      repPath.replaceWith(callNode);
    }

    // Build hoisted FunctionDeclarations and insert them in place of the dispatcher function
    const hoistedDecls = [];
    for (const [k, plan] of handlerPlans.entries()) {
      const bodyStmts = plan.fnPath.node.body.body
        .filter((_, idx) => idx !== plan.stripStmtIdx)
        .map((s) => t.cloneNode(s, true));
      if (plan.needsLenDefault && lenParamName && lenParamDefault) {
        bodyStmts.unshift(t.variableDeclaration('const', [
          t.variableDeclarator(t.identifier(lenParamName), t.cloneNode(lenParamDefault, true)),
        ]));
      }
      const fnDecl = t.functionDeclaration(
        t.identifier(hoistedNames.get(k)),
        plan.extractedParams,
        t.blockStatement(bodyStmts),
        Boolean(plan.fnPath.node.generator),
        Boolean(plan.fnPath.node.async),
      );
      fnDecl.loc = plan.fnPath.node.loc;
      hoistedDecls.push(fnDecl);
    }

    stmtPath.replaceWithMultiple(hoistedDecls);
    if (argsBinding) scaffoldingBindings.add(argsBinding);
    if (cacheBinding) scaffoldingBindings.add(cacheBinding);
    if (setLenBinding) scaffoldingBindings.add(setLenBinding);
    unfolded++;
  }

  return unfolded;
}

/**
 * Unfold linear constant-state switch-loop control-flow flattening:
 *   var state = "a";
 *   while (true) { switch (state) { case "a": ...; state = "b"; continue; case "b": ...; break; } break; }
 */
function unfoldLinearCffSwitches(ast) {
  let unfolded = 0;
  traverse(ast, {
    WhileStatement(path) {
      const test = path.node.test;
      const isAlwaysTrue = (test?.type === 'BooleanLiteral' && test.value === true) ||
        (test?.type === 'NumericLiteral' && test.value === 1) ||
        (test?.type === 'UnaryExpression' && test.operator === '!' && test.argument?.type === 'UnaryExpression' &&
         test.argument.operator === '!' && test.argument.argument?.type === 'ArrayExpression');
      if (!isAlwaysTrue) return;
      const body = path.node.body?.type === 'BlockStatement' ? path.node.body.body : [path.node.body];
      if (!body.length || body[0]?.type !== 'SwitchStatement') return;
      if (body.length > 2 || (body.length === 2 && body[1]?.type !== 'BreakStatement')) return;
      const sw = body[0];
      if (sw.discriminant?.type !== 'Identifier') return;
      const stateName = sw.discriminant.name;
      // Locate preceding `var/let state = <literal>` in same block (allowing intervening temp declarations)
      if (!path.parentPath?.isBlockStatement() && !path.parentPath?.isProgram()) return;
      const sibs = path.parentPath.get('body');
      const idx = sibs.indexOf(path);
      if (idx <= 0) return;
      let initVal = null;
      let initDecl = null;
      for (let back = idx - 1; back >= Math.max(0, idx - 5); back--) {
        const prev = sibs[back];
        if (prev.isVariableDeclaration() && prev.node.declarations.length === 1) {
          const d = prev.node.declarations[0];
          if (d.id?.type === 'Identifier' && d.id.name === stateName &&
              (d.init?.type === 'StringLiteral' || d.init?.type === 'NumericLiteral')) {
            initVal = d.init.value;
            initDecl = prev;
            break;
          }
        }
      }
      if (initVal == null || !initDecl) return;
      const stateBinding = path.scope.getBinding(stateName);
      if (!stateBinding) return;

      // Index switch cases: each case must end cleanly with either `state = <lit>; continue;` or `return`/`break`
      const caseMap = new Map();
      for (const c of sw.cases || []) {
        if (!c.test || (c.test.type !== 'StringLiteral' && c.test.type !== 'NumericLiteral')) return;
        const stmts = [...(c.consequent || [])];
        if (!stmts.length) return;
        const last = stmts[stmts.length - 1];
        if (last.type === 'ContinueStatement' && !last.label) {
          stmts.pop();
          if (!stmts.length) return;
          const assign = stmts[stmts.length - 1];
          if (assign.type === 'ExpressionStatement' && assign.expression?.type === 'AssignmentExpression' &&
              assign.expression.operator === '=' && assign.expression.left?.type === 'Identifier' &&
              assign.expression.left.name === stateName &&
              (assign.expression.right?.type === 'StringLiteral' || assign.expression.right?.type === 'NumericLiteral')) {
            stmts.pop();
            caseMap.set(c.test.value, { stmts, next: assign.expression.right.value, terminal: false });
          } else {
            return;
          }
        } else if (last.type === 'ReturnStatement' || last.type === 'ThrowStatement') {
          caseMap.set(c.test.value, { stmts, next: null, terminal: true });
        } else if (last.type === 'BreakStatement' && !last.label && body.length === 2 && body[1].type === 'BreakStatement') {
          stmts.pop();
          caseMap.set(c.test.value, { stmts, next: null, terminal: true });
        } else {
          return;
        }
      }

      // Walk deterministic linear chain from `initVal`
      const visited = new Set();
      const linearStmts = [];
      let cur = initVal;
      while (cur != null) {
        if (visited.has(cur)) return; // cyclic loop -> don't flatten
        visited.add(cur);
        const entry = caseMap.get(cur);
        if (!entry) return;
        for (const s of entry.stmts) linearStmts.push(t.cloneNode(s, true));
        if (entry.terminal) break;
        cur = entry.next;
      }
      if (!linearStmts.length || visited.size !== caseMap.size) return;

      // Make sure `stateName` isn't referenced anywhere outside `initDecl` and `path`
      const outsideUse = [...stateBinding.referencePaths, ...stateBinding.constantViolations].some(
        (rp) => !rp.isDescendant(path) && !rp.isDescendant(initDecl) && rp !== initDecl
      );
      if (outsideUse) return;

      path.replaceWithMultiple(linearStmts);
      initDecl.remove();
      unfolded++;
    },
  });
  return unfolded;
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

  // Fold constant boolean logicals and branches created by opaque predicate removal.
  traverse(ast, {
    LogicalExpression(path) {
      if (path.node.left?.type === 'BooleanLiteral') {
        if (path.node.operator === '&&') {
          path.replaceWith(path.node.left.value ? path.node.right : t.booleanLiteral(false));
        } else if (path.node.operator === '||') {
          path.replaceWith(path.node.left.value ? t.booleanLiteral(true) : path.node.right);
        }
      }
    },
    IfStatement(path) {
      if (path.node.test?.type === 'BooleanLiteral') {
        const chosen = path.node.test.value ? path.node.consequent : path.node.alternate;
        if (!chosen) {
          path.remove();
        } else if (chosen.type === 'BlockStatement' && (path.parentPath?.isBlockStatement() || path.parentPath?.isProgram())) {
          path.replaceWithMultiple(chosen.body);
        } else {
          path.replaceWith(chosen);
        }
      }
    },
  });

  const pruneDeadScaffolding = () => {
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
  };

  // Pass 5a: prune dead base-91 decoders & runtime scaffolding FIRST so calculators,
  // dispatchers, and handler bodies are clean before unfolding!
  pruneDeadScaffolding();

  // Pass 5b: Unfold `js-confuser` switch-calculator proxies, function dispatchers, and linear CFF switches!
  if (programPath) programPath.scope.crawl();
  const unfoldedCalculators = unfoldJsConfuserCalculators(ast, scaffoldingBindings);
  const unfoldedDispatchers = unfoldJsConfuserDispatchers(ast, programPath, scaffoldingBindings);
  const unfoldedCff = unfoldLinearCffSwitches(ast);

  // Mark dead top-level empty opaque stub functions (`function Qo90U6y() {}`) for pruning if unreferenced.
  if (programPath) {
    programPath.scope.crawl();
    for (const b of emptyOpaqueFns) {
      scaffoldingBindings.add(b);
    }
  }

  // Pass 5c: prune unfolded dispatchers, calculators, args/cache vars, and dead empty stubs.
  pruneDeadScaffolding();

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
      unfolded_calculators: unfoldedCalculators,
      unfolded_dispatchers: unfoldedDispatchers,
      unfolded_cff: unfoldedCff,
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
