/** Whole-Bundle Structural Restoration Orchestrator: the Node port of `structural_restorer.py`.
 *
 * The ONE canonical inference orchestrator powering `POST /v1/map` (sharing its exact cluster context
 * packs, prompts and JSON Schema with `research/` training):
 *   1. Layer 1: deterministic deobfuscation + AST/control-flow/JSX lifting (`structural-prepare`).
 *   2. Global indexing (`DomEventGraph`, `BundleContextEngine`, `LatentTypeRegistry`, `partitionBundle`,
 *      top-down `buildTranslationClusters`).
 *   3. Top-down bidirectional cluster-joint loop: the highest-priority dirty clusters are sampled
 *      (`buildClusterMessages` + `buildClusterRestorationSchema`), every unit is assessed
 *      (`structural-verify-unit` / `structural-apply-unit-renames`), weak units get a repair round, and
 *      verified names, `type_names` and `callee_hints` propagate to neighbouring clusters.
 *   4. Optional isolated runtime parity verification (`verify-runtime`).
 *   5. Multi-module source files + byte-accurate validated Source Map v3 (`structural-assemble`).
 *
 * The Node handlers run in-process (`local_rpc.mjs`); model calls that Python makes from thread pools
 * run concurrently here with the same limits, and their results are merged in the same order.
 */
import { buildClusterMessages, buildRepairMessage } from './cluster_prompt.mjs';
import { deriveBundleStem, runModuleArchitect, sanitizeModulePath } from './module_architect.mjs';
import { buildClusterRestorationSchema } from './guided_schema.mjs';
import { getRpcPool } from './local_rpc.mjs';
import {
  D, PY_WORD, firstChar, has, inc, isDict, isLowerChar, isUpperChar, len, mapLimit, mapSetdefault, mostCommon, or,
  own, put, pyCmp, pyFloatOf, pyInt, pyJsonCompact, pyJsonDumps, pyLen, pyLstrip, pySlice, pySorted, pyStr,
  pyStrip, reEscape, restChars, setdefault, truthy,
} from './py_semantics.mjs';

const W = PY_WORD;
const isStr = (v) => typeof v === 'string';
const isList = Array.isArray;
const dictOr = (v) => (truthy(v) ? v : {});
const listOr = (v) => (truthy(v) ? v : []);
const now = () => performance.now() / 1000;
const strOrEmpty = (v) => pyStr(or(v, ''));

function defaultVirtualPath(filename) {
  const parts = String(or(filename, 'app.js')).replace(/\\/g, '/').split('/');
  let stem = parts[parts.length - 1] || 'app.js';
  stem = stem.replace(/[^A-Za-z0-9_.-]+/g, '_');
  if (!['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx'].some((ext) => stem.endsWith(ext))) stem += '.js';
  return `src/${stem}`;
}

export const TIER_RANK = { original: 0, names_only: 1, partial: 2, tested: 3, proven: 4 };
const rankOf = (tier) => TIER_RANK[tier];

/** `partial` for a proven merge that kept the original structure in places. */
export function tierOf(assessment) {
  const a = assessment || {};
  return own(a, 'tier') === 'proven' && own(a, 'proof') === 'partial' ? 'partial' : (has(a, 'tier') ? a.tier : 'original');
}

const IDENT_RE = new RegExp(`[A-Za-z_$][${W}$]*`, 'gu');
const IDENT_FULL_RE = new RegExp(`^[A-Za-z_$][${W}$]*$`, 'u');
const findIdents = (s) => String(s).match(IDENT_RE) || [];
export const MAX_CONNECTED = 60;

const symbolPattern = (sym) => new RegExp(`(?<![A-Za-z0-9_$])${reEscape(sym)}(?![A-Za-z0-9_$])`, 'u');

/** The `structural-prepare` request for an asset. Training data is built from the same request. */
export function prepareRequest(code, {
  filename = 'app.js', page = null, screenshotPath = null, screenshotDataUrl = null, maxClusterUnits = 8, maxClusterChars = 3500,
} = {}) {
  const p = dictOr(page);
  const html = strOrEmpty(own(p, 'html'));
  const pageUrl = strOrEmpty(own(p, 'url'));
  const refDom = own(p, 'ref_dom');
  // Keep `ui_context` page-scoped (omit per-file `filename`) so `## Page & UI Context` stays
  // bit-for-bit identical across every cluster and every file on the page for KV prefix caching.
  const uiCtx = {};
  if (pageUrl) uiCtx.page_url = pageUrl;
  return {
    code,
    filename,
    default_virtual_path: defaultVirtualPath(filename),
    html,
    ui_context: uiCtx,
    ...(isDict(refDom) && truthy(refDom) ? { ref_dom: refDom } : {}),
    screenshot_path: screenshotPath ?? null,
    screenshot_data_url: screenshotDataUrl ?? null,
    max_cluster_units: maxClusterUnits,
    max_cluster_chars: maxClusterChars,
  };
}

/** The cluster pack as the model sees it on a visit (training rows use the first visit). */
export function promptPack(pack, {
  rewritten = null, calleeVotes = null, calleeVotesByUid = null, knownConnected = null, unitKnown = null,
  unitSpans = null, knownPropNames = null, inbox = null,
} = {}) {
  pack = { ...pack };
  const units = [];
  for (const u of listOr(pack.units)) {
    const uCopy = { ...u };
    if (truthy(rewritten) && has(rewritten, u.unit_id)) {
      uCopy.code = rewritten[u.unit_id];
      delete uCopy.elided_code;
      delete uCopy.literal_previews;
    }
    if (truthy(unitKnown)) {
      if (truthy(uCopy.caller_sites)) {
        const enrichedSites = [];
        for (let cs of uCopy.caller_sites) {
          if (isDict(cs) && has(unitKnown, cs.caller_id) && !truthy(cs.caller_restored_name)) {
            const rn = own(dictOr(own(unitKnown, cs.caller_id)), 'restored_name');
            if (truthy(rn)) cs = { ...cs, caller_restored_name: rn };
          }
          enrichedSites.push(cs);
        }
        uCopy.caller_sites = enrichedSites;
      }
      if (truthy(uCopy.caller_context_2hop)) {
        const enriched2hop = [];
        for (let h2 of uCopy.caller_context_2hop) {
          if (isDict(h2) && has(unitKnown, h2.via_caller_id) && !truthy(h2.via_caller_restored)) {
            const rn = own(dictOr(own(unitKnown, h2.via_caller_id)), 'restored_name');
            if (truthy(rn)) h2 = { ...h2, via_caller_restored: rn };
          }
          enriched2hop.push(h2);
        }
        uCopy.caller_context_2hop = enriched2hop;
      }
    }
    const votes = or(own(dictOr(calleeVotesByUid), u.unit_id), own(dictOr(calleeVotes), strOrEmpty(u.emitted_name)));
    if (truthy(votes)) {
      const [name, count] = mostCommon(votes.map((v) => v.name));
      const roles = votes.filter((v) => v.name === name && truthy(v.role)).map((v) => v.role);
      uCopy.incoming_top_down_hints = { name, role: roles.length ? roles[0] : null, votes: count, of: votes.length };
    }
    units.push(uCopy);
  }
  pack.units = units;
  // Only names this cluster mentions: the prompt does not grow with the bundle.
  const mentioned = new Set(findIdents(units.map((u) => strOrEmpty(u.code)).join(' ') + pyJsonDumps(
    [...units.map((u) => u.caller_sites ?? null), pack.external_callees_to_name ?? null],
  )));
  const connected = D(dictOr(pack.connected_names), dictOr(knownConnected));
  if (truthy(unitKnown) && truthy(unitSpans)) {
    const packUids = new Set(units.map((u) => u.unit_id));
    const packScopes = new Set([...packUids].filter((uid) => has(unitSpans, uid))
      .map((uid) => own(dictOr(own(unitSpans, uid)), 'scope') ?? null));
    const scopedCandidates = new Map();
    for (const uid of packUids) {
      const sp = dictOr(own(unitSpans, uid));
      const calleeExprs = dictOr(own(sp, 'callee_exprs'));
      for (const tid of listOr(own(sp, 'callee_ids'))) {
        if (!packUids.has(tid) && has(unitKnown, tid)) {
          const exprNm = own(calleeExprs, tid);
          const nm = or(exprNm, own(dictOr(own(unitSpans, tid)), 'name'));
          if (truthy(nm)) mapSetdefault(scopedCandidates, nm, new Set()).add(tid);
        }
      }
    }
    for (const [sid, sp] of Object.entries(unitSpans)) {
      if (packUids.has(sid) || !has(unitKnown, sid)) continue;
      if (packScopes.has(own(sp, 'scope') ?? null) && truthy(own(sp, 'name'))) mapSetdefault(scopedCandidates, sp.name, new Set()).add(sid);
    }
    for (const [nm, tids] of scopedCandidates) {
      if (tids.size === 1) put(connected, nm, unitKnown[[...tids][0]]);
    }
  }
  const isMentioned = (key) => {
    if (mentioned.has(key)) return true;
    const parts = findIdents(key);
    return parts.length > 0 && parts.every((part) => mentioned.has(part));
  };
  pack.connected_names = D(Object.fromEntries(Object.entries(connected).filter(([k]) => isMentioned(k)).slice(0, MAX_CONNECTED)));
  const props = listOr(pack.renamable_properties);
  const renamableKeys = new Set(props.filter((p) => isDict(p) && truthy(p.key)).map((p) => p.key));
  const renamableFams = new Set(props.filter((p) => isDict(p) && truthy(p.family)).map((p) => p.family));
  const propScope = new Set([...renamableKeys, ...renamableFams, ...mentioned]);
  const mergedProps = D(dictOr(pack.known_prop_names), dictOr(knownPropNames));
  if (truthy(mergedProps)) {
    pack.known_prop_names = D(Object.fromEntries(Object.entries(mergedProps).filter(([k]) => propScope.has(k)).slice(0, 32)));
  }
  pack.propagation_inbox = listOr(inbox).slice(-8);
  return pack;
}

const SUBTOK_RE = /[A-Z]?[a-z]+|[A-Z]+(?=[A-Z][a-z]|\p{Nd}|$)|\p{Nd}+/gu;
const subtoks = (ident) => (strOrEmpty(ident).match(SUBTOK_RE) || []).filter(Boolean).map((t) => t.toLowerCase());

function pairF1(a, b) {
  if (a === b) return 1.0;
  const ta = subtoks(a);
  const tb = subtoks(b);
  if (!ta.length || !tb.length) return 0.0;
  const ca = new Map();
  for (const t of ta) ca.set(t, (ca.get(t) || 0) + 1);
  const cb = new Map();
  for (const t of tb) cb.set(t, (cb.get(t) || 0) + 1);
  let ov = 0;
  for (const [t, n] of ca) if (cb.has(t)) ov += Math.min(n, cb.get(t));
  return (2.0 * ov) / (ta.length + tb.length);
}

/** Pick majority-vote or subtoken-F1 medoid across N candidate names (index 0 = greedy anchor). */
function consensusPick(names) {
  const clean = names.filter((n) => isStr(n) && truthy(pyStrip(n)));
  if (!clean.length) return '';
  if (clean.length === 1) return clean[0];
  const [topName, topCnt] = mostCommon(clean);
  if (topCnt * 2 > clean.length) return topName;
  let bestName = clean[0];
  let bestScore = -1.0;
  clean.forEach((cand, idx) => {
    let sc = 0;
    for (const other of clean) sc += pairF1(cand, other);
    sc += idx === 0 ? 0.05 : 0.0;
    if (sc > bestScore) {
      bestScore = sc;
      bestName = cand;
    }
  });
  return bestName;
}

const DISAMBIG_RE = /^[a-zA-Z_$][a-zA-Z0-9_$]{0,2}_[0-9]+$/u;
const MINIFIED_RE = /^(?:[a-zA-Z_$][a-zA-Z0-9_$]?|_0x[0-9a-f]{3,}|[$_][A-Za-z0-9]{0,2}\$?|[a-z0-9_]+_0x[0-9a-f]{3,}|__(?:globalObject|String|Array|Buffer|Uint8Array|TextDecoder))$/iu;
const JSCONFUSER_GIBBERISH_RE = /^(?=.{5,10}$)(?=.*[A-Z])(?=.*[a-z])(?:(?=.*[0-9])(?:[A-Za-z0-9_]*[0-9][A-Z]|[A-Za-z0-9_]*[A-Z][0-9]|[A-Z][a-z][0-9])|(?:[A-Za-z_]*[A-Z][a-z][A-Z][a-z][A-Z]|[A-Za-z_]*[a-z][A-Z][a-z][A-Z][A-Z]))/u;
const isMinifiedOrObf = (name) => MINIFIED_RE.test(name) || JSCONFUSER_GIBBERISH_RE.test(name);
const IDIOMATIC_TWO_CHAR_IDENTS = new Set(['id', 'el', 'ok', 'fn', 'cb', 'db', 'ui', 'dx', 'dy']);
const IDIOMATIC_LOOP_IDENTS = new Set(['i', 'j', 'k']);
const IDIOMATIC_COORD_IDENTS = new Set(['x', 'y', 'z']);
const IDIOMATIC_COUNT_IDENTS = new Set(['n']);
const IDIOMATIC_SHORT_IDENTS = new Set([
  ...IDIOMATIC_TWO_CHAR_IDENTS,
  ...IDIOMATIC_LOOP_IDENTS,
  ...IDIOMATIC_COORD_IDENTS,
  ...IDIOMATIC_COUNT_IDENTS,
]);
const COORD_HINT_RE = /\b(?:Math\.|clientX|clientY|pageX|pageY|offsetX|offsetY|width|height|left|top|dx|dy|translate|moveTo|lineTo|rect)\b|\.(?:x|y|z)\b/u;
const DOM_EVENT_OBJECT_HINT_RE = /\.(?:addEventListener|querySelector|querySelectorAll|getElementById|appendChild|classList|target|currentTarget|preventDefault)\b/u;
const COUNT_NUMERIC_HINT_RE = /(?:<=|>=|<|>|\+\+|--|\+=|-=|[+\-*/%]=?|===\s*0\b|!==\s*0\b|=\s*[01]\b)|\b(?:Math\.|Number|parseInt|parseFloat|Array)\b/u;

/** Return true if a 1-2 char binding is a standard idiomatic JS name that should NOT trigger
 * a wasteful Pass-2 repair call. Exact parity with `structural_restorer.py::is_idiomatic_short_binding`. */
