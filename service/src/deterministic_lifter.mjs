/**
 * Layer 1 — Deterministic Compiler-Inverse AST Lifter (canonical home: service/src/).
 *
 * Pure, semantics-preserving AST transforms that invert mechanical compiler/obfuscator patterns
 * BEFORE the LLM runs (0 model tokens, 0 reward-hacking surface):
 *   1. `simplifyAst`: constant folding (`numbersToExpressions`), `!0`/`!1`/`void 0`, opaque
 *      predicates (`1 === 1`, constant `if`/`?:`), and unreachable post-return dead statements.
 *   2. `normalizeControlFlow`: splits statement-level comma sequences (`a(), b()` / `return a(), b`),
 *      lifts statement-level short-circuit guards (`c && f()` -> `if (c) { f(); }`) and nested
 *      ternary statements/returns into explicit `if`/`else` blocks.
 *   3. `liftJsxCalls`: deterministically reconstructs JSX syntax (`<Tag ...>`) from automatic
 *      (`jsx`/`jsxs`/`jsxDEV`) and classic (`createElement`) runtime calls, AUTOMATICALLY aliasing
 *      minified lowercase component bindings (`const Fve = fve; <Fve ... />`) so JSX tags never
 *      compile as HTML intrinsic string literals.
 *
 * Callers in `research/` and `service/` should gate outputs with selection-pool equivalence checks
 * whenever executable probes are available, falling back cleanly on any mismatch.
 */
import {parse} from '@babel/parser';
import traverseModule from '@babel/traverse';
import * as t from '@babel/types';
import generateModule from '@babel/generator';

const traverse = traverseModule.default || traverseModule;
const generate = generateModule.default || generateModule;

const WRAPS = [
  code => ({wrapped: code, kind: 0}),
  code => ({wrapped: `var ${code};`, kind: 1}),
  code => ({wrapped: `var __sm_lift = (${code});`, kind: 2}),
];

const PARSE_OPTIONS = {sourceType: 'unambiguous', allowReturnOutsideFunction: true, allowImportExportEverywhere: true, allowAwaitOutsideFunction: true};

/** Shipped JavaScript first: with the TypeScript plugin `f(a<b,c>(1))` is a generic call. */
function parseJs(code, {jsx = true} = {}) {
  const base = jsx ? ['jsx'] : [];
  try {
    return parse(code, {...PARSE_OPTIONS, plugins: base});
  } catch {
    return parse(code, {...PARSE_OPTIONS, plugins: [...base, 'typescript']});
  }
}

/** A string statement is a directive only when it is printed without parentheses. */
function guardDirectives(ast) {
  const guard = (body) => {
    for (const stmt of body) {
      if (stmt.type !== 'ExpressionStatement' || stmt.expression.type !== 'StringLiteral') break;
      stmt.expression = t.parenthesizedExpression(stmt.expression);
    }
  };
  t.traverseFast(ast, (node) => {
    if (node.type === 'Program') guard(node.body);
    else if (t.isFunction(node) && node.body.type === 'BlockStatement') guard(node.body.body);
  });
}

function parseUnit(code, {jsx = true} = {}) {
  for (const make of WRAPS) {
    const {wrapped, kind} = make(code);
    try {
      const ast = parseJs(wrapped, {jsx});
      return {ast, kind, wrapped};
    } catch {}
  }
  return null;
}

function unwrapUnit(ast, kind, {jsx = true} = {}) {
  guardDirectives(ast);
  const rendered = generate(ast, {comments: false}).code;
  let outAst;
  try {
    outAst = parseJs(rendered, {jsx});
  } catch {
    return null;
  }
  const body = outAst.program.body;
  if (!body.length) return null;
  if (kind === 0) {
    if (body.length > 1) return rendered;
    const stmt = body[0];
    let text = rendered.slice(stmt.start, stmt.end);
    if (stmt.type === 'ExpressionStatement') text = text.replace(/;\s*$/, '');
    return text;
  }
  const stmt = body[0];
  if (stmt.type === 'VariableDeclaration' && stmt.declarations.length === 1) {
    const decl = stmt.declarations[0];
    return kind === 1 ? rendered.slice(decl.start, decl.end) : rendered.slice(decl.init.start, decl.init.end);
  }
  return null;
}

function normalizedSignature(code, kind) {
  const wrapped = WRAPS[kind](code).wrapped;
  try {
    const ast = parseJs(wrapped);
    return generate(ast, {compact: true, comments: false}).code;
  } catch {
    return null;
  }
}

function literalOf(value) {
  if (value === undefined) return t.identifier('undefined');
  if (value === null) return t.nullLiteral();
  if (typeof value === 'boolean') return t.booleanLiteral(value);
  if (typeof value === 'string') return t.stringLiteral(value);
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 0 || Object.is(value, -0) ? t.unaryExpression('-', t.numericLiteral(-value)) : t.numericLiteral(value);
  }
  return null;
}

const isInBlock = p => Boolean(p?.parentPath && (p.parentPath.isBlockStatement() || p.parentPath.isProgram()));
const SIMPLE_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const RESERVED_PROP_KEYS = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do',
  'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in',
  'instanceof', 'new', 'null', 'return', 'super', 'switch', 'this', 'throw', 'true', 'try',
  'typeof', 'var', 'void', 'while', 'with', 'yield',
]);

/** Names a dropped statement would still have declared in its function: `var`s and block functions. */
function hoistedNames(nodes) {
  const names = new Set();
  const visit = (node) => {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'FunctionDeclaration') { if (node.id) names.add(node.id.name); return; }
    if (t.isFunction(node) || t.isClass(node)) return;
    if (node.type === 'VariableDeclaration' && node.kind === 'var') {
      for (const name of Object.keys(t.getBindingIdentifiers(node))) names.add(name);
    }
    for (const key of t.VISITOR_KEYS[node.type] || []) {
      const child = node[key];
      if (Array.isArray(child)) child.forEach(visit);
      else visit(child);
    }
  };
  nodes.forEach(visit);
  return [...names];
}

/** Replace a constant `if` with the branch it takes, keeping what the other one declares. */
export function foldConstantIf(path, value) {
  const taken = value ? path.node.consequent : path.node.alternate;
  const dropped = value ? path.node.alternate : path.node.consequent;
  const inDropped = (p) => Boolean(p.find((q) => q.node === dropped));
  const keep = dropped ? hoistedNames([dropped]).filter((name) => {
    const binding = path.scope.getFunctionParent()?.getBinding(name) || path.scope.getBinding(name);
    if (!binding || binding.scope.path.isProgram()) return true;
    return [binding.path, ...binding.referencePaths, ...binding.constantViolations].some((p) => !inDropped(p));
  }) : [];
  const out = keep.length ? [t.variableDeclaration('var', keep.map((name) => t.variableDeclarator(t.identifier(name))))] : [];
  const inList = path.parentPath?.isBlockStatement() || path.parentPath?.isProgram();
  // Block-scoped declarations stay in their block: outside it they could collide or capture.
  const scoped = (stmt) => t.isFunctionDeclaration(stmt) || t.isClassDeclaration(stmt)
    || (t.isVariableDeclaration(stmt) && stmt.kind !== 'var');
  if (taken?.type === 'BlockStatement' && inList && !taken.body.some(scoped)) out.push(...taken.body);
  else if (taken) out.push(scoped(taken) ? t.blockStatement([taken]) : taken);
  if (!out.length) path.remove();
  else if (out.length === 1) path.replaceWith(out[0]);
  else if (inList) path.replaceWithMultiple(out);
  else path.replaceWith(t.blockStatement(out));
}

/**
 * `path.evaluate()`, trusted only when each variable it read is sure to hold its initial value:
 * Babel also folds a `var` read by a function that runs before it, or set in a branch not taken.
 */
function evaluateSafely(path) {
  const ev = path.evaluate();
  if (!ev.confident) return ev;
  let ok = true;
  const seen = new Set();
  const check = (p) => {
    const visit = (id) => {
      const binding = id.scope.getBinding(id.node.name);
      if (!binding || !ok) return;
      if (binding.kind === 'var') {
        const decl = binding.path.parentPath;
        const list = decl?.parentPath;
        if (!binding.path.isVariableDeclarator() || !(list?.isProgram() || list?.isBlockStatement())
            || id.getFunctionParent() !== binding.path.getFunctionParent()
            || !id.isDescendant(list) || !(id.node.start > binding.path.node.end)) { ok = false; return; }
      }
      if (seen.has(binding)) return;
      seen.add(binding);
      if (binding.path.isVariableDeclarator() && binding.path.node.init) check(binding.path.get('init'));
    };
    if (p.isIdentifier()) visit(p);
    else p.traverse({ReferencedIdentifier: visit});
  };
  check(path);
  return ok ? ev : {confident: false, value: undefined};
}

/** `node` in the place of `path`, as a plain value: `(1 ? o.m : 0)()` does not call `o.m` with `this`. */
function asValueAt(path, node) {
  const parent = path.parent;
  const reference = node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression' || node.type === 'Identifier';
  const matters = (parent.type === 'CallExpression' && parent.callee === path.node && (node.type !== 'Identifier' || node.name === 'eval'))
    || (parent.type === 'TaggedTemplateExpression' && parent.tag === path.node && node.type !== 'Identifier')
    || (parent.type === 'UnaryExpression' && (parent.operator === 'delete' || parent.operator === 'typeof'));
  return reference && matters ? t.sequenceExpression([t.numericLiteral(0), node]) : node;
}

function staticPropKey(prop, computed) {
  if (!computed && prop?.type === 'Identifier') return prop.name;
  if (computed && prop?.type === 'StringLiteral') return prop.value;
  return null;
}

/**
 * Inline immutable local proxy dictionaries generated by `javascript-obfuscator` / `js-confuser`:
 *   const _0x1 = { 'abcde': 'hello', 'fghij': function(a, b) { return a + b; } };
 *   _0x1['fghij'](x, _0x1['abcde'])  ->  x + "hello"
 */
