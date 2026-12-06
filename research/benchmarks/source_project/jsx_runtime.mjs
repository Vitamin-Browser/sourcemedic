/**
 * JSX runtime modeling for the source-project grader (opt-in; see unit_grade.mjs `spec.jsxRuntime`).
 *
 * A JSX unit's compiled reference does not call `React.createElement`: the bundler already lowered the markup to
 * whatever factory the project uses (the React automatic runtime `jsx(type, {children}, key)` / `jsxs`, a classic
 * `createElement` / Preact `h(type, props, ...children)`, Solid DOM templates, Inferno vnodes, Vue vnodes, ...).
 * The grader's default transform (`React.createElement`) therefore cannot link any JSX answer, authored source included.
 *
 * This module
 *   1. detects, from the compiled evidence only (closure units and primary), which factory callee(s) the reference
 *      uses and in which calling convention, or why the runtime cannot be modeled (`detectJsxRuntime`);
 *   2. builds, for a candidate, a normalizing factory that converts classic-style calls (type, props, ...children) to
 *      the reference's convention and routes them into the SAME binding the reference calls (`normalizerSource`);
 *   3. builds a canonicalizing recording stub for factories that are stubbed outside bindings, so equivalent trees
 *      yield identical observable effects (prop order and handler identity are not observable) (`JSX_RECORDER`).
 *
 * Unsupported runtimes are named, never guessed: `jsx_runtime_unsupported:<kind>` (kinds listed in UNSUPPORTED_KINDS).
 */
import {parse} from '@babel/parser';
import traverseModule from '@babel/traverse';
const traverse = traverseModule.default || traverseModule;

export const JSX_FACTORY_NAME = '__sm_jsx';
export const JSX_FRAGMENT_NAME = '__sm_jsx_fragment';
export const JSX_HELPER_NAMES = [JSX_FACTORY_NAME, JSX_FRAGMENT_NAME];
/** esbuild options that lower candidate JSX to the grader's normalizing factory instead of React.createElement. */
export const JSX_TRANSFORM_OPTIONS = {jsx: 'transform', jsxFactory: JSX_FACTORY_NAME, jsxFragment: JSX_FRAGMENT_NAME};

export const UNSUPPORTED_KINDS = {
  dom_template: 'compiled to DOM templates (Solid-style `template("<div>")`, inserts and effects): no element factory to route into',
  inferno_vnode: 'Inferno createVNode/createComponentVNode (numeric flags, className and childFlags are positional)',
  vue_vnode: 'Vue createVNode with numeric patch flags',
  automatic_dev: 'React automatic dev runtime (jsxDEV): carries source locations the authored text cannot reproduce',
  mixed_runtimes: 'the reference uses both automatic and classic factory conventions',
  ambiguous_factories: 'more factory callees than the automatic/classic roles can explain',
  children_array: 'children are passed as one array argument (hyperscript/Vue style), which classic JSX cannot express',
  react_compiler_cache: "the reference calls the React Compiler memo-cache runtime (`c(N)`), which authored source never does",
  no_factory_in_reference: 'the compiled reference calls no recognizable element factory, so there is nothing to route candidate JSX into',
};

const TAGS = new Set(('a abbr address area article aside audio b base bdi bdo blockquote body br button canvas caption cite code col colgroup data datalist dd del details dfn dialog div dl dt em embed ' +
  'fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 head header hgroup hr html i iframe img input ins kbd label legend li link main map mark menu meta meter nav noscript object ol optgroup option output ' +
  'p picture pre progress q rp rt ruby s samp script section select slot small source span strong style sub summary sup table tbody td template textarea tfoot th thead time title tr track u ul var video wbr ' +
  'svg g path circle rect line polyline polygon ellipse text tspan defs use symbol clippath mask lineargradient radialgradient stop pattern image foreignobject marker filter desc').split(/\s+/));