export function isIdiomaticShortBinding(bid, binding = null, cand = null, { unitBindingIds = null } = {}) {
  if (!isStr(bid) || !IDIOMATIC_SHORT_IDENTS.has(bid)) return false;
  const rawRenames = isDict(cand) && isDict(own(cand, 'renames')) ? cand.renames : null;
  if (rawRenames && pyStrip(strOrEmpty(own(rawRenames, bid))) === bid) return true;

  const hint = strOrEmpty(own(dictOr(binding), 'hint'));
  const idsSet = unitBindingIds instanceof Set ? unitBindingIds : new Set(unitBindingIds || []);
  const esc = reEscape(bid);
  const isMemberOrCall = new RegExp(`\\b${esc}\\s*(?:\\.|\\()`, 'u').test(hint);

  if (IDIOMATIC_TWO_CHAR_IDENTS.has(bid)) {
    const hasRewriteCode = isDict(cand) && isStr(own(cand, 'code')) && Boolean(pyStrip(cand.code));
    if (hasRewriteCode) return true;
    if (idsSet.size < 20) return true;
    return false;
  }

  if (IDIOMATIC_LOOP_IDENTS.has(bid)) {
    const loopPat = new RegExp(
      `\\b${esc}\\s*(?:=\\s*0\\b|<=|>=|<|>|\\+\\+|--|\\+=|-=)|(?:\\+\\+|--)\\s*${esc}\\b|\\[\\s*${esc}\\s*\\]`,
      'u',
    );
    return loopPat.test(hint);
  }

  if (IDIOMATIC_COORD_IDENTS.has(bid)) {
    if (idsSet.has('x') && idsSet.has('y') && !DOM_EVENT_OBJECT_HINT_RE.test(hint)) return true;
    if (!isMemberOrCall) {
      if (COORD_HINT_RE.test(hint)) return true;
      if (new RegExp(`\\b${esc}\\s*[+\\-*/]|(?<!\\.)[+\\-*/]\\s*${esc}\\b`, 'u').test(hint)) return true;
    }
    return false;
  }

  if (IDIOMATIC_COUNT_IDENTS.has(bid)) {
    return !isMemberOrCall && COUNT_NUMERIC_HINT_RE.test(hint);
  }

  return false;
}
const isShortOrMinifiedProp = (name) => isStr(name) && Boolean(name) && name !== 'id' && (pyLen(name) <= 2 || isMinifiedOrObf(name));
const DOM_PROP_GROUND_RE = /\b(?:textContent|innerText|innerHTML|ariaLabel|placeholder|getAttribute|setAttribute|querySelector|getElementById|createElement|dataset)\b|aria-[a-z-]+/u;
const CONCRETE_LITERAL_VAL_RE = /^\s*(?:['"`]|-?\d|\b(?:true|false)\b|\[)/;

function scorePropClusterGrounding(pack, units, unitSpans, origK, uOccs, finfo) {
  const keyPat = new RegExp(`(?:^|[{,\\s])${reEscape(origK)}\\s*:\\s*([^,}\\n]{1,48})`, 'm');
  const touchUnits = truthy(uOccs)
    ? listOr(units).filter((u) => has(uOccs, u.unit_id))
    : listOr(units);
  let hasConcreteObjLit = false;
  let hasAnyObjLit = false;
  let hasDomGround = false;
  let hasExportOrAlias = truthy(own(finfo, 'alias_hint'));
  for (const u of touchUnits) {
    const code = strOrEmpty(or(own(dictOr(own(unitSpans, u.unit_id)), 'code'), own(u, 'code')));
    if (code) {
      const m = keyPat.exec(code);
      if (m) {
        hasAnyObjLit = true;
        if (CONCRETE_LITERAL_VAL_RE.test(m[1] || '')) hasConcreteObjLit = true;
      }
      if (!hasDomGround && DOM_PROP_GROUND_RE.test(code)) hasDomGround = true;
    }
    if (!hasDomGround && (listOr(own(u, 'dom_event_triggers')).length > 0 || listOr(own(u, 'inherited_dom_triggers')).length > 0)) {
      hasDomGround = true;
    }
    if (!hasExportOrAlias && listOr(own(u, 'exports')).length > 0) hasExportOrAlias = true;
  }
  let score = 0;
  if (hasConcreteObjLit) score += 4;
  else if (hasAnyObjLit) score += 2;
  if (hasDomGround) score += 1;
  if (hasExportOrAlias) score += 1;
  return score;
}

const WEBPACK_RUNTIME_GUARD_RES = [
  /\b(?:__webpack_require__|__webpack_modules__|__webpack_module_cache__|__webpack_exports__|webpackChunk[A-Za-z0-9_$]*)\b/,
  /\bObject\.defineProperty\s*\([^)]*['"]__esModule['"]/,
  /\bObject\.defineProperty\s*\(\s*(?:exports\b|[A-Za-z_$][A-Za-z0-9_$]*\.exports\b)/,
  /\bObject\.defineProperty\s*\([^;]*(?:\benumerable\s*:\s*(?:true|!0)\b[^;]*\bget\s*:|\bget\s*:[^;]*\benumerable\s*:\s*(?:true|!0)\b)/,
  /\bObject\.defineProperty\s*\([^;]*\bSymbol\.toStringTag\b[^;]*['"]Module['"]/,
  /\{\s*exports\s*:\s*\{\s*\}\s*\}[\s\S]*?\.exports\b/,
];

const HARD_CLUSTER_OBF_RES = [
  /\b_0x[0-9a-f]{3,}\b/i,
  /\bwhile\s*\(\s*(?:true|!0|1)\s*\)\s*\{[\s\S]{0,160}\bswitch\s*\(/,
  /\.split\(\s*['"]\|['"]\s*\)/,
];

function parsePositiveIntEnv(name, fallback = 1) {
  const raw = pyStrip(strOrEmpty(process.env[name]));
  if (!raw) return Math.max(1, pyInt(fallback));
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && String(parsed) === raw.replace(/^\+/, '') ? Math.max(1, parsed) : Math.max(1, pyInt(fallback));
}

/** Return true if a unit looks like webpack runtime / export-getter plumbing where `tested`-tier
 * differential fuzzing is unsafe and formal proof (`proven` tier) must be required instead. */
export function isWebpackRuntimeOrExportGetter(code) {
  if (!isStr(code) || !code) return false;
  return WEBPACK_RUNTIME_GUARD_RES.some((rx) => rx.test(code));
}

/** Return true when a cluster warrants Best-of-N verifier consensus sampling. */
export function isHardOrObfuscatedCluster(pack, { deobfuscated = false } = {}) {
  if (deobfuscated) return true;
  if (!isDict(pack)) return false;
  let totalBindings = 0;
  let minifiedBindings = 0;
  let gibberishBindings = 0;
  for (const u of listOr(own(pack, 'units'))) {
    if (!isDict(u)) continue;
    const code = strOrEmpty(own(u, 'code'));
    if (code && HARD_CLUSTER_OBF_RES.some((rx) => rx.test(code))) return true;
    const uid = strOrEmpty(own(u, 'unit_id'));
    const ids = dictOr(own(u, 'identifiers'));
    const ownName = own(ids, 'own');
    if (truthy(ownName) && !uid.includes('__top_')) {
      const sOwn = pyStr(ownName);
      totalBindings += 1;
      if (JSCONFUSER_GIBBERISH_RE.test(sOwn)) gibberishBindings += 1;
      if (isMinifiedOrObf(sOwn) || DISAMBIG_RE.test(sOwn)) minifiedBindings += 1;
    }
    for (const b of listOr(own(ids, 'ordered_bindings'))) {
      if (!isDict(b) || !truthy(own(b, 'id'))) continue;
      const bid = pyStr(b.id);
      totalBindings += 1;
      if (JSCONFUSER_GIBBERISH_RE.test(bid)) gibberishBindings += 1;
      if (isMinifiedOrObf(bid) || DISAMBIG_RE.test(bid)) minifiedBindings += 1;
    }
  }
  if (gibberishBindings >= 2) return true;
  if (minifiedBindings >= 10) return true;
  if (minifiedBindings >= 6 && totalBindings > 0 && (minifiedBindings / totalBindings) >= 0.70) return true;
  const renamableProps = listOr(own(pack, 'renamable_properties')).filter((p) => isDict(p) && truthy(own(p, 'key')));
  if (renamableProps.length >= 4 && minifiedBindings >= 4) return true;
  return false;
}

/** Compute effective sample count for a cluster given global and hard-cluster settings. */
export function clusterSampleCount(pack, { deobfuscated = false, consensusN = 1, hardClusterSamples = 1 } = {}) {
  const base = Math.max(1, pyInt(consensusN));
  const hard = Math.max(1, pyInt(hardClusterSamples));
  if (hard > base && isHardOrObfuscatedCluster(pack, { deobfuscated })) return hard;
  return base;
}
const WHOLE_CLASS_RE = new RegExp(`^(?:export\\s+(?:default\\s+)?)?(?:class\\s+(?!__SM_Class__(?![${W}]))|[A-Za-z_$][${W}$]*\\s*=\\s*(?:new\\s+)?class(?![${W}]))`, 'u');

const GENERIC_UNIT_NAMES = new Set([
  'fn', 'func', 'function', 'helper', 'util', 'utils', 'handler',
  'process', 'compute', 'calculate', 'calc', 'run', 'exec', 'execute',
  'action', 'callback', 'cb', 'item', 'data', 'obj',
  'val', 'value', 'result', 'wrapper', 'noop',
]);
const LOWER_RUNTIME = new Set([
  'createSignal', 'createMemo', 'createEffect', 'onMount', 'onCleanup',
  'createContext', 'useContext', 'batch', 'untrack',
  'useState', 'useEffect', 'useMemo', 'useCallback', 'useRef', 'styled',
]);

const renameCount = (a) => len(own(a, 'local_renames') || {}) + len(own(a, 'own_renames') || {});
const isTimeout = (error) => error?.name === 'TimeoutError' || error?.name === 'ConnectionError' || error?.code === 'ECONNRESET' || error?.code === 'ETIMEDOUT';
const emptySample = () => ({ parsed: {}, raw: '', prompt_tokens: 0, tokens: 0 });

/** Whole-bundle top-down cluster-joint structural restoration -> validated Source Map v3. */
export class StructuralRestorer {
  /** `indexes`: resolvers of known units (`unit_fingerprint.createResolver` specs): library index
   * files, recovery caches, remote index services. A spec with `publish: true` receives the units
   * this restorer proves or tests. */
  constructor(client, {
    rpcPool = null, maxTokens = 8192, maxClusterUnits = 8, maxClusterChars = 3500, maxRevisits = 2, maxRepairs = 1,
    allowTested = true, temperature = 0.0, indexes = null, clusterMode = null,
  } = {}) {
    this.client = client;
    this.indexes = [...listOr(indexes)];
    this.rpc = rpcPool || getRpcPool();
    this.maxTokens = pyInt(maxTokens);
    this.maxClusterUnits = Math.max(1, pyInt(maxClusterUnits));
    this.maxClusterChars = Math.max(2000, pyInt(maxClusterChars));
    this.maxRevisits = Math.max(1, pyInt(maxRevisits));
    this.maxRepairs = Math.max(0, pyInt(maxRepairs));
    this.allowTested = Boolean(allowTested);
    this.temperature = pyFloatOf(temperature);
    this.useGuided = Boolean(client?.guidedDecoding ?? client?.guided_decoding ?? false);
    const rawMode = pyStrip(String(or(clusterMode, or(process.env.SOURCEMEDIC_CLUSTER_MODE, 'auto')))).toLowerCase();
    this.clusterMode = ['auto', 'rewrite', 'rename_manifest'].includes(rawMode) ? rawMode : 'auto';
  }

  _effectiveClusterMode(pack) {
    if (this.clusterMode === 'rename_manifest') return 'rename_manifest';
    if (this.clusterMode === 'rewrite') return 'rewrite';
    // Unified `auto` mode: compact `rename_manifest` up front when a cluster has long elided
    // literals, top-level `__top_*` chunks or whole classes; `rewrite` everywhere else (repairs fall
    // back to `rename_manifest` for units that drift or leave minified bindings untouched).
    for (const u of listOr(pack.units)) {
      const codeS = pyLstrip(strOrEmpty(u.code));
      const isWholeClass = WHOLE_CLASS_RE.test(codeS);
      if (truthy(u.elide_map) || strOrEmpty(u.unit_id).includes('__top_') || isWholeClass) return 'rename_manifest';
    }
    return 'rewrite';
  }

  async _sample(messages, unitIds, pack, screenshotPath, { mode = 'rewrite', temperature = null, numSamples = 1 } = {}) {
    const samples = await this._sampleMany(messages, unitIds, pack, screenshotPath, { mode, temperature, numSamples });
    return samples.length ? samples[0] : emptySample();
  }

  async _sampleMany(messages, unitIds, pack, screenshotPath, { mode = 'rewrite', temperature = null, numSamples = 1 } = {}) {
    const unitBindings = {};
    for (const u of listOr(pack.units)) {
      if (!isDict(u) || !truthy(u.unit_id)) continue;
      put(unitBindings, pyStr(u.unit_id), listOr(own(dictOr(u.identifiers), 'ordered_bindings'))
        .filter((b) => isDict(b) && truthy(b.id)).map((b) => pyStr(b.id)));
    }
    const schema = this.useGuided
      ? buildClusterRestorationSchema({
        unitIds,
        latentTypeIds: listOr(pack.latent_types).map((t) => t.id),
        calleeSymbols: listOr(pack.external_callees_to_name).map((c) => c.emitted),
        propertyFamilies: listOr(pack.renamable_properties).filter((p) => isDict(p) && truthy(p.family)).map((p) => p.family),
        unitBindings: mode === 'rename_manifest' ? unitBindings : null,
        mode,
      })
      : null;
    const requested = new Set(unitIds);
    let unitChars = 0;
    for (const u of listOr(pack.units)) {
      if (requested.has(u.unit_id)) unitChars += pyLen(strOrEmpty(or(u.elided_code, u.code)));
    }
    let totalBindings = 0;
    for (const uid of unitIds) totalBindings += len(listOr(own(unitBindings, pyStr(uid))));
    const callMaxTokens = mode === 'rename_manifest'
      ? Math.min(this.maxTokens, Math.max(3584, 512 * unitIds.length + 28 * totalBindings + 1800))
      : Math.min(this.maxTokens, Math.max(2560, Math.trunc(unitChars * 1.5) + 1800));
    const effTemp = temperature === null ? this.temperature : pyFloatOf(temperature);
    let samples;
    try {
      samples = await this.client.sampleJson({
        messages,
        jsonSchema: schema,
        imagePath: screenshotPath ?? null,
        temperature: effTemp,
        maxTokens: callMaxTokens,
        numSamples: Math.max(1, pyInt(numSamples)),
      });
    } catch (error) {
      if (isTimeout(error)) return [emptySample()];
      throw error;
    }
    const out = [];
    for (const s of listOr(samples)) {
      const rawParsed = isDict(own(s, 'parsed')) ? s.parsed : {};
      const parsed = { ...rawParsed };
      for (const dictKey of ['units', 'property_names', 'callee_hints', 'type_names']) {
        const val = own(parsed, dictKey);
        if (val !== undefined && val !== null && !isDict(val)) put(parsed, dictKey, {});
      }
      if (isDict(own(parsed, 'units'))) {
        const cleanUnits = D();
        for (const [uk, uv] of Object.entries(parsed.units)) {
          if (isDict(uv)) {
            const uCopy = { ...uv };
            for (const subKey of ['renames', 'prop_renames']) {
              const subVal = own(uCopy, subKey);
              if (subVal !== undefined && subVal !== null && !isDict(subVal)) put(uCopy, subKey, {});
            }
            put(cleanUnits, uk, uCopy);
          } else {
            put(cleanUnits, uk, uv);
          }
        }
        put(parsed, 'units', cleanUnits);
      }
      out.push({
        parsed,
        raw: pyStr(or(own(s, 'raw'), pyJsonDumps(parsed))),
        prompt_tokens: pyInt(or(own(s, 'prompt_tokens'), 0)),
        tokens: pyInt(or(own(s, 'tokens'), 0)),
      });
    }
    return out.length ? out : [emptySample()];
  }

  _unitAllowsUnusedParamRenames(unit) {
    return Boolean(
      truthy(own(unit, 'caller_sites'))
      || truthy(own(unit, 'caller_context_2hop'))
      || truthy(own(unit, 'caller_arg_shapes'))
      || truthy(own(unit, 'dom_event_triggers'))
      || truthy(own(unit, 'inherited_dom_triggers'))
      || truthy(own(unit, 'similar_known'))
    );
  }

  async _assess(unit, original, candidate, { renamableKeys = null, allowUnusedParamRenames = null } = {}) {
    const allowUnused = allowUnusedParamRenames !== null
      ? Boolean(allowUnusedParamRenames)
      : this._unitAllowsUnusedParamRenames(unit);
    const candCode = isDict(candidate) ? own(candidate, 'code') : (isStr(candidate) ? candidate : null);
    const candRenames = isDict(candidate) && isDict(own(candidate, 'renames')) ? candidate.renames : null;
    const blankCode = !isStr(candCode) || !truthy(pyStrip(candCode));
    const internalFailure = (v) => ({
      tier: 'original', code: original, verified_code: original, own_renames: {}, callee_proposals: {},
      local_renames: {}, rejected_names: {}, issues: [{ kind: 'internal', message: pyStr(own(v, 'error') ?? null) }],
      feedback: '',
    });
    if (blankCode && (candRenames !== null || (isDict(candidate) && truthy(own(candidate, 'restored_name'))))) {
      const req = {
        unit_id: unit.unit_id,
        orig_code: original,
        allow_unused_param_renames: allowUnused,
        manifest: {
          restored_name: own(candidate, 'restored_name') ?? null,
          renames: or(candRenames, {}),
          prop_renames: isDict(own(candidate, 'prop_renames')) ? candidate.prop_renames : {},
        },
      };
      if (renamableKeys !== null) req.renamable_keys = renamableKeys;
      const v = await this.rpc.call('structural-apply-unit-renames', req);
      if (!truthy(own(v, 'ok'))) return internalFailure(v);
      v.summary = isDict(candidate) ? (own(candidate, 'summary') ?? null) : null;
      return v;
    }
    if (blankCode) {
      const message = 'No code or rename manifest was returned for this unit.';
      return {
        tier: 'original', code: original, verified_code: original, own_renames: {}, callee_proposals: {},
        local_renames: {}, rejected_names: {}, issues: [{ kind: 'missing', message }],
        feedback: `### ${pyStr(unit.unit_id)} (original)\n- ${message}`,
      };
    }
    const disallowTested = isWebpackRuntimeOrExportGetter(original) || isWebpackRuntimeOrExportGetter(candCode);
    const req = {
      unit_id: unit.unit_id,
      orig_code: original,
      cand_code: candCode,
      allow_tested: Boolean(this.allowTested && !disallowTested),
      allow_unused_param_renames: allowUnused,
    };
    if (renamableKeys !== null) req.renamable_keys = renamableKeys;
    let v = await this.rpc.call('structural-verify-unit', req);
    if (!truthy(own(v, 'ok'))) return internalFailure(v);
    if (disallowTested && tierOf(v) === 'tested') {
      const vc = own(v, 'verified_code');
      const fallbackCode = (isStr(vc) && vc && vc !== own(v, 'code')) ? vc : original;
      const hasNames = Boolean(
        truthy(own(v, 'local_renames')) || truthy(own(v, 'own_renames'))
        || truthy(own(v, 'callee_proposals')) || truthy(own(v, 'prop_proposals')),
      );
      v = {
        ...v,
        tier: hasNames ? 'names_only' : 'original',
        proof: null,
        code: fallbackCode,
        verified_code: fallbackCode,
      };
      delete v.tested;
    }
    v.summary = isDict(candidate) ? (own(candidate, 'summary') ?? null) : null;
    return v;
  }

  /** Run whole-bundle structural restoration on `code` and build a validated Source Map v3.
   *
   * `prior` ({code, source_map}) is a previous build of the same asset and its map: units the new
   * build did not change take their previous recovery when it verifies, without a model call. A lone
   * asset is not closed: its exports and chunks may be used by code it does not see. */
  async restoreAsset(code, {
    filename = 'app.js', page = null, screenshotPath = null, screenshotDataUrl = null, verifyParity = false,
    parityHarness = '', functionProbes = null, prior = null, modulePlan = null, priorityModuleId = null,
  } = {}) {
    const ctx = await this.recoverAsset(code, { filename, page, screenshotPath, screenshotDataUrl, prior, modulePlan, priorityModuleId });
    if (!truthy(ctx.ok)) return ctx;
    const assembled = await this.rpc.call('structural-assemble', ctx.assemble);
    return this._complete(ctx, assembled, { verifyParity, parityHarness, functionProbes });
  }

  /** Restore every script of one app together with whole-page context and cross-file belief
   * propagation: prepare every editable asset, analyse the page (`app-analyze-context`), recover the
   * files in consumer-first waves propagating names, hints, property names and DOM triggers, refine
   * consumers from their providers' names, rename shared classic globals jointly
   * (`app-global-rename`) and property families across files (`app-property-plan`), assemble. */
  async restoreApp(assets, {
    page = null, screenshotPath = null, screenshotDataUrl = null, readOnly = null, workers = 4,
  } = {}) {
    readOnly = listOr(readOnly).filter((r) => isDict(r) && truthy(own(r, 'code')));
    const htmlStr = strOrEmpty(own(dictOr(page), 'html'));

    const prepOne = (a) => this.rpc.call('structural-prepare', {
      ...prepareRequest(a.code, {
        filename: or(own(a, 'filename'), 'app.js'),
        page,
        screenshotPath,
        screenshotDataUrl,
        maxClusterUnits: this.maxClusterUnits,
        maxClusterChars: this.maxClusterChars,
      }),
      indexes: this.indexes,
      ...(truthy(own(a, 'prior')) ? { prior: a.prior } : {}),
    });
    const preps = await mapLimit(assets, Math.max(1, Math.min(workers, assets.length || 1)), prepOne);

    // Page-wide pre-analysis across all lifted editable scripts + read-only scripts + page HTML.
    const appFiles = [
      ...assets.map((a, i) => ({
        code: truthy(preps[i].ok) ? preps[i].lifted_code : a.code,
        path: or(own(a, 'filename'), `asset_${i}.js`),
        editable: truthy(preps[i].ok),
      })),
      ...readOnly.map((r, j) => ({ code: r.code, path: or(own(r, 'filename'), `inline_${j}.js`), editable: false })),
    ];
    const unitSpansByFile = [
      ...assets.map((_, i) => (truthy(preps[i].ok) ? or(preps[i].unit_spans, {}) : {})),
      ...readOnly.map(() => ({})),
    ];
    const appCtx = appFiles.length > 1
      ? await this.rpc.call('app-analyze-context', { files: appFiles, unit_spans_by_file: unitSpansByFile, html: htmlStr })
      : {};
    const appProps = truthy(own(appCtx, 'ok')) ? or(appCtx.properties, {}) : {};
    const appGraph = truthy(own(appCtx, 'ok')) ? or(appCtx.graph, {}) : {};
    const appFamilies = listOr(own(appProps, 'families'));
    const byFileUnitProps = listOr(own(appProps, 'byFileUnit'));
    const crossCallersByFile = listOr(own(appGraph, 'cross_file_callers'));
    const crossCallersByUidByFile = listOr(own(appGraph, 'cross_file_callers_by_uid'));
    const providerPreviewsByFile = listOr(own(appGraph, 'provider_previews_by_file'));
    const esLinks = listOr(own(appGraph, 'es_links'));
    const sharedEditableGlobals = listOr(own(appGraph, 'shared_editable_globals'));
    const sharedGlobalNames = new Set(sharedEditableGlobals.filter((g) => isDict(g) && truthy(g.name)).map((g) => g.name));
    const readonlyGlobals = new Set(listOr(own(appGraph, 'readonly_globals')));
    const fileWaves = or(own(appGraph, 'file_waves'), [assets.map((_, i) => i).filter((i) => truthy(preps[i].ok))]);

    // Cross-file belief state propagated across waves (consumers -> providers -> consumer refinement).
    const ctxs = assets.map((_, i) => ({ ok: false, error: or(preps[i].error, 'structural_prepare_failed') }));
    const appKnownSymbols = D();
    const appCalleeVotesByFile = new Map();
    const appCalleeVotesByFileUid = new Map();
    const appDomTriggersByFile = new Map();
    const appDomTriggersByFileUid = new Map();
    const appKnownProps = D();
    const appInboxNotes = [];
    const appConsumerInboxByFile = new Map();
    const linksByConsumer = new Map();
    for (const lk of esLinks) mapSetdefault(linksByConsumer, pyInt(lk.consumer_file), []).push(lk);
    const declFilesByGlobal = D();
    for (const g of sharedEditableGlobals) {
      if (isDict(g) && truthy(g.name)) put(declFilesByGlobal, g.name, listOr(g.declaring_files).map((fi) => pyInt(fi)));
    }
    const fileVotes = (m, fi) => mapSetdefault(m, fi, D());

    const recoverOne = async (i) => {
      const a = assets[i];
      const mergedInbox = [...appInboxNotes.slice(-6), ...(appConsumerInboxByFile.get(i) || []).slice(-4)].slice(-8);
      return [i, await this.recoverAsset(a.code, {
        filename: or(own(a, 'filename'), 'app.js'),
        page,
        screenshotPath,
        screenshotDataUrl,
        prior: own(a, 'prior') ?? null,
        modulePlan: own(a, 'module_plan') ?? null,
        priorityModuleId: own(a, 'priority_module_id') ?? null,
        prep: preps[i],
        externalConnected: D(appKnownSymbols),
        externalCalleeVotes: D(appCalleeVotesByFile.get(i) || {}),
        externalCalleeVotesByUid: D(appCalleeVotesByFileUid.get(i) || {}),
        externalPropNames: D(appKnownProps),
        externalPropFamilies: appFamilies,
        externalByUnitProps: i < byFileUnitProps.length ? byFileUnitProps[i] : null,
        crossFileCallers: i < crossCallersByFile.length ? crossCallersByFile[i] : null,
        crossFileCallersByUid: i < crossCallersByUidByFile.length ? crossCallersByUidByFile[i] : null,
        crossFileProviderPreviews: i < providerPreviewsByFile.length ? providerPreviewsByFile[i] : null,
        crossFileDomTriggers: appDomTriggersByFile.get(i) ?? null,
        crossFileDomTriggersByUid: appDomTriggersByFileUid.get(i) ?? null,
        externalInbox: mergedInbox,
      })];
    };

    for (const wave of fileWaves) {
      const validWave = wave.filter((i) => i >= 0 && i < assets.length && truthy(preps[i].ok));
      if (!validWave.length) continue;
      const waveOut = await mapLimit(validWave, Math.max(1, Math.min(workers, validWave.length)), recoverOne);
      for (const [i, c] of waveOut) {
        ctxs[i] = c;
        if (!truthy(c.ok)) continue;
        const fname = or(own(assets[i], 'filename'), `asset_${i}.js`);
        // 1. Propagate verified shared-global and exported names across files.
        for (const [sym, rec] of Object.entries(dictOr(c.discovered_symbols))) {
          if (!isDict(rec) || !truthy(own(rec, 'restored_name'))) continue;
          if (sharedGlobalNames.has(sym)) {
            setdefault(appKnownSymbols, sym, rec);
            for (const declFi of listOr(own(declFilesByGlobal, sym))) {
              if (declFi !== i) {
                setdefault(fileVotes(appCalleeVotesByFile, declFi), sym, [])
                  .push({ name: rec.restored_name, role: or(own(rec, 'summary'), `from ${pyStr(fname)}`) });
              }
            }
            appInboxNotes.push({ from_file: fname, symbol: sym, restored_name: rec.restored_name });
          }
        }
        // 2. Propagate consumer `callee_hints` across ES/Webpack import edges & shared globals into
        //    provider files (keyed by exact `provider_unit_id` when available).
        for (const [sym, votes] of Object.entries(dictOr(c.discovered_callee_hints))) {
          if (!truthy(votes)) continue;
          if (sharedGlobalNames.has(sym)) {
            for (const declFi of listOr(own(declFilesByGlobal, sym))) {
              if (declFi !== i) setdefault(fileVotes(appCalleeVotesByFile, declFi), sym, []).push(...votes);
            }
          }
          for (const lk of linksByConsumer.get(i) || []) {
            if (own(lk, 'consumer_local') === sym && truthy(own(lk, 'provider_local'))) {
              const provFi = pyInt(lk.provider_file);
              const provUid = own(lk, 'provider_unit_id');
              if (truthy(provUid)) setdefault(fileVotes(appCalleeVotesByFileUid, provFi), provUid, []).push(...votes);
              else setdefault(fileVotes(appCalleeVotesByFile, provFi), lk.provider_local, []).push(...votes);
            }
          }
        }
        // 3. Propagate cross-file property names so downstream files converge on the same key names.
        for (const [k, v] of Object.entries(dictOr(c.discovered_props))) {
          if (isStr(v) && truthy(pyStrip(v))) setdefault(appKnownProps, k, v);
        }
        // 4. Propagate named domain structs to later waves' inbox.
        for (const [tid, trec] of Object.entries(own(dictOr(own(dictOr(c.assemble), 'type_registry')), 'types') || {})) {
          if (isDict(trec) && truthy(own(trec, 'name'))) appInboxNotes.push({ from_file: fname, type: tid, name: trec.name });
        }
        // 5. Propagate DOM/UI event triggers across ES/Webpack links and shared globals into provider files.
        for (const [sym, trigList] of Object.entries(dictOr(c.discovered_callee_dom_triggers))) {
          if (!truthy(trigList)) continue;
          const tagged = (tr) => ({ ...tr, via_caller: pyStrip(`[${pyStr(fname)}] ${strOrEmpty(own(tr, 'via_caller'))}`) });
          if (sharedGlobalNames.has(sym)) {
            for (const declFi of listOr(own(declFilesByGlobal, sym))) {
              if (declFi !== i) {
                const dst = setdefault(fileVotes(appDomTriggersByFile, declFi), sym, []);
                for (const tr of trigList) dst.push(tagged(tr));
              }
            }
          }
          for (const lk of linksByConsumer.get(i) || []) {
            if ((own(lk, 'consumer_local') === sym || own(lk, 'consumer_var') === sym) && truthy(own(lk, 'provider_local'))) {
              const provFi = pyInt(lk.provider_file);
              const provUid = own(lk, 'provider_unit_id');
              const dst = truthy(provUid)
                ? setdefault(fileVotes(appDomTriggersByFileUid, provFi), provUid, [])
                : setdefault(fileVotes(appDomTriggersByFile, provFi), lk.provider_local, []);
              for (const tr of trigList) dst.push(tagged(tr));
            }
          }
        }
        // 6. Propagate concise consumer->provider domain & import usage clues into linked shared/provider chunks.
        const consumerLinks = linksByConsumer.get(i) || [];
        if (consumerLinks.length) {
          const byProv = new Map();
          for (const lk of consumerLinks) {
            const provFi = pyInt(lk.provider_file);
            if (provFi !== i) mapSetdefault(byProv, provFi, []).push(lk);
          }
          if (byProv.size) {
            const WP_RUNTIME_NOISE = new Set([
              '__webpack_exports__', '__webpack_module_cache__', '__webpack_modules__', '__webpack_require__',
              'chunkLoadingGlobal', 'deferred', 'deferredModules', 'checkDeferredModules', 'installedChunks',
              'webpackJsonpCallback', 'webpackModules', 'webpackModuleCache', 'webpackRequire',
              'hasOwnProp', 'defineExports',
            ]);
            const isDomainSym = (rn) => pyLen(rn) >= 3 && !isMinifiedOrObf(rn) && !WP_RUNTIME_NOISE.has(rn) && !rn.startsWith('__webpack_');
            const symSet = new Set();
            for (const rec of Object.values(dictOr(c.unit_known))) {
              const rn = pyStrip(strOrEmpty(own(dictOr(rec), 'restored_name')));
              if (isDomainSym(rn)) symSet.add(rn);
            }
            for (const rec of Object.values(dictOr(c.discovered_symbols))) {
              const rn = pyStrip(strOrEmpty(own(dictOr(rec), 'restored_name')));
              if (isDomainSym(rn)) symSet.add(rn);
            }
            const consumerSymbols = pySorted(symSet).slice(0, 8);
            const consumerModules = [];
            for (const m of listOr(own(dictOr(c.assemble), 'modules'))) {
              const mSum = pyStrip(strOrEmpty(own(dictOr(m), 'summary')));
              const mPath = pyStrip(strOrEmpty(own(dictOr(m), 'path')));
              if (mSum && mPath && consumerModules.length < 3) {
                consumerModules.push({ path: mPath, summary: mSum.slice(0, 100) });
              }
            }
            const cHints = dictOr(c.discovered_callee_hints);
            const cPacks = dictOr(c.packs_by_cid);
            const cUnitKnown = dictOr(c.unit_known);
            for (const provFi of [...byProv.keys()].sort((a, b) => a - b)) {
              const pLinks = byProv.get(provFi);
              const importsUsed = [];
              const seenImp = new Set();
              const refSyms = new Set();
              for (const lk of pLinks) {
                const cLocal = strOrEmpty(own(lk, 'consumer_local'));
                const cVar = strOrEmpty(own(lk, 'consumer_var'));
                if (cLocal) refSyms.add(cLocal);
                if (cVar) refSyms.add(cVar);
                const sig = `${strOrEmpty(own(lk, 'exported'))}|${strOrEmpty(own(lk, 'provider_local'))}|${cLocal}|${strOrEmpty(own(lk, 'webpack_mod_id'))}`;
                if (seenImp.has(sig) || importsUsed.length >= 8) continue;
                seenImp.add(sig);
                let nsHint = null;
                if (cVar && has(cHints, cVar)) {
                  const votes = listOr(cHints[cVar]);
                  const cands = votes.map((v) => pyStrip(strOrEmpty(isDict(v) ? own(v, 'name') : v))).filter((n) => pyLen(n) >= 3 && IDENT_FULL_RE.test(n));
                  if (cands.length) nsHint = cands[0];
                }
                importsUsed.push({
                  exported: own(lk, 'exported') ?? null,
                  provider_local: own(lk, 'provider_local') ?? null,
                  imported_as: cLocal || null,
                  ...(truthy(own(lk, 'provider_unit_id')) ? { provider_unit_id: lk.provider_unit_id } : {}),
                  ...(truthy(own(lk, 'webpack_mod_id')) ? { webpack_mod_id: lk.webpack_mod_id } : {}),
                  ...(nsHint ? { namespace_hint: nsHint } : {}),
                });
              }
              const refPats = [...refSyms].map((s) => symbolPattern(s));
              const consumerCallers = [];
              const seenCallers = new Set();
              for (const cid of pySorted(Object.keys(cPacks))) {
                const pk = cPacks[cid];
                for (const u of listOr(own(pk, 'units'))) {
                  const uid = own(u, 'unit_id');
                  const rec = dictOr(own(cUnitKnown, uid));
                  const rn = pyStrip(strOrEmpty(own(rec, 'restored_name')));
                  if (!isDomainSym(rn) || seenCallers.has(rn)) continue;
                  const outer = new Set(listOr(own(dictOr(own(u, 'identifiers')), 'outer_refs')));
                  const codeStr = strOrEmpty(own(u, 'code'));
                  const touches = [...refSyms].some((s) => outer.has(s)) || refPats.some((pat) => pat.test(codeStr));
                  if (!touches) continue;
                  seenCallers.add(rn);
                  const sum = pyStrip(strOrEmpty(own(rec, 'summary')));
                  consumerCallers.push({ unit: rn, ...(sum ? { summary: sum.slice(0, 100) } : {}) });
                  if (consumerCallers.length >= 4) break;
                }
                if (consumerCallers.length >= 4) break;
              }
              if (consumerSymbols.length || consumerModules.length || consumerCallers.length || importsUsed.length) {
                mapSetdefault(appConsumerInboxByFile, provFi, []).push({
                  direction: 'consumer_to_provider',
                  from_file: fname,
                  ...(consumerSymbols.length ? { consumer_symbols: consumerSymbols } : {}),
                  ...(consumerModules.length ? { consumer_modules: consumerModules } : {}),
                  ...(consumerCallers.length ? { consumer_callers: consumerCallers } : {}),
                  ...(importsUsed.length ? { imports_used: importsUsed } : {}),
                });
              }
            }
          }
        }
      }
    }

    // Bidirectional Pass 2 (providers -> consumers): synchronize mangled ESM import locals with the
    // providers' verified names and refine consumer clusters that reference them.
    if (esLinks.length) {
      for (const [consumerFi, links] of linksByConsumer) {
        const cCtx = consumerFi >= 0 && consumerFi < ctxs.length ? ctxs[consumerFi] : null;
        if (!truthy(cCtx) || !truthy(cCtx.ok)) continue;
        const resolvedImports = D();
        const wpNamespaces = D();
        const esmSyncRenames = D();
        for (const lk of links) {
          const provFi = pyInt(lk.provider_file);
          const pCtx = provFi >= 0 && provFi < ctxs.length ? ctxs[provFi] : null;
          if (!truthy(pCtx) || !truthy(pCtx.ok)) continue;
          const provUid = own(lk, 'provider_unit_id');
          const provLocal = strOrEmpty(own(lk, 'provider_local'));
          let provRec = null;
          if (truthy(provUid)) provRec = own(dictOr(pCtx.unit_known), provUid) ?? null;
          if (!truthy(provRec) && provLocal) provRec = own(dictOr(pCtx.discovered_symbols), provLocal) ?? null;
          const rname = pyStrip(strOrEmpty(own(dictOr(provRec), 'restored_name')));
          if (pyLen(rname) < 3 || rname === provLocal || !IDENT_FULL_RE.test(rname)) continue;
          const pFname = or(own(assets[provFi], 'filename'), `asset_${provFi}.js`);
          const cLocal = strOrEmpty(own(lk, 'consumer_local'));
          const cVar = strOrEmpty(own(lk, 'consumer_var'));
          const summary = own(dictOr(provRec), 'summary');
          if (cLocal) {
            put(resolvedImports, cLocal, {
              restored_name: rname,
              from_file: pFname,
              ...(truthy(own(lk, 'webpack_mod_id')) ? { webpack_mod_id: lk.webpack_mod_id } : {}),
              ...(truthy(summary) ? { summary } : {}),
            });
          }
          if (truthy(own(lk, 'webpack_mod_id')) && cVar) {
            const ns = setdefault(wpNamespaces, cVar, {
              kind: 'webpack_module_namespace',
              from_file: pFname,
              webpack_mod_id: lk.webpack_mod_id,
              exports: D(),
            });
            put(ns.exports, strOrEmpty(own(lk, 'exported')), rname);
          } else if (!truthy(own(lk, 'webpack_mod_id')) && cLocal && pyLen(cLocal) <= 2) {
            let syncName = rname;
            if (isUpperChar(firstChar(cLocal)) && isLowerChar(firstChar(syncName))) syncName = firstChar(syncName).toUpperCase() + restChars(syncName);
            put(esmSyncRenames, cLocal, syncName);
          }
        }

        // 1) Synchronize mangled ESM import local bindings from verified provider names (rank 3 beats Wave-1 guesses).
        if (truthy(esmSyncRenames)) {
          const symMap = cCtx.symbol_renames_map;
          if (isDict(symMap)) {
            for (const [origImp, syncName] of Object.entries(esmSyncRenames)) {
              const key = `imp_sync|${origImp}`;
              put(symMap, key, { key, unit: null, from: origImp, to: syncName, rank: 3 });
            }
            cCtx.assemble.symbol_renames = Object.values(symMap);
          }
        }

        // 2) Targeted Pass-2 consumer refinement with verified provider export names.
        const mergedResolved = D(resolvedImports, wpNamespaces);
        if (truthy(mergedResolved)) {
          await this._refineConsumerFromProviders(cCtx, { resolvedImports: mergedResolved, appKnownProps, screenshotPath });
        }
      }
    }

    // Keep read-only globals AND editable shared globals frozen during per-file assembly so no single
    // file diverges unilaterally; editable shared globals are renamed jointly right below.
    const texts = [...assets.map((a, i) => (truthy(ctxs[i].ok) ? ctxs[i].lifted_code : a.code)), ...readOnly.map((r) => r.code)];
    const shared = [];
    for (const t of texts) shared.push(await this.rpc.call('script-globals', { code: t }));
    const names = shared.map((g) => new Set([...listOr(own(g, 'declared')), ...listOr(own(g, 'free'))]));
    const prepared = new Map();
    for (let i = 0; i < ctxs.length; i++) {
      const c = ctxs[i];
      if (!truthy(c.ok)) continue;
      let foreign = null;
      if (names.length > 1) {
        foreign = new Set();
        names.forEach((n, j) => { if (j !== i) for (const x of n) foreign.add(x); });
        for (const g of readonlyGlobals) foreign.add(g);
      } else if (readonlyGlobals.size) {
        foreign = new Set(readonlyGlobals);
      }
      c.assemble.foreign_globals = foreign !== null ? pySorted(foreign) : null;
      const prepAsm = await this.rpc.call('structural-assemble-prepare', c.assemble);
      if (truthy(own(prepAsm, 'ok'))) prepared.set(i, prepAsm);
    }

    // Jointly rename editable shared classic globals across ALL editable files atomically.
    let sharedGlobalApplied = {};
    if (sharedGlobalNames.size && prepared.size >= 2) {
      const votesByGlobal = new Map();
      const vote = (orig, to, rk) => {
        const bucket = mapSetdefault(votesByGlobal, orig, new Map());
        const [prevRk, prevCnt] = bucket.get(to) || [-1, 0];
        bucket.set(to, [Math.max(prevRk, rk), prevCnt + 1]);
      };
      ctxs.forEach((c, i) => {
        if (!prepared.has(i) || !truthy(c.ok)) return;
        for (const rec of listOr(own(dictOr(c.assemble), 'symbol_renames'))) {
          const orig = own(rec, 'from');
          const to = own(rec, 'to');
          if (sharedGlobalNames.has(orig) && isStr(to) && to && to !== orig) vote(orig, to, pyInt(or(own(rec, 'rank'), 0)));
        }
        for (const [orig, votes] of Object.entries(dictOr(c.discovered_callee_hints))) {
          if (!sharedGlobalNames.has(orig)) continue;
          for (const v of listOr(votes)) {
            const to = own(v, 'name');
            if (isStr(to) && to && to !== orig) vote(orig, to, 2);
          }
        }
      });

      const consensusGlobals = D();
      const usedTargets = new Set();
      for (const orig of pySorted(votesByGlobal.keys())) {
        const ranked = [...votesByGlobal.get(orig)].sort((x, y) => (y[1][0] - x[1][0]) || (y[1][1] - x[1][1]) || pyCmp(x[0], y[0]));
        for (const [cand] of ranked) {
          if (!usedTargets.has(cand)) {
            put(consensusGlobals, orig, cand);
            usedTargets.add(cand);
            break;
          }
        }
      }

      if (truthy(consensusGlobals)) {
        const gFiles = [
          ...assets.map((a, i) => ({ code: prepared.has(i) ? prepared.get(i).display_code : a.code, path: own(a, 'filename') ?? null, editable: prepared.has(i) })),
          ...readOnly.map((r) => ({ code: r.code, path: own(r, 'filename') ?? null, editable: false })),
        ];
        const whereByFile = [...assets.map((_, i) => (prepared.has(i) ? prepared.get(i).where : {})), ...readOnly.map(() => ({}))];
        const propsByFile = [...assets.map((_, i) => (prepared.has(i) ? or(prepared.get(i).property_proposals, []) : [])), ...readOnly.map(() => [])];
        const gRes = await this.rpc.call('app-global-rename', {
          files: gFiles, renames: consensusGlobals, where_by_file: whereByFile, property_proposals_by_file: propsByFile,
        });
        if (truthy(own(gRes, 'ok')) && truthy(own(gRes, 'applied'))) {
          sharedGlobalApplied = { ...gRes.applied };
          const outFiles = listOr(own(gRes, 'files'));
          for (let i = 0; i < assets.length; i++) {
            if (prepared.has(i) && i < outFiles.length) {
              const p = prepared.get(i);
              p.display_code = outFiles[i].code;
              p.where = outFiles[i].where;
              p.property_proposals = outFiles[i].property_proposals;
              setdefault(p, 'whole_file', {}).shared_globals_renamed = sharedGlobalApplied;
            }
          }
        }
      }
    }

    // Keys across the app: recovered assets in their renamed form, the rest as shipped, read-only.
    const files = [];
    const proposals = [];
    assets.forEach((a, i) => {
      if (prepared.has(i)) {
        files.push({ code: prepared.get(i).display_code, path: own(a, 'filename') ?? null, editable: true });
        for (const p of listOr(prepared.get(i).property_proposals)) proposals.push({ ...p, file: files.length - 1 });
      } else {
        files.push({ code: a.code, path: own(a, 'filename') ?? null, editable: false });
      }
    });
    for (const r of readOnly) files.push({ code: r.code, path: own(r, 'filename') ?? null, editable: false });
    const plan = prepared.size ? await this.rpc.call('app-property-plan', { files, proposals }) : {};
    const results = [];
    for (let i = 0; i < assets.length; i++) {
      const a = assets[i];
      const c = ctxs[i];
      if (!truthy(c.ok)) {
        results.push(c);
        continue;
      }
      if (!prepared.has(i)) {
        results.push({ ok: false, error: 'structural_assemble_failed' });
        continue;
      }
      const planOk = truthy(own(plan, 'ok'));
      const families = listOr(own(plan, 'families'));
      const edits = planOk ? listOr(own(plan, 'edits'))[i] : [];
      const mine = D();
      if (planOk) for (const f of families) if (listOr(own(f, 'files')).includes(i)) put(mine, f.from, f.to);
      const assembled = await this.rpc.call('structural-assemble-finish', {
        ...c.assemble,
        prepared: prepared.get(i),
        property_edits: edits,
        properties: {
          applied: mine,
          families: families.filter((f) => listOr(own(f, 'files')).includes(i)),
          skipped: or(own(plan, 'skipped'), {}),
        },
      });
      results.push(await this._complete(c, assembled, {
        verifyParity: truthy(own(a, 'verify_parity')),
        parityHarness: strOrEmpty(own(a, 'parity_harness')),
        functionProbes: or(own(a, 'function_probes'), []),
      }));
    }
    return results;
  }

  /** Bidirectional Pass 2: refine consumer clusters whose imported ESM/Webpack provider symbols now
   * have verified domain names, keeping original lifted code anchored and ratcheting strictly. */
  async _refineConsumerFromProviders(cCtx, { resolvedImports, appKnownProps, screenshotPath = null, maxClusters = 4 }) {
    const packsByCid = dictOr(cCtx.packs_by_cid);
    const unitSpans = dictOr(cCtx.unit_spans);
    const unitResults = dictOr(cCtx.unit_results);
    const unitKnown = dictOr(cCtx.unit_known);
    const knownConnected = D(dictOr(cCtx.discovered_symbols));
    const knownPropNames = D(dictOr(cCtx.discovered_props), dictOr(appKnownProps));
    const symMap = cCtx.symbol_renames_map;
    const propMap = cCtx.property_renames_map;
    const familyInfo = dictOr(cCtx.family_info);
    const stats = cCtx.stats ?? null;

    // Match consumer clusters that reference any resolved import symbol (`c.a`, `c`, or ESM local `x`).
    const symPatterns = new Map();
    for (const sym of Object.keys(resolvedImports)) if (sym) symPatterns.set(sym, symbolPattern(sym));
    const targetCids = [];
    for (const [cid, pk] of Object.entries(packsByCid)) {
      const matched = D();
      for (const u of listOr(own(pk, 'units'))) {
        const codeStr = strOrEmpty(own(u, 'code'));
        const outer = new Set(listOr(own(dictOr(own(u, 'identifiers')), 'outer_refs')));
        for (const [sym, pat] of symPatterns) {
          if (outer.has(sym) || pat.test(codeStr)) put(matched, sym, resolvedImports[sym]);
        }
      }
      if (truthy(matched)) targetCids.push([cid, matched]);
    }
    if (!targetCids.length) return;

    const connectedPlus = D(knownConnected);
    for (const [sym, info] of Object.entries(resolvedImports)) {
      if (truthy(own(info, 'restored_name'))) {
        put(connectedPlus, sym, {
          restored_name: info.restored_name,
          summary: or(own(info, 'summary'), `exported from ${pyStr(own(info, 'from_file') ?? null)}`),
          verified: true,
        });
      } else if (own(info, 'kind') === 'webpack_module_namespace') {
        put(connectedPlus, sym, {
          restored_name: sym,
          summary: `webpack module ${pyStr(own(info, 'webpack_mod_id') ?? null)} (${pyStr(own(info, 'from_file') ?? null)}) exports ${pyStr(own(info, 'exports') ?? null)}`,
          verified: true,
        });
      }
    }

    for (const [cid, matched] of targetCids.slice(0, maxClusters)) {
      const basePk = packsByCid[cid];
      const units = listOr(own(basePk, 'units'));
      if (!units.length) continue;
      const refPk = promptPack(
        { ...basePk, cross_file_imports: D(dictOr(own(basePk, 'cross_file_imports')), matched) },
        {
          rewritten: {}, calleeVotes: {}, calleeVotesByUid: {}, knownConnected: connectedPlus, unitKnown, unitSpans,
          knownPropNames, inbox: [{ direction: 'provider_to_consumer', resolved_imports: matched }],
        },
      );
      const unitIds = units.map((u) => u.unit_id);
      const cMode = this._effectiveClusterMode(refPk);
      const messages = buildClusterMessages(refPk, { mode: cMode });
      const sample = await this._sample(messages, unitIds, refPk, screenshotPath, { mode: cMode });
      if (stats !== null) {
        inc(stats, 'model_calls');
        inc(stats, 'prompt_tokens', own(sample, 'prompt_tokens') ?? 0);
        inc(stats, 'tokens', own(sample, 'tokens') ?? 0);
      }
      const parsed = or(own(sample, 'parsed'), {});
      const got = isDict(own(parsed, 'units')) ? parsed.units : {};
      const renamableKeys = listOr(own(refPk, 'renamable_properties')).filter((p) => isDict(p) && truthy(p.key)).map((p) => p.key);
      for (const u of units) {
        const uid = u.unit_id;
        const cand = or(own(got, uid), own(got, u.emitted_name));
        if (cand === null || cand === undefined) continue;
        const origCode = or(own(dictOr(own(unitSpans, uid)), 'code'), or(own(u, 'code'), ''));
        const oldA = or(own(unitResults, uid), {});
        let assessCand = cand;
        if (cMode === 'rename_manifest' && isDict(cand)) {
          const priorOwn = dictOr(own(oldA, 'own_renames'));
          const priorLocals = dictOr(own(oldA, 'local_renames'));
          const priorRenames = D(priorOwn, priorLocals);
          if (truthy(priorRenames)) {
            const emittedNm = strOrEmpty(own(u, 'emitted_name'));
            const hasNewRestored = truthy(own(cand, 'restored_name'));
            const curRenames = D(dictOr(own(cand, 'renames')));
            for (const [pk, pv] of Object.entries(priorRenames)) {
              if (!truthy(own(curRenames, pk)) && !(pk === emittedNm && hasNewRestored)) put(curRenames, pk, pv);
            }
            const priorRestored = emittedNm ? own(priorOwn, emittedNm) : null;
            const merged = { ...cand, renames: curRenames };
            if (!hasNewRestored && truthy(priorRestored)) merged.restored_name = priorRestored;
            assessCand = merged;
          }
        }
        let newA = await this._assess(u, origCode, assessCand, { renamableKeys });
        if (assessCand !== cand && rankOf(tierOf(newA)) < rankOf('proven')) {
          const rawA = await this._assess(u, origCode, cand, { renamableKeys });
          if (rankOf(tierOf(rawA)) > rankOf(tierOf(newA))
              || (rankOf(tierOf(rawA)) === rankOf(tierOf(newA)) && renameCount(rawA) > renameCount(newA))) {
            newA = rawA;
          }
        }
        const newT = tierOf(newA);
        const oldT = tierOf(oldA);
        if (rankOf(newT) < rankOf(oldT)) continue;
        const newCnt = renameCount(newA);
        const oldCnt = renameCount(oldA);
        // Keep refined consumer output when tier improves OR binding coverage stays >= old.
        if (rankOf(newT) > rankOf(oldT) || (newCnt >= oldCnt && newCnt > 0)) {
          put(unitResults, uid, {
            code: newA.code,
            verified_code: newA.verified_code,
            tier: newT,
            summary: own(newA, 'summary') ?? own(oldA, 'summary') ?? null,
            proof: own(newA, 'proof') ?? null,
            own_renames: or(own(newA, 'own_renames'), {}),
            local_renames: or(own(newA, 'local_renames'), {}),
          });
          const rank = rankOf(newT);
          if (isDict(symMap)) {
            for (const [orig, nw] of Object.entries(dictOr(own(newA, 'own_renames')))) {
              const key = `${pyStr(uid)}|${orig}`;
              put(symMap, key, { key, unit: uid, from: orig, to: nw, rank });
            }
            for (const [orig, nw] of Object.entries(dictOr(own(newA, 'callee_proposals')))) {
              if (rank >= 1) {
                const extKey = `ext|${pyStr(uid)}|${orig}`;
                put(symMap, extKey, { key: extKey, unit: uid, from: orig, to: nw, rank: Math.max(0, rank - 1) });
              }
            }
          }
          if (stats !== null) inc(stats, 'cross_file_refined_units');
        }
      }
      if (isDict(propMap)) {
        for (const [fid, rawPname] of Object.entries(dictOr(own(parsed, 'property_names')))) {
          const finfo = own(familyInfo, pyStr(fid));
          const pname = isDict(rawPname) ? own(rawPname, 'name') : rawPname;
          if (truthy(finfo) && isStr(pname) && IDENT_FULL_RE.test(pname) && pname !== finfo.key) {
            const origK = finfo.key;
            const uOccs = dictOr(own(finfo, 'unit_occs'));
            if (truthy(uOccs)) {
              for (const [fUid, occs] of Object.entries(uOccs)) {
                put(propMap, `fam|${fid}|${fUid}|${pyStr(origK)}`, { from: origK, to: pname, rank: 5, unit: fUid, family: pyStr(fid), key_occs: occs });
              }
            } else {
              put(propMap, `fam|${fid}|${pyStr(origK)}`, { from: origK, to: pname, rank: 5, family: pyStr(fid) });
            }
          }
        }
      }
    }

    if (isDict(symMap)) cCtx.assemble.symbol_renames = Object.values(symMap);
    if (isDict(propMap)) cCtx.assemble.property_renames = Object.values(propMap);
  }

  /** Everything before assembly: lift, cluster, ask the model, assess every unit. */
  async recoverAsset(code, {
    filename = 'app.js', page = null, screenshotPath = null, screenshotDataUrl = null, prior = null, prep = null,
    modulePlan = null, priorityModuleId = null,
    externalConnected = null, externalCalleeVotes = null, externalCalleeVotesByUid = null, externalPropNames = null,
    externalPropFamilies = null, externalByUnitProps = null, crossFileCallers = null, crossFileCallersByUid = null,
    crossFileProviderPreviews = null, crossFileDomTriggers = null, crossFileDomTriggersByUid = null, externalInbox = null,
  } = {}) {
    const assetStarted = now();
    const budgetS = pyFloatOf(or(process.env.SOURCEMEDIC_ASSET_BUDGET_S, 210.0));
    const defaultVp = defaultVirtualPath(filename);
    if (prep === null || prep === undefined) {
      prep = await this.rpc.call('structural-prepare', {
        ...prepareRequest(code, {
          filename, page, screenshotPath, screenshotDataUrl, maxClusterUnits: this.maxClusterUnits, maxClusterChars: this.maxClusterChars,
        }),
        indexes: this.indexes,
        ...(truthy(prior) ? { prior } : {}),
      });
    }
    if (!truthy(own(prep, 'ok'))) return { ok: false, error: or(own(prep, 'error'), 'structural_prepare_failed') };

    const liftedCode = prep.lifted_code;
    let modules = [...listOr(own(prep, 'modules'))];
    const unitSpans = or(own(prep, 'unit_spans'), {});
    const validUnitIds = new Set(Object.keys(unitSpans));
    const extMatch = /\.(m?js|cjs|jsx|ts|tsx)$/i.exec(filename);
    const targetExt = extMatch ? `.${extMatch[1].toLowerCase()}` : '.js';
    const bundleStem = deriveBundleStem(filename);

    // If a Phase-1 locked `modulePlan` was provided (from `/v1/skeleton`), pin the exact module
    // groupings (including Architect merges/splits), paths, and summaries so Phase-2 healing has
    // ZERO filename or layout drift against the skeleton tree!
    const lockedEntries = Array.isArray(modulePlan) ? modulePlan
      : (isDict(modulePlan) && Array.isArray(modulePlan.modules) ? modulePlan.modules : null);
    let hasLockedPlan = false;
    if (lockedEntries && lockedEntries.length) {
      const usedLocked = new Set();
      const lockedWithUnits = lockedEntries.filter(
        (e) => e && isStr(e.path) && truthy(pyStrip(e.path)) && Array.isArray(e.unitIds) && e.unitIds.some((u) => validUnitIds.has(u)),
      );
      if (lockedWithUnits.length) {
        const assignedUids = new Set();
        const rebuilt = [];
        for (let i = 0; i < lockedWithUnits.length; i++) {
          const entry = lockedWithUnits[i];
          const uids = [];
          for (const u of entry.unitIds) {
            if (validUnitIds.has(u) && !assignedUids.has(u)) {
              assignedUids.add(u);
              uids.push(u);
            }
          }
          if (!uids.length) continue;
          const mid = isStr(entry.id) && truthy(pyStrip(entry.id)) ? pyStrip(entry.id) : `mod_${i}`;
          const lockedSum = (isStr(entry.summary) && truthy(pyStrip(entry.summary))) ? pyStrip(entry.summary) : null;
          rebuilt.push({
            id: mid,
            path: sanitizeModulePath(pyStrip(entry.path), { ext: targetExt, fallbackName: mid, usedPaths: usedLocked }),
            summary: lockedSum,
            library: Boolean(entry.library),
            unitIds: uids,
            exports: Array.isArray(entry.exports) ? entry.exports : [],
            strings: Array.isArray(entry.strings) ? entry.strings : [],
            latentTypes: Array.isArray(entry.latentTypes) ? entry.latentTypes : [],
            _lockedPath: true,
            ...(lockedSum ? { _lockedSummary: true } : {}),
          });
        }
        // Preserve any prep units not listed in the locked plan (e.g. top-level units added by prepare).
        for (const origMod of modules) {
          const extras = (origMod.unitIds || []).filter((u) => validUnitIds.has(u) && !assignedUids.has(u));
          if (!extras.length) continue;
          const origSet = new Set(origMod.unitIds || []);
          let bestTarget = null;
          let bestOv = 0;
          for (const rm of rebuilt) {
            let ov = 0;
            for (const u of rm.unitIds) if (origSet.has(u)) ov++;
            if (ov > bestOv) { bestOv = ov; bestTarget = rm; }
          }
          if (bestTarget && !bestTarget.library) {
            bestTarget.unitIds.push(...extras);
            extras.forEach((u) => assignedUids.add(u));
          } else {
            rebuilt.push({ ...origMod, unitIds: extras });
            extras.forEach((u) => assignedUids.add(u));
          }
        }
        if (rebuilt.length) {
          modules = rebuilt;
          hasLockedPlan = true;
        }
      } else {
        const byLockedId = new Map(lockedEntries.filter((e) => e && e.id).map((e) => [pyStr(e.id), e]));
        modules = modules.map((m) => {
          const hit = byLockedId.get(pyStr(m.id));
          if (hit && isStr(hit.path) && truthy(pyStrip(hit.path))) {
            hasLockedPlan = true;
            return {
              ...m,
              path: sanitizeModulePath(pyStrip(hit.path), { ext: targetExt, fallbackName: m.id, usedPaths: usedLocked }),
              summary: (isStr(hit.summary) && truthy(pyStrip(hit.summary))) ? pyStrip(hit.summary) : m.summary,
              _lockedPath: true,
            };
          }
          return m;
        });
      }
    }

    // Phase-1 Module Architect: run only when no locked skeleton plan was supplied.
    let architectApplied = false;
    if (!hasLockedPlan && modules.length > 1 && this.client && this.enableArchitect !== false) {
      const arch = await runModuleArchitect(this.client, modules, {
        filename,
        pageUrl: page?.url || '',
        domSummary: page?.html ? String(page.html).slice(0, 1200) : '',
        bundleStem,
        ext: targetExt,
      });
      if (arch.applied && Array.isArray(arch.modules) && arch.modules.length) {
        modules = arch.modules.map((m) => ({
          ...m,
          _lockedPath: true,
          ...(typeof m.summary === 'string' && m.summary.trim() ? { _lockedSummary: true } : {}),
        }));
        architectApplied = true;
      }
    }
    const modById = D();
    const unitToMod = new Map();
    for (const m of modules) {
      put(modById, pyStr(m.id), m);
      for (const uid of listOr(own(m, 'unitIds'))) unitToMod.set(pyStr(uid), m);
    }
    const resolveModForUnits = (uids, fallbackMid) => {
      const counts = new Map();
      let best = null;
      let bestN = 0;
      for (const uid of listOr(uids)) {
        const m = unitToMod.get(pyStr(uid));
        if (!m) continue;
        const n = (counts.get(m) || 0) + 1;
        counts.set(m, n);
        if (n > bestN) { bestN = n; best = m; }
      }
      return best || own(modById, pyStr(fallbackMid ?? '')) || null;
    };
    const clusters = listOr(own(prep, 'clusters')).map((c) => {
      const resolved = resolveModForUnits(own(c, 'unitIds'), own(c, 'moduleId'));
      return resolved ? { ...c, moduleId: resolved.id } : { ...c };
    });
    const neighborsForMod = (m) => {
      if (!m || (!hasLockedPlan && !architectApplied)) return [];
      const out = [];
      const seen = new Set([pyStr(m.id)]);
      const addEdges = (edges, rel) => {
        for (const e of listOr(edges)) {
          const nid = pyStr(isDict(e) ? own(e, 'id') : e);
          if (!nid || seen.has(nid)) continue;
          const nm = own(modById, nid);
          if (!nm || !truthy(own(nm, 'path'))) continue;
          seen.add(nid);
          out.push({
            rel,
            path: nm.path,
            ...(truthy(own(nm, 'summary')) ? { summary: pyStr(nm.summary).slice(0, 96) } : {}),
          });
          if (out.length >= 4) return;
        }
      };
      addEdges(own(m, 'callsModules'), 'calls');
      if (out.length < 4) addEdges(own(m, 'calledByModules'), 'called_by');
      return out;
    };
    const packsByCid = D();
    for (const p of listOr(own(prep, 'cluster_packs'))) {
      const mid = pyStr(own(dictOr(own(p, 'module')), 'id') ?? '');
      const pkUids = listOr(own(p, 'units')).map((u) => own(u, 'unit_id')).filter(Boolean);
      const updatedMod = resolveModForUnits(pkUids, mid);
      const packCopy = { ...p };
      if (updatedMod && isDict(packCopy.module)) {
        const nbrs = neighborsForMod(updatedMod);
        packCopy.module = {
          ...packCopy.module,
          id: updatedMod.id,
          path: updatedMod.path,
          summary: updatedMod.summary ?? packCopy.module.summary ?? null,
          ...(nbrs.length ? { neighbors: nbrs } : {}),
        };
      }
      put(packsByCid, p.cluster_id, packCopy);
    }
    const typeRegistry = or(own(prep, 'type_registry'), { types: {} });

    // Pre-count how many units share each emitted name so cross-file bare-name fallbacks never mix
    // colliding Webpack module symbols (e.g. mod 1::s vs mod 632::s).
    const nameCounts = new Map();
    for (const sp of Object.values(unitSpans)) {
      if (truthy(own(sp, 'name'))) {
        const nm = strOrEmpty(sp.name);
        nameCounts.set(nm, (nameCounts.get(nm) || 0) + 1);
      }
    }
    const previewPatterns = new Map();
    for (const sym of Object.keys(dictOr(crossFileProviderPreviews))) if (sym) previewPatterns.set(sym, symbolPattern(sym));

    // Merge page-wide cross-file safe property families, unit-precise caller snippets, provider
    // previews, and inherited DOM triggers into cluster packs.
    if (truthy(externalByUnitProps) || truthy(crossFileCallers) || truthy(crossFileCallersByUid)
        || truthy(crossFileDomTriggers) || truthy(crossFileDomTriggersByUid) || truthy(crossFileProviderPreviews)) {
      for (const pk of Object.values(packsByCid)) {
        const pkUnits = [];
        const pkProps = listOr(own(pk, 'renamable_properties'));
        const seenFams = new Set(pkProps.filter(isDict).map((p) => own(p, 'family') ?? null));
        // Python's `(key, tuple(unit_occs))`: a dict of occurrences contributes its keys.
        const occSeq = (v) => (isDict(v) ? Object.keys(v) : listOr(v));
        const sigOf = (p) => JSON.stringify([own(p, 'key') ?? null, [...occSeq(own(p, 'unit_occs'))]]);
        const seenKeysOccs = new Set(pkProps.filter(isDict).map(sigOf));
        const mergedProps = [...pkProps];
        const clusterDomTrigs = [...listOr(own(pk, 'dom_event_triggers'))];
        const clusterCrossImports = D(dictOr(own(pk, 'cross_file_imports')));
        for (const u of listOr(own(pk, 'units'))) {
          const uCopy = { ...u };
          const uid = uCopy.unit_id;
          if (truthy(externalByUnitProps) && has(externalByUnitProps, uid)) {
            for (const rec of externalByUnitProps[uid]) {
              const sig = sigOf(rec);
              const fam = own(rec, 'family') ?? null;
              if (!seenFams.has(fam) && !seenKeysOccs.has(sig)) {
                seenFams.add(fam);
                seenKeysOccs.add(sig);
                mergedProps.push(rec);
              }
            }
          }
          const emitted = own(uCopy, 'emitted_name');
          // Prefer exact `provider_unit_id` cross-file callers; fall back to bare name ONLY if unique in file.
          let matchedCallers = null;
          if (truthy(crossFileCallersByUid) && has(crossFileCallersByUid, uid)) matchedCallers = crossFileCallersByUid[uid];
          else if (truthy(crossFileCallers) && truthy(emitted) && has(crossFileCallers, emitted) && (nameCounts.get(emitted) || 0) <= 1) {
            matchedCallers = crossFileCallers[emitted];
          }
          if (truthy(matchedCallers)) {
            const existingCallers = [...listOr(own(uCopy, 'caller_sites'))];
            const existingSnips = new Set(existingCallers.map((c) => (isDict(c) ? own(c, 'snippet') ?? null : pyStr(c))));
            for (const cs of matchedCallers) {
              const tag = `[${pyStr(own(cs, 'from_file') ?? null)}] ${pyStr(own(cs, 'snippet') ?? null)}`;
              if (!existingSnips.has(tag)) {
                existingCallers.push({ caller: or(own(cs, 'from_file'), 'cross_file'), snippet: tag });
                existingSnips.add(tag);
              }
            }
            uCopy.caller_sites = existingCallers.slice(0, 12);
          }
          let matchedDom = null;
          if (truthy(crossFileDomTriggersByUid) && has(crossFileDomTriggersByUid, uid)) matchedDom = crossFileDomTriggersByUid[uid];
          else if (truthy(crossFileDomTriggers) && truthy(emitted) && has(crossFileDomTriggers, emitted) && (nameCounts.get(emitted) || 0) <= 1) {
            matchedDom = crossFileDomTriggers[emitted];
          }
          if (truthy(matchedDom)) {
            const inh = [...listOr(own(uCopy, 'inherited_dom_triggers'))];
            for (const tr of matchedDom.slice(0, 5)) {
              inh.push(tr);
              clusterDomTrigs.push({ ...tr, emitted: emitted ?? null, source: or(own(tr, 'source'), 'cross_file_dom') });
            }
            uCopy.inherited_dom_triggers = inh.slice(0, 8);
          }
          if (truthy(crossFileProviderPreviews)) {
            const uCode = strOrEmpty(own(uCopy, 'code'));
            const uOuter = new Set(listOr(own(dictOr(own(uCopy, 'identifiers')), 'outer_refs')));
            for (const [sym, pat] of previewPatterns) {
              if (!has(clusterCrossImports, sym) && (uOuter.has(sym) || pat.test(uCode))) put(clusterCrossImports, sym, crossFileProviderPreviews[sym]);
            }
          }
          pkUnits.push(uCopy);
        }
        mergedProps.sort((r1, r2) => (pyInt(or(own(r2, 'sites'), 0)) - pyInt(or(own(r1, 'sites'), 0)))
          || pyCmp(strOrEmpty(own(r1, 'key')), strOrEmpty(own(r2, 'key'))));
        pk.units = pkUnits;
        pk.renamable_properties = mergedProps.slice(0, 24);
        if (clusterDomTrigs.length) pk.dom_event_triggers = clusterDomTrigs.slice(0, 20);
        if (truthy(clusterCrossImports)) pk.cross_file_imports = clusterCrossImports;
      }
    }

    // Surface referenced mangled ESM imports into each cluster's `external_callees_to_name` (with
    // source stem, framework idiom hint and a call-site sample) so the model names imported helpers.
    // Prioritize imports that lack any deterministic fallback (`idiom_hint` or `single_from_chunk`)
    // so they are never pushed off the prompt slice by already-auto-hinted runtime helpers.
    const mangledImpByLocal = D();
    for (const m of listOr(own(prep, 'mangled_imports'))) if (isDict(m) && truthy(m.local)) put(mangledImpByLocal, pyStr(m.local), m);
    const decomposedOwners = listOr(own(prep, 'decomposed_owners')).filter((o) => isDict(o) && truthy(own(o, 'name')));
    if (truthy(mangledImpByLocal) || decomposedOwners.length) {
      for (const pk of Object.values(packsByCid)) {
        const existingExt = [...listOr(own(pk, 'external_callees_to_name'))];
        const seenExt = new Set(existingExt.filter((e) => isDict(e) && truthy(own(e, 'emitted'))).map((e) => pyStr(e.emitted)));
        const pkUids = new Set(listOr(own(pk, 'units')).map((u) => pyStr(own(u, 'unit_id'))));
        const pkOuterRefs = new Set();
        for (const u of listOr(own(pk, 'units'))) {
          for (const ref of listOr(own(dictOr(own(u, 'identifiers')), 'outer_refs'))) {
            const rs = strOrEmpty(ref);
            if (rs) pkOuterRefs.add(rs);
          }
        }
        // Surface minified decomposed container owners (e.g. `var J = { mixins: [...], methods: {...} }`)
        // in clusters containing their methods or referencing them so the model names them in `callee_hints`.
        for (const owner of decomposedOwners) {
          const oname = pyStr(owner.name);
          if (seenExt.has(oname)) continue;
          const touches = pkOuterRefs.has(oname) || listOr(own(owner, 'method_uids')).some((muid) => pkUids.has(pyStr(muid)));
          if (!touches) continue;
          seenExt.add(oname);
          const item = { emitted: oname, kind: strOrEmpty(or(own(owner, 'kind'), 'container')) };
          if (truthy(own(owner, 'snippet'))) item.usage = pyStr(owner.snippet);
          existingExt.push(item);
        }
        const clusterRefs = [];
        const seenRef = new Set();
        for (const rs of pkOuterRefs) {
          if (has(mangledImpByLocal, rs) && !seenExt.has(rs) && !seenRef.has(rs)) {
            seenRef.add(rs);
            clusterRefs.push(rs);
          }
        }
        if (clusterRefs.length) {
          // Prioritize imports WITHOUT a deterministic auto-hint so they get prompt slots first.
          const keyOf = (r) => {
            const im = mangledImpByLocal[r];
            const hasAuto = Boolean(truthy(own(im, 'idiom_hint')) || (truthy(own(im, 'single_from_chunk')) && truthy(own(im, 'clean_stem'))));
            return [hasAuto ? 1 : 0, truthy(own(im, 'usage_sample')) ? 0 : 1, truthy(own(im, 'idiom_hint')) ? 0 : 1];
          };
          clusterRefs.sort((x, y) => {
            const [a0, a1, a2] = keyOf(x);
            const [b0, b1, b2] = keyOf(y);
            return (a0 - b0) || (a1 - b1) || (a2 - b2) || pyCmp(x, y);
          });
          for (const r of clusterRefs.slice(0, 40)) {
            const im = mangledImpByLocal[r];
            const item = { emitted: r, imported_from: own(im, 'source') ?? null };
            if (truthy(own(im, 'clean_stem'))) item.clean_stem = im.clean_stem;
            if (truthy(own(im, 'idiom_hint'))) item.idiom_hint = im.idiom_hint;
            if (truthy(own(im, 'usage_sample'))) item.usage = im.usage_sample;
            existingExt.push(item);
          }
        }
        if (existingExt.length) pk.external_callees_to_name = existingExt.slice(0, 40);
      }
    }

    const unitResults = D();
    const unitOutcomes = D();
    const libraryRefs = D(); // unit -> the known file it was matched to
    // Name proposals per (unit, identifier as the unit sees it); assembly resolves each to its
    // binding from the unit's position and pools proposals for the same binding.
    const symbolRenames = D();
    // Property keys the model restored, per (unit, key); pooled per key file-wide at assembly.
    const propertyRenames = D();
    const knownPropNames = D(dictOr(externalPropNames));
    const knownPropRank = D();
    const knownPropSites = D();
    const knownPropGrounding = D();
    const knownPropCluster = D();
    const knownPropWave = D();
    let wavesDone = 0;
    for (const k of Object.keys(knownPropNames)) knownPropRank[k] = 3;
    const familyInfo = D();
    for (const f of [...listOr(own(prep, 'renamable_property_families')), ...listOr(externalPropFamilies)]) {
      if (isDict(f) && truthy(own(f, 'family')) && truthy(own(f, 'key'))) put(familyInfo, f.family, f);
    }
    const knownConnected = D(dictOr(externalConnected));
    const unitKnown = D();
    const calleeHintsStore = D();
    for (const [k, v] of Object.entries(dictOr(externalCalleeVotes))) if (isList(v)) put(calleeHintsStore, k, [...v]);
    const calleeHintsByUid = D();
    for (const [k, v] of Object.entries(dictOr(externalCalleeVotesByUid))) if (isList(v)) put(calleeHintsByUid, k, [...v]);

    const uidToCid = D();
    const symToCids = new Map();
    const nameToUids = new Map();
    const scopeNameToUids = new Map();
    const callersOfUid = new Map();
    const scopeKey = (scope, nm) => JSON.stringify([scope ?? null, nm]);
    for (const [uid, sp] of Object.entries(unitSpans)) {
      const nm = own(sp, 'name');
      if (truthy(nm)) {
        mapSetdefault(nameToUids, nm, []).push(uid);
        mapSetdefault(scopeNameToUids, scopeKey(own(sp, 'scope'), nm), []).push(uid);
      }
      for (const tid of listOr(own(sp, 'callee_ids'))) mapSetdefault(callersOfUid, tid, new Set()).add(uid);
    }
    for (const c of clusters) {
      for (const uid of listOr(own(c, 'unitIds'))) {
        put(uidToCid, uid, c.id);
        const sp = own(unitSpans, uid);
        if (truthy(sp) && truthy(own(sp, 'name'))) mapSetdefault(symToCids, sp.name, new Set()).add(c.id);
      }
    }

    const isTopLevelUnique = (name) => {
      const cands = nameToUids.get(name) || [];
      if (!cands.length) return true;
      if (cands.length > 1) return false;
      return strOrEmpty(own(dictOr(own(unitSpans, cands[0])), 'scope')).endsWith('::0');
    };

    const resolveCalleeUid = (fromUid, name) => {
      if (!truthy(name)) return null;
      if (truthy(fromUid) && has(unitSpans, fromUid)) {
        const cands = listOr(own(unitSpans[fromUid], 'callee_ids')).filter((tid) => own(dictOr(own(unitSpans, tid)), 'name') === name);
        if (cands.length === 1) return cands[0];
        if (cands.length) return null;
        const sameScope = scopeNameToUids.get(scopeKey(own(unitSpans[fromUid], 'scope'), name)) || [];
        if (sameScope.length === 1) return sameScope[0];
        const globalCands = nameToUids.get(name) || [];
        if (globalCands.length === 1 && strOrEmpty(own(unitSpans[globalCands[0]], 'scope')).endsWith('::0')) return globalCands[0];
        return null;
      }
      const globalCands = nameToUids.get(name) || [];
      return globalCands.length === 1 ? globalCands[0] : null;
    };

    for (const [emitted, rec] of Object.entries(dictOr(own(dictOr(own(prep, 'symbol_table')), 'entries')))) {
      if (truthy(own(rec, 'restoredName'))) {
        const entryRec = { restored_name: rec.restoredName, summary: own(rec, 'summary') ?? null, pinned: truthy(own(rec, 'pinned')) };
        const cands = nameToUids.get(emitted) || [];
        if (cands.length === 1) put(unitKnown, cands[0], entryRec);
        if (isTopLevelUnique(emitted)) put(knownConnected, emitted, entryRec);
        // Pinned readable export aliases for decomposed/non-unit top-level bindings (e.g.
        // `var l = new class { ... }(); export { l as addonDevManager };`).
        if (!cands.length && truthy(own(rec, 'pinned')) && own(rec, 'kind') === 'export' && rec.restoredName !== emitted) {
          const expKey = `exp|${emitted}`;
          setdefault(symbolRenames, expKey, { key: expKey, unit: null, from: emitted, to: rec.restoredName, rank: 1 });
        }
      }
    }

    const dirty = new Map();
    for (const c of clusters) {
      const boost = priorityModuleId && pyStr(own(c, 'moduleId')) === pyStr(priorityModuleId) ? 1000.0 : 0.0;
      dirty.set(c.id, { priority: pyFloatOf(or(own(c, 'initialPriority'), 0.0)) + boost, inbox: [...listOr(externalInbox)] });
    }
    const visits = new Map();
    const stats = D();

    // Names a module exported its functions under (`__export`, `n.d`, `export {o as name}`): a
    // proposal for the unit's own name, outranked by any verified rewrite that names it.
    for (const [uid, exported] of Object.entries(dictOr(own(prep, 'export_names')))) {
      const sp = dictOr(own(unitSpans, uid));
      if (truthy(own(sp, 'name')) && sp.name !== exported) {
        const key = `${uid}|${pyStr(sp.name)}`;
        put(symbolRenames, key, { key, unit: uid, from: sp.name, to: exported, rank: 1 });
        setdefault(unitKnown, uid, { restored_name: exported, summary: null, verified: false });
        if (isTopLevelUnique(sp.name)) setdefault(knownConnected, sp.name, { restored_name: exported, summary: null, verified: false });
        inc(stats, 'export_names');
      }
    }

    const wake = (targetCid, sourceCid, priority, note) => {
      if (targetCid === sourceCid || (visits.get(targetCid) || 0) >= this.maxRevisits) return;
      if ((visits.get(targetCid) || 0) > 0) {
        // Skip redundant revisits when every unit in the target cluster is already proven and no
        // top-down hint is targeting an unrenamed short symbol.
        const targetUnits = listOr(own(dictOr(own(packsByCid, targetCid)), 'units'));
        const allProven = targetUnits.length > 0 && targetUnits.every((u) => own(dictOr(own(unitResults, u.unit_id)), 'tier') === 'proven');
        if (allProven) {
          const tgtUid = own(note, 'target_uid');
          const tgtSym = own(note, 'direction') === 'top_down' ? own(note, 'target') : null;
          const curRec = truthy(tgtUid) ? own(unitKnown, tgtUid) : (truthy(tgtSym) ? own(knownConnected, tgtSym) : null);
          const curName = own(dictOr(curRec), 'restored_name');
          if (!truthy(tgtSym) || (truthy(curName) && pyLen(curName) > 2 && curName !== tgtSym)) return;
        }
      }
      if (!dirty.has(targetCid)) dirty.set(targetCid, { priority, inbox: [] });
      const entry = dirty.get(targetCid);
      entry.priority = Math.max(entry.priority, priority) + 0.1;
      entry.inbox.push(note);
    };

    /** Keep a unit's assessment if it is at least as good as what the unit has; share its names. */
    const record = (cid, uid, a) => {
      const tier = tierOf(a);
      const rank = rankOf(tier);
      const prev = own(unitResults, uid);
      const prevRank = prev === undefined ? -1 : rankOf(prev.tier);
      if (prev === undefined || rank > prevRank || (rank === prevRank && renameCount(a) >= renameCount(prev))) {
        put(unitResults, uid, {
          code: a.code,
          verified_code: or(own(a, 'verified_code'), a.code),
          tier,
          summary: own(a, 'summary') ?? own(dictOr(prev), 'summary') ?? null,
          own_renames: D(dictOr(own(a, 'own_renames'))),
          local_renames: D(dictOr(own(a, 'local_renames'))),
        });
      }
      inc(stats, `units_${tier}`);
      put(unitOutcomes, uid, {
        tier,
        proof: own(a, 'proof') ?? null,
        ...(tier === 'partial' ? { kept_statements: own(a, 'kept_statements') ?? null, reverted_statements: own(a, 'reverted_statements') ?? null } : {}),
        issues: pySorted(new Set(listOr(own(a, 'issues')).map((i) => own(i, 'kind') ?? null))).slice(0, 6),
        names: renameCount(a),
        rejected_names: len(or(own(a, 'rejected_names'), {})),
        ...(truthy(own(a, 'known_origin')) ? { known: a.known_origin } : {}),
      });
      let gain = false;
      for (const [orig, nw] of Object.entries(dictOr(own(a, 'own_renames')))) {
        const key = `${pyStr(uid)}|${orig}`;
        if (own(dictOr(own(symbolRenames, key)), 'to') !== nw) {
          put(symbolRenames, key, { key, unit: uid, from: orig, to: nw, rank });
          const recInfo = { restored_name: nw, summary: own(a, 'summary') ?? null, verified: ['proven', 'partial', 'tested'].includes(tier) };
          if (orig === own(dictOr(own(unitSpans, uid)), 'name')) put(unitKnown, uid, recInfo);
          if (isTopLevelUnique(orig)) put(knownConnected, orig, recInfo);
          gain = true;
        }
      }
      for (const [orig, nw] of Object.entries(dictOr(own(a, 'prop_proposals')))) {
        put(propertyRenames, `${pyStr(uid)}|${orig}`, { from: orig, to: nw, rank, unit: uid });
        if (rank >= (has(knownPropRank, orig) ? knownPropRank[orig] : -1)) {
          put(knownPropNames, orig, nw);
          put(knownPropRank, orig, rank);
          if (wavesDone > 0) {
            put(knownPropCluster, orig, cid);
            put(knownPropWave, orig, wavesDone);
          }
        }
        // Propagate inline rewrite property renames to linked copy-through peer families of the same mangled key.
        for (const [fid, finfo] of Object.entries(familyInfo)) {
          if (own(finfo, 'key') !== orig) continue;
          const uOccs = dictOr(own(finfo, 'unit_occs'));
          if (!has(uOccs, uid)) continue;
          // Propagate ONLY one-way: concrete literal source family -> blind copy-through peer family.
          const peers = Object.entries(familyInfo).filter(([, oinfo]) => own(oinfo, 'peer_family') === fid).map(([ofid]) => ofid);
          for (const pfid of peers) {
            const pinfo = own(familyInfo, pfid);
            if (!truthy(pinfo) || own(pinfo, 'key') !== orig || (has(knownPropRank, pfid) ? knownPropRank[pfid] : 0) >= 2) continue;
            const pOccs = dictOr(own(pinfo, 'unit_occs'));
            if (truthy(pOccs)) {
              for (const [fUid, occs] of Object.entries(pOccs)) {
                setdefault(propertyRenames, `fam|${pfid}|${fUid}|${orig}`, {
                  from: orig, to: nw, rank: Math.max(1, rank - 1), unit: fUid, family: pfid, key_occs: occs,
                });
              }
            } else {
              setdefault(propertyRenames, `fam|${pfid}|${orig}`, { from: orig, to: nw, rank: Math.max(1, rank - 1), family: pfid });
            }
            setdefault(knownPropNames, pfid, nw);
            put(knownPropRank, pfid, Math.max(has(knownPropRank, pfid) ? knownPropRank[pfid] : 0, Math.max(1, rank - 1)));
          }
        }
      }
      // Names given to other units' functions are top-down evidence for them; names given to
      // non-function module-scope bindings are pooled into whole-file scoped renames.
      for (const [orig, nw] of Object.entries(dictOr(own(a, 'callee_proposals')))) {
        const targetUid = resolveCalleeUid(uid, orig);
        if (truthy(targetUid)) {
          setdefault(calleeHintsByUid, targetUid, []).push({ from: cid, name: nw, role: null });
          const targetCid = own(uidToCid, targetUid);
          if (truthy(targetCid)) {
            wake(targetCid, cid, 3.0, { direction: 'top_down', from: cid, target: orig, target_uid: targetUid, proposed_name: nw });
          }
        } else if (!(nameToUids.get(orig) || []).length) {
          setdefault(calleeHintsStore, orig, []).push({ from: cid, name: nw, role: null });
          if (rank >= 1) {
            const extKey = `ext|${pyStr(uid)}|${orig}`;
            put(symbolRenames, extKey, { key: extKey, unit: uid, from: orig, to: nw, rank: Math.max(0, rank - 1) });
          }
        } else if (rank >= 1) {
          // `orig` collides with another module's unit name, yet resolves to a non-unit lexical
          // binding in `uid`: rename only `uid`'s binding.
          const extKey = `ext|${pyStr(uid)}|${orig}`;
          put(symbolRenames, extKey, { key: extKey, unit: uid, from: orig, to: nw, rank: Math.max(0, rank - 1) });
        }
      }
      return gain;
    };

    // Known units (library code, an earlier recovery, the previous build), matched by fingerprint
    // when the asset was prepared and verified here like model answers. A unit a candidate proves
    // (or tests, where allowed) is done; one it only names keeps those names until the model does better.
    const settled = new Set();
    const known = or(own(prep, 'known_candidates'), {});
    const knownNames = or(own(prep, 'known_names'), {});
    const libraryCands = D(); // unit -> the library candidate that settled it
    if (truthy(known) || truthy(knownNames)) {
      const cidOf = D();
      for (const c of clusters) for (const uid of listOr(own(c, 'unitIds'))) put(cidOf, uid, c.id);

      const settle = async (uid) => {
        const span = dictOr(own(unitSpans, uid));
        if (!truthy(own(span, 'code'))) return [uid, null, null];
        let fallback = null;
        for (const cand of listOr(own(known, uid)).slice(0, 3)) {
          const a = await this._assess({ unit_id: uid }, span.code, own(cand, 'code') ?? null, { allowUnusedParamRenames: true });
          a.known_origin = or(own(cand, 'origin'), 'library');
          if (truthy(own(cand, 'ref'))) a.known_ref = cand.ref;
          if (['proven', 'tested'].includes(tierOf(a))) return [uid, a, cand];
          if (fallback === null && tierOf(a) === 'names_only' && (truthy(own(a, 'local_renames')) || truthy(own(a, 'own_renames')))) fallback = a;
        }
        // Names adopted from similar known code and from matches of nested functions: a rename-only
        // rewrite, kept as a floor of names (the model still rewrites the unit, with the known code
        // in its prompt).
        const adopted = own(knownNames, uid);
        if (truthy(adopted) && truthy(own(adopted, 'code'))) {
          const a = await this._assess({ unit_id: uid }, span.code, adopted.code, { allowUnusedParamRenames: true });
          a.known_origin = or(own(dictOr(fallback), 'known_origin'), 'library');
          if (tierOf(a) !== 'original' && (truthy(own(a, 'local_renames')) || truthy(own(a, 'own_renames')))) {
            const nNames = renameCount(a);
            const floor = renameCount(dictOr(fallback));
            if (nNames > floor) return [uid, { ...a, tier: 'names_only', proof: null }, null];
          }
        }
        return [uid, fallback, null];
      };

      // Python iterates a set here (hash order); Node takes the candidates' order, then the names'.
      const uids = [...new Set([...Object.keys(known), ...Object.keys(knownNames)])].filter((uid) => has(unitSpans, uid));
      const outcomes = await mapLimit(uids, 8, settle);
      for (const [uid, a, cand] of outcomes) {
        if (a === null) continue;
        const origin = a.known_origin;
        inc(stats, `${pyStr(origin)}_units_matched`);
        if (cand !== null) {
          record(has(cidOf, uid) ? cidOf[uid] : origin, uid, a);
          settled.add(uid);
          inc(stats, `${pyStr(origin)}_units_reused`);
          if (truthy(own(cand, 'ref'))) {
            put(libraryRefs, uid, cand.ref);
            if (truthy(own(cand, 'pos'))) put(libraryCands, uid, cand);
          }
        } else {
          record(has(cidOf, uid) ? cidOf[uid] : origin, uid, a);
          if (has(knownNames, uid)) inc(stats, `${pyStr(origin)}_units_named`);
        }
      }
      if (truthy(prior)) stats.prior_units_changed = Math.max(0, len(unitSpans) - (has(stats, 'prior_units_reused') ? stats.prior_units_reused : 0));
      for (const c of clusters) {
        const pack = own(packsByCid, c.id);
        if (pack !== undefined) put(packsByCid, c.id, { ...pack, units: listOr(own(pack, 'units')).filter((u) => !settled.has(u.unit_id)) });
      }
      for (const c of clusters) {
        if (!truthy(own(dictOr(own(packsByCid, c.id)), 'units'))) dirty.delete(c.id);
      }
    }

    const consensusN = parsePositiveIntEnv('SOURCEMEDIC_CONSENSUS_N', 1);
    const hardClusterSamples = parsePositiveIntEnv('SOURCEMEDIC_HARD_CLUSTER_SAMPLES', 1);
    const consensusTemp = pyFloatOf(or(process.env.SOURCEMEDIC_CONSENSUS_TEMP, 0.50));
    const assetDeobfuscated = truthy(own(prep, 'deobfuscated'));

    const processCluster = async (cid, pack) => {
      const units = pack.units;
      const unitIds = units.map((u) => u.unit_id);
      const cMode = this._effectiveClusterMode(pack);
      const messages = buildClusterMessages(pack, { mode: cMode });
      const effectiveSamples = clusterSampleCount(pack, {
        deobfuscated: assetDeobfuscated,
        consensusN,
        hardClusterSamples,
      });
      let sample;
      let allSamples;
      let localCalls;
      let localPromptTokens;
      let localTokens;
      if (effectiveSamples > 1) {
        // 1 greedy anchor + (N-1) batched low-temp draws, concurrently, for subtoken-medoid consensus.
        const [greedy, diverse] = await Promise.all([
          this._sampleMany(messages, unitIds, pack, screenshotPath, { mode: cMode, temperature: 0.0, numSamples: 1 }),
          this._sampleMany(messages, unitIds, pack, screenshotPath, { mode: cMode, temperature: consensusTemp, numSamples: effectiveSamples - 1 }),
        ]);
        allSamples = [...greedy, ...diverse];
        sample = allSamples[0];
        localCalls = 2;
        localPromptTokens = allSamples.reduce((s, x) => s + (own(x, 'prompt_tokens') ?? 0), 0);
        localTokens = allSamples.reduce((s, x) => s + (own(x, 'tokens') ?? 0), 0);
      } else {
        sample = await this._sample(messages, unitIds, pack, screenshotPath, { mode: cMode });
        allSamples = [sample];
        localCalls = 1;
        localPromptTokens = own(sample, 'prompt_tokens') ?? 0;
        localTokens = sample.tokens;
      }
      let localRepairs = 0;
      const parsed = isDict(own(sample, 'parsed')) ? { ...sample.parsed } : {};

      const candidates = (resp) => {
        const got = isDict(own(resp, 'units')) ? resp.units : {};
        const out = D();
        for (const u of units) put(out, u.unit_id, or(own(got, u.unit_id), own(got, u.emitted_name)) ?? null);
        return out;
      };

      const originals = D();
      const byId = D();
      for (const u of units) {
        put(originals, u.unit_id, or(own(dictOr(own(unitSpans, u.unit_id)), 'code'), u.code));
        put(byId, u.unit_id, u);
      }
      const renamableKeys = listOr(own(pack, 'renamable_properties')).filter((p) => isDict(p) && truthy(p.key)).map((p) => p.key);
      const cands = candidates(parsed);
      const latestCands = D(cands);
      const assessed = D();
      for (const uid of unitIds) put(assessed, uid, await this._assess(byId[uid], originals[uid], cands[uid], { renamableKeys }));

      if (allSamples.length > 1) {
        // Assess diverse draws and form per-binding & per-property subtoken-medoid consensus.
        const perUidPool = D();
        for (const uid of unitIds) put(perUidPool, uid, [assessed[uid]]);
        for (const extraS of allSamples.slice(1)) {
          const ec = candidates(or(own(extraS, 'parsed'), {}));
          for (const uid of unitIds) {
            if (own(ec, uid) !== null && own(ec, uid) !== undefined) perUidPool[uid].push(await this._assess(byId[uid], originals[uid], ec[uid], { renamableKeys }));
          }
        }
        for (const uid of unitIds) {
          const poolA = perUidPool[uid];
          const bestRank = Math.max(...poolA.map((a) => rankOf(tierOf(a))));
          const topA = poolA.filter((a) => rankOf(tierOf(a)) === bestRank);
          if (topA.length >= 2 && bestRank >= TIER_RANK.names_only) {
            const emitted = or(own(byId[uid], 'emitted_name'), '');
            const ownVotes = topA.map((a) => own(dictOr(own(a, 'own_renames')), emitted)).filter(truthy);
            const consOwn = ownVotes.length ? consensusPick(ownVotes) : null;
            const keysOf = (field) => {
              const out = [];
              for (const a of topA) for (const k of Object.keys(dictOr(own(a, field)))) if (!out.includes(k)) out.push(k);
              return out;
            };
            const consOf = (field, keepUnvoted = false) => {
              const out = D();
              for (const k of keysOf(field)) {
                const votes = topA.map((a) => own(dictOr(own(a, field)), k)).filter(truthy);
                if (votes.length || keepUnvoted) put(out, k, consensusPick(votes));
              }
              return out;
            };
            const consRenames = consOf('local_renames');
            const consProps = consOf('prop_proposals');
            const consCand = { restored_name: consOwn, renames: consRenames, prop_renames: consProps };
            const consA = await this._assess(byId[uid], originals[uid], consCand, { renamableKeys });
            let bestSingle = topA[0];
            let bestKey = [renameCount(topA[0]), topA[0] === poolA[0] ? 1 : 0];
            for (const a of topA.slice(1)) {
              const k = [renameCount(a), a === poolA[0] ? 1 : 0];
              if (k[0] > bestKey[0] || (k[0] === bestKey[0] && k[1] > bestKey[1])) {
                bestSingle = a;
                bestKey = k;
              }
            }
            const consCnt = renameCount(consA);
            const bestCnt = renameCount(bestSingle);
            if (rankOf(tierOf(consA)) >= rankOf(tierOf(bestSingle)) && consCnt >= bestCnt) {
              // Preserve callee_proposals consensus from top_a.
              const consCals = consOf('callee_proposals', true);
              if (truthy(consCals)) consA.callee_proposals = D(consCals, dictOr(own(consA, 'callee_proposals')));
              put(assessed, uid, consA);
            } else if (bestSingle !== assessed[uid]) {
              put(assessed, uid, bestSingle);
            }
          } else if (topA.length === 1 && topA[0] !== assessed[uid]) {
            put(assessed, uid, topA[0]);
          }
        }
        // Consensus over cluster-level `property_names` and `callee_hints`.
        const voteField = (field) => {
          const votes = D();
          for (const sItem of allSamples) {
            for (const [key, raw] of Object.entries(dictOr(own(dictOr(own(sItem, 'parsed')), field)))) {
              const name = isDict(raw) ? own(raw, 'name') : raw;
              if (isStr(name) && truthy(pyStrip(name))) setdefault(votes, pyStr(key), []).push(pyStrip(name));
            }
          }
          return votes;
        };
        const propVotes = voteField('property_names');
        if (truthy(propVotes)) parsed.property_names = D(Object.fromEntries(Object.entries(propVotes).map(([fid, vs]) => [fid, consensusPick(vs)])));
        const calleeVotesMap = voteField('callee_hints');
        if (truthy(calleeVotesMap)) parsed.callee_hints = D(Object.fromEntries(Object.entries(calleeVotesMap).map(([s, vs]) => [s, consensusPick(vs)])));
      }

      const firstTiers = D();
      for (const [uid, a] of Object.entries(assessed)) put(firstTiers, uid, tierOf(a));

      /** (all missed minified, leaked disambiguated ids, total minified bindings, missed top_binding) for a unit. */
      const missedMinified = (uid, a) => {
        const u = dictOr(own(byId, uid));
        const ids = dictOr(own(u, 'identifiers'));
        const renamedOwn = dictOr(own(a, 'own_renames'));
        const renamedLoc = dictOr(own(a, 'local_renames'));
        const missed = [];
        const leaked = [];
        let totalMin = 0;
        let missedTop = false;
        const ownName = own(ids, 'own');
        if (truthy(ownName) && !pyStr(uid).includes('__top_') && (isMinifiedOrObf(pyStr(ownName)) || DISAMBIG_RE.test(pyStr(ownName)))) {
          totalMin += 1;
          if (!has(renamedOwn, ownName)) missed.push(pyStr(ownName));
        }
        const allowUnusedU = this._unitAllowsUnusedParamRenames(u);
        const orderedB = listOr(own(ids, 'ordered_bindings')).filter((b) => isDict(b) && truthy(own(b, 'id')));
        const unitBindingIds = new Set(orderedB.map((b) => strOrEmpty(own(b, 'id'))));
        const unitCand = own(latestCands, uid);
        for (const b of orderedB) {
          const bid = strOrEmpty(own(b, 'id'));
          if (!bid) continue;
          if (truthy(own(b, 'protected'))) continue;
          if (truthy(own(b, 'unused')) && !allowUnusedU) continue;
          const isDis = DISAMBIG_RE.test(bid);
          if (isDis || isMinifiedOrObf(bid)) {
            if (!isDis && isIdiomaticShortBinding(bid, b, unitCand, { unitBindingIds })) continue;
            totalMin += 1;
            if (!has(renamedOwn, bid) && !has(renamedLoc, bid)) {
              missed.push(bid);
              if (isDis) leaked.push(bid);
              if (own(b, 'kind') === 'top_binding') missedTop = true;
            }
          }
        }
        return [missed, leaked, totalMin, missedTop];
      };

      // Repair: units whose rewrite was not kept OR that left minified / `_1` disambiguated bindings
      // untouched OR clusters that left safe `renamable_properties` unnamed/colliding/still-minified
      // get targeted feedback and one more try. In unified `auto` mode, weak units repair via
      // `rename_manifest` seeded with accurate Pass-1 names.
      let history = [...messages, { role: 'assistant', content: sample.raw }];
      const takenProps = new Set([
        ...listOr(own(pack, 'taken_prop_names')),
        ...listOr(own(prep, 'taken_prop_names')),
      ]);
      const packProps = listOr(own(pack, 'renamable_properties')).filter((p) => isDict(p) && truthy(own(p, 'family')));
      const maxRepairRounds = this.maxRepairs + (this.maxRepairs >= 1 && this.clusterMode === 'auto' ? 1 : 0);
      for (let round = 0; round < maxRepairRounds; round++) {
        if (budgetS > 0 && (now() - assetStarted) >= budgetS) break;
        const isGiantGapPass = round >= this.maxRepairs;
        const weak = [];
        const namingGaps = D();
        for (const uid of unitIds) {
          const a = assessed[uid];
          const tCur = tierOf(a);
          if (isGiantGapPass) {
            if (['proven', 'tested', 'partial', 'names_only'].includes(tCur)) {
              const [missed, _leaked, totalMin] = missedMinified(uid, a);
              if (totalMin >= 20 && missed.length >= 1) {
                weak.push(uid);
                put(namingGaps, uid, missed);
              }
            }
            continue;
          }
          if (['names_only', 'original', 'partial'].includes(tCur) && truthy(own(a, 'feedback'))) {
            weak.push(uid);
            continue;
          }
          if (['proven', 'tested'].includes(tCur)) {
            const [missed] = missedMinified(uid, a);
            if (missed.length >= 1) {
              weak.push(uid);
              put(namingGaps, uid, missed);
            }
          }
        }
        // Unnamed, taken-colliding, intra-cluster duplicate, or still-minified safe property families.
        const curPnames = isDict(own(parsed, 'property_names')) ? parsed.property_names : {};
        const inlineByUid = D();
        for (const uid of unitIds) put(inlineByUid, uid, dictOr(own(assessed[uid], 'prop_proposals')));
        const famsPerUidKey = new Map();
        const keyFamCount = new Map();
        let hasAnyUnitOccs = false;
        for (const prec of packProps) {
          const pkey0 = strOrEmpty(own(prec, 'key'));
          keyFamCount.set(pkey0, (keyFamCount.get(pkey0) || 0) + 1);
          const uOccs0 = own(prec, 'unit_occs');
          if (isDict(uOccs0) && truthy(uOccs0)) {
            hasAnyUnitOccs = true;
            for (const occUid of Object.keys(uOccs0)) {
              const mk = `${pyStr(occUid)}\0${pkey0}`;
              famsPerUidKey.set(mk, (famsPerUidKey.get(mk) || 0) + 1);
            }
          }
        }
        const missingProps = [];
        const collidingProps = [];
        const shortProps = [];
        const dupProps = [];
        const proposedByTarget = new Map();
        if (!isGiantGapPass) {
          for (const prec of packProps) {
            const fid = pyStr(prec.family);
            const pkey = strOrEmpty(own(prec, 'key'));
            const rawPn = own(curPnames, fid);
            let pn = isDict(rawPn) ? own(rawPn, 'name') : rawPn;
            pn = isStr(pn) ? pyStrip(pn) : '';
            if (pn && pn !== pkey) {
              if (takenProps.has(pn)) {
                collidingProps.push([prec, pn]);
              } else if (isShortOrMinifiedProp(pn)) {
                shortProps.push([prec, pn]);
              } else {
                mapSetdefault(proposedByTarget, pn, []).push(prec);
              }
              continue;
            }
            const uOccs = isDict(own(prec, 'unit_occs')) ? prec.unit_occs : {};
            let badInline = '';
            let shortInline = '';
            let goodInline = '';
            let coveredInline = false;
            if (truthy(uOccs)) {
              for (const uid of unitIds) {
                if (!has(uOccs, uid)) continue;
                const rawIpn = own(inlineByUid[uid], pkey);
                const ipn = isStr(rawIpn) ? pyStrip(rawIpn) : '';
                if (!ipn || ipn === pkey) continue;
                if (takenProps.has(ipn)) {
                  if (!badInline) badInline = ipn;
                } else if (isShortOrMinifiedProp(ipn)) {
                  if (!shortInline) shortInline = ipn;
                } else if ((famsPerUidKey.get(`${uid}\0${pkey}`) || 0) === 1) {
                  coveredInline = true;
                  if (!goodInline) goodInline = ipn;
                }
              }
            } else if (!hasAnyUnitOccs) {
              for (const uid of unitIds) {
                const rawIpn = own(inlineByUid[uid], pkey);
                const ipn = isStr(rawIpn) ? pyStrip(rawIpn) : '';
                if (!ipn || ipn === pkey) continue;
                if (takenProps.has(ipn)) {
                  if (!badInline) badInline = ipn;
                } else if (isShortOrMinifiedProp(ipn)) {
                  if (!shortInline) shortInline = ipn;
                } else if ((keyFamCount.get(pkey) || 0) === 1) {
                  coveredInline = true;
                  if (!goodInline) goodInline = ipn;
                }
              }
            }
            if (badInline) {
              collidingProps.push([prec, badInline]);
            } else if (shortInline && !coveredInline) {
              shortProps.push([prec, shortInline]);
            } else if (coveredInline) {
              if (goodInline) mapSetdefault(proposedByTarget, goodInline, []).push(prec);
            } else if (!has(knownPropNames, fid)) {
              missingProps.push(prec);
            }
          }
          // Detect intra-cluster duplicate target property names assigned to distinct non-peer families.
          const arePeerFams = (a, b) => {
            const fa = pyStr(own(a, 'family'));
            const fb = pyStr(own(b, 'family'));
            const ia = own(familyInfo, fa);
            const ib = own(familyInfo, fb);
            return own(a, 'peer_family') === fb || own(b, 'peer_family') === fa
              || own(ia, 'peer_family') === fb || own(ib, 'peer_family') === fa;
          };
          for (const [targetName, precs] of proposedByTarget.entries()) {
            if (precs.length < 2) continue;
            const distinct = [];
            for (const pr of precs) {
              if (!distinct.some((d) => pyStr(d.family) === pyStr(pr.family) || arePeerFams(d, pr))) {
                distinct.push(pr);
              }
            }
            if (distinct.length >= 2) {
              const allFids = distinct.map((d) => pyStr(d.family));
              for (const pr of distinct) {
                const fid = pyStr(pr.family);
                const others = allFids.filter((x) => x !== fid);
                dupProps.push([pr, targetName, others]);
              }
            }
          }
        }
        const propGap = Boolean(missingProps.length || collidingProps.length || shortProps.length || dupProps.length);
        if (!weak.length && !propGap) break;
        // When a repair call is already triggered for this cluster, piggyback any sibling proven
        // unit that still has >=1 missed minified binding (additive merge keeps Pass-1 names).
        if (!isGiantGapPass && (weak.length || propGap)) {
          for (const uid of unitIds) {
            if (weak.includes(uid)) continue;
            const a = assessed[uid];
            if (['proven', 'tested'].includes(tierOf(a))) {
              const [missed] = missedMinified(uid, a);
              if (missed.length) {
                weak.push(uid);
                put(namingGaps, uid, missed);
              }
            }
          }
        }
        const propFeedbackParts = [];
        if (missingProps.length) {
          const linesMp = missingProps.slice(0, 16).map((p) => `- \`${pyStr(p.family)}\` (mangled key \`.${pyStr(own(p, 'key') ?? null)}\`, ${has(p, 'sites') ? pyStr(p.sites) : '1'} sites): \`${pySlice(strOrEmpty(own(p, 'sample')), 0, 90)}\``);
          propFeedbackParts.push(
            '### Missing Safe Property Names\n'
            + 'You left these safe internal property families unnamed. Provide a concise domain camelCase name for EVERY ONE in `property_names`:\n'
            + linesMp.join('\n'),
          );
        }
        if (shortProps.length) {
          const linesSp = shortProps.slice(0, 12).map(([p, bad]) => `- \`${pyStr(p.family)}\` (key \`.${pyStr(own(p, 'key') ?? null)}\`): proposed \`${bad}\` is still minified (<=2 chars) — replace with a descriptive camelCase domain property name.`);
          propFeedbackParts.push('### Still-Minified Property Names (MUST expand)\n' + linesSp.join('\n'));
        }
        if (collidingProps.length || dupProps.length) {
          const linesCp = [
            ...collidingProps.slice(0, 12).map(([p, bad]) => `- \`${pyStr(p.family)}\` (key \`.${pyStr(own(p, 'key') ?? null)}\`): proposed \`${bad}\` collides with an existing string/property in this file — pick a distinct camelCase synonym (e.g. add a domain qualifier like \`Code\`, \`Amt\`, \`Label\`, \`Val\`, \`Text\`, \`Flag\`).`),
            ...dupProps.slice(0, 12).map(([p, bad, others]) => `- \`${pyStr(p.family)}\` (key \`.${pyStr(own(p, 'key') ?? null)}\`): proposed \`${bad}\` duplicates property family ${others.map((x) => `\`${x}\``).join(', ')} in this cluster — assign distinct domain camelCase names to each distinct property family.`),
          ];
          propFeedbackParts.push('### Colliding Property Names (MUST avoid)\n' + linesCp.join('\n'));
        }
        let retry;
        if (this.clusterMode === 'auto' && (cMode === 'rewrite' || truthy(namingGaps) || propGap)) {
          const targetUids = weak.length ? weak : unitIds.slice(0, 2);
          const weakUnits = [];
          for (const uid of targetUids) {
            if (!has(byId, uid)) continue;
            let uObj = byId[uid];
            if (isGiantGapPass && has(namingGaps, uid)) {
              const missedSet = new Set(namingGaps[uid]);
              const uIds = { ...dictOr(own(uObj, 'identifiers')) };
              uIds.ordered_bindings = listOr(own(uIds, 'ordered_bindings'))
                .filter((b) => isDict(b) && missedSet.has(strOrEmpty(own(b, 'id'))));
              uObj = { ...uObj, identifiers: uIds };
            }
            weakUnits.push(uObj);
          }
          const weakPack = { ...pack, units: weakUnits };
          const repairMsgs = buildClusterMessages(weakPack, { mode: 'rename_manifest' });
          const feedbackParts = [];
          for (const uid of weak) {
            const a = assessed[uid];
            if (truthy(own(a, 'feedback')) && !isGiantGapPass) feedbackParts.push(a.feedback);
            if (has(namingGaps, uid)) {
              feedbackParts.push(
                `### ${pyStr(uid)} (incomplete renaming)\n`
                + `- These minified/disambiguated bindings were left unrenamed: ${namingGaps[uid].slice(0, 48).map((x) => `\`${x}\``).join(', ')}. `
                + 'You MUST provide concise, idiomatic camelCase domain names for EVERY ONE of them (never keep `_1`/`_2` suffixes).',
              );
            }
            const priorNames = D(dictOr(own(a, 'own_renames')), dictOr(own(a, 'local_renames')));
            if (truthy(priorNames)) {
              feedbackParts.push(
                `Concise Pass-1 names already proposed for \`${pyStr(uid)}\` (keep these exact concise names where accurate and fill in any missing bindings): `
                + pyJsonCompact(priorNames),
              );
            }
          }
          feedbackParts.push(...propFeedbackParts);
          if (feedbackParts.length && repairMsgs.length) {
            const last = repairMsgs[repairMsgs.length - 1];
            repairMsgs[repairMsgs.length - 1] = {
              ...last,
              content: last.content
                + '\n\n## Previous Attempt Feedback\n'
                + 'Your previous attempt either changed behaviour, left minified/disambiguated bindings unrenamed, or left safe `property_names` missing/colliding. '
                + 'Return ONLY a compact rename manifest (`restored_name`, `renames`, and `property_names`) using concise idiomatic JS names:\n\n'
                + feedbackParts.join('\n\n'),
            };
          }
          retry = await this._sample(repairMsgs, targetUids, weakPack, screenshotPath, { mode: 'rename_manifest' });
        } else {
          const targetUids = weak.length ? weak : unitIds.slice(0, 2);
          const fbList = [
            ...weak.map((uid) => or(own(assessed[uid], 'feedback'),
              `### ${pyStr(uid)}\n- Rename all remaining minified bindings: ${(has(namingGaps, uid) ? namingGaps[uid] : []).slice(0, 48).join(', ')}`)),
            ...propFeedbackParts,
          ];
          history = [...history, { role: 'user', content: buildRepairMessage(fbList, targetUids) }];
          retry = await this._sample(history, targetUids, pack, screenshotPath, { mode: cMode });
          history = [...history, { role: 'assistant', content: retry.raw }];
        }
        localCalls += 1;
        localRepairs += 1;
        localPromptTokens += own(retry, 'prompt_tokens') ?? 0;
        localTokens += retry.tokens;
        const retryCands = candidates(retry.parsed);
        for (const uid of weak) {
          const rcand = own(retryCands, uid);
          if (rcand === null || rcand === undefined) continue;
          put(latestCands, uid, rcand);
          const prevA = assessed[uid];
          const candsToTry = [rcand];
          if (['proven', 'tested', 'partial', 'names_only'].includes(tierOf(prevA)) && isDict(rcand) && !truthy(own(rcand, 'code'))) {
            const prevLocals = dictOr(own(prevA, 'local_renames'));
            const prevOwnMap = dictOr(own(prevA, 'own_renames'));
            const prevProps = dictOr(own(prevA, 'prop_proposals'));
            const newRenames = isDict(own(rcand, 'renames')) ? rcand.renames : {};
            const newProps = isDict(own(rcand, 'prop_renames')) ? rcand.prop_renames : {};
            // Strictly additive merge: preserve Pass-1's accurate in-context non-minified
            // names (`keepPrev`) and let Pass-2's manifest fill in missed/short bindings.
            const keepPrev = D();
            for (const [k, v] of Object.entries(prevLocals)) {
              if (isStr(v) && !isMinifiedOrObf(v) && !DISAMBIG_RE.test(v)) put(keepPrev, k, v);
            }
            const mergedRenames = D(D(prevLocals, newRenames), keepPrev);
            const mergedProps = D(prevProps, newProps);
            const emitted = or(own(byId[uid], 'emitted_name'), '');
            const prevOwn = own(prevOwnMap, emitted);
            const mergedCand = { ...rcand, renames: mergedRenames };
            if (truthy(mergedProps)) mergedCand.prop_renames = mergedProps;
            if (truthy(prevOwn) && !isMinifiedOrObf(pyStr(prevOwn)) && !DISAMBIG_RE.test(pyStr(prevOwn))) {
              mergedCand.restored_name = prevOwn;
            } else if (!truthy(own(mergedCand, 'restored_name')) && truthy(prevOwn)) {
              mergedCand.restored_name = prevOwn;
            }
            const changedRenames = Object.keys(mergedRenames).length !== Object.keys(newRenames).length
              || Object.keys(mergedRenames).some((k) => mergedRenames[k] !== newRenames[k]);
            const changedProps = Object.keys(mergedProps).length !== Object.keys(newProps).length
              || Object.keys(mergedProps).some((k) => mergedProps[k] !== newProps[k]);
            if (changedRenames || changedProps || own(mergedCand, 'restored_name') !== own(rcand, 'restored_name')) {
              candsToTry.unshift(mergedCand);
            }
          }
          let bestA = prevA;
          for (const candItem of candsToTry) {
            const again = await this._assess(byId[uid], originals[uid], candItem, { renamableKeys });
            const ra = rankOf(tierOf(again));
            const rb = rankOf(tierOf(bestA));
            if (ra > rb || (ra === rb && renameCount(again) > renameCount(bestA))) bestA = again;
          }
          put(assessed, uid, bestA);
        }
        for (const [calleeSym, hinfo] of Object.entries(dictOr(own(retry.parsed, 'callee_hints')))) {
          setdefault(setdefault(parsed, 'callee_hints', {}), calleeSym, hinfo);
        }
        const repairPropFams = new Set([
          ...collidingProps.map(([p]) => pyStr(p.family)),
          ...shortProps.map(([p]) => pyStr(p.family)),
          ...dupProps.map(([p]) => pyStr(p.family)),
          ...missingProps.map((p) => pyStr(p.family)),
        ]);
        for (const [famId, rawPropName] of Object.entries(dictOr(own(retry.parsed, 'property_names')))) {
          const propName = isDict(rawPropName) ? own(rawPropName, 'name') : rawPropName;
          if (isStr(propName) && truthy(pyStrip(propName))) {
            const cleanPn = pyStrip(propName);
            const prevPn = own(dictOr(own(parsed, 'property_names')), famId);
            const prevS = or(isDict(prevPn) ? own(prevPn, 'name') : prevPn, '');
            const prevNeedsFix = !truthy(prevS)
              || takenProps.has(prevS)
              || isShortOrMinifiedProp(prevS)
              || repairPropFams.has(pyStr(famId));
            const cleanOk = !takenProps.has(cleanPn) && (!truthy(prevS) || !isShortOrMinifiedProp(cleanPn));
            if (prevNeedsFix && cleanOk) put(setdefault(parsed, 'property_names', {}), famId, cleanPn);
          }
        }
      }
      // Filter hallucinated / repeated callee_hints keys to prompt-listed external callees when available.
      const promptCallees = new Set(listOr(own(pack, 'external_callees_to_name')).filter((c) => isDict(c) && truthy(own(c, 'emitted'))).map((c) => c.emitted));
      if (isDict(own(parsed, 'callee_hints'))) {
        if (promptCallees.size) {
          parsed.callee_hints = D(Object.fromEntries(Object.entries(parsed.callee_hints).filter(([k]) => promptCallees.has(k))));
        } else if (len(parsed.callee_hints) > 24) {
          parsed.callee_hints = D(Object.fromEntries(Object.entries(parsed.callee_hints).slice(0, 24)));
        }
      }

      return {
        cid, pack, units, unit_ids: unitIds, parsed, assessed, first_tiers: firstTiers,
        calls: localCalls, repairs: localRepairs, prompt_tokens: localPromptTokens, tokens: localTokens,
      };
    };

    const baseWaveWidth = clusters.length > 6 ? 6 : 3;
    const unitWaveIndex = D();
    while (dirty.size) {
      if (wavesDone > 0 && budgetS > 0 && (now() - assetStarted) >= budgetS) {
        inc(stats, 'budget_cutoff');
        break;
      }
      // Harness-13: Anchor-first Wave 1 for small multi-cluster bundles (<= 4 clusters).
      // Run the highest-priority anchor cluster alone on Wave 1 so verified names, `callee_hints`,
      // `type_names`, and `knownPropNames` propagate before remaining clusters run.
      const waveWidth = (clusters.length <= 4 && wavesDone === 0) ? 1 : baseWaveWidth;
      wavesDone += 1;
      // Pop up to `waveWidth` highest-priority dirty clusters and sample/verify them concurrently,
      // then merge their verified discoveries in deterministic priority order.
      const waveItems = [];
      while (dirty.size && waveItems.length < waveWidth) {
        let cid = null;
        let best = -Infinity;
        for (const [k, entry] of dirty) if (cid === null || entry.priority > best) { cid = k; best = entry.priority; }
        const entry = dirty.get(cid);
        dirty.delete(cid);
        visits.set(cid, (visits.get(cid) || 0) + 1);
        if (!truthy(own(packsByCid[cid], 'units'))) continue;
        const rewritten = D();
        for (const [k, v] of Object.entries(unitResults)) put(rewritten, k, v.code);
        const pack = promptPack(packsByCid[cid], {
          rewritten, calleeVotes: calleeHintsStore, calleeVotesByUid: calleeHintsByUid, knownConnected, unitKnown, unitSpans,
          knownPropNames, inbox: entry.inbox,
        });
        waveItems.push([cid, pack]);
      }
      if (!waveItems.length) break;

      const waveResults = waveItems.length === 1
        ? [await processCluster(waveItems[0][0], waveItems[0][1])]
        : await Promise.all(waveItems.map(([cid, pack]) => processCluster(cid, pack)));

      for (const res of waveResults) {
        const { cid, pack, units, unit_ids: unitIds, parsed, assessed, first_tiers: firstTiers } = res;
        inc(stats, 'model_calls', res.calls);
        inc(stats, 'repair_calls', res.repairs);
        inc(stats, 'prompt_tokens', res.prompt_tokens ?? 0);
        inc(stats, 'tokens', res.tokens);

        const modRec = own(modById, pyStr(own(dictOr(own(pack, 'module')), 'id') ?? null));
        for (const [key, field] of [['module_path', 'path'], ['module_summary', 'summary']]) {
          if (field === 'path' && modRec?._lockedPath) continue;
          if (field === 'summary' && modRec?._lockedSummary) continue;
          if (modRec && isStr(own(parsed, key)) && truthy(pyStrip(parsed[key]))) {
            modRec[field] = field === 'path'
              ? sanitizeModulePath(pyStrip(parsed[key]), { ext: targetExt, fallbackName: modRec.id })
              : pyStrip(parsed[key]);
          }
        }

        const newlyNamedTypes = [];
        for (const [tid, tinfo] of Object.entries(dictOr(own(parsed, 'type_names')))) {
          const trec = own(dictOr(own(typeRegistry, 'types')), tid);
          const tname = isDict(tinfo) ? own(tinfo, 'name') : (isStr(tinfo) ? tinfo : null);
          if (truthy(trec) && truthy(tname) && own(trec, 'name') !== tname && IDENT_FULL_RE.test(pyStr(tname))) {
            trec.name = pyStr(tname);
            if (isDict(tinfo) && truthy(own(tinfo, 'summary'))) trec.summary = pyStr(tinfo.summary);
            newlyNamedTypes.push(pyStr(tname));
            inc(stats, 'types_named');
          }
        }

        const resTakenProps = new Set([
          ...listOr(own(pack, 'taken_prop_names')),
          ...listOr(own(prep, 'taken_prop_names')),
        ]);
        const packPropSites = new Map();
        for (const p of listOr(own(pack, 'renamable_properties'))) {
          if (isDict(p) && truthy(own(p, 'family'))) packPropSites.set(pyStr(p.family), pyInt(or(own(p, 'sites'), 0)));
        }
        for (const [fid, rawPname] of Object.entries(dictOr(own(parsed, 'property_names')))) {
          const fidS = pyStr(fid);
          const finfo = own(familyInfo, fidS);
          const pname = isDict(rawPname) ? own(rawPname, 'name') : rawPname;
          if (!truthy(finfo) || !isStr(pname) || !IDENT_FULL_RE.test(pname)) continue;
          const origK = finfo.key;
          if (pname === origK) continue;
          if (resTakenProps.size && resTakenProps.has(pname)) continue;
          const uOccs = dictOr(own(finfo, 'unit_occs'));
          let clusterSites;
          if (truthy(uOccs)) {
            clusterSites = 0;
            for (const u of unitIds) {
              if (!has(uOccs, u)) continue;
              const v = uOccs[u];
              clusterSites += Array.isArray(v) ? v.length : pyInt(or(v, 1));
            }
          } else {
            clusterSites = packPropSites.has(fidS) ? packPropSites.get(fidS) : pyInt(or(own(finfo, 'sites'), 1));
          }
          const prevRank = has(knownPropRank, fidS) ? knownPropRank[fidS] : 0;
          const prevSites = has(knownPropSites, fidS) ? knownPropSites[fidS] : -1;
          const prevGround = has(knownPropGrounding, fidS) ? knownPropGrounding[fidS] : -1;
          const prevName = has(knownPropNames, fidS) ? knownPropNames[fidS] : '';
          const clusterGround = scorePropClusterGrounding(pack, units, unitSpans, origK, uOccs, finfo);
          const prevIsMin = isShortOrMinifiedProp(prevName);
          const curIsMin = isShortOrMinifiedProp(pname);
          if (prevRank >= 5) {
            if (!prevIsMin && curIsMin) continue;
            if (!prevIsMin || curIsMin) {
              if (clusterGround < prevGround && !(prevGround < 4 && clusterSites >= Math.max(2, prevSites * 2))) continue;
              if (clusterGround > prevGround && clusterGround < 4 && prevSites >= Math.max(2, clusterSites * 2)) continue;
              if (clusterGround === prevGround && clusterSites < prevSites) continue;
            }
          }
          put(knownPropGrounding, fidS, Math.max(prevGround, clusterGround));
          put(knownPropSites, fidS, (clusterGround > prevGround || (prevIsMin && !curIsMin)) ? clusterSites : Math.max(prevSites, clusterSites));
          if (truthy(uOccs)) {
            for (const [fUid, occs] of Object.entries(uOccs)) {
              put(propertyRenames, `fam|${fid}|${fUid}|${pyStr(origK)}`, { from: origK, to: pname, rank: 5, unit: fUid, family: fidS, key_occs: occs });
            }
          } else {
            put(propertyRenames, `fam|${fid}|${pyStr(origK)}`, { from: origK, to: pname, rank: 5, family: fidS });
          }
          put(knownPropNames, fidS, pname);
          put(knownPropRank, fidS, 5);
          put(knownPropCluster, fidS, cid);
          put(knownPropWave, fidS, wavesDone);
          // Propagate consistent naming across linked copy-through peer families at rank 2 (a direct
          // rank-3 proposal on the peer still takes precedence).
          for (const [otherFid, otherInfo] of Object.entries(familyInfo)) {
            if (otherFid === pyStr(fid)) continue;
            const isPeer = own(otherInfo, 'peer_family') === pyStr(fid) || own(finfo, 'peer_family') === otherFid;
            if (isPeer && (has(knownPropRank, otherFid) ? knownPropRank[otherFid] : 0) < 2 && own(otherInfo, 'key') === origK) {
              const oOccs = dictOr(own(otherInfo, 'unit_occs'));
              if (truthy(oOccs)) {
                for (const [fUid, occs] of Object.entries(oOccs)) {
                  setdefault(propertyRenames, `fam|${otherFid}|${fUid}|${pyStr(origK)}`, { from: origK, to: pname, rank: 2, unit: fUid, family: otherFid, key_occs: occs });
                }
              } else {
                setdefault(propertyRenames, `fam|${otherFid}|${pyStr(origK)}`, { from: origK, to: pname, rank: 2, family: otherFid });
              }
              setdefault(knownPropNames, otherFid, pname);
              put(knownPropRank, otherFid, Math.max(has(knownPropRank, otherFid) ? knownPropRank[otherFid] : 0, 2));
            }
          }
        }

        let clusterGain = newlyNamedTypes.length > 0;
        for (const uid of unitIds) {
          setdefault(unitWaveIndex, uid, wavesDone);
          if (record(cid, uid, assessed[uid])) clusterGain = true;
          if (tierOf(assessed[uid]) !== firstTiers[uid]) inc(stats, 'units_improved_by_repair');
        }

        const extUidByEmitted = D();
        for (const c of listOr(own(pack, 'external_callees_to_name'))) {
          if (isDict(c) && truthy(own(c, 'emitted')) && truthy(own(c, 'unit_id'))) put(extUidByEmitted, c.emitted, c.unit_id);
        }
        for (const [calleeSym, hinfo] of Object.entries(dictOr(own(parsed, 'callee_hints')))) {
          const hname = isDict(hinfo) ? own(hinfo, 'name') : (isStr(hinfo) ? hinfo : null);
          if (!truthy(hname)) continue;
          const hrole = isDict(hinfo) ? (own(hinfo, 'role') ?? null) : null;
          let targetsUid = new Set();
          for (const uid of unitIds) {
            const t = resolveCalleeUid(uid, calleeSym);
            if (truthy(t)) targetsUid.add(t);
          }
          if (!targetsUid.size && has(extUidByEmitted, calleeSym)) targetsUid = new Set([extUidByEmitted[calleeSym]]);
          inc(stats, 'callee_hints_emitted');
          if (targetsUid.size) {
            for (const tid of targetsUid) {
              setdefault(calleeHintsByUid, tid, []).push({ from: cid, name: pyStr(hname), role: hrole });
              setdefault(unitKnown, tid, { restored_name: pyStr(hname), role: hrole, verified: false });
              const tcid = own(uidToCid, tid);
              if (truthy(tcid)) {
                wake(tcid, cid, 3.0, { direction: 'top_down', from: cid, target: calleeSym, target_uid: tid, proposed_name: pyStr(hname), role: hrole });
              }
            }
          } else if (!(nameToUids.get(calleeSym) || []).length) {
            setdefault(calleeHintsStore, calleeSym, []).push({ from: cid, name: pyStr(hname), role: hrole });
            setdefault(knownConnected, calleeSym, { restored_name: pyStr(hname), role: hrole, verified: false });
          }
        }

        if (clusterGain && clusters.length > 1) {
          for (const u of units) {
            const uid = u.unit_id;
            const restoredU = own(or(own(unitKnown, uid), or(own(knownConnected, u.emitted_name), {})), 'restored_name') ?? null;
            const cidsDone = new Set();
            for (const callerUid of callersOfUid.get(uid) || []) {
              const tcid = own(uidToCid, callerUid);
              if (truthy(tcid) && !cidsDone.has(tcid)) {
                cidsDone.add(tcid);
                wake(tcid, cid, 2.0, { direction: 'bottom_up', from: u.emitted_name, from_unit: uid, restored: restoredU });
              }
            }
            if (!truthy(callersOfUid.get(uid))) {
              for (const cs of listOr(own(u, 'caller_sites'))) {
                for (const target of symToCids.get(or(own(cs, 'caller'), '')) || []) {
                  if (!cidsDone.has(target)) {
                    cidsDone.add(target);
                    wake(target, cid, 2.0, { direction: 'bottom_up', from: u.emitted_name, from_unit: uid, restored: restoredU });
                  }
                }
              }
            }
          }
        }
      }
    }

    // Targeted top-down refinement: early bottom-up leaf helpers often had only mangled caller names
    // and picked generic names. Now that their callers are restored, re-run up to 4 high-impact leaf
    // clusters with restored caller context, accepting updates only when the tier holds or improves
    // and naming becomes more specific.
    const enableTdRefine = !['0', 'false', 'no'].includes(pyStrip(process.env.SOURCEMEDIC_TOP_DOWN_REFINE ?? '1').toLowerCase());
    const hasCrossClusterDecodedProps = clusters.length > 1 && len(knownPropNames) >= 1 && Object.keys(knownPropCluster).length >= 1;
    const hasDecodedProps = len(knownPropNames) >= 3 || hasCrossClusterDecodedProps;
    if (enableTdRefine && (wavesDone >= 2 || hasDecodedProps || clusters.length >= 2) && (budgetS <= 0 || (now() - assetStarted) < budgetS * 0.80)) {
      const refineCands = [];
      for (const [cid, pk] of Object.entries(packsByCid)) {
        const pkUnits = listOr(own(pk, 'units'));
        if (!pkUnits.length) continue;
        const pkPropFids = listOr(own(pk, 'renamable_properties'))
          .map((p) => pyStr(own(p, 'family')))
          .filter(Boolean);
        const unitCallersMap = D();
        let score = 0;
        for (const u of pkUnits) {
          const uid = u.unit_id;
          const uWave = has(unitWaveIndex, uid) ? unitWaveIndex[uid] : 999;
          const curName = strOrEmpty(or(own(dictOr(own(unitKnown, uid)), 'restored_name'), own(u, 'emitted_name')));
          const curTier = tierOf(or(own(unitResults, uid), {}));
          const isWeakName = pyLen(curName) <= 2 || GENERIC_UNIT_NAMES.has(curName.toLowerCase()) || ['names_only', 'original'].includes(curTier);
          if (!isWeakName) continue;
          const hasCrossPropsForUnit = clusters.length > 1 && len(knownPropNames) >= 1 && (
            pkPropFids.some((fid) => has(knownPropNames, fid) && (
              (has(knownPropCluster, fid) && knownPropCluster[fid] !== cid)
              || ((has(knownPropWave, fid) ? knownPropWave[fid] : 0) > uWave)
            ))
            || Object.keys(knownPropNames).some((k) => (
              (has(knownPropCluster, k) && knownPropCluster[k] !== cid)
              || ((has(knownPropWave, k) ? knownPropWave[k] : 0) > uWave)
            ))
          );
          const laterCallers = [];
          for (const callerUid of callersOfUid.get(uid) || []) {
            const callerCid = own(uidToCid, callerUid);
            const callerWave = has(unitWaveIndex, callerUid) ? unitWaveIndex[callerUid] : 0;
            const unseenCaller = callerWave > uWave
              || (truthy(callerCid) && callerCid !== cid && (callerWave >= uWave || hasCrossPropsForUnit));
            if (!unseenCaller) continue;
            const cname = strOrEmpty(own(dictOr(own(unitKnown, callerUid)), 'restored_name'));
            if (pyLen(cname) >= 4 && !GENERIC_UNIT_NAMES.has(cname.toLowerCase()) && !laterCallers.includes(cname)) laterCallers.push(cname);
          }
          if (laterCallers.length) {
            put(unitCallersMap, uid, laterCallers.slice(0, 5));
            score += laterCallers.length + (['names_only', 'original'].includes(curTier) ? 2 : 1) + (hasCrossPropsForUnit ? 1 : 0);
          } else if (hasCrossPropsForUnit || (hasDecodedProps && truthy(own(pk, 'renamable_properties')))) {
            // Property-informed refinement: revisit weak/generic units now that mangled object
            // properties are decoded across waves/clusters.
            put(unitCallersMap, uid, []);
            score += 2;
          }
        }
        if (truthy(unitCallersMap)) refineCands.push([score, cid, unitCallersMap]);
      }
      refineCands.sort((x, y) => (y[0] - x[0]) || pyCmp(x[1], y[1]));
      const tdPicked = refineCands.slice(0, 4);
      if (tdPicked.length) {
        const tdItems = [];
        for (const [, cid, uCallers] of tdPicked) {
          // Keep original lifted unit code (`rewritten={}`) so assessment stays anchored to the
          // original mangled bindings.
          const pkTd = promptPack(packsByCid[cid], {
            rewritten: {}, calleeVotes: calleeHintsStore, calleeVotesByUid: calleeHintsByUid, knownConnected, unitKnown,
            unitSpans, knownPropNames, inbox: [{ direction: 'top_down_refine', restored_callers: uCallers }],
          });
          for (const u of listOr(own(pkTd, 'units'))) {
            const uid = u.unit_id;
            if (has(uCallers, uid)) {
              u.top_down_refine_note = uCallers[uid].length
                ? `Callers now restored as ${uCallers[uid].join(', ')}; replace any generic helper/param/property names with specific domain names matching these callers.`
                : 'Mangled object properties in this bundle are now decoded in the property map above; replace any generic helper/param/local names with specific domain names matching those decoded properties.';
            }
          }
          tdItems.push([cid, pkTd, uCallers]);
        }
        const tdResults = tdItems.length === 1
          ? [[tdItems[0][2], await processCluster(tdItems[0][0], tdItems[0][1])]]
          : await mapLimit(tdItems, Math.min(3, tdItems.length), async (it) => [it[2], await processCluster(it[0], it[1])]);
        for (const [uCallers, res] of tdResults) {
          const { cid, parsed, assessed } = res;
          inc(stats, 'model_calls', res.calls);
          inc(stats, 'repair_calls', res.repairs);
          inc(stats, 'prompt_tokens', res.prompt_tokens);
          inc(stats, 'tokens', res.tokens);
          for (const uid of res.unit_ids) {
            if (!has(uCallers, uid)) continue;
            const newA = own(assessed, uid);
            const oldA = or(own(unitResults, uid), {});
            if (!truthy(newA)) continue;
            const newTier = tierOf(newA);
            const oldTier = tierOf(oldA);
            if (rankOf(newTier) < rankOf(oldTier)) continue;
            const unitRec = res.units.find((u) => u.unit_id === uid);
            const emitted = unitRec ? unitRec.emitted_name : '';
            const newName = strOrEmpty(or(own(dictOr(own(newA, 'own_renames')), emitted), own(newA, 'pred_name')));
            const oldName = strOrEmpty(or(own(dictOr(own(unitKnown, uid)), 'restored_name'), emitted));
            const oldIsGeneric = pyLen(oldName) <= 2 || GENERIC_UNIT_NAMES.has(oldName.toLowerCase());
            const newIsSpecific = pyLen(newName) >= 4 && !GENERIC_UNIT_NAMES.has(newName.toLowerCase()) && newName !== oldName;
            const moreLocals = renameCount(newA) > renameCount(oldA);
            if (rankOf(newTier) > rankOf(oldTier) || (oldIsGeneric && newIsSpecific) || moreLocals) {
              if (record(cid, uid, newA)) inc(stats, 'top_down_refined_units');
            }
          }
          // Also absorb any newly discovered family property names from top-down refinement.
          for (const [fid, rawPname] of Object.entries(dictOr(own(parsed, 'property_names')))) {
            const finfo = own(familyInfo, pyStr(fid));
            const pname = isDict(rawPname) ? own(rawPname, 'name') : rawPname;
            if (truthy(finfo) && isStr(pname) && IDENT_FULL_RE.test(pname) && pname !== finfo.key && !has(knownPropNames, pyStr(fid))) {
              const origK = finfo.key;
              const uOccs = dictOr(own(finfo, 'unit_occs'));
              if (truthy(uOccs)) {
                for (const [fUid, occs] of Object.entries(uOccs)) {
                  put(propertyRenames, `fam|${fid}|${fUid}|${pyStr(origK)}`, { from: origK, to: pname, rank: 5, unit: fUid, family: pyStr(fid), key_occs: occs });
                }
              } else {
                put(propertyRenames, `fam|${fid}|${pyStr(origK)}`, { from: origK, to: pname, rank: 5, family: pyStr(fid) });
              }
              put(knownPropNames, pyStr(fid), pname);
              put(knownPropRank, pyStr(fid), 5);
            }
          }
        }
      }
    }

    const hasTopLevelUnit = (nm) => (nameToUids.get(nm) || []).some((uid) => strOrEmpty(own(dictOr(own(unitSpans, uid)), 'scope')).endsWith('::0'));

    // Safe local renames for mangled ESM import bindings using model `callee_hints` (rank 2) or
    // descriptive single-specifier chunk stems (rank 1).
    for (const impMeta of listOr(own(prep, 'mangled_imports'))) {
      const local = strOrEmpty(own(impMeta, 'local'));
      if (!local || hasTopLevelUnit(local)) continue;
      let targetName = null;
      let targetRank = 1;
      const votes = listOr(own(calleeHintsStore, local));
      if (votes.length) {
        const voteCounts = new Map();
        for (const v of votes) {
          const cand = pyStrip(strOrEmpty(isDict(v) ? own(v, 'name') : v));
          if (pyLen(cand) >= 3 && cand !== local && IDENT_FULL_RE.test(cand)) voteCounts.set(cand, (voteCounts.get(cand) || 0) + 1);
        }
        if (voteCounts.size) {
          targetName = [...voteCounts].sort((x, y) => (y[1] - x[1]) || pyCmp(x[0], y[0]))[0][0];
          targetRank = 2;
        }
      }
      const idiomRank = pyInt(or(own(impMeta, 'idiom_rank'), 1));
      if (truthy(own(impMeta, 'idiom_hint'))) {
        const ih = pyStrip(pyStr(impMeta.idiom_hint));
        if (pyLen(ih) >= 3 && ih !== local && IDENT_FULL_RE.test(ih) && (!targetName || idiomRank >= 2)) {
          targetName = ih;
          targetRank = Math.max(1, idiomRank);
        }
      }
      if (!targetName && truthy(own(impMeta, 'single_from_chunk')) && truthy(own(impMeta, 'clean_stem'))) {
        const stem = pyStr(impMeta.clean_stem);
        if (pyLen(stem) >= 3 && stem !== local && IDENT_FULL_RE.test(stem)) {
          targetName = stem;
          targetRank = 1;
        }
      }
      if (targetName) {
        // Preserve an uppercase first letter (JSX components) without distorting known lowercase
        // runtime helper names.
        if (isUpperChar(firstChar(local)) && isLowerChar(firstChar(targetName)) && !targetName.startsWith('_') && !LOWER_RUNTIME.has(targetName)) {
          targetName = firstChar(targetName).toUpperCase() + restChars(targetName);
        }
        setdefault(symbolRenames, `imp|${local}`, { key: `imp|${local}`, unit: null, from: local, to: targetName, rank: targetRank });
      }
    }

    // Apply model `callee_hints` to minified decomposed container owners (e.g. `var J = { ... }` in
    // Vue SFCs or `var l = new class { ... }()` whose methods were decomposed into separate units).
    for (const owner of decomposedOwners) {
      const oname = strOrEmpty(own(owner, 'name'));
      if (!oname || hasTopLevelUnit(oname)) continue;
      const votes = listOr(own(calleeHintsStore, oname));
      if (!votes.length) continue;
      const voteCounts = new Map();
      for (const v of votes) {
        const cand = pyStrip(strOrEmpty(isDict(v) ? own(v, 'name') : v));
        if (pyLen(cand) >= 3 && cand !== oname && IDENT_FULL_RE.test(cand)) voteCounts.set(cand, (voteCounts.get(cand) || 0) + 1);
      }
      if (voteCounts.size) {
        const targetName = [...voteCounts].sort((x, y) => (y[1] - x[1]) || pyCmp(x[0], y[0]))[0][0];
        setdefault(symbolRenames, `owner|${oname}`, { key: `owner|${oname}`, unit: null, from: oname, to: targetName, rank: 2 });
      }
    }

    // DOM/UI triggers of units that invoke external callees/globals, so `restoreApp` propagates them
    // into provider files in later waves.
    const calleeDomTriggers = D();
    for (const pk of Object.values(packsByCid)) {
      for (const u of listOr(own(pk, 'units'))) {
        const uid = own(u, 'unit_id');
        const trigs = [...listOr(own(u, 'dom_event_triggers')), ...listOr(own(u, 'inherited_dom_triggers'))];
        if (!trigs.length) continue;
        const callerRestored = or(own(dictOr(own(unitKnown, uid)), 'restored_name'), or(own(u, 'emitted_name'), uid ?? null));
        for (const ext of listOr(own(dictOr(own(u, 'identifiers')), 'outer_refs'))) {
          if (!isStr(ext) || !ext) continue;
          const dst = setdefault(calleeDomTriggers, ext, []);
          for (const tr of trigs.slice(0, 3)) {
            if (dst.length < 6) {
              dst.push({
                event: own(tr, 'event') ?? null,
                label: own(tr, 'label') ?? null,
                element: own(tr, 'element') ?? null,
                selector: own(tr, 'selector') ?? null,
                source: or(own(tr, 'source'), 'cross_file_dom'),
                via_caller: callerRestored,
                via_caller_restored: callerRestored,
              });
            }
          }
        }
      }
    }

    return {
      ok: true,
      code,
      lifted_code: liftedCode,
      prep,
      clusters,
      packs_by_cid: packsByCid,
      unit_results: unitResults,
      unit_outcomes: unitOutcomes,
      unit_known: unitKnown,
      family_info: familyInfo,
      symbol_renames_map: symbolRenames,
      property_renames_map: propertyRenames,
      library_refs: libraryRefs,
      unit_spans: unitSpans,
      stats,
      prior: truthy(prior),
      discovered_symbols: knownConnected,
      discovered_callee_hints: calleeHintsStore,
      discovered_callee_dom_triggers: calleeDomTriggers,
      discovered_props: knownPropNames,
      assemble: {
        shipped: code,
        filename,
        default_virtual_path: defaultVp,
        lifted_code: liftedCode,
        deobf_code: own(prep, 'deobf_code') ?? null,
        deobf_map: own(prep, 'deobf_map') ?? null,
        modules,
        unit_results: unitResults,
        unit_spans: unitSpans,
        symbol_renames: Object.values(symbolRenames),
        property_renames: Object.values(propertyRenames),
        type_registry: typeRegistry,
        library_modules: StructuralRestorer._libraryModules(modules, libraryCands, or(own(prep, 'library_files'), {})),
      },
    };
  }

  /** Modules every unit of which was settled from one file of a package that the index holds:
   * assembly shows each as that file. */
  static _libraryModules(modules, cands, files) {
    const out = [];
    for (const m of modules) {
      const uids = listOr(own(m, 'unitIds'));
      if (!truthy(own(m, 'library')) || !uids.length || uids.some((uid) => !has(cands, uid))) continue;
      const keys = new Set(uids.map((u) => {
        const ref = cands[u].ref;
        return `${pyStr(own(ref, 'package') ?? null)}@${strOrEmpty(own(ref, 'version'))}/${pyStr(own(ref, 'file') ?? null)}`;
      }));
      if (keys.size !== 1 || !has(files, [...keys][0])) continue;
      const key = [...keys][0];
      out.push({
        module_id: m.id, key, source: files[key], units: uids.map((u) => ({ uid: u, code: cands[u].code, pos: cands[u].pos })),
      });
    }
    return out;
  }

  /** Give the units the model's rewrites proved or tested to every index that takes them (a recovery
   * cache): the next asset containing the same unit reuses it without a model call. Units that came
   * from an index are not given back. */
  async _publish(ctx, renames) {
    const targets = this.indexes.filter((spec) => isDict(spec) && truthy(own(spec, 'publish')));
    if (!targets.length) return 0;
    const spans = or(own(ctx, 'unit_spans'), {});
    const outcomes = or(own(ctx, 'unit_outcomes'), {});
    const units = [];
    for (const [uid, r] of Object.entries(dictOr(own(ctx, 'unit_results')))) {
      if (['proven', 'tested'].includes(own(r, 'tier')) && truthy(own(dictOr(own(spans, uid)), 'code'))
          && !truthy(own(dictOr(own(outcomes, uid)), 'known')) && r.code !== spans[uid].code) {
        const names = D();
        for (const [k, v] of Object.entries(dictOr(renames))) if (k.startsWith(`${uid}|`)) put(names, k.slice(k.indexOf('|') + 1), v);
        units.push({ code: spans[uid].code, readable: r.code, origin: 'cache', names });
      }
    }
    if (!units.length) return 0;
    let added = 0;
    let cachedEntries = null;
    const entriesForRemote = async () => {
      if (cachedEntries) return cachedEntries;
      const fps = listOr(own(await this.rpc.call('fingerprint', { codes: units.map((u) => u.code) }), 'fingerprints'));
      const entries = [];
      for (let i = 0; i < Math.min(fps.length, units.length); i++) {
        if (truthy(fps[i])) entries.push({ fp: fps[i], code: units[i].readable, origin: 'cache' });
      }
      cachedEntries = entries;
      return entries;
    };
    for (const spec of targets) {
      let out;
      if (typeof own(spec, 'publish') === 'function') {
        const entries = await entriesForRemote();
        if (entries.length) {
          try {
            const count = await spec.publish(entries);
            out = { added: typeof count === 'number' ? count : pyInt(or(own(count, 'added'), 0)) };
          } catch {
            out = { added: 0 };
          }
        } else {
          out = { added: 0 };
        }
      } else if (truthy(own(spec, 'url'))) {
        out = await this.rpc.call('index-publish-remote', { spec, entries: await entriesForRemote() });
      } else {
        out = await this.rpc.call('index-publish', { file: own(spec, 'path') ?? null, units });
      }
      added += pyInt(or(own(out, 'added'), 0));
    }
    return added;
  }

  /** The result for an assembled asset: verification, optional runtime parity, stats. */
  async _complete(ctx, assembled, { verifyParity = false, parityHarness = '', functionProbes = null } = {}) {
    const { code, prep, clusters, unit_results: unitResults, unit_outcomes: unitOutcomes, stats, prior } = ctx;
    if (!truthy(own(assembled, 'ok')) || !truthy(own(assembled, 'source_map'))) {
      return { ok: false, error: or(own(assembled, 'error'), 'source_map_assembly_failed') };
    }

    const whole = or(own(assembled, 'whole_file'), {});
    const tiers = new Map();
    for (const r of Object.values(unitResults)) tiers.set(r.tier, (tiers.get(r.tier) || 0) + 1);
    const verification = {
      // Units are proven (exactly or modulo canonical form), tested in the sandbox, or keep their
      // original structure; program renames are checked over the whole file.
      units: Object.fromEntries(['proven', 'partial', 'tested', 'names_only', 'original'].map((t) => [t, tiers.get(t) || 0])),
      rename_check: own(whole, 'rename_check') ?? null,
      source_map: truthy(own(dictOr(own(assembled, 'source_map_report')), 'ok')) ? 'passed' : 'failed',
      runtime_parity: 'not_run',
    };

    if (verifyParity) {
      const parity = await this.rpc.call('verify-runtime', {
        orig_code: code, ren_code: assembled.code, options: { harness: parityHarness, functionProbes: or(functionProbes, []) },
      });
      if (!(own(parity, 'status') === 'passed' && truthy(own(parity, 'identical')) && truthy(own(parity, 'exercised')))) {
        verification.runtime_parity = 'failed';
        const reason = or(own(parity, 'error'), or(own(parity, 'reason'),
          own(parity, 'status') === 'passed' && !truthy(own(parity, 'exercised')) ? 'not_exercised' : (own(parity, 'status') ?? null)));
        return { ok: false, error: `runtime_parity_failed: ${pyStr(reason)}`, verification, parity };
      }
      verification.runtime_parity = 'passed';
    }

    const published = await this._publish(ctx, or(own(assembled, 'renames'), {}));
    if (published) stats.units_published = published;
    const get = (k) => (has(stats, k) ? stats[k] : 0);
    const modulesOut = listOr(own(assembled, 'modules'));
    const libraryModules = pySorted(new Set(modulesOut.map((m) => own(m, 'path') ?? null)
      .filter((p) => pyStr(p === null ? '' : p).startsWith('node_modules/')))).slice(0, 50);
    const statsOut = {};
    for (const k of ['model_calls', 'repair_calls', 'prompt_tokens', 'tokens', 'types_named', 'callee_hints_emitted', 'units_improved_by_repair']) statsOut[k] = get(k);
    if (prior) for (const k of ['prior_units_matched', 'prior_units_reused', 'prior_units_changed']) statsOut[k] = get(k);
    for (const [k, v] of Object.entries(stats)) {
      if ((k.endsWith('_units_matched') || k.endsWith('_units_reused')) && !k.startsWith('prior_')) put(statsOut, k, v);
    }
    put(statsOut, 'known_match', or(own(prep, 'known_stats'), null));
    if (this.indexes.some((i) => isDict(i) && truthy(own(i, 'publish')))) put(statsOut, 'units_published', get('units_published'));
    Object.assign(statsOut, {
      library_modules: libraryModules,
      library_files_shown: modulesOut.filter((m) => truthy(own(m, 'library'))).length,
      clusters: clusters.length,
      renames_applied: has(whole, 'renames_applied') ? whole.renames_applied : 0,
      renames_skipped: len(or(own(whole, 'renames_skipped'), {})),
      properties_renamed: len(or(own(whole, 'properties_renamed'), {})),
      properties_skipped: or(own(whole, 'properties_skipped'), {}),
      deobfuscated: truthy(own(prep, 'deobfuscated')),
      lifted_stages: or(own(prep, 'lifted_stages'), []),
      dom_triggers: has(dictOr(own(dictOr(own(prep, 'dom_event_graph')), 'stats')), 'total_triggers') ? prep.dom_event_graph.stats.total_triggers : 0,
      unit_outcomes: D(Object.fromEntries(Object.entries(unitOutcomes).slice(0, 300))),
    });
    return {
      ok: true,
      code: assembled.code,
      modules: assembled.modules,
      source_map: assembled.source_map,
      source_map_report: or(own(assembled, 'source_map_report'), {}),
      verification,
      stats: statsOut,
    };
  }
}