function inlineLocalProxyObjects(ast) {
  let edits = 0;
  traverse(ast, {
    VariableDeclarator(path) {
      const {id, init} = path.node;
      if (id?.type !== 'Identifier' || init?.type !== 'ObjectExpression' || !init.properties.length) return;
      const binding = path.scope.getBinding(id.name);
      if (!binding || !binding.constant || binding.referencePaths.length === 0) return;

      // Every property must be a static literal or pure 1-return binary/unary/logical/call proxy fn
      const table = new Map();
      for (const prop of init.properties) {
        if (prop.type !== 'ObjectProperty' || prop.method) return;
        const key = prop.computed
          ? (prop.key.type === 'StringLiteral' ? prop.key.value : null)
          : (prop.key.type === 'Identifier' ? prop.key.name : prop.key.type === 'StringLiteral' ? prop.key.value : null);
        if (key == null || key === '__proto__') return;
        const v = prop.value;
        if (v.type === 'StringLiteral' || v.type === 'NumericLiteral' || v.type === 'BooleanLiteral' || v.type === 'NullLiteral') {
          table.set(key, {kind: 'lit', node: v});
        } else if ((v.type === 'FunctionExpression' || v.type === 'ArrowFunctionExpression') && v.params.every(p => p.type === 'Identifier')
            && !v.async && !v.generator && new Set(v.params.map(p => p.name)).size === v.params.length) {
          const retExpr = v.body.type === 'BlockStatement'
            ? (v.body.body.length === 1 && v.body.body[0].type === 'ReturnStatement' ? v.body.body[0].argument : null)
            : v.body;
          if (!retExpr) return;
          const pNames = v.params.map(p => p.name);
          if (retExpr.type === 'BinaryExpression' && retExpr.left.type === 'Identifier' && retExpr.right.type === 'Identifier'
              && pNames.length === 2 && retExpr.left.name === pNames[0] && retExpr.right.name === pNames[1]) {
            table.set(key, {kind: 'binary', operator: retExpr.operator});
          } else if (retExpr.type === 'LogicalExpression' && retExpr.left.type === 'Identifier' && retExpr.right.type === 'Identifier'
              && pNames.length === 2 && retExpr.left.name === pNames[0] && retExpr.right.name === pNames[1]) {
            table.set(key, {kind: 'logical', operator: retExpr.operator});
          } else if (retExpr.type === 'UnaryExpression' && retExpr.operator !== 'delete' && retExpr.argument.type === 'Identifier'
              && pNames.length === 1 && retExpr.argument.name === pNames[0]) {
            table.set(key, {kind: 'unary', operator: retExpr.operator});
          } else if (retExpr.type === 'CallExpression' && retExpr.callee.type === 'Identifier'
              && pNames.length >= 1 && retExpr.callee.name === pNames[0]
              && retExpr.arguments.length === pNames.length - 1
              && retExpr.arguments.every((a, idx) => a.type === 'Identifier' && a.name === pNames[idx + 1])) {
            table.set(key, {kind: 'call', arity: pNames.length});
          } else {
            return;
          }
        } else {
          return;
        }
      }
      if (!table.size) return;

      // A proxy evaluates both operands; `&&` may skip the second, so that one must do nothing.
      const inert = (node) => {
        if (t.isLiteral(node) && node.type !== 'TemplateLiteral') return true;
        if (node.type === 'Identifier' || node.type === 'ThisExpression' || t.isFunctionExpression(node) || t.isArrowFunctionExpression(node)) return true;
        if (node.type === 'UnaryExpression') return node.operator !== 'delete' && inert(node.argument);
        if (node.type === 'BinaryExpression' || node.type === 'LogicalExpression') return inert(node.left) && inert(node.right);
        if (node.type === 'MemberExpression') return node.object.type === 'Identifier' && node.object.name === id.name;
        if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && inert(node.callee)) {
          const entry = table.get(staticPropKey(node.callee.property, node.callee.computed));
          return Boolean(entry) && entry.kind !== 'call' && node.arguments.every(inert);
        }
        return false;
      };

      // Verify EVERY reference is a non-mutating static property read (`obj.k` or `obj["k"]`)
      for (const ref of binding.referencePaths) {
        const parent = ref.parentPath;
        if (!parent?.isMemberExpression() || parent.node.object !== ref.node) return;
        const k = staticPropKey(parent.node.property, parent.node.computed);
        if (k == null || !table.has(k)) return;
        const gp = parent.parentPath;
        if (gp?.isAssignmentExpression() && gp.node.left === parent.node) return;
        if (gp?.isUpdateExpression() || gp?.isUnaryExpression({operator: 'delete'})) return;
        if (gp?.isPattern() || gp?.isRestElement() || gp?.parentPath?.isObjectPattern() || (gp?.isForXStatement() && gp.node.left === parent.node)) return;
        const entry = table.get(k);
        if (entry.kind !== 'lit') {
          if (!gp?.isCallExpression() || gp.node.callee !== parent.node) return;
          const nargs = gp.node.arguments.length;
          if (gp.node.arguments.some(a => a.type === 'SpreadElement')) return;
          if (entry.kind === 'logical' && nargs === 2 && !inert(gp.node.arguments[1])) return;
          if (entry.kind === 'binary' || entry.kind === 'logical') { if (nargs !== 2) return; }
          else if (entry.kind === 'unary') { if (nargs !== 1) return; }
          else if (entry.kind === 'call') { if (nargs !== entry.arity) return; }
        }
      }

      // Safe! Inline every reference and remove the dead proxy dictionary. Last first, so a proxy
      // call among another's arguments is replaced before the call around it.
      for (const ref of [...binding.referencePaths].reverse()) {
        const mem = ref.parentPath;
        const k = staticPropKey(mem.node.property, mem.node.computed);
        const entry = table.get(k);
        if (entry.kind === 'lit') {
          mem.replaceWith(t.cloneNode(entry.node, true));
          edits++;
        } else {
          const call = mem.parentPath;
          const args = call.node.arguments;
          if (entry.kind === 'binary') call.replaceWith(t.binaryExpression(entry.operator, args[0], args[1]));
          else if (entry.kind === 'logical') call.replaceWith(t.logicalExpression(entry.operator, args[0], args[1]));
          else if (entry.kind === 'unary') call.replaceWith(t.unaryExpression(entry.operator, args[0]));
          else if (entry.kind === 'call') {
            const callee = args[0].type === 'MemberExpression' || (args[0].type === 'Identifier' && args[0].name === 'eval')
              ? t.sequenceExpression([t.numericLiteral(0), args[0]]) : args[0];
            call.replaceWith(t.callExpression(callee, args.slice(1)));
          }
          edits++;
        }
      }
      // The page's other scripts can read a classic script's own top-level names.
      if (ast.program.sourceType === 'script' && binding.scope.path.isProgram() && !/^_0x/.test(id.name)) return;
      path.remove();
      edits++;
    },
  });
  return edits;
}

/** Does a case body jump out of the dispatcher (`if (x) continue;`), other than by returning? */
function jumpsOut(nodes) {
  const visit = (node, inLoop, inSwitch) => {
    if (!node || typeof node.type !== 'string' || t.isFunction(node) || t.isClass(node)) return false;
    if (node.type === 'ContinueStatement') return !node.label && !inLoop;
    if (node.type === 'BreakStatement') return !node.label && !inLoop && !inSwitch;
    const loop = inLoop || t.isLoop(node);
    const sw = inSwitch || node.type === 'SwitchStatement';
    return (t.VISITOR_KEYS[node.type] || []).some((key) => (Array.isArray(node[key])
      ? node[key].some((c) => visit(c, loop, sw)) : visit(node[key], loop, sw)));
  };
  return nodes.some((n) => visit(n, false, false));
}

/**
 * Unroll deterministic `"2|0|1".split("|")` control-flow-flattening `while (true) { switch (arr[idx++]) ... }` loops.
 */
function unrollCffDispatchers(ast) {
  let edits = 0;
  traverse(ast, {
    BlockStatement(path) {
      const body = path.node.body;
      for (let i = 0; i < body.length; i++) {
        const stmt = body[i];
        if (stmt.type !== 'WhileStatement') continue;
        const evTest = path.get(`body.${i}.test`).evaluate();
        if (!evTest.confident || !evTest.value) continue;
        const wBody = stmt.body.type === 'BlockStatement' ? stmt.body.body : [stmt.body];
        if (wBody.length < 1 || wBody[0].type !== 'SwitchStatement') continue;
        if (wBody.length === 2 && wBody[1].type !== 'BreakStatement') continue;
        if (wBody.length > 2) continue;

        const sw = wBody[0];
        if (sw.discriminant.type !== 'MemberExpression' || !sw.discriminant.computed) continue;
        if (sw.discriminant.object.type !== 'Identifier') continue;
        const idxExpr = sw.discriminant.property;
        if (idxExpr.type !== 'UpdateExpression' || idxExpr.operator !== '++' || idxExpr.prefix || idxExpr.argument.type !== 'Identifier') continue;

        const arrName = sw.discriminant.object.name;
        const idxName = idxExpr.argument.name;
        const arrBind = path.scope.getBinding(arrName);
        const idxBind = path.scope.getBinding(idxName);
        if (!arrBind || !idxBind) continue;
        if (arrBind.referencePaths.length !== 1 || idxBind.referencePaths.length !== 1) continue;
        if (arrBind.constantViolations.length || idxBind.constantViolations.length !== 1) continue;
        // Both start afresh each time this block runs, and nothing else reads them.
        if (![arrBind, idxBind].every(b => b.path.parentPath?.parentPath === path)) continue;

        const arrInit = arrBind.path.node?.init;
        const idxInit = idxBind.path.node?.init;
        if (!arrInit || !idxInit || idxInit.type !== 'NumericLiteral' || idxInit.value !== 0) continue;
        // Match `"2|0|1".split("|")`
        if (arrInit.type !== 'CallExpression' || arrInit.callee.type !== 'MemberExpression') continue;
        if (arrInit.callee.object.type !== 'StringLiteral') continue;
        const splitKey = staticPropKey(arrInit.callee.property, arrInit.callee.computed);
        if (splitKey !== 'split' || arrInit.arguments.length !== 1 || arrInit.arguments[0].type !== 'StringLiteral') continue;

        const order = arrInit.callee.object.value.split(arrInit.arguments[0].value);
        const caseMap = new Map();
        let validCases = true;
        for (const c of sw.cases) {
          if (!c.test || c.test.type !== 'StringLiteral') { validCases = false; break; }
          const stmts = [...c.consequent];
          const last = stmts[stmts.length - 1];
          // Each case goes on to the next step; one that falls through or ends the loop does not.
          if ((last?.type === 'ContinueStatement' && !last.label) || (last?.type === 'BreakStatement' && !last.label && wBody.length === 1)) {
            stmts.pop();
          } else if (last?.type !== 'ReturnStatement' && last?.type !== 'ThrowStatement') {
            validCases = false; break;
          }
          if (jumpsOut(stmts)) { validCases = false; break; }
          // Skip CFF unrolling if a case declares block-scoped let/const/class (semantics differ across switch iterations)
          if (stmts.some(s => (s.type === 'VariableDeclaration' && s.kind !== 'var') || s.type === 'ClassDeclaration' || s.type === 'FunctionDeclaration')) {
            validCases = false; break;
          }
          if (!caseMap.has(c.test.value)) caseMap.set(c.test.value, stmts);
        }
        if (!validCases || !order.every(k => caseMap.has(k))) continue;

        const flatStmts = [];
        for (const k of order) flatStmts.push(...caseMap.get(k).map(s => t.cloneNode(s, true)));
        const end = flatStmts[flatStmts.length - 1];
        if (wBody.length === 1 && end?.type !== 'ReturnStatement' && end?.type !== 'ThrowStatement') continue;
        path.get(`body.${i}`).replaceWithMultiple(flatStmts);
        try { arrBind.path.remove(); } catch {}
        try { idxBind.path.remove(); } catch {}
        edits++;
        break;
      }
    },
  });
  return edits;
}

/**
 * Recognize standard SWC / Babel ES5 runtime helper functions (`_arrayLikeToArray`,
 * `_unsupportedIterableToArray`, `_slicedToArray`, `_toConsumableArray`, `_defineProperty`,
 * `_objectSpread`, `_classCallCheck`) so the solver can label them cleanly and skip them
 * from LLM cluster dispatch.
 */