const AUTOMATIC_MEMBERS = new Set(['jsx', 'jsxs', '_jsx', '_jsxs']);
const CLASSIC_MEMBERS = new Set(['createElement', 'h']);
const FACTORY_MEMBERS = new Set([...AUTOMATIC_MEMBERS, ...CLASSIC_MEMBERS, 'jsxDEV', '_jsxDEV', 'createVNode', 'createComponentVNode']);
const DOM_OWNERS = new Set(['document', 'doc', 'window', 'this', 'console', 'Object']);

const isString = n => n?.type === 'StringLiteral' || (n?.type === 'TemplateLiteral' && n.expressions.length === 0);
const stringOf = n => n.type === 'StringLiteral' ? n.value : n.quasis[0].value.cooked;
const isTagLiteral = n => isString(n) && TAGS.has(stringOf(n));

/** Dotted text of a callee: `c`, `r.jsx`, `(0,r.jsx)` -> `r.jsx`; null for anything else. */
export function calleeText(node) {
  if (!node) return null;
  if (node.type === 'SequenceExpression') return calleeText(node.expressions.at(-1));
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier') {
    const owner = calleeText(node.object);
    return owner === null ? null : owner + '.' + node.property.name;
  }
  return null;
}

const hasChildrenKey = obj => obj?.type === 'ObjectExpression' && obj.properties.some(p => p.type === 'ObjectProperty' && !p.computed &&
  ((p.key.type === 'Identifier' && p.key.name === 'children') || (p.key.type === 'StringLiteral' && p.key.value === 'children')));
const childrenValue = obj => obj.properties.find(p => p.type === 'ObjectProperty' && !p.computed && (p.key.name === 'children' || p.key.value === 'children'))?.value;

/**
 * Inspect the compiled evidence and decide whether the unit's JSX runtime can be modeled. Factories are recognized
 * from the whole program (closure units and primary: tag-literal calls, `jsx`/`createElement` member names), but only
 * those the PRIMARY calls decide the convention, so a closure that mixes runtimes does not disqualify a unit.
 *   -> {status: 'none'}                                  no factory called by the primary (a unit that renders no markup)
 *   -> {status: 'modeled', style: 'automatic'|'classic', jsx, jsxs, callees, evidence}
 *   -> {status: 'unsupported', kind, evidence}           kind in UNSUPPORTED_KINDS
 */
export function detectJsxRuntime({supportText = '', primaryText, modelCompilerCache = false}) {
  const offset = supportText ? supportText.length + 1 : 0;
  let ast;
  try { ast = parse(supportText ? supportText + '\n' + primaryText : primaryText, {sourceType: 'script', allowReturnOutsideFunction: true}); } catch { return {status: 'none', evidence: {parse: 'failed'}}; }
  const callees = new Map(), templates = new Set(), primaryTemplates = new Set();
  const entry = text => { if (!callees.has(text)) callees.set(text, {text, member: text.includes('.') ? text.split('.').at(-1) : null, calls: 0, tagCalls: 0, primaryCalls: 0, childrenProp: 0, manyChildren: 0, arity4: 0, arity3Plain: 0, arrayThird: 0, thirdCalls: [], numericFirst: 0, primaryNumericFirst: 0, patchFlag: 0}); return callees.get(text); };
  let compilerCache = 0;
  const cacheCallees = new Set();
  // React Compiler memo cache, minified or not: `$ = (0, rt.c)(N)` followed by numeric-index reads/writes `$[0]===x?...:($[1]=y)`.
  const cacheNames = new Map(), cacheIndexed = new Map();
  traverse(ast, {
    VariableDeclarator(path) {
      const {id, init} = path.node;
      if (id.type !== 'Identifier' || init?.type !== 'CallExpression' || init.arguments.length !== 1 || init.arguments[0].type !== 'NumericLiteral') return;
      const text = calleeText(init.callee);
      if (text !== null && (text === '_c' || text.endsWith('.c')) && path.node.start >= offset) {
        cacheNames.set(id.name, {size: init.arguments[0].value, callee: text});
      }
    },
    MemberExpression(path) {
      const {object, property, computed} = path.node;
      if (computed && object.type === 'Identifier' && property.type === 'NumericLiteral') cacheIndexed.set(object.name, (cacheIndexed.get(object.name) ?? 0) + 1);
    },
  });
  for (const [name, info] of cacheNames.entries()) if ((cacheIndexed.get(name) ?? 0) >= 3) { compilerCache++; cacheCallees.add(info.callee); }
  traverse(ast, {
    CallExpression(path) {
      const {callee, arguments: args} = path.node;
      const text = calleeText(callee);
      if (text === null) return;
      const inPrimary = path.node.start >= offset;
      const owner = text.includes('.') ? text.split('.')[0] : null;
      if (owner && DOM_OWNERS.has(owner)) return;
      const member = text.includes('.') ? text.split('.').at(-1) : null;
      // React Compiler: `const $ = (0, compiler_runtime.c)(N)` memo cache; the compiled reference calls it, authored source never does.
      if (inPrimary && /compiler[_-]?runtime/i.test(text) && member === 'c' && args.length === 1 && args[0].type === 'NumericLiteral') { compilerCache++; cacheCallees.add(text); }
      // Solid / DOM-template style: one HTML string literal (plus literal flags) handed to a template helper.
      if (args.length >= 1 && args.length <= 4 && isString(args[0]) && /^<[A-Za-z!]/.test(stringOf(args[0])) && stringOf(args[0]).includes('>') &&
          args.slice(1).every(a => ['NumericLiteral', 'BooleanLiteral'].includes(a.type)) && (member === null || /template/i.test(member))) { templates.add(text); if (inPrimary) primaryTemplates.add(text); }
      const [a0, a1, a2] = args;
      const tagged = isTagLiteral(a0);
      if (member !== null && !FACTORY_MEMBERS.has(member)) return;
      const componentFirst = a0?.type === 'Identifier' || a0?.type === 'MemberExpression' || a0?.type === 'ConditionalExpression' || a0?.type === 'LogicalExpression';
      // Inferno: createVNode(flags:number, type, className, children, childFlags, props, key, ref)
      if (a0?.type === 'NumericLiteral' && ((args.length >= 4 && isTagLiteral(a1)) || (['createVNode', 'createComponentVNode'].includes(member) && args.length >= 3 && (isTagLiteral(a1) || a1?.type === 'Identifier')))) {
        const e = entry(text); e.numericFirst++; if (inPrimary) e.primaryNumericFirst++; return;
      }
      const propsShaped = a1 === undefined || ['NullLiteral', 'ObjectExpression', 'Identifier', 'CallExpression', 'MemberExpression', 'LogicalExpression', 'ConditionalExpression'].includes(a1.type);
      const jsxLike = propsShaped && (tagged || (componentFirst && a1 !== undefined));
      if (!jsxLike) return;
      const e = entry(text);
      e.calls++;
      if (inPrimary) e.primaryCalls++;
      if (tagged) e.tagCalls++;
      if (hasChildrenKey(a1)) {
        e.childrenProp++;
        const value = childrenValue(a1);
        if (value?.type === 'ArrayExpression' && value.elements.length >= 2) e.manyChildren++;
      }
      if (args.length >= 4) { e.arity4++; if (member === 'createVNode' && args[3]?.type === 'NumericLiteral') e.patchFlag++; }
      else if (args.length === 3 && !hasChildrenKey(a1)) { e.arity3Plain++; if (a2.type === 'ArrayExpression') e.arrayThird++; if (a2.type === 'CallExpression') e.thirdCalls.push(calleeText(a2.callee)); }
    },
  });
  const all = [...callees.values()];
  const summary = e => ({text: e.text, calls: e.calls, tagCalls: e.tagCalls, primaryCalls: e.primaryCalls, childrenProp: e.childrenProp, manyChildren: e.manyChildren, arity4: e.arity4, arity3Plain: e.arity3Plain, arrayThird: e.arrayThird, numericFirst: e.numericFirst});
  const evidence = {callees: all.slice(0, 8).map(summary), templates: [...templates].slice(0, 4), compilerCache};
  const established = e => e.tagCalls >= 1 || e.childrenProp >= 1 || (e.member !== null && FACTORY_MEMBERS.has(e.member) && e.calls >= 1);
  // A third argument that is itself an element (a call to a factory) is a child, which only the classic convention allows.
  for (const e of all) e.thirdFactoryCalls = e.thirdCalls.filter(t => t !== null && callees.has(t) && established(callees.get(t))).length;
  if (compilerCache && !modelCompilerCache) return {status: 'unsupported', kind: 'react_compiler_cache', evidence};
  const cacheExtra = compilerCache && modelCompilerCache ? {compilerCacheCallees: [...cacheCallees]} : {};
  if (all.some(e => e.primaryNumericFirst > 0)) return {status: 'unsupported', kind: 'inferno_vnode', evidence};
  let relevant = all.filter(e => established(e) && e.primaryCalls > 0);
  if (!relevant.length) {
    if (all.some(e => e.numericFirst > 0)) return {status: 'unsupported', kind: 'inferno_vnode', evidence};
    return templates.size ? {status: 'unsupported', kind: 'dom_template', evidence} : {status: 'none', evidence};
  }
  if (primaryTemplates.size) return {status: 'unsupported', kind: 'dom_template', evidence};
  if (relevant.some(e => e.member === 'jsxDEV' || e.member === '_jsxDEV')) return {status: 'unsupported', kind: 'automatic_dev', evidence};
  if (relevant.some(e => e.patchFlag > 0)) return {status: 'unsupported', kind: 'vue_vnode', evidence};
  // `h(type, props, [children])` with every child list passed as one array: hyperscript/Vue convention, neither JSX convention.
  if (relevant.some(e => e.arrayThird > 0 && e.childrenProp === 0 && e.arity4 === 0 && e.arrayThird === e.arity3Plain)) return {status: 'unsupported', kind: 'children_array', evidence};
  // Calling convention of each factory the primary calls (evidence from every call of that callee in the program).
  // Strong evidence either way decides; with none (only 2-argument calls, or a 3-argument call whose third argument could be a key
  // or a text child) the modern automatic convention is the default and the decision is recorded as such (`basis: 'default'`).
  const strongAutomatic = e => AUTOMATIC_MEMBERS.has(e.member) || e.childrenProp > 0;
  const strongClassic = e => CLASSIC_MEMBERS.has(e.member) || e.arity4 > 0 || e.thirdFactoryCalls > 0;
  // A callee established only by a tag-like first argument (`t("title", {n})`, an i18n call) yields to callees with real JSX evidence.
  if (relevant.some(e => strongAutomatic(e) || strongClassic(e))) relevant = relevant.filter(e => strongAutomatic(e) || strongClassic(e));
  const style = e => {
    const automatic = strongAutomatic(e), classic = strongClassic(e);
    if (automatic && classic) return AUTOMATIC_MEMBERS.has(e.member) && e.arity4 === 0 && e.thirdFactoryCalls === 0 ? 'automatic' : 'mixed';
    return classic ? 'classic' : 'automatic';
  };
  const styles = new Set(relevant.map(style));
  if (styles.has('mixed') || styles.size > 1) return {status: 'unsupported', kind: 'mixed_runtimes', evidence};
  if ([...styles][0] === 'classic') {
    if (relevant.length > 1) return {status: 'unsupported', kind: 'ambiguous_factories', evidence};
    const [only] = relevant;
    return {status: 'modeled', style: 'classic', jsx: only.text, jsxs: only.text, callees: [only.text], basis: 'evidence', ...cacheExtra, evidence};
  }
  // Automatic: `jsxs` is the factory called with a static children array, `jsx` otherwise; a bundler may alias both to one
  // binding. A member callee (`r.jsx`) names its partner (`r.jsxs`); a minified identifier needs a sibling with the many-role.
  const roleOf = e => /jsxs$/.test(e.member ?? '') ? 'many' : /jsx$/.test(e.member ?? '') ? 'single' : e.manyChildren > 0 ? 'many' : null;
  const pool = all.filter(e => established(e) && style(e) === 'automatic');
  if (relevant.length > 2) return {status: 'unsupported', kind: 'ambiguous_factories', evidence};
  let jsx = null, jsxs = null;
  for (const e of relevant) {
    const role = roleOf(e);
    if (role === 'many') jsxs ??= e.text; else if (role === 'single') jsx ??= e.text;
  }
  // Two minified bindings: the one called with a static children array is jsxs, the other jsx.
  if (relevant.length === 2 && !jsx !== !jsxs) { if (jsxs) jsx = relevant.find(e => e.text !== jsxs)?.text ?? null; else jsxs = relevant.find(e => e.text !== jsx)?.text ?? null; }
  const first = relevant[0].text;
  if (relevant.length === 1 && !jsx !== !jsxs) {
    const have = jsx ?? jsxs, member = relevant[0].member;
    const partner = member === 'jsx' ? have.replace(/jsx$/, 'jsxs') : member === 'jsxs' ? have.replace(/jsxs$/, 'jsx') : null;
    const sibling = partner === null ? pool.find(e => e.text !== have && e.primaryCalls === 0) : null;
    if (jsx) jsxs = partner ?? sibling?.text ?? jsx; else jsx = partner ?? sibling?.text ?? jsxs;
  }
  if (!jsx && !jsxs) { jsx = jsxs = first; if (relevant.length === 2) { const other = relevant[1].text; jsxs = other; } }
  jsx ??= jsxs; jsxs ??= jsx;
  if (relevant.length === 2 && jsx === jsxs) return {status: 'unsupported', kind: 'ambiguous_factories', evidence};
  return {status: 'modeled', style: 'automatic', jsx, jsxs, callees: [...new Set([jsx, jsxs])], basis: relevant.some(strongAutomatic) ? 'evidence' : 'default', ...cacheExtra, evidence};
}