export function identifyCompilerHelper(code) {
  const s = String(code || '').trim();
  if (!s || s.length > 1400) return null;
  if (/Array\.isArray\([^)]+\)/.test(s) && /Symbol\.iterator/.test(s) && /@@iterator/.test(s)) {
    if (/Invalid attempt to destructure non-iterable instance/.test(s) || /^function\s+[A-Za-z_$][\w$]*\s*\(\s*[A-Za-z_$][\w$]*\s*,\s*[A-Za-z_$][\w$]*\s*\)/.test(s)) {
      return { name: '_slicedToArray', summary: 'SWC/Babel ES5 array destructuring helper' };
    }
    return { name: '_toConsumableArray', summary: 'SWC/Babel ES5 spread-to-array helper' };
  }
  if (/Object\.prototype\.toString\.call\([^)]+\)\.slice\(8,\s*-1\)/.test(s) && /Map|Set|Arguments/.test(s)) {
    return { name: '_unsupportedIterableToArray', summary: 'SWC/Babel ES5 iterable-to-array fallback helper' };
  }
  if (/null\s*==\s*[A-Za-z_$][\w$]*\s*\|\|\s*[A-Za-z_$][\w$]*\s*>\s*[A-Za-z_$][\w$]*\.length/.test(s) && /Array\(/.test(s) && s.length < 220) {
    return { name: '_arrayLikeToArray', summary: 'SWC/Babel ES5 array-like copy helper' };
  }
  if (/Cannot call a class as a function/.test(s)) {
    return { name: '_classCallCheck', summary: 'SWC/Babel ES5 class constructor guard' };
  }
  if (/Object\.defineProperty\(/.test(s) && /enumerable\s*:\s*(?:!0|true)/.test(s) && /configurable\s*:\s*(?:!0|true)/.test(s) && /writable\s*:\s*(?:!0|true)/.test(s) && s.length < 350) {
    return { name: '_defineProperty', summary: 'SWC/Babel ES5 computed property helper' };
  }
  if (/Object\.getOwnPropertySymbols/.test(s) && /propertyIsEnumerable/.test(s) && s.length < 700) {
    return { name: '_objectSpread', summary: 'SWC/Babel ES5 object spread helper' };
  }
  // esbuild private-field & CJS/ESM runtime helpers (with canonical esbuild parameter names)
  if (/throw\s+(?:new\s+)?TypeError\s*\(\s*[A-Za-z_$][\w$]*\s*\)/.test(s) && s.length < 140) {
    return { name: '__typeError', summary: 'esbuild TypeError helper', params: ['msg'] };
  }
  if (/\.has\s*\([^)]+\)/.test(s) && /["']Cannot ["']/.test(s) && s.length < 220) {
    return { name: '__accessCheck', summary: 'esbuild private member access check helper', params: ['obj', 'member', 'msg'] };
  }
  if (/["']read from private field["']/.test(s) && /\.get\s*\(/.test(s) && s.length < 280) {
    return { name: '__privateGet', summary: 'esbuild private field getter helper', params: ['obj', 'member', 'getter'] };
  }
  if (/["']Cannot add the same private member more than once["']/.test(s) && /WeakSet/.test(s) && s.length < 320) {
    return { name: '__privateAdd', summary: 'esbuild private field initializer helper', params: ['obj', 'member', 'value'] };
  }
  if (/["']write to private field["']/.test(s) && /\.set\s*\(/.test(s) && s.length < 300) {
    return { name: '__privateSet', summary: 'esbuild private field setter helper', params: ['obj', 'member', 'value', 'setter'] };
  }
  if (/for\s*\(\s*(?:var|let|const)\s+[A-Za-z_$][\w$]*\s+in\s+[A-Za-z_$][\w$]*\s*\)/.test(s)
      && /get\s*:/.test(s) && /enumerable\s*:\s*(?:!0|true)/.test(s) && s.length < 300) {
    return { name: '__export', summary: 'esbuild ESM namespace getter export helper', params: ['target', 'all'] };
  }
  if (/getOwnPropertyNames/.test(s) && /getOwnPropertyDescriptor/.test(s) && /enumerable/.test(s) && s.length < 600) {
    return { name: '__copyProps', summary: 'esbuild CJS/ESM property copy helper', params: ['to', 'from', 'except', 'desc'] };
  }
  if (/__esModule/.test(s) && /value\s*:\s*(?:!0|true)/.test(s) && s.length < 180) {
    return { name: '__toCommonJS', summary: 'esbuild ESM-to-CommonJS wrapper helper', params: ['mod'] };
  }
  return null;
}

function isSymbolIteratorMember(node) {
  return (
    node?.type === 'MemberExpression' &&
    node.computed &&
    node.property?.type === 'MemberExpression' &&
    !node.property.computed &&
    node.property.object?.type === 'Identifier' &&
    node.property.object.name === 'Symbol' &&
    node.property.property?.type === 'Identifier' &&
    node.property.property.name === 'iterator'
  );
}

/**
 * Lift SWC/Babel ES5 compiled `for (const x of iter)` try/catch/finally iterator loops back
 * into clean ES6 `for (const x of iter)` statements.
 */
function liftSwcForOfLoops(ast) {
  let lifted = 0;
  traverse(ast, {
    TryStatement(tryPath) {
      const node = tryPath.node;
      if (!node.handler || !node.finalizer || node.block?.body?.length !== 1) return;
      const forStmt = node.block.body[0];
      if (forStmt?.type !== 'ForStatement') return;
      if (forStmt.init?.type !== 'VariableDeclaration' || forStmt.init.declarations.length !== 2) return;
      const [stepDecl, iterDecl] = forStmt.init.declarations;
      if (stepDecl.id?.type !== 'Identifier' || stepDecl.init != null) return;
      if (iterDecl.id?.type !== 'Identifier' || iterDecl.init?.type !== 'CallExpression' || iterDecl.init.arguments.length !== 0) return;
      if (!isSymbolIteratorMember(iterDecl.init.callee)) return;

      const stepName = stepDecl.id.name;
      const iterName = iterDecl.id.name;
      const iterableExpr = iterDecl.init.callee.object;

      // Test must be: `!(norm = (step = iter.next()).done)`
      const test = forStmt.test;
      if (test?.type !== 'UnaryExpression' || test.operator !== '!') return;
      const normAssign = test.argument;
      if (normAssign?.type !== 'AssignmentExpression' || normAssign.operator !== '=' || normAssign.left?.type !== 'Identifier') return;
      const normName = normAssign.left.name;
      const doneMem = normAssign.right;
      if (doneMem?.type !== 'MemberExpression' || doneMem.computed || doneMem.property?.name !== 'done') return;
      const stepAssign = doneMem.object;
      if (stepAssign?.type !== 'AssignmentExpression' || stepAssign.operator !== '=' || stepAssign.left?.type !== 'Identifier' || stepAssign.left.name !== stepName) return;
      const nextCall = stepAssign.right;
      if (nextCall?.type !== 'CallExpression' || nextCall.arguments.length !== 0 || nextCall.callee?.type !== 'MemberExpression' ||
          nextCall.callee.object?.name !== iterName || nextCall.callee.property?.name !== 'next') return;

      // Update must be `norm = true`
      const upd = forStmt.update;
      if (upd?.type !== 'AssignmentExpression' || upd.operator !== '=' || upd.left?.name !== normName ||
          !(upd.right?.type === 'BooleanLiteral' && upd.right.value === true)) return;

      // Catch handler sets `didErr = true` and `err = catchParam`
      const catchParam = node.handler.param?.type === 'Identifier' ? node.handler.param.name : null;
      if (!catchParam) return;
      const catchExprs = [];
      for (const st of node.handler.body.body) {
        if (st.type === 'ExpressionStatement') {
          if (st.expression.type === 'SequenceExpression') catchExprs.push(...st.expression.expressions);
          else catchExprs.push(st.expression);
        } else {
          return;
        }
      }
      if (catchExprs.length !== 2) return;
      let didErrName = null;
      let errName = null;
      for (const ex of catchExprs) {
        if (ex.type !== 'AssignmentExpression' || ex.operator !== '=' || ex.left?.type !== 'Identifier') return;
        if (ex.right?.type === 'BooleanLiteral' && ex.right.value === true) didErrName = ex.left.name;
        else if (ex.right?.type === 'Identifier' && ex.right.name === catchParam) errName = ex.left.name;
      }
      if (!didErrName || !errName) return;

      // Finalizer must contain `iter.return` and `throw err`
      const finCode = generate(node.finalizer, { compact: true, comments: false }).code;
      if (!finCode.includes(`${iterName}.return`) || !finCode.includes(`throw ${errName}`)) return;

      // Loop body must start with `var elem = step.value;`
      const bodyStmts = forStmt.body?.type === 'BlockStatement' ? forStmt.body.body : [forStmt.body];
      if (!bodyStmts.length) return;
      const firstBody = bodyStmts[0];
      if (firstBody?.type !== 'VariableDeclaration' || firstBody.declarations.length !== 1) return;
      const elemDecl = firstBody.declarations[0];
      if (elemDecl.id?.type !== 'Identifier') return;
      if (elemDecl.init?.type !== 'MemberExpression' || elemDecl.init.computed ||
          elemDecl.init.object?.name !== stepName || elemDecl.init.property?.name !== 'value') return;
      const elemName = elemDecl.id.name;

      // Ensure `norm`, `didErr`, `err`, `step`, `iter` are only used inside the flag decls + this try statement
      const parentList = tryPath.container;
      if (!Array.isArray(parentList)) return;
      const idx = tryPath.key;
      const flagDeclPaths = [];
      const flagNames = new Set([normName, didErrName, errName]);
      for (let k = idx - 1; k >= Math.max(0, idx - 4); k--) {
        const sib = tryPath.getSibling(k);
        if (!sib?.isVariableDeclaration()) break;
        const decls = sib.node.declarations || [];
        if (decls.length && decls.every(d => d.id?.type === 'Identifier' && flagNames.has(d.id.name))) {
          flagDeclPaths.push(sib);
        } else {
          break;
        }
      }
      const allowedAncestors = [tryPath, ...flagDeclPaths];
      const isContained = (refPath) => allowedAncestors.some(a => refPath === a || refPath.isDescendant(a));
      for (const helperVar of [normName, didErrName, errName, stepName, iterName]) {
        const b = tryPath.scope.getBinding(helperVar);
        if (!b) return;
        for (const rp of [...b.referencePaths, ...b.constantViolations]) {
          if (!isContained(rp)) return;
        }
      }
      const restBody = bodyStmts.slice(1);
      const stepB = tryPath.scope.getBinding(stepName);
      for (const rp of stepB.referencePaths) {
        if (rp.node.start > firstBody.end) return;
      }

      const elemBinding = tryPath.scope.getBinding(elemName);
      const elemOutside = elemBinding && [...elemBinding.referencePaths, ...elemBinding.constantViolations].some(
        rp => !rp.isDescendant(tryPath)
      );
      // A closure over a `var` sees its last value, over a `const` that of its own iteration.
      const captured = elemBinding?.referencePaths.some(rp => rp.getFunctionParent() !== tryPath.getFunctionParent());
      const loopKind = (!elemOutside && !captured && elemBinding?.constant) ? 'const' : 'var';
      const forOf = t.forOfStatement(
        t.variableDeclaration(loopKind, [t.variableDeclarator(t.identifier(elemName))]),
        t.cloneNode(iterableExpr, true),
        t.blockStatement(restBody.map(s => t.cloneNode(s, true))),
      );
      forOf.loc = node.loc;
      tryPath.replaceWith(forOf);
      for (const fp of flagDeclPaths) {
        if (!fp.removed) fp.remove();
      }
      lifted++;
    },
  });
  return lifted;
}

/**
 * Split straight-line dead-overwritten minified local slots (`a = h(k, a); ... a = JSON.stringify(...)`)
 * into distinct `let a_1 = ...; let a_2 = ...;` bindings so Closure ADVANCED's aggressive slot reuse
 * gives each semantic live range its own nameable binding and separate flow node.
 */
function splitReusedLocalSlots(ast) {
  let splits = 0;
  traverse(ast, {
    Function(fnPath) {
      const bodyPath = fnPath.get('body');
      if (!bodyPath?.isBlockStatement()) return;
      let hasHazard = false;
      fnPath.traverse({
        Function(inner) { if (!inner.isArrowFunctionExpression()) inner.skip(); },
        WithStatement() { hasHazard = true; },
        Identifier(ip) {
          if ((ip.node.name === 'eval' || ip.node.name === 'arguments') && ip.isReferencedIdentifier()) hasHazard = true;
        },
      });
      if (hasHazard) return;

      const stmts = bodyPath.get('body');
      if (stmts.length < 2) return;

      const usedNames = new Set(Object.keys(fnPath.scope.bindings || {}));
      fnPath.traverse({
        Identifier(p) { usedNames.add(p.node.name); },
      });
      const freshName = (base) => {
        let idx = 1;
        while (usedNames.has(`${base}_${idx}`)) idx++;
        const name = `${base}_${idx}`;
        usedNames.add(name);
        return name;
      };

      const isEligibleBinding = (b) => {
        if (!b || (b.kind !== 'var' && b.kind !== 'let' && b.kind !== 'param')) return false;
        if (b.identifier.name.length > 2) return false;
        if (!b.constantViolations?.length) return false;
        for (const rp of [...b.referencePaths, ...b.constantViolations]) {
          if (rp.getFunctionParent() !== fnPath) return false;
        }
        return true;
      };

      // Walk top-level statements in reverse so nested ranges stay clean when a slot is reused 2+ times.
      for (let i = stmts.length - 1; i >= 0; i--) {
        const sp = stmts[i];
        if (!sp.isExpressionStatement()) continue;
        const ex = sp.node.expression;
        if (ex?.type !== 'AssignmentExpression' || ex.operator !== '=' || ex.left?.type !== 'Identifier') continue;
        const name = ex.left.name;
        const b = fnPath.scope.getOwnBinding(name);
        if (!isEligibleBinding(b)) continue;
        // Require either a param or an earlier statement using/declaring `name` before `i`.
        if (b.kind !== 'param') {
          const prevCut = sp.node.start ?? 0;
          const usedBefore = (b.path.node.start ?? 0) < prevCut &&
            ([...b.referencePaths, ...b.constantViolations].some(p => (p.node.start ?? Infinity) < prevCut) ||
             (b.path.isVariableDeclarator() && b.path.node.init != null && (b.path.node.start ?? Infinity) < prevCut));
          if (!usedBefore) continue;
        }
        // Skip simple in-place numeric/string self-refinements like `x = x + 1` or `x = x || "a"`.
        if ((ex.right?.type === 'BinaryExpression' || ex.right?.type === 'LogicalExpression') &&
            ((ex.right.left?.type === 'Identifier' && ex.right.left.name === name) ||
             (ex.right.right?.type === 'Identifier' && ex.right.right.name === name))) {
          continue;
        }
        // Check whether `name` is actually read in statements after `i` (up to any later unconditional overwrite).
        const tailPaths = [];
        for (let j = i + 1; j < stmts.length; j++) tailPaths.push(stmts[j]);
        const targetIdNodes = new Set();
        let redeclared = false;
        const collectNodes = (p) => {
          p.traverse({
            Function(inner) { inner.skip(); },
            Identifier(ip) {
              if (ip.node.name !== name) return;
              if (!(ip.isReferencedIdentifier() || ip.isBindingIdentifier())) return;
              if (ip.scope.getBinding(name) !== b) return;
              targetIdNodes.add(ip.node);
              if (ip.isBindingIdentifier() && ip.findParent(q => q.isStatement())?.isVariableDeclaration()) redeclared = true;
            },
          });
        };
        for (const tp of tailPaths) collectNodes(tp);
        if (!targetIdNodes.size || redeclared) continue;

        const nextName = freshName(name);
        for (const idNode of targetIdNodes) idNode.name = nextName;
        const decl = t.variableDeclaration('let', [
          t.variableDeclarator(t.identifier(nextName), ex.right),
        ]);
        decl.loc = sp.node.loc;
        sp.replaceWith(decl);
        fnPath.scope.crawl();
        splits++;
      }
    },
  });
  return splits;
}

/**
 * Deterministically alpha-disambiguate shadowed or duplicate minified local/param bindings
 * within each function unit (`function e(e, t)` -> `function e(e_1, t)`, nested `r` -> `r_1`,
 * local shadowing outer `e` -> `e_1`). Purely alpha-equivalent (0 semantic change), so every
 * binding inside a unit has a unique, collision-free name for both rewrite and manifest modes.
 */
export function disambiguateShadowedBindings(ast) {
  let renamed = 0;
  let globalHazard = false;
  traverse(ast, {
    WithStatement() { globalHazard = true; },
    Identifier(p) {
      if (p.node.name === 'eval' && p.isReferencedIdentifier()) globalHazard = true;
    },
  });
  if (globalHazard) return 0;

  // Treat every Function that is either top-level or directly inside an IIFE/module factory as a unit root.
  const isUnitRoot = (fnPath) => {
    const outerFn = fnPath.getFunctionParent();
    if (!outerFn) return true;
    // Direct child of a top-level IIFE `(() => { function h(){...} })()`
    if (!outerFn.getFunctionParent() && outerFn.parentPath?.isCallExpression() && outerFn.parentPath.node.callee === outerFn.node) {
      return true;
    }
    return false;
  };

  const unwrapIifeBodyPath = (stmtPath) => {
    if (!stmtPath?.isExpressionStatement()) return null;
    let expr = stmtPath.get('expression');
    while (expr && (expr.isUnaryExpression() || expr.isParenthesizedExpression())) {
      expr = expr.isUnaryExpression() ? expr.get('argument') : expr.get('expression');
    }
    if (!expr?.isCallExpression()) return null;
    let callee = expr.get('callee');
    if (callee?.isMemberExpression() && !callee.node.computed && ['call', 'apply'].includes(callee.node.property?.name)) {
      callee = callee.get('object');
    }
    while (callee?.isParenthesizedExpression()) callee = callee.get('expression');
    if ((callee?.isFunctionExpression() || callee?.isArrowFunctionExpression()) && callee.get('body')?.isBlockStatement()) {
      return { bodyPath: callee.get('body'), fnScope: callee.scope };
    }
    return null;
  };

  const hasDisambiguableCallbacksOnly = (rootPath) => {
    const node = rootPath.node;
    if (node.start != null && node.end != null && (node.end - node.start) > 6000) return false;
    let hasFn = false;
    let hasComplexUnit = false;
    rootPath.traverse({
      FunctionDeclaration(p) { hasComplexUnit = true; p.stop(); },
      ClassDeclaration(p) { hasComplexUnit = true; p.stop(); },
      ObjectExpression(p) {
        let modCount = 0;
        for (const pr of p.node.properties || []) {
          const isModKey = pr.key && (pr.key.type === 'NumericLiteral' || pr.key.type === 'StringLiteral');
          if (!isModKey) continue;
          if (pr.type === 'ObjectMethod' && pr.params?.length >= 2 && pr.params.length <= 3) modCount++;
          else if (pr.type === 'ObjectProperty'
              && (pr.value?.type === 'FunctionExpression' || pr.value?.type === 'ArrowFunctionExpression')
              && pr.value.params?.length >= 2 && pr.value.params.length <= 3) modCount++;
        }
        if (modCount > 0 && modCount >= (p.node.properties?.length || 0) / 2) {
          hasComplexUnit = true;
          p.stop();
        }
      },
      Function() { hasFn = true; },
    });
    return hasFn && !hasComplexUnit;
  };

  const visitedFns = new Set();

  const disambiguateContainerRoot = (rootPath, ownerNames, containerScope) => {
    const usedNames = new Set();
    const outerReferenced = new Set();
    const ownerSet = new Set(ownerNames);
    for (const nm of ownerNames) {
      usedNames.add(nm);
      outerReferenced.add(nm);
    }

    const scopesToVisit = new Set();
    if (rootPath.isScopable() && rootPath.scope && rootPath.scope !== containerScope && !rootPath.scope.path.isProgram()) {
      scopesToVisit.add(rootPath.scope);
    }

    rootPath.traverse({
      Function(fp) { visitedFns.add(fp.node); },
      Scopable(sp) {
        if (sp.scope && sp.scope !== containerScope && !sp.scope.path.isProgram()) {
          scopesToVisit.add(sp.scope);
        }
      },
      Identifier(p) {
        usedNames.add(p.node.name);
        if (p.isReferencedIdentifier()) {
          const b = p.scope.getBinding(p.node.name);
          if (!b || (!b.scope.path.isDescendant(rootPath) && b.scope.path !== rootPath)) {
            outerReferenced.add(p.node.name);
          }
        }
      },
    });

    if (!scopesToVisit.size) return;

    const isUsed = (name) => usedNames.has(name) || Boolean(containerScope?.hasBinding(name, true));
    const freshName = (base) => {
      let idx = 1;
      while (isUsed(`${base}_${idx}`)) idx++;
      const next = `${base}_${idx}`;
      usedNames.add(next);
      return next;
    };

    const seen = new Set(outerReferenced);
    for (const sc of scopesToVisit) {
      for (const [name, b] of Object.entries(sc.bindings || {})) {
        if (b.scope !== sc) continue;
        const isShortOrHex = name.length <= 2 || /^_0x[0-9a-f]+$/i.test(name);
        if (seen.has(name) && (isShortOrHex || ownerSet.has(name))) {
          const next = freshName(name);
          sc.rename(name, next);
          seen.add(next);
          renamed++;
        } else {
          seen.add(name);
        }
      }
    }
  };

  // First disambiguate nested callbacks inside top-level (and IIFE-body) non-function statements
  // and variable declarators (e.g. `const i = n.map((e, t) => e.map(([e, ..., i], o) => ...))`
  // or comma-chained `addEventListener` callbacks) so every binding inside a single statement has
  // a unique name that never shadows its own declarator or sibling callback params.
  traverse(ast, {
    Program(programPath) {
      const expandStmts = (stmtPaths, containerScope, depth) => {
        if (depth > 2) return;
        for (const stmtPath of stmtPaths) {
          const iife = unwrapIifeBodyPath(stmtPath);
          if (iife) {
            expandStmts(iife.bodyPath.get('body'), iife.fnScope, depth + 1);
            continue;
          }
          if (stmtPath.isFunctionDeclaration() || stmtPath.isClassDeclaration()
              || stmtPath.isImportDeclaration() || stmtPath.isExportNamedDeclaration()
              || stmtPath.isExportDefaultDeclaration() || stmtPath.isExportAllDeclaration()) {
            continue;
          }
          if (stmtPath.isVariableDeclaration()) {
            for (const declPath of stmtPath.get('declarations')) {
              const init = declPath.node.init;
              if (!init) continue;
              if (init.type === 'FunctionExpression' || init.type === 'ArrowFunctionExpression'
                  || init.type === 'ClassExpression'
                  || (init.type === 'NewExpression' && init.callee?.type === 'ClassExpression')) {
                continue;
              }
              if (!hasDisambiguableCallbacksOnly(declPath)) continue;
              const ownerNames = Object.keys(t.getBindingIdentifiers(declPath.node.id));
              disambiguateContainerRoot(declPath, ownerNames, containerScope);
            }
          } else if (hasDisambiguableCallbacksOnly(stmtPath)) {
            disambiguateContainerRoot(stmtPath, [], containerScope);
          }
        }
      };
      expandStmts(programPath.get('body'), programPath.scope, 0);
    },
  });

  traverse(ast, {
    Function(fnPath) {
      if (visitedFns.has(fnPath.node)) return;
      if (!isUnitRoot(fnPath)) return;
      // Skip top-level IIFE wrappers themselves so their inner named functions are processed as unit roots.
      if (!fnPath.getFunctionParent() && fnPath.parentPath?.isCallExpression() && fnPath.parentPath.node.callee === fnPath.node) {
        return;
      }

      const usedNames = new Set();
      const outerReferenced = new Set();
      let fnOwnName = null;
      if (fnPath.isFunctionDeclaration() && fnPath.node.id) fnOwnName = fnPath.node.id.name;
      else if (fnPath.parentPath?.isVariableDeclarator() && fnPath.parentPath.node.id?.type === 'Identifier') {
        fnOwnName = fnPath.parentPath.node.id.name;
      }
      if (fnOwnName) {
        usedNames.add(fnOwnName);
        outerReferenced.add(fnOwnName);
      }

      fnPath.traverse({
        Identifier(p) {
          usedNames.add(p.node.name);
          if (p.isReferencedIdentifier()) {
            const b = p.scope.getBinding(p.node.name);
            if (!b || !b.scope.path.isDescendant(fnPath) && b.scope.path !== fnPath) {
              outerReferenced.add(p.node.name);
            }
          }
        },
      });
      // Also avoid colliding with any binding visible from the enclosing scope of `fnPath` (asked per
      // name: listing a large bundle's top-level names for each of its functions is quadratic).
      const isUsed = (name) => usedNames.has(name) || Boolean(fnPath.scope.parent?.hasBinding(name, true));

      const freshName = (base) => {
        let idx = 1;
        while (isUsed(`${base}_${idx}`)) idx++;
        const next = `${base}_${idx}`;
        usedNames.add(next);
        return next;
      };
      const freshHexLocal = (isParam) => {
        const prefix = isParam ? 'p' : 'v';
        let idx = 1;
        while (isUsed(`${prefix}${idx}`)) idx++;
        const next = `${prefix}${idx}`;
        usedNames.add(next);
        return next;
      };

      const seen = new Set(outerReferenced);
      const scopesToVisit = new Set([fnPath.scope]);
      fnPath.traverse({
        Scopable(sp) {
          if (sp.scope) scopesToVisit.add(sp.scope);
        },
      });

      for (const sc of scopesToVisit) {
        for (const [name, b] of Object.entries(sc.bindings || {})) {
          if (b.scope !== sc) continue;
          const isShortOrHex = name.length <= 2 || /^_0x[0-9a-f]+$/i.test(name);
          if (seen.has(name) && (isShortOrHex || name === fnOwnName)) {
            const next = freshName(name);
            sc.rename(name, next);
            seen.add(next);
            renamed++;
          } else {
            seen.add(name);
          }
        }
      }
    },
  });
  return renamed;
}

/** 1. Constant folding, `!0`/`!1`/`void 0`, unicode/hex literal cleanup, proxy inlining, CFF unrolling, opaque predicates. */
export function simplifyAst(code, { disambiguate = false } = {}) {
  const parsed = parseUnit(code);
  if (!parsed) return {ok: false, reason: 'unparseable_primary', code, changed: false, edits: 0};
  const {ast, kind} = parsed;
  let edits = 0;
  for (let pass = 0; pass < 5; pass++) {
    let changed = 0;
    changed += inlineLocalProxyObjects(ast);
    changed += unrollCffDispatchers(ast);
    traverse(ast, {
      StringLiteral(p) {
        const raw = p.node.extra?.raw;
        if (typeof raw === 'string' && /\\(?:x[0-9a-f]{2}|u[0-9a-f]{4})/i.test(raw)) {
          delete p.node.extra;
          changed++;
        }
      },
      NumericLiteral(p) {
        const raw = p.node.extra?.raw;
        if (typeof raw === 'string' && /^0[xXoObB]/.test(raw)) {
          delete p.node.extra;
          changed++;
        }
      },
      MemberExpression: {
        exit(p) {
          if (p.node.computed && p.node.property.type === 'StringLiteral') {
            const k = p.node.property.value;
            if (SIMPLE_IDENT_RE.test(k) && !RESERVED_PROP_KEYS.has(k)) {
              p.node.computed = false;
              p.node.property = t.identifier(k);
              changed++;
            }
          }
        },
      },
      UnaryExpression: {
        exit(p) {
          const {operator, argument} = p.node;
          if (operator === 'void' && argument.type === 'NumericLiteral' && argument.value === 0) {
            if (p.scope.hasBinding('undefined', true)) return;
            p.replaceWith(t.identifier('undefined'));
            changed++;
            return;
          }
          const ev = evaluateSafely(p);
          if (ev.confident && (typeof ev.value === 'boolean' || (typeof ev.value === 'number' && Number.isFinite(ev.value)))) {
            if (operator === '-' && argument.type === 'NumericLiteral' && argument.value >= 0) return;
            const node = literalOf(ev.value);
            if (node) { p.replaceWith(node); changed++; }
          }
        },
      },
      BinaryExpression: {
        exit(p) {
          const ev = evaluateSafely(p);
          if (!ev.confident) return;
          if (typeof ev.value === 'boolean' || typeof ev.value === 'string' || (typeof ev.value === 'number' && Number.isFinite(ev.value))) {
            const node = literalOf(ev.value);
            if (node) { p.replaceWith(node); changed++; }
          }
        },
      },
      ConditionalExpression: {
        exit(p) {
          const ev = evaluateSafely(p.get('test'));
          if (!ev.confident) return;
          p.replaceWith(asValueAt(p, ev.value ? p.node.consequent : p.node.alternate));
          changed++;
        },
      },
      VariableDeclaration: {
        exit(p) {
          if (!isInBlock(p) || p.node.declarations.length <= 1) return;
          p.replaceWithMultiple(p.node.declarations.map(d => t.variableDeclaration(p.node.kind, [d])));
          changed++;
        },
      },
      IfStatement: {
        exit(p) {
          const ev = evaluateSafely(p.get('test'));
          if (!ev.confident) return;
          foldConstantIf(p, Boolean(ev.value));
          changed++;
        },
      },
      CallExpression: {
        exit(p) {
          const callee = p.node.callee;
          // Closure ADVANCED emits `c.push.call(c, arg)` when inlining Array.prototype.push.
          if (
            callee?.type === 'MemberExpression' && !callee.computed && callee.property?.type === 'Identifier' && callee.property.name === 'call' &&
            callee.object?.type === 'MemberExpression' && !callee.object.computed &&
            callee.object.property?.type === 'Identifier' && (callee.object.property.name === 'push' || callee.object.property.name === 'unshift') &&
            callee.object.object?.type === 'Identifier' &&
            p.node.arguments.length >= 1 && p.node.arguments[0]?.type === 'Identifier' &&
            p.node.arguments[0].name === callee.object.object.name
          ) {
            p.replaceWith(t.callExpression(
              t.memberExpression(t.identifier(callee.object.object.name), t.identifier(callee.object.property.name)),
              p.node.arguments.slice(1),
            ));
            changed++;
          }
        },
      },
      BlockStatement: {
        exit(p) {
          const body = p.node.body;
          const idx = body.findIndex(s => s.type === 'ReturnStatement' || s.type === 'ThrowStatement');
          if (idx >= 0 && idx < body.length - 1) {
            const tail = body.slice(idx + 1);
            if (tail.every(s => s.type !== 'VariableDeclaration' && s.type !== 'ClassDeclaration') && !hoistedNames(tail).length) {
              p.node.body = body.slice(0, idx + 1);
              changed++;
            }
          }
        },
      },
    });
    traverse.cache?.clear?.();
    edits += changed;
    if (!changed) break;
  }
  edits += liftSwcForOfLoops(ast);
  edits += splitReusedLocalSlots(ast);
  if (disambiguate) edits += disambiguateShadowedBindings(ast);
  if (!edits) return {ok: true, code, changed: false, edits: 0};
  const next = unwrapUnit(ast, kind);
  if (!next) return {ok: false, reason: 'simplify_output_unparseable', code, changed: false, edits};
  return {ok: true, code: next, changed: normalizedSignature(code, kind) !== normalizedSignature(next, kind), edits};
}

/** 2. Safe statement-level control-flow normalization (comma splits, guard `if`, ternary-to-if). */
export function normalizeControlFlow(code) {
  const parsed = parseUnit(code);
  if (!parsed) return {ok: false, reason: 'unparseable_primary', code, changed: false, edits: 0};
  const {ast, kind} = parsed;
  let edits = 0;

  const isInBlock = p => p.parentPath && (p.parentPath.isBlockStatement() || p.parentPath.isProgram());
  const hasNestedTernary = node =>
    node.type === 'ConditionalExpression' &&
    (node.consequent.type === 'ConditionalExpression' || node.alternate.type === 'ConditionalExpression');

  for (let pass = 0; pass < 3; pass++) {
    let changed = 0;
    traverse(ast, {
      ExpressionStatement: {
        exit(p) {
          if (!isInBlock(p)) return;
          const expr = p.node.expression;
          if (expr.type === 'SequenceExpression' && expr.expressions.length > 1) {
            p.replaceWithMultiple(expr.expressions.map(e => t.expressionStatement(e)));
            changed++;
            return;
          }
          if (expr.type === 'LogicalExpression' && (expr.operator === '&&' || expr.operator === '||')) {
            const test = expr.operator === '&&' ? expr.left : t.unaryExpression('!', expr.left);
            p.replaceWith(t.ifStatement(test, t.blockStatement([t.expressionStatement(expr.right)])));
            changed++;
            return;
          }
          if (expr.type === 'ConditionalExpression') {
            p.replaceWith(t.ifStatement(
              expr.test,
              t.blockStatement([t.expressionStatement(expr.consequent)]),
              t.blockStatement([t.expressionStatement(expr.alternate)]),
            ));
            changed++;
          }
        },
      },
      ReturnStatement: {
        exit(p) {
          if (!isInBlock(p) || !p.node.argument) return;
          const arg = p.node.argument;
          if (arg.type === 'SequenceExpression' && arg.expressions.length > 1) {
            const init = arg.expressions.slice(0, -1).map(e => t.expressionStatement(e));
            const ret = t.returnStatement(arg.expressions[arg.expressions.length - 1]);
            p.replaceWithMultiple([...init, ret]);
            changed++;
            return;
          }
          if (hasNestedTernary(arg)) {
            p.replaceWithMultiple([
              t.ifStatement(arg.test, t.blockStatement([t.returnStatement(arg.consequent)])),
              t.returnStatement(arg.alternate),
            ]);
            changed++;
          }
        },
      },
      VariableDeclaration: {
        exit(p) {
          if (!isInBlock(p) || p.node.declarations.length <= 1) return;
          p.replaceWithMultiple(p.node.declarations.map(d => t.variableDeclaration(p.node.kind, [d])));
          changed++;
        },
      },
      IfStatement: {
        exit(p) {
          if (p.node.consequent.type !== 'BlockStatement') {
            p.node.consequent = t.blockStatement([p.node.consequent]);
            changed++;
          }
          if (p.node.alternate && p.node.alternate.type !== 'BlockStatement' && p.node.alternate.type !== 'IfStatement') {
            p.node.alternate = t.blockStatement([p.node.alternate]);
            changed++;
          }
        },
      },
    });
    traverse.cache?.clear?.();
    edits += changed;
    if (!changed) break;
  }
  if (!edits) return {ok: true, code, changed: false, edits: 0};
  const next = unwrapUnit(ast, kind);
  if (!next) return {ok: false, reason: 'normalize_output_unparseable', code, changed: false, edits};
  return {ok: true, code: next, changed: normalizedSignature(code, kind) !== normalizedSignature(next, kind), edits};
}

function calleeString(node) {
  if (!node) return null;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression' && !node.computed) {
    const left = calleeString(node.object);
    if (left && node.property.type === 'Identifier') return `${left}.${node.property.name}`;
  }
  return null;
}

const DEFAULT_AUTO_RE = /(?:^|\.)(?:_?jsxs?|jsxDEV)$/;
const DEFAULT_CLASSIC_RE = /(?:^|\.)createElement$/;
const VALID_ATTR_NAME = /^[A-Za-z_][A-Za-z0-9_:-]*$/;
const VALID_TAG_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * 3. Deterministic JSX Lifter (`jsx`/`jsxs`/`jsxDEV`/`createElement` -> `<Tag ...>` / `<>...</>`).
 *
 * Automatically creates a capitalized local alias (`const Fve = fve;`) in the enclosing function whenever a component tag is a lowercase identifier, preventing JSX from compiling it as
 * an HTML intrinsic string literal.
 */
export function liftJsxCalls(code, {jsxRuntime = null, jsxCallees = null, fragmentNames = null} = {}) {
  const parsed = parseUnit(code);
  if (!parsed) return {ok: false, reason: 'unparseable_primary', code, changed: false, lifted: 0, aliases: {}};
  const {ast, kind} = parsed;

  const autoSet = new Set();
  const classicSet = new Set();
  const fragSet = new Set(['Fragment', 'React.Fragment']);
  if (jsxRuntime?.status === 'modeled') {
    for (const c of jsxRuntime.callees || []) {
      if (jsxRuntime.style === 'classic') classicSet.add(c);
      else autoSet.add(c);
    }
    if (jsxRuntime.jsx) (jsxRuntime.style === 'classic' ? classicSet : autoSet).add(jsxRuntime.jsx);
    if (jsxRuntime.jsxs) autoSet.add(jsxRuntime.jsxs);
    if (jsxRuntime.fragment) fragSet.add(jsxRuntime.fragment);
  }
  if (Array.isArray(jsxCallees)) {
    for (const c of jsxCallees) {
      if (DEFAULT_CLASSIC_RE.test(c)) classicSet.add(c);
      else autoSet.add(c);
    }
  }
  if (Array.isArray(fragmentNames)) {
    for (const f of fragmentNames) fragSet.add(f);
  }

  const classifyCall = node => {
    if (node.type !== 'CallExpression') return null;
    const name = calleeString(node.callee);
    if (!name) return null;
    if (autoSet.size || classicSet.size) {
      if (autoSet.has(name)) return 'automatic';
      if (classicSet.has(name)) return 'classic';
      return null;
    }
    if (DEFAULT_AUTO_RE.test(name)) return 'automatic';
    if (DEFAULT_CLASSIC_RE.test(name)) return 'classic';
    return null;
  };

  // Collect all identifier names already used in the file so generated aliases never collide.
  const usedIds = new Set();
  traverse(ast, {
    Identifier(p) { usedIds.add(p.node.name); },
  });

  // Lowercase component aliases: one per variable and place it is declared at.
  const aliasSites = new Map(); // node the alias goes in or after -> Map<Binding|rawName, {raw, cap, fnPath, after}>
  const allAliases = {};

  /**
   * Where `const Cap = raw;` holds the value the call reads: the top of the function for a
   * parameter or an outer variable, right after the declaration for a local. A variable that is
   * assigned again has no such place, and its call stays a call.
   */
  function aliasSite(callPath, rawName) {
    const fnPath = callPath.getFunctionParent();
    if (!fnPath) return null;
    if (!callPath.isDescendant(fnPath.get('body')) && callPath.node !== fnPath.node.body) return null;
    const binding = callPath.scope.getBinding(rawName);
    const top = {key: fnPath.node, fnPath, after: null};
    if (!binding) return top;
    if (!binding.constant) return null;
    const local = binding.scope.path === fnPath || binding.scope.path.isDescendant(fnPath);
    if (!local || binding.kind === 'param' || binding.path === fnPath) return top;
    if (binding.path.isFunctionDeclaration() && binding.path.parentPath === fnPath.get('body')) return top;
    const decl = binding.path.isVariableDeclarator() ? binding.path.parentPath : binding.path;
    const list = decl.parentPath;
    if (!decl.isDeclaration() || !list?.isBlockStatement() || !callPath.isDescendant(list)) return null;
    if (callPath.isDescendant(decl) || callPath.node.start < decl.node.end) return null;
    return {key: decl.node, fnPath, after: decl};
  }

  function getOrCreateAlias(callPath, rawName) {
    const site = aliasSite(callPath, rawName);
    if (!site) return null;
    let map = aliasSites.get(site.key);
    if (!map) { map = new Map(); aliasSites.set(site.key, map); }
    const id = callPath.scope.getBinding(rawName) || rawName;
    if (map.has(id)) return map.get(id).cap;
    let base = rawName[0].toUpperCase() + rawName.slice(1);
    if (!/^[A-Z]/.test(base)) base = 'Comp_' + rawName;
    let candidate = base;
    let suffix = 2;
    while (usedIds.has(candidate)) {
      candidate = `${base}${suffix++}`;
    }
    usedIds.add(candidate);
    map.set(id, {raw: rawName, cap: candidate, ...site});
    allAliases[rawName] = candidate;
    return candidate;
  }

  function tagNameOf(typeNode, callPath) {
    const cs = calleeString(typeNode);
    if (cs && (fragSet.has(cs) || /(?:^|\.)Fragment$/.test(cs))) {
      return {isFragment: true, jsxName: null};
    }
    if (typeNode.type === 'StringLiteral') {
      if (!/^[a-z][a-z0-9-]*$/.test(typeNode.value)) return null;
      return {isFragment: false, jsxName: t.jsxIdentifier(typeNode.value)};
    }
    if (typeNode.type === 'Identifier') {
      const name = typeNode.name;
      if (!VALID_TAG_IDENT.test(name)) return null;
      if (/^[A-Z]/.test(name)) return {isFragment: false, jsxName: t.jsxIdentifier(name)};
      const alias = getOrCreateAlias(callPath, name);
      if (!alias) return null;
      return {isFragment: false, jsxName: t.jsxIdentifier(alias)};
    }
    if (typeNode.type === 'MemberExpression' && !typeNode.computed) {
      const parts = [];
      let cur = typeNode;
      while (cur.type === 'MemberExpression' && !cur.computed && cur.property.type === 'Identifier') {
        parts.unshift(cur.property.name);
        cur = cur.object;
      }
      if (cur.type !== 'Identifier') return null;
      // Member expressions like `Icons.Check` or `mod.Btn` are always evaluated as JS references in JSX!
      let expr = t.jsxIdentifier(cur.name);
      for (const part of parts) expr = t.jsxMemberExpression(expr, t.jsxIdentifier(part));
      return {isFragment: false, jsxName: expr};
    }
    return null;
  }

  /** Child nodes that compile back to these children, one for one. */
  function childrenToJsx(nodes) {
    const out = [];
    for (const node of nodes) {
      if (node.type === 'JSXElement' || node.type === 'JSXFragment') out.push(node);
      else if (node.type === 'StringLiteral' && node.value && !/[{}<>&]/.test(node.value) && !/^\s|\s$|[\r\n]/.test(node.value)
          && out[out.length - 1]?.type !== 'JSXText') out.push(t.jsxText(node.value));
      else out.push(t.jsxExpressionContainer(node));
    }
    return out;
  }

  /** The `children` prop: an array of two or more is a list of children, anything else one child. */
  function childrenProp(node) {
    const list = node.type === 'ArrayExpression' && node.elements.length > 1
      && node.elements.every(el => el && el.type !== 'SpreadElement');
    return childrenToJsx(list ? node.elements : [node]);
  }

  function buildAttr(keyName, valNode) {
    if (!VALID_ATTR_NAME.test(keyName)) return null;
    const attrName = keyName.includes(':')
      ? t.jsxNamespacedName(t.jsxIdentifier(keyName.split(':')[0]), t.jsxIdentifier(keyName.split(':')[1]))
      : t.jsxIdentifier(keyName);
    if (valNode.type === 'StringLiteral' && !/[\r\n"&]/.test(valNode.value)) {
      return t.jsxAttribute(attrName, t.stringLiteral(valNode.value));
    }
    if (valNode.type === 'BooleanLiteral' && valNode.value === true) {
      return t.jsxAttribute(attrName, null);
    }
    return t.jsxAttribute(attrName, t.jsxExpressionContainer(valNode));
  }

  function buildJsxNode(callPath, style) {
    const callNode = callPath.node;
    const args = callNode.arguments;
    if (args.length < 2) return null;
    if (args.some(a => a.type === 'SpreadElement')) return null;
    // `document.createElement(name, {is})` makes a DOM element.
    if (style === 'classic' && (/(?:^|\.)(?:document|ownerDocument)\.createElement$/.test(calleeString(callNode.callee))
        || (args.length === 2 && args[1].type === 'ObjectExpression' && args[1].properties.length === 1 && args[1].properties[0].key?.name === 'is'))) return null;

    const propsArg = args[1];
    const attrs = [];
    let childrenNodes = [];

    if (propsArg.type === 'NullLiteral' || (propsArg.type === 'Identifier' && propsArg.name === 'undefined')) {
      // No props
    } else if (propsArg.type === 'ObjectExpression') {
      for (const prop of propsArg.properties) {
        if (prop.type === 'SpreadElement') {
          if (childrenNodes.length) return null; // the spread may replace the children
          attrs.push(t.jsxSpreadAttribute(prop.argument));
          continue;
        }
        if (prop.type !== 'ObjectProperty' || prop.computed) return null;
        const keyName = prop.key.type === 'Identifier' ? prop.key.name
          : prop.key.type === 'StringLiteral' ? prop.key.value
          : null;
        if (!keyName) return null;
        if (keyName === 'children' && style === 'automatic') {
          if (childrenNodes.length) return null;
          childrenNodes = childrenProp(prop.value);
          continue;
        }
        const attr = buildAttr(keyName, prop.value);
        if (!attr) return null;
        attrs.push(attr);
      }
    } else {
      // Dynamic props object: only safe to spread if no extra children/key issues
      attrs.push(t.jsxSpreadAttribute(propsArg));
    }

    if (style === 'automatic' && args.length >= 3 && args[2].type !== 'Identifier' || (style === 'automatic' && args.length >= 3 && args[2].name !== 'undefined')) {
      if (args.length >= 3 && !(args[2].type === 'Identifier' && args[2].name === 'undefined')) {
        const keyAttr = buildAttr('key', args[2]);
        if (!keyAttr) return null;
        attrs.push(keyAttr);
      }
    }
    if (style === 'classic' && args.length >= 3) {
      childrenNodes = childrenToJsx(args.slice(2));
    }

    const tag = tagNameOf(args[0], callPath);
    if (!tag) return null;
    if (tag.isFragment) {
      if (attrs.length > 0) return null; // Fragment with key needs <Fragment key={...}> not <>
      return t.jsxFragment(t.jsxOpeningFragment(), t.jsxClosingFragment(), childrenNodes);
    }

    const selfClosing = childrenNodes.length === 0;
    const opening = t.jsxOpeningElement(tag.jsxName, attrs, selfClosing);
    const closing = selfClosing ? null : t.jsxClosingElement(t.cloneNode(tag.jsxName, true));
    return t.jsxElement(opening, closing, childrenNodes, selfClosing);
  }

  let lifted = 0;
  // Bottom-up exit visitor lifts inner jsx() calls first so they become JSXElement children of outer calls!
  traverse(ast, {
    CallExpression: {
      exit(p) {
        const style = classifyCall(p.node);
        if (!style) return;
        const jsxNode = buildJsxNode(p, style);
        if (!jsxNode) return;
        p.replaceWith(jsxNode);
        lifted++;
      },
    },
  });

  if (!lifted) return {ok: true, code, changed: false, lifted: 0, aliases: {}};

  for (const map of aliasSites.values()) {
    const entries = [...map.values()];
    const {fnPath, after} = entries[0];
    const decls = entries.map(({raw, cap}) =>
      t.variableDeclaration('const', [t.variableDeclarator(t.identifier(cap), t.identifier(raw))])
    );
    if (after) {
      const list = after.parent.body;
      list.splice(list.indexOf(after.node) + 1, 0, ...decls);
    } else if (fnPath.node.body.type !== 'BlockStatement') {
      fnPath.node.body = t.blockStatement([...decls, t.returnStatement(fnPath.node.body)]);
    } else {
      fnPath.node.body.body.unshift(...decls);
    }
  }

  const next = unwrapUnit(ast, kind, {jsx: true});
  if (!next) return {ok: false, reason: 'jsx_lift_output_unparseable', code, changed: false, lifted, aliases: allAliases};
  return {
    ok: true,
    code: next,
    changed: normalizedSignature(code, kind) !== normalizedSignature(next, kind),
    lifted,
    aliases: allAliases,
  };
}

/** Run the full Layer 1 deterministic lifting pipeline on a single function/unit string. */
export function liftDeterministic(code, {simplify = true, normalizeCf = false, liftJsx = false, disambiguate = false, jsxRuntime = null, jsxCallees = null} = {}) {
  let cur = code;
  const stages = [];
  let aliases = {};
  if (simplify) {
    const s = simplifyAst(cur, {disambiguate});
    if (s.ok && s.changed) { cur = s.code; stages.push('simplify'); }
  }
  if (normalizeCf) {
    const n = normalizeControlFlow(cur);
    if (n.ok && n.changed) { cur = n.code; stages.push('normalize_cf'); }
  }
  if (liftJsx) {
    const j = liftJsxCalls(cur, {jsxRuntime, jsxCallees});
    if (j.ok && j.changed) { cur = j.code; stages.push('lift_jsx'); aliases = j.aliases; }
  }
  return {ok: true, code: cur, changed: cur !== code, stages, aliases};
}

/**
 * AST-based canonical Webpack 5 runtime recognizer.
 * Detects standard Webpack 5 bootstrap/chunk-loader bindings (`__webpack_require__`,
 * `__webpack_modules__`, `__webpack_module_cache__`, `__webpack_exports__`, `webpackJsonpCallback`,
 * `installedChunks`, `chunkLoadingGlobal`, `deferred`, `definition`, etc.) across both raw and
 * lifted bundles, returning binding-offset-anchored rename proposals and per-unit roles/candidates.
 */
export function identifyWebpack5Runtime(code, unitSpans = {}) {
  const empty = { runtimeRenames: [], knownCandidates: {}, rolesByUid: {} };
  if (!code || typeof code !== 'string') return empty;
  if (!code.includes('exports') && !code.includes('webpackChunk')) return empty;
  let ast;
  try {
    ast = parse(code, {
      sourceType: 'unambiguous',
      errorRecovery: true,
      plugins: ['jsx', 'typescript', 'classProperties', 'classPrivateProperties', 'topLevelAwait', 'decorators-legacy'],
    });
  } catch {
    return empty;
  }

  const byPos = new Map(); // declStart -> { from, to, pos, role }
  const addBinding = (binding, to, role) => {
    if (!binding || !binding.identifier || binding.identifier.start == null) return;
    const from = binding.identifier.name;
    if (!from || from === to) return;
    const pos = binding.identifier.start;
    if (!byPos.has(pos)) {
      byPos.set(pos, { from, to, pos, role });
    }
  };
  const addParam = (fnPath, idx, to, role) => {
    const p = fnPath?.node?.params?.[idx];
    if (p?.type === 'Identifier') {
      addBinding(fnPath.scope.getOwnBinding(p.name), to, role);
    }
  };
  const unitRoleBySpan = new Map(); // uid -> role
  const unitEntries = Object.entries(unitSpans || {}).filter(([, sp]) => sp && Number.isInteger(sp.start) && Number.isInteger(sp.end));
  const markEnclosingUnit = (start, end, role) => {
    if (!Number.isInteger(start)) return;
    for (const [uid, sp] of unitEntries) {
      if (start >= sp.start && (end == null || end <= sp.end + 2)) {
        if (!unitRoleBySpan.has(uid)) unitRoleBySpan.set(uid, role);
      }
    }
  };

  let wpRequireBinding = null;
  let wpRequireName = null;

  // Pass 1: Locate `__webpack_require__` function:
  // `function r(id) { const cached = cache[id]; if (cached !== undefined) return cached.exports; const mod = cache[id] = { exports: {} }; modules[id](mod, mod.exports, r); return mod.exports; }`
  traverse(ast, {
    FunctionDeclaration(p) {
      if (wpRequireBinding) return;
      const fn = p.node;
      if (!fn.id || fn.params.length !== 1 || fn.params[0]?.type !== 'Identifier') return;
      const fnText = code.slice(fn.start, fn.end);
      if (!/exports\s*:\s*\{\s*\}/.test(fnText) || !/\.exports/.test(fnText)) return;
      const paramName = fn.params[0].name;
      let cacheName = null;
      let modulesName = null;
      let cachedLocal = null;
      let modLocal = null;
      p.traverse({
        VariableDeclarator(vp) {
          if (vp.node.id?.type !== 'Identifier') return;
          const init = vp.node.init;
          if (init?.type === 'MemberExpression' && init.computed && init.object?.type === 'Identifier'
              && init.property?.type === 'Identifier' && init.property.name === paramName) {
            cachedLocal = vp.node.id.name;
            cacheName = init.object.name;
          } else if (init?.type === 'AssignmentExpression' && init.left?.type === 'MemberExpression'
              && init.left.computed && init.left.object?.type === 'Identifier'
              && init.left.property?.type === 'Identifier' && init.left.property.name === paramName
              && init.right?.type === 'ObjectExpression'
              && init.right.properties.some((pr) => pr.key?.name === 'exports')) {
            modLocal = vp.node.id.name;
            cacheName = cacheName || init.left.object.name;
          }
        },
        CallExpression(cp) {
          const cal = cp.node.callee;
          if (cal?.type === 'MemberExpression' && cal.computed && cal.object?.type === 'Identifier'
              && cal.property?.type === 'Identifier' && cal.property.name === paramName
              && cp.node.arguments.length >= 2) {
            modulesName = cal.object.name;
          }
        },
      });
      if (!cacheName || !modulesName || !modLocal) return;
      wpRequireName = fn.id.name;
      wpRequireBinding = p.parentPath.scope.getBinding(wpRequireName);
      addBinding(wpRequireBinding, '__webpack_require__', 'webpack_require');
      addParam(p, 0, 'moduleId', 'webpack_require');
      if (cachedLocal) addBinding(p.scope.getOwnBinding(cachedLocal), 'cachedModule', 'webpack_require');
      if (modLocal) addBinding(p.scope.getOwnBinding(modLocal), 'module', 'webpack_require');
      const cacheB = p.parentPath.scope.getBinding(cacheName);
      if (cacheB) {
        addBinding(cacheB, '__webpack_module_cache__', 'webpack_module_cache');
        markEnclosingUnit(cacheB.identifier.start, cacheB.identifier.end, 'webpack_module_cache: caches instantiated Webpack modules by ID');
      }
      const modB = p.parentPath.scope.getBinding(modulesName);
      if (modB) {
        addBinding(modB, '__webpack_modules__', 'webpack_modules');
      }
      markEnclosingUnit(fn.start, fn.end, 'webpack_require: loads and caches Webpack modules by numeric ID');
    },
  });

  if (!wpRequireBinding) return empty;

  const isReqMember = (node, propName) => (
    node?.type === 'MemberExpression' && !node.computed
    && node.object?.type === 'Identifier' && node.object.name === wpRequireName
    && node.property?.type === 'Identifier' && node.property.name === propName
  );
  const isReqNestedMember = (node, p1, p2) => (
    node?.type === 'MemberExpression' && !node.computed
    && isReqMember(node.object, p1)
    && node.property?.type === 'Identifier' && node.property.name === p2
  );

  // Pass 2: Recognize standard Webpack 5 helper assignments (`req.d`, `req.o`, `req.r`, `req.n`, `req.O`, `req.O.j`, JSONP chunk loader, `__webpack_exports__`)
  traverse(ast, {
    AssignmentExpression(p) {
      const { left, right } = p.node;
      // 2a. `req.d = (exports, definition) => { for (var key in definition) ... Object.defineProperty(exports, key, ...) }`
      if (isReqMember(left, 'd') && (right.type === 'ArrowFunctionExpression' || right.type === 'FunctionExpression') && right.params.length === 2) {
        const fnPath = p.get('right');
        const txt = code.slice(right.start, right.end);
        if (txt.includes('defineProperty') && txt.includes('enumerable')) {
          addParam(fnPath, 0, 'exports', 'webpack_define_exports');
          addParam(fnPath, 1, 'definition', 'webpack_define_exports');
          fnPath.traverse({
            ForInStatement(fp) {
              if (fp.node.left?.type === 'VariableDeclaration' && fp.node.left.declarations[0]?.id?.type === 'Identifier') {
                const kn = fp.node.left.declarations[0].id.name;
                addBinding(fp.scope.getBinding(kn), 'key', 'webpack_define_exports');
              }
            },
          });
          markEnclosingUnit(p.node.start, p.node.end, 'webpack_define_exports: defines enumerable getter properties on module exports');
        }
        return;
      }

      // 2b. `req.o = (obj, prop) => Object.prototype.hasOwnProperty.call(obj, prop)`
      if (isReqMember(left, 'o') && (right.type === 'ArrowFunctionExpression' || right.type === 'FunctionExpression') && right.params.length === 2) {
        const fnPath = p.get('right');
        const txt = code.slice(right.start, right.end);
        if (txt.includes('hasOwnProperty')) {
          addParam(fnPath, 0, 'obj', 'webpack_has_own_prop');
          addParam(fnPath, 1, 'prop', 'webpack_has_own_prop');
          markEnclosingUnit(p.node.start, p.node.end, 'webpack_has_own_prop: Object.prototype.hasOwnProperty wrapper');
        }
        return;
      }

      // 2c. `req.r = (exports) => { ... Symbol.toStringTag ... __esModule ... }`
      if (isReqMember(left, 'r') && (right.type === 'ArrowFunctionExpression' || right.type === 'FunctionExpression') && right.params.length === 1) {
        const fnPath = p.get('right');
        const txt = code.slice(right.start, right.end);
        if (txt.includes('__esModule')) {
          addParam(fnPath, 0, 'exports', 'webpack_make_namespace');
          markEnclosingUnit(p.node.start, p.node.end, 'webpack_make_namespace: marks exports object with __esModule');
        }
        return;
      }

      // 2d. `req.n = (module) => { var getter = module && module.__esModule ? () => module.default : () => module; ... }`
      if (isReqMember(left, 'n') && (right.type === 'ArrowFunctionExpression' || right.type === 'FunctionExpression') && right.params.length === 1) {
        const fnPath = p.get('right');
        const txt = code.slice(right.start, right.end);
        if (txt.includes('__esModule')) {
          addParam(fnPath, 0, 'module', 'webpack_compat_default');
          fnPath.traverse({
            VariableDeclarator(vp) {
              if (vp.node.id?.type === 'Identifier' && vp.node.init?.type === 'ConditionalExpression') {
                addBinding(fnPath.scope.getOwnBinding(vp.node.id.name), 'getter', 'webpack_compat_default');
              }
            },
          });
          markEnclosingUnit(p.node.start, p.node.end, 'webpack_compat_default: gets default export for CJS/ESM compatibility');
        }
        return;
      }

      // 2e. `req.O = (result, chunkIds, fn, priority) => ...` inside deferred IIFE `const deferred = []`
      if (isReqMember(left, 'O') && (right.type === 'ArrowFunctionExpression' || right.type === 'FunctionExpression') && right.params.length >= 3) {
        const fnPath = p.get('right');
        const txt = code.slice(right.start, right.end);
        if (txt.includes('.splice(') && txt.includes('.push(')) {
          addParam(fnPath, 0, 'result', 'webpack_deferred_chunks');
          addParam(fnPath, 1, 'chunkIds', 'webpack_deferred_chunks');
          addParam(fnPath, 2, 'fn', 'webpack_deferred_chunks');
          if (right.params.length >= 4) addParam(fnPath, 3, 'priority', 'webpack_deferred_chunks');
          // Outer `const deferred = []` in parent IIFE
          for (const [bName, b] of Object.entries(p.scope.bindings || {})) {
            if (b.path?.node?.type === 'VariableDeclarator' && b.path.node.init?.type === 'ArrayExpression' && b.path.node.init.elements.length === 0) {
              addBinding(b, 'deferred', 'webpack_deferred_chunks');
            }
          }
          // Inner loop variables: outer for-loop `i`, destructured `[chunkIds, fn]`, `fulfilled = true`, inner for-loop `j`, `const r = fn()`
          let forDepth = 0;
          fnPath.traverse({
            ForStatement: {
              enter(fp) {
                forDepth++;
                if (fp.node.init?.type === 'VariableDeclaration' && fp.node.init.declarations[0]?.id?.type === 'Identifier') {
                  const idxName = fp.node.init.declarations[0].id.name;
                  addBinding(fp.scope.getBinding(idxName), forDepth === 1 ? 'i' : 'j', 'webpack_deferred_chunks');
                }
              },
              exit() { forDepth--; },
            },
            VariableDeclarator(vp) {
              if (vp.node.id?.type === 'ArrayPattern' && vp.node.id.elements.length >= 2) {
                const [e0, e1] = vp.node.id.elements;
                if (e0?.type === 'Identifier') addBinding(vp.scope.getBinding(e0.name), 'chunkIds', 'webpack_deferred_chunks');
                if (e1?.type === 'Identifier') addBinding(vp.scope.getBinding(e1.name), 'fn', 'webpack_deferred_chunks');
              } else if (vp.node.id?.type === 'Identifier') {
                if (vp.node.init?.type === 'BooleanLiteral' && vp.node.init.value === true) {
                  addBinding(vp.scope.getBinding(vp.node.id.name), 'fulfilled', 'webpack_deferred_chunks');
                } else if (vp.node.init?.type === 'CallExpression' && vp.node.init.arguments.length === 0 && vp.node.init.callee?.type === 'Identifier') {
                  addBinding(vp.scope.getBinding(vp.node.id.name), 'r', 'webpack_deferred_chunks');
                }
              }
            },
          });
          markEnclosingUnit(p.node.start, p.node.end, 'webpack_deferred_chunks: executes deferred entry modules once chunks load (req.O)');
        }
        return;
      }

      // 2f. `req.O.j = chunkId => installedChunks[chunkId] === 0`
      if (isReqNestedMember(left, 'O', 'j') && (right.type === 'ArrowFunctionExpression' || right.type === 'FunctionExpression') && right.params.length === 1) {
        const fnPath = p.get('right');
        addParam(fnPath, 0, 'chunkId', 'webpack_chunk_loader');
        fnPath.traverse({
          MemberExpression(mp) {
            if (mp.node.computed && mp.node.object?.type === 'Identifier') {
              const b = mp.scope.getBinding(mp.node.object.name);
              if (b && b.path?.node?.type === 'VariableDeclarator' && b.path.node.init?.type === 'ObjectExpression') {
                addBinding(b, 'installedChunks', 'webpack_chunk_loader');
                markEnclosingUnit(b.identifier.start, b.identifier.end, 'webpack_chunk_loader: installed chunk status map');
              }
            }
          },
        });
      }
    },

    VariableDeclarator(p) {
      const { id, init } = p.node;
      if (id?.type !== 'Identifier' || !init) return;
      const b = p.scope.getOwnBinding(id.name);
      if (!b) return;
      const initText = code.slice(init.start, init.end);

      // 2g. `const chunkLoadingGlobal = Array.isArray(self.webpackChunk...) ? ... : self.webpackChunk... = []` or `self.webpackChunk = self.webpackChunk || []`
      if (/webpackChunk/.test(initText)) {
        addBinding(b, 'chunkLoadingGlobal', 'webpack_chunk_loader');
        markEnclosingUnit(p.node.start, p.node.end, 'webpack_chunk_loader: global Webpack JSONP chunk queue');
        return;
      }

      // 2h. `let __webpack_exports__ = req.O(undefined, [...], () => req(...))`
      if (init.type === 'CallExpression' && isReqMember(init.callee, 'O')) {
        // Only at outer bootstrap IIFE scope (same scope as `wpRequireBinding`)
        if (b.scope === wpRequireBinding.scope) {
          addBinding(b, '__webpack_exports__', 'webpack_exports');
          markEnclosingUnit(p.node.start, p.node.end, 'webpack_exports: entry module exports bootstrap');
        }
        return;
      }

      // 2i. `const webpackJsonpCallback = (parentChunkLoadingFunction, data) => { let [chunkIds, moreModules, runtime] = data; ... }`
      if ((init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression') && init.params.length === 2
          && initText.includes(`${wpRequireName}.m[`) && initText.includes(`${wpRequireName}.O(`)) {
        addBinding(b, 'webpackJsonpCallback', 'webpack_chunk_loader');
        const fnPath = p.get('init');
        addParam(fnPath, 0, 'parentChunkLoadingFunction', 'webpack_chunk_loader');
        addParam(fnPath, 1, 'data', 'webpack_chunk_loader');
        fnPath.traverse({
          VariableDeclarator(vp) {
            if (vp.node.id?.type === 'ArrayPattern' && vp.node.id.elements.length >= 2) {
              const [e0, e1, e2] = vp.node.id.elements;
              if (e0?.type === 'Identifier') addBinding(vp.scope.getBinding(e0.name), 'chunkIds', 'webpack_chunk_loader');
              if (e1?.type === 'Identifier') addBinding(vp.scope.getBinding(e1.name), 'moreModules', 'webpack_chunk_loader');
              if (e2?.type === 'Identifier') addBinding(vp.scope.getBinding(e2.name), 'runtime', 'webpack_chunk_loader');
            } else if (vp.node.id?.type === 'Identifier') {
              if (vp.node.init?.type === 'NumericLiteral' && vp.node.init.value === 0) {
                addBinding(vp.scope.getBinding(vp.node.id.name), 'i', 'webpack_chunk_loader');
              } else if (vp.node.init?.type === 'CallExpression' && vp.node.init.arguments.length === 1
                  && vp.node.init.arguments[0]?.type === 'Identifier' && vp.node.init.arguments[0].name === wpRequireName) {
                addBinding(vp.scope.getBinding(vp.node.id.name), 'result', 'webpack_chunk_loader');
              }
            }
          },
          ForInStatement(fp) {
            if (fp.node.left?.type === 'Identifier') {
              addBinding(fp.scope.getBinding(fp.node.left.name), 'moduleId', 'webpack_chunk_loader');
            } else if (fp.node.left?.type === 'VariableDeclaration' && fp.node.left.declarations[0]?.id?.type === 'Identifier') {
              addBinding(fp.scope.getBinding(fp.node.left.declarations[0].id.name), 'moduleId', 'webpack_chunk_loader');
            }
          },
          AssignmentExpression(ap) {
            // `r = a[l]` -> `chunkId = chunkIds[i]`
            if (ap.node.left?.type === 'Identifier' && ap.node.right?.type === 'MemberExpression'
                && ap.node.right.computed && ap.node.right.object?.type === 'Identifier'
                && ap.node.right.property?.type === 'Identifier') {
              const bObj = ap.scope.getBinding(ap.node.right.object.name);
              if (bObj && byPos.get(bObj.identifier.start)?.to === 'chunkIds') {
                addBinding(ap.scope.getBinding(ap.node.left.name), 'chunkId', 'webpack_chunk_loader');
              }
            }
          },
          CallExpression(cp) {
            // `a.some(id => installedChunks[id] !== 0)`
            if (cp.node.callee?.type === 'MemberExpression' && cp.node.callee.property?.name === 'some'
                && cp.node.arguments[0]?.type === 'ArrowFunctionExpression' && cp.node.arguments[0].params.length === 1) {
              const cbPath = cp.get('arguments.0');
              addParam(cbPath, 0, 'id', 'webpack_chunk_loader');
            }
          },
        });
        markEnclosingUnit(p.node.start, p.node.end, 'webpack_chunk_loader: JSONP async chunk registration & installation callback');
      }
    },
  });

  const runtimeRenames = [...byPos.values()].sort((a, b) => a.pos - b.pos);
  const rolesByUid = Object.fromEntries(unitRoleBySpan.entries());
  return { runtimeRenames, knownCandidates: {}, rolesByUid };
}