/** Root binding of a callee text (`r.jsx` -> `r`). */
export const calleeRoot = text => text.split('.')[0];

/**
 * Program text that defines the candidate-side factory and fragment. Classic-style JSX calls (type, props, ...children),
 * which is what esbuild emits for a custom factory, are converted to the reference's convention and routed into the
 * reference's own callee text, so the same stub or closure function observes them.
 */
export function normalizerSource(runtime) {
  if (!runtime || runtime.status !== 'modeled') return '';
  // Every local is `__sm_`-prefixed: the reference's own callee is a minified name (`p`, `k`, `key`...) that a plain local would shadow.
  if (runtime.style === 'classic') {
    return `function ${JSX_FRAGMENT_NAME}(){}\nfunction ${JSX_FACTORY_NAME}(__sm_t,__sm_p){var __sm_c=Array.prototype.slice.call(arguments,2);return ${runtime.jsx}(__sm_t,__sm_p,...__sm_c)}\n`;
  }
  return `function ${JSX_FRAGMENT_NAME}(){}\nfunction ${JSX_FACTORY_NAME}(__sm_t,__sm_p){var __sm_c=Array.prototype.slice.call(arguments,2),__sm_o={},__sm_h=false,__sm_k;` +
    `if(__sm_p!=null)for(var __sm_i in __sm_p)if(Object.prototype.hasOwnProperty.call(__sm_p,__sm_i)){if(__sm_i==='key'){__sm_h=true;__sm_k=__sm_p[__sm_i]}else __sm_o[__sm_i]=__sm_p[__sm_i]}` +
    `if(__sm_c.length===1)__sm_o.children=__sm_c[0];else if(__sm_c.length>1)__sm_o.children=__sm_c;` +
    `if(__sm_c.length>1)return __sm_h?${runtime.jsxs}(__sm_t,__sm_o,__sm_k):${runtime.jsxs}(__sm_t,__sm_o);return __sm_h?${runtime.jsx}(__sm_t,__sm_o,__sm_k):${runtime.jsx}(__sm_t,__sm_o)}\n`;
}

/**
 * Canonicalizing recording stub for element factories that are stubbed outside bindings. Same log line as the generic
 * stub (`[stub-call] name args`), but the arguments are serialized order-insensitively and handlers are `[fn]`, so
 * attribute order and arrow-vs-reference handlers are not observable; element placeholders (results of stub calls)
 * keep their identity. Defined after the stub prelude (it uses __mkStub and __stubCache).
 */
export const JSX_RECORDER = `function __jsxCanon(__x,__d){if(__d>8)return '[deep]';if(typeof __x==='function'){var __s;try{__s=__x.toJSON&&__x.toJSON()}catch(__e){}return typeof __s==='string'&&/\\(\\)\\]$/.test(__s)?__s:'[fn]'}` +
  `if(__x===null||typeof __x!=='object')return typeof __x==='symbol'?String(__x):__x;if(Array.isArray(__x))return __x.map(function(__v){return __jsxCanon(__v,__d+1)});` +
  `var __o={};Object.keys(__x).sort().forEach(function(__k){__o[__k]=__jsxCanon(__x[__k],__d+1)});return __o}\n` +
  `function __mkJsxRecorder(__n){var __f=function(){var __a=Array.prototype.slice.call(arguments).map(function(__v,__i){return __i===0&&typeof __v==='function'?'[fn]':__jsxCanon(__v,0)});console.log('[stub-call]',__n,JSON.stringify(__a));return __mkStub(__n+'()')};` +
  `return new Proxy(__f,{get:function(__t,__k){if(__k===Symbol.toPrimitive)return function(){return 0};if(__k==='then'||typeof __k==='symbol')return undefined;if(__k==='toJSON')return function(){return '[stub '+__n+']'};return __mkStub(__n+'.'+String(__k))},construct:function(){return __mkStub('new '+__n)},has:function(){return true}})}`;

/** Silent React Compiler memo-cache stand-in: allocates an N-slot array initialized to a unique sentinel object without logging stub calls. */
export const COMPILER_CACHE_STUB = `var __SM_MEMO_SENTINEL={__sm_memo_sentinel:true};function __mkCompilerCache(){return function(__n){var __a=new Array(__n);for(var __i=0;__i<__n;__i++)__a[__i]=__SM_MEMO_SENTINEL;return __a}}`;

/** Stub declarations for a program's stubbed outside names, with factory callees replaced by canonicalizing recorders. */
export function stubDeclarations(stubbed, runtime) {
  const recorded = new Set(runtime?.status === 'modeled' ? runtime.callees : []);
  const cacheCallees = new Set(runtime?.status === 'modeled' && Array.isArray(runtime.compilerCacheCallees) ? runtime.compilerCacheCallees : []);
  const lines = [];
  if (cacheCallees.size) lines.push(COMPILER_CACHE_STUB);
  for (const n of stubbed) {
    if (cacheCallees.has(n)) lines.push(`var ${n}=__mkCompilerCache();`);
    else if (recorded.has(n)) lines.push(`var ${n}=__mkJsxRecorder(${JSON.stringify(n)});`);
    else lines.push(`var ${n}=__mkStub(${JSON.stringify(n)});`);
  }
  // `e.jsx` where `e` is stubbed: prime the stub cache so the property read yields the recorder.
  for (const text of recorded) if (text.includes('.') && stubbed.includes(calleeRoot(text))) lines.push(`__stubCache.set(${JSON.stringify(text)},__mkJsxRecorder(${JSON.stringify(text)}));`);
  for (const text of cacheCallees) if (text.includes('.') && stubbed.includes(calleeRoot(text))) lines.push(`__stubCache.set(${JSON.stringify(text)},__mkCompilerCache());`);
  return lines.join('\n');
}
