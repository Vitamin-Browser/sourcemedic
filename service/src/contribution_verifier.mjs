/** SourceMedic `POST /v1/map/verify`: is a contributed `/v1/map` answer a heal of the request's code?
 *
 * A contributor healed a script with their own model and sends `{request, response}`: the `/v1/map`
 * request body and the `sourcemedic.map.v1` answer they got. The answer is accepted for a shared
 * cache only when, statically (no model, nothing executed):
 *
 * - it is a well-formed, successful `sourcemedic.map.v1` answer for that request (every asset of a
 *   whole-page request), within size limits;
 * - its Source Map v3 decodes, stays inside the shipped asset and its sources, maps every token to a
 *   token of the same kind (and value, but for identifiers), names the identifiers it maps, and maps
 *   each shipped identifier to the identifier the recovered program has in its place;
 * - the recovered program (its sources, put back in shipped order) is the shipped program, or the
 *   deterministic lift SourceMedic itself applies to it, with only names changed: the same syntax
 *   tree in every node, operator, flag and literal; bindings renamed consistently (the rename
 *   checker: no capture, no escape); globals and property keys renamed only where SourceMedic's own
 *   analyses allow it (a top-level binding shared by the page's scripts renamed in all of them, to a
 *   name the page does not use; a minified key family whose objects stay inside the code, renamed
 *   at every site);
 * - new names are plain ASCII identifiers of reasonable length, and no comment was added.
 *
 * `verifyContribution(request, response)` returns `{ok: true, verified, checks, reasons}` and, when
 * verified, `response`: the answer as a cache should keep it (only what was checked; the
 * contributor's free-form report, statistics and provenance are dropped). A malformed body
 * throws `ContributionBodyError` (HTTP 400).
 */
import { parse as babelParse } from '@babel/parser';
import traverseModule from '@babel/traverse';
import { TraceMap, decodedMappings } from '@jridgewell/trace-mapping';
import { checkJsFormalEquivalence } from './formal_equivalence_checker.mjs';
import { liftDeterministic } from './deterministic_lifter.mjs';
import { rewriteReflectionForRecovery } from './reflection_rewriter.mjs';
import { detectObfuscation } from './deobfuscator.mjs';
import { lexJs, validateShippedMap } from './source_map_tools.mjs';
import { isUsablePropName, looksMangledProp, propertySites, scriptGlobals } from './structural_rename.mjs';
import { analyzeValueFlow } from './value_flow.mjs';

const traverse = traverseModule.default || traverseModule;

export const VERIFY_SCHEMA_VERSION = 'sourcemedic.map.v1';
const MODEL_ALIAS = 'athelas-26b';

/** Size sanity limits (the HTTP body limit bounds the whole request first). */
export const CONTRIBUTION_LIMITS = Object.freeze({
  max_assets: 64,
  max_sources_per_asset: 64,
  // Readable code is longer than minified code; more than this is not a rename of it.
  max_sources_content_ratio: 16,
  sources_content_slack_chars: 64 * 1024,
  max_mappings_ratio: 32,
  mappings_slack_chars: 64 * 1024,
  max_new_identifier_length: 80,
  max_name_length: 256,
  max_source_path_length: 300,
  min_coverage: 0.5,
});

const ALLOWED_ORIGINS = new Set(['recovered', 'normalized']);
const MAP_KEYS = new Set(['version', 'file', 'sourceRoot', 'names', 'sources', 'sourcesContent', 'mappings', 'ignoreList']);
const NEW_NAME_RE = new RegExp(`^[A-Za-z_$][A-Za-z0-9_$]{0,${CONTRIBUTION_LIMITS.max_new_identifier_length - 1}}$`);
const MAP_NAME_RE = /^#?[\p{ID_Start}$_][\p{ID_Continue}$‌‍]*$/u;
const MAX_REASONS = 24;
const ESCAPE_CLAUSES = new Set(['outbound_prop_escape', 'wire_protocol_prop_renamed', 'prop_escape_risk', 'unresolved_dynamic_receiver']);

/** Raised for a body that is not `{request, response}` with a valid `/v1/map` request (HTTP 400). */
export class ContributionBodyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ContributionBodyError';
  }
}

const isDict = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// Names a page's scripts share with the browser: a script's top-level binding may not take one.
const PAGE_GLOBALS = new Set((
  'window self globalThis global document navigator location history screen frames parent top opener ' +
  'name status closed length origin event external performance crypto caches indexedDB localStorage ' +
  'sessionStorage console customElements visualViewport devicePixelRatio innerWidth innerHeight ' +
  'outerWidth outerHeight scrollX scrollY pageXOffset pageYOffset screenX screenY screenLeft screenTop ' +
  'alert confirm prompt print open close stop focus blur postMessage fetch setTimeout clearTimeout ' +
  'setInterval clearInterval requestAnimationFrame cancelAnimationFrame requestIdleCallback ' +
  'cancelIdleCallback queueMicrotask structuredClone atob btoa getComputedStyle getSelection matchMedia ' +
  'scroll scrollBy scrollTo moveBy moveTo resizeBy resizeTo find createImageBitmap reportError ' +
  'Object Function Array Number Boolean String Symbol BigInt Math JSON Date RegExp Error EvalError ' +
  'RangeError ReferenceError SyntaxError TypeError URIError AggregateError Promise Proxy Reflect Map Set ' +
  'WeakMap WeakSet WeakRef FinalizationRegistry ArrayBuffer SharedArrayBuffer DataView Atomics Int8Array ' +
  'Uint8Array Uint8ClampedArray Int16Array Uint16Array Int32Array Uint32Array Float32Array Float64Array ' +
  'BigInt64Array BigUint64Array Intl Iterator globalThis eval isFinite isNaN parseFloat parseInt ' +
  'decodeURI decodeURIComponent encodeURI encodeURIComponent escape unescape undefined NaN Infinity ' +
  'URL URLSearchParams Headers Request Response FormData Blob File FileReader AbortController ' +
  'AbortSignal Event EventTarget CustomEvent MessageChannel MessagePort BroadcastChannel Worker ' +
  'SharedWorker WebSocket XMLHttpRequest TextEncoder TextDecoder Image Audio Option Node Element ' +
  'HTMLElement Document DocumentFragment ShadowRoot Text Comment DOMParser XMLSerializer ' +
  'MutationObserver ResizeObserver IntersectionObserver PerformanceObserver Notification ' +
  'require module exports define process Buffer importScripts arguments'
).split(' '));

// --- Parsing -----------------------------------------------------------------------------------

const PARSE_PLUGINS = ['jsx', 'classProperties', 'classPrivateProperties', 'classPrivateMethods',
  'optionalChaining', 'nullishCoalescingOperator', 'topLevelAwait', 'dynamicImport', 'numericSeparator',
  'objectRestSpread'];

function parseJs(code, startIndex = 0) {
  try {
    return babelParse(String(code), {
      sourceType: 'unambiguous', errorRecovery: false, allowReturnOutsideFunction: true, startIndex,
      plugins: PARSE_PLUGINS,
    });
  } catch {
    return null;
  }
}

function lineStarts(text) {
  const out = [0];
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 10) out.push(i + 1);
    else if (ch === 13) { if (text.charCodeAt(i + 1) === 10) i++; out.push(i + 1); }
  }
  return out;
}

// --- Reasons -----------------------------------------------------------------------------------

class Findings {
  constructor() {
    this.reasons = [];
    this.failed = new Set();
  }

  add(check, code, extra = {}) {
    this.failed.add(check);
    if (this.reasons.length < MAX_REASONS) this.reasons.push({ check, code, ...extra });
  }
}

// --- The request -------------------------------------------------------------------------------

/** The assets of the request, each as a single-asset request, and its read-only page scripts. */
async function requestAssets(request) {
  const { validateAppRequest, validateMapRequest, inlineScripts, BadRequestError } = await import('./map_service.mjs');
  try {
    if (has(request, 'assets')) {
      const assets = validateAppRequest(request);
      if (assets.length > CONTRIBUTION_LIMITS.max_assets) throw new ContributionBodyError(`request: at most ${CONTRIBUTION_LIMITS.max_assets} assets`);
      const page = isDict(request.page) ? request.page : {};
      const html = typeof page.html === 'string' ? page.html : '';
      const mapped = new Set(assets.map((a) => a.code.trim()));
      const readOnly = inlineScripts(html).filter((s) => !mapped.has(s.code.trim())).map((s) => s.code);
      return { app: true, assets, readOnly, html };
    }
    validateMapRequest(request);
  } catch (error) {
    if (error instanceof BadRequestError) throw new ContributionBodyError(`request: ${error.message}`);
    throw error;
  }
  return { app: false, assets: [request], readOnly: [], html: '' };
}

/** Event-handler attributes of the page's markup read globals by name (`onclick="go()"`). */
function htmlHandlerNames(html) {
  const out = new Set();
  for (const m of String(html || '').matchAll(/\bon[a-z]+\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    const g = scriptGlobals(`(function(event){${m[1] ?? m[2] ?? m[3] ?? ''}\n})`);
    for (const n of [...g.free, ...g.declared]) out.add(n);
  }
  return out;
}

// --- The response ------------------------------------------------------------------------------

function validSourcePath(p) {
  return typeof p === 'string' && p.length > 0 && p.length <= CONTRIBUTION_LIMITS.max_source_path_length
    && !/[\u0000-\u001f\u007f\\]/.test(p) && !p.startsWith('/') && !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(p)
    && !p.split('/').some((part) => part === '..' || part === '.');
}

/** Structure and bounds of one asset's Source Map v3; returns the decoded map or null. */
function checkMapStructure(map, shipped, f, asset) {
  const bad = (code, extra = {}) => { f.add('source_map', code, { asset, ...extra }); return null; };
  if (!isDict(map)) return bad('source_map_not_an_object');
  const unknown = Object.keys(map).filter((k) => !MAP_KEYS.has(k) && !k.startsWith('x_'));
  if (unknown.length) return bad('unknown_source_map_field', { detail: unknown.sort().slice(0, 5).join(', ') });
  if (map.version !== 3) return bad('not_source_map_v3');
  if (map.file !== undefined && typeof map.file !== 'string') return bad('file_not_a_string');
  if (map.sourceRoot !== undefined && map.sourceRoot !== '' && map.sourceRoot !== null) return bad('source_root_not_allowed');
  const { sources, sourcesContent, names, mappings } = map;
  if (!Array.isArray(sources) || !sources.length) return bad('sources_missing');
  if (sources.length > CONTRIBUTION_LIMITS.max_sources_per_asset) return bad('too_many_sources', { detail: String(sources.length) });
  if (!sources.every(validSourcePath)) return bad('invalid_source_path');
  if (new Set(sources).size !== sources.length) return bad('duplicate_source_path');
  if (!Array.isArray(sourcesContent) || sourcesContent.length !== sources.length || !sourcesContent.every((c) => typeof c === 'string')) {
    return bad('sources_content_missing');
  }
  const contentChars = sourcesContent.reduce((n, c) => n + c.length, 0);
  if (contentChars > CONTRIBUTION_LIMITS.max_sources_content_ratio * shipped.length + CONTRIBUTION_LIMITS.sources_content_slack_chars) {
    f.add('size', 'sources_content_too_large', { asset, detail: String(contentChars) });
    return null;
  }
  if (!Array.isArray(names) || !names.every((n) => typeof n === 'string' && n.length <= CONTRIBUTION_LIMITS.max_name_length && MAP_NAME_RE.test(n))) {
    f.add('identifiers', 'invalid_map_name', { asset });
    return null;
  }
  if (typeof mappings !== 'string' || !/^[A-Za-z0-9+/,;]*$/.test(mappings)) return bad('invalid_mappings');
  if (mappings.length > CONTRIBUTION_LIMITS.max_mappings_ratio * shipped.length + CONTRIBUTION_LIMITS.mappings_slack_chars) {
    f.add('size', 'mappings_too_large', { asset });
    return null;
  }
  if (has(map, 'ignoreList') && !(Array.isArray(map.ignoreList) && map.ignoreList.every((i) => Number.isInteger(i) && i >= 0 && i < sources.length))) {
    return bad('invalid_ignore_list');
  }
  let decoded;
  try {
    decoded = decodedMappings(new TraceMap({ version: 3, names, sources, sourcesContent, mappings }));
  } catch (error) {
    return bad('source_map_does_not_decode', { detail: String(error?.message || error).slice(0, 120) });
  }
  const shippedLines = String(shipped).split(/\r\n|\n|\r/);
  const sourceLines = sourcesContent.map((c) => c.split(/\r\n|\n|\r/));
  let outOfBounds = 0;
  decoded.forEach((line, li) => {
    for (const seg of line) {
      let ok = li < shippedLines.length && seg[0] <= shippedLines[li].length;
      if (ok && seg.length >= 4) {
        const src = sourceLines[seg[1]];
        ok = Boolean(src) && seg[2] < src.length && seg[3] <= src[seg[2]].length;
      }
      if (ok && seg.length >= 5) ok = seg[4] < names.length;
      if (!ok) outOfBounds++;
    }
  });
  if (outOfBounds) return bad('segments_out_of_bounds', { detail: String(outOfBounds) });
  return { decoded, sources, sourcesContent, names, shippedLines };
}

/** The recovered program of an asset: its one source, or the top-level statements of its sources
 * in the order of the shipped code they map from. */
function assembleProgram(dm, shipped, f, asset) {
  const asts = dm.sourcesContent.map((c) => parseJs(c));
  const failed = asts.findIndex((a) => !a);
  if (failed >= 0) {
    f.add('rename_check', 'recovered_code_does_not_parse', { asset, detail: dm.sources[failed] });
    return null;
  }
  const starts = dm.sourcesContent.map(lineStarts);
  if (asts.length === 1) {
    return { code: dm.sourcesContent[0], asts, pieces: [{ src: 0, srcStart: 0, candStart: 0, length: dm.sourcesContent[0].length }], starts };
  }
  // Generated offset of every segment, by source offset.
  const shipStarts = lineStarts(shipped);
  const firstGen = dm.sourcesContent.map(() => []);
  dm.decoded.forEach((line, li) => {
    for (const seg of line) {
      if (seg.length < 4) continue;
      firstGen[seg[1]].push([starts[seg[1]][seg[2]] + seg[3], shipStarts[li] + seg[0]]);
    }
  });
  const stmts = [];
  asts.forEach((ast, si) => {
    if (ast.program.directives?.length) stmts.push({ si, start: ast.program.directives[0].start, end: ast.program.directives.at(-1).end, gen: -1 });
    for (const st of ast.program.body) {
      let gen = Infinity;
      for (const [off, g] of firstGen[si]) if (off >= st.start && off < st.end && g < gen) gen = g;
      stmts.push({ si, start: st.start, end: st.end, gen });
    }
  });
  if (stmts.some((s) => s.gen === Infinity)) {
    f.add('rename_check', 'unmapped_statement', { asset });
    return null;
  }
  stmts.sort((a, b) => a.gen - b.gen || a.si - b.si || a.start - b.start);
  let code = '';
  const pieces = [];
  for (const s of stmts) {
    if (code) code += '\n';
    pieces.push({ src: s.si, srcStart: s.start, candStart: code.length, length: s.end - s.start });
    code += dm.sourcesContent[s.si].slice(s.start, s.end);
  }
  const reparsed = parseJs(code);
  const count = asts.reduce((n, a) => n + a.program.body.length + (a.program.directives?.length || 0), 0);
  if (!reparsed || reparsed.program.body.length + (reparsed.program.directives?.length || 0) !== count) {
    f.add('rename_check', 'sources_do_not_assemble', { asset });
    return null;
  }
  return { code, asts, pieces, starts };
}

// --- Baselines ---------------------------------------------------------------------------------

/** What SourceMedic restores from: the shipped code, or its deterministic lift (static rewrites
 * only; obfuscated code, which recovery decodes by running it, is not verified here). */
function baselines(shipped) {
  const out = [{ kind: 'shipped', code: shipped }];
  if (detectObfuscation(shipped)) return out;
  const lift = (code, disambiguate) => {
    try {
      const l = liftDeterministic(code, { simplify: true, normalizeCf: true, liftJsx: true, disambiguate });
      return l.ok && l.changed ? l.code : null;
    } catch { return null; }
  };
  let reflected = null;
  try {
    const rr = rewriteReflectionForRecovery(shipped);
    if (rr.changed && rr.code) reflected = rr.code;
  } catch { /* exotic syntax: no rewrite */ }
  for (const [kind, code] of [['lifted', lift(reflected ?? shipped, true)], ['lifted', reflected],
    ['normalized', lift(shipped, false)]]) {
    if (code && !out.some((b) => b.code === code)) out.push({ kind, code });
  }
  return out;
}

// --- Same tree, names aside --------------------------------------------------------------------

const SKIP_KEYS = new Set(['type', 'start', 'end', 'loc', 'range', 'extra', 'leadingComments', 'trailingComments',
  'innerComments', 'comments', 'tokens', 'errors']);

/** Walk two trees in step. Everything must be equal except identifier names, object-key shorthand
 * and string values at property-key sites; those pairs are returned for the name rules. */
function sameTree(a, b) {
  const ids = [];
  const strings = [];
  let mismatch = null;
  const visit = (x, y, where) => {
    if (mismatch) return;
    if (x === y) return;
    if (x === null || y === null || x === undefined || y === undefined || typeof x !== typeof y) { mismatch = where; return; }
    if (Array.isArray(x)) {
      if (!Array.isArray(y) || x.length !== y.length) { mismatch = where; return; }
      for (let i = 0; i < x.length && !mismatch; i++) visit(x[i], y[i], where);
      return;
    }
    if (typeof x !== 'object') { if (!Object.is(x, y)) mismatch = where; return; }
    if (Array.isArray(y)) { mismatch = where; return; }
    if (x.type !== y.type) { mismatch = x.type ? x : where; return; }
    const node = x.type ? x : where;
    const keys = new Set([...Object.keys(x), ...Object.keys(y)]);
    for (const k of keys) {
      if (SKIP_KEYS.has(k) || mismatch) continue;
      if ((x.type === 'Identifier' || x.type === 'JSXIdentifier') && k === 'name') continue;
      if (x.type === 'ObjectProperty' && k === 'shorthand') continue;
      if (x.type === 'StringLiteral' && k === 'value') continue;
      visit(x[k], y[k], node);
    }
    if (x.type === 'Identifier' || x.type === 'JSXIdentifier') ids.push([x, y]);
    else if (x.type === 'StringLiteral') strings.push([x, y]);
  };
  visit(a.program, b.program, a.program);
  return { same: !mismatch, mismatch, ids, strings };
}

const KEYED = new Set(['ObjectProperty', 'ObjectMethod', 'ClassMethod', 'ClassProperty', 'ClassPrivateProperty',
  'ClassPrivateMethod', 'ClassAccessorProperty']);

/** Where an identifier is a name rather than a binding or a reference to one. */
function isNamePosition(path) {
  const { parent, key } = path;
  if (!parent) return false;
  switch (parent.type) {
    case 'MemberExpression':
    case 'OptionalMemberExpression':
      return key === 'property' && !parent.computed;
    case 'MetaProperty':
    case 'PrivateName':
    case 'JSXAttribute':
    case 'JSXNamespacedName':
    case 'ImportAttribute':
      return true;
    case 'JSXMemberExpression':
      return key === 'property';
    case 'LabeledStatement':
    case 'BreakStatement':
    case 'ContinueStatement':
      return key === 'label';
    case 'ExportSpecifier':
    case 'ExportNamespaceSpecifier':
    case 'ExportDefaultSpecifier':
      return key === 'exported';
    case 'ImportSpecifier':
      return key === 'imported';
    default:
      return KEYED.has(parent.type) && key === 'key' && !parent.computed;
  }
}

/** `node -> 'name' | 'free' | 'program' | 'local'` for every identifier of a baseline. */
function classifyIdentifiers(ast) {
  const kinds = new Map();
  const script = ast.program.sourceType !== 'module';
  try {
    traverse(ast, {
      'Identifier|JSXIdentifier'(path) {
        const { node } = path;
        if (isNamePosition(path) || (node.type === 'JSXIdentifier' && !path.isReferencedIdentifier())) {
          kinds.set(node, 'name');
          return;
        }
        const b = path.scope.getBinding(node.name);
        kinds.set(node, !b ? 'free' : (script && b.scope.path.isProgram() ? 'program' : 'local'));
      },
    });
  } catch {
    return null;
  }
  return kinds;
}

// --- Property keys -----------------------------------------------------------------------------

/** Key families SourceMedic may rename (`renameAppProperties`' rules) that the candidate renamed,
 * uniformly, at every site: `siteRenames[file]: Map(site -> name)`. Anything else renamed is not. */
function authorizeProperties(files, candNameAt, f) {
  const bases = [];
  let total = 0;
  for (const file of files) { bases.push(total); total += file.code.length + 1; }
  const fileAt = (pos) => { let lo = 0; let hi = files.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (bases[mid] <= pos) lo = mid; else hi = mid - 1; } return lo; };
  const siteRenames = files.map(() => new Map());
  const anyRenamed = files.some((file, i) => file.editable && [...candNameAt[i].values()].some((r) => r.renamed));
  if (!anyRenamed) return siteRenames;
  const programs = [];
  for (let i = 0; i < files.length; i++) {
    const ast = parseJs(files[i].code, bases[i]);
    if (ast) programs.push({ ast, path: files[i].path ?? null });
  }
  let flow;
  try {
    flow = analyzeValueFlow(programs, { closed: files.length > 1 });
  } catch {
    f.add('rename_check', 'property_analysis_failed');
    return siteRenames;
  }
  const found = flow.keyFamilies();
  const families = found.map((fam) => ({ ...fam, sites: fam.sites.map((x) => { const i = fileAt(x.start); return { ...x, file: i, start: x.start - bases[i], end: x.end - bases[i] }; }) }));
  const infos = files.map((file) => { const ast = parseJs(file.code); return ast ? propertySites(ast) : { sites: [], names: new Set(), otherStrings: new Set(), dynamicKeyStrings: new Set(), jsxAttributes: new Set() }; });
  const covered = new Set([...families.flatMap((fam) => fam.sites.map((x) => `${x.file}:${x.start}`)),
    ...found.unattached.map((x) => { const i = fileAt(x.start); return `${i}:${x.start - bases[i]}`; })]);
  const uncovered = new Set();
  const existingByComp = new Map();
  const allExistingProps = new Set();
  for (const g of families) {
    allExistingProps.add(g.key);
    for (const c of (g.components || [])) {
      let set = existingByComp.get(c);
      if (!set) { set = new Set(); existingByComp.set(c, set); }
      set.add(g.key);
    }
  }
  for (const u of (found.unattached || [])) {
    if (u?.key) allExistingProps.add(u.key);
  }
  infos.forEach((info, i) => {
    for (const x of info.sites) {
      if (!covered.has(`${i}:${x.start}`)) uncovered.add(x.name);
      allExistingProps.add(x.name);
    }
    for (const n of (info.dynamicKeyStrings || [])) allExistingProps.add(n);
  });
  const existsOnComp = (to, comps) => {
    if (!comps.size) return allExistingProps.has(to);
    for (const c of comps) {
      if (existingByComp.get(c)?.has(to)) return true;
    }
    return false;
  };
  const targets = new Map(); // name -> [{from, components}]
  for (const fam of families) {
    const names = new Set();
    let unknown = false;
    for (const x of fam.sites) {
      const r = candNameAt[x.file].get(x.quoted ? x.start - 1 : x.start);
      if (!r) { unknown = true; continue; }
      names.add(r.name);
    }
    const renamedTo = [...names].filter((n) => n !== fam.key);
    if (!renamedTo.length) continue;
    const isPlain = Boolean(fam.plainObject);
    const comps = new Set(fam.components || []);
    const reason = unknown ? 'property_site_not_aligned'
      : names.size > 1 ? 'property_family_renamed_in_part'
        : !looksMangledProp(fam.key) ? 'property_not_minified'
          : !isUsablePropName(renamedTo[0], { plainObject: isPlain }) || !NEW_NAME_RE.test(renamedTo[0]) ? 'property_name_unusable'
            : existsOnComp(renamedTo[0], comps) ? 'property_name_in_use'
              : uncovered.has(fam.key) ? 'property_site_unresolved'
                : fam.reason ? `property_escapes:${fam.reason}`
                  : fam.sites.some((x) => !files[x.file].editable) ? 'property_in_read_only_script' : null;
    const asset = files[fam.sites[0]?.file]?.path ?? undefined;
    if (reason) { f.add('rename_check', reason, { asset, detail: `${fam.key} -> ${renamedTo[0]}` }); continue; }
    const to = renamedTo[0];
    const prev = targets.get(to) || [];
    if (prev.some((p) => p.from !== fam.key && (!comps.size || !p.components.size || [...comps].some((c) => p.components.has(c))))) {
      f.add('rename_check', 'property_name_collision', { asset, detail: `${fam.key} -> ${to}` });
      continue;
    }
    prev.push({ from: fam.key, components: comps });
    targets.set(to, prev);
    for (const x of fam.sites) siteRenames[x.file].set(x.quoted ? x.start - 1 : x.start, to);
  }
  return siteRenames;
}

// --- Source map consistency --------------------------------------------------------------------

/** Every mapped shipped identifier lands on the identifier the recovered program has in its place,
 * and a segment's name is the identifier it lands on. */
function checkIdentifierMappings(dm, program, pairs, f, asset) {
  const position = (candOffset) => {
    for (const p of program.pieces) {
      if (candOffset >= p.candStart && candOffset < p.candStart + p.length) {
        const off = p.srcStart + candOffset - p.candStart;
        const st = program.starts[p.src];
        let lo = 0; let hi = st.length - 1;
        while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (st[mid] <= off) lo = mid; else hi = mid - 1; }
        return `${p.src}:${lo}:${off - st[lo]}`;
      }
    }
    return null;
  };
  // Shipped identifier start -> positions of its counterparts (a shorthand key is two nodes).
  const allowed = new Map();
  for (const [o, c] of pairs) {
    const key = `${o.loc.start.line - 1}:${o.loc.start.column}`;
    if (!allowed.has(key)) allowed.set(key, new Set());
    const pos = position(c.start);
    if (pos) allowed.get(key).add(pos);
  }
  let wrong = 0;
  dm.decoded.forEach((line, li) => {
    for (const seg of line) {
      if (seg.length < 4) continue;
      const want = allowed.get(`${li}:${seg[0]}`);
      if (want && !want.has(`${seg[1]}:${seg[2]}:${seg[3]}`)) wrong++;
    }
  });
  if (wrong) f.add('source_map', 'identifier_mapped_elsewhere', { asset, detail: String(wrong) });
  // Names: the identifier the segment lands on.
  const idAt = dm.sourcesContent.map((c) => new Map((lexJs(c) || []).filter((t) => t.kind === 'id').map((t) => [`${t.line - 1}:${t.column}`, t.value.replace(/^#/, '')])));
  let badNames = 0;
  dm.decoded.forEach((line) => {
    for (const seg of line) {
      if (seg.length < 5) continue;
      const at = idAt[seg[1]].get(`${seg[2]}:${seg[3]}`);
      if (at !== dm.names[seg[4]]) badNames++;
    }
  });
  if (badNames) f.add('source_map', 'segment_name_mismatch', { asset, detail: String(badNames) });
}

// --- Comments ----------------------------------------------------------------------------------

function commentTexts(ast) {
  return (ast?.comments || []).map((c) => c.value.trim());
}

// --- The verifier ------------------------------------------------------------------------------

function sanitizedResult(asset, r, dm, report) {
  const map = { version: 3 };
  if (typeof r.source_map.file === 'string') map.file = r.source_map.file;
  map.names = dm.names;
  map.sources = dm.sources;
  map.sourcesContent = dm.sourcesContent;
  map.mappings = r.source_map.mappings;
  map.ignoreList = Array.isArray(r.source_map.ignoreList) ? r.source_map.ignoreList : [];
  const modules = Array.isArray(r.modules)
    ? r.modules.filter((m) => isDict(m) && typeof m.id === 'string' && m.id.length <= 128 && /^[\w.:-]+$/.test(m.id)
      && dm.sources.includes(m.virtualPath)).map((m) => ({ id: m.id, virtualPath: m.virtualPath }))
    : [];
  return {
    schema_version: VERIFY_SCHEMA_VERSION,
    filename: asset.filename,
    model: MODEL_ALIAS,
    ok: true,
    origin: r.origin,
    source_map: map,
    report,
    verification: { rename_check: 'passed', source_map: 'passed', runtime_parity: 'not_run' },
    ...(modules.length ? { modules } : {}),
    attempts: [],
  };
}

/** Verify a contributed heal: `{ok: true, verified, checks, reasons, response?}` (see the module doc). */
export async function verifyContribution(request, response) {
  if (!isDict(request)) throw new ContributionBodyError('request must be a JSON object');
  if (!isDict(response)) throw new ContributionBodyError('response must be a JSON object');
  const req = await requestAssets(request);
  const f = new Findings();
  const assets = req.assets.map((a) => ({
    code: a.code, filename: typeof a.filename === 'string' && a.filename ? a.filename : 'app.js', mode: a.mode ?? 'auto',
  }));

  // 1. The answer's shape.
  let results;
  if (req.app) {
    if (!Array.isArray(response.results) || response.results.length !== assets.length) {
      f.add('response', 'results_do_not_match_assets');
      results = [];
    } else {
      results = response.results;
    }
    if (response.ok !== true) f.add('response', 'response_not_ok');
  } else {
    results = [response];
  }
  results.forEach((r, i) => {
    const asset = assets[i].filename;
    if (!isDict(r)) { f.add('response', 'result_not_an_object', { asset }); return; }
    if (r.schema_version !== VERIFY_SCHEMA_VERSION) f.add('response', 'wrong_schema_version', { asset });
    if (r.ok !== true) f.add('response', 'result_not_ok', { asset });
    if (r.filename !== asset) f.add('response', 'filename_mismatch', { asset });
    if (!ALLOWED_ORIGINS.has(r.origin)) f.add('response', 'origin_not_contributable', { asset, detail: String(r.origin).slice(0, 40) });
    if (!isDict(r.source_map)) f.add('response', 'source_map_missing', { asset });
  });
  const checks = { size: 'passed', response: 'passed', source_map: 'not_run', identifiers: 'not_run', comments: 'not_run', rename_check: 'not_run' };
  const finish = (extra = {}) => {
    for (const k of Object.keys(checks)) if (f.failed.has(k)) checks[k] = 'failed';
    const verified = f.reasons.length === 0 && !f.failed.size;
    return { ok: true, verified, checks, reasons: f.reasons, ...(verified ? extra : {}) };
  };
  if (f.failed.size) return finish();

  // 2. Each asset's map and recovered program.
  checks.source_map = 'passed';
  const prepared = [];
  for (let i = 0; i < assets.length; i++) {
    const asset = assets[i].filename;
    const r = results[i];
    const dm = checkMapStructure(r.source_map, assets[i].code, f, asset);
    if (!dm) continue;
    const report = validateShippedMap(assets[i].code, { version: 3, names: dm.names, sources: dm.sources, sourcesContent: dm.sourcesContent, mappings: r.source_map.mappings });
    if (!report.ok) f.add('source_map', report.error ? 'source_map_invalid' : 'tokens_mapped_to_unlike_tokens', { asset, detail: report.error || String(report.mismatches?.length || 0) });
    else if (report.coverage < CONTRIBUTION_LIMITS.min_coverage) f.add('source_map', 'low_coverage', { asset, detail: String(report.coverage) });
    const program = assembleProgram(dm, assets[i].code, f, asset);
    if (!program) continue;
    prepared.push({ i, asset, r, dm, report, program, ast: parseJs(program.code) });
  }
  if (f.failed.size) return finish();

  // 3. Comments: none added.
  checks.comments = 'passed';
  const shippedComments = new Set(assets.flatMap((a) => commentTexts(parseJs(a.code))));
  for (const p of prepared) {
    for (const ast of p.program.asts) {
      const added = commentTexts(ast).filter((c) => !shippedComments.has(c));
      if (added.length) f.add('comments', 'comment_added', { asset: p.asset, detail: added[0].slice(0, 60) });
    }
  }

  // 4. The same tree as the shipped code (or its lift), names aside.
  checks.rename_check = 'passed';
  for (const p of prepared) {
    const shipped = assets[p.i].code;
    let chosen = null;
    let firstMismatch = null;
    for (const b of baselines(shipped)) {
      const ast = parseJs(b.code);
      if (!ast) continue;
      const cmp = sameTree(ast, p.ast);
      if (cmp.same) { chosen = { ...b, ast, cmp }; break; }
      if (!firstMismatch) firstMismatch = cmp.mismatch;
    }
    if (!chosen) {
      const where = firstMismatch?.loc ? `line ${firstMismatch.loc.start.line}` : '';
      f.add('rename_check', detectObfuscation(shipped) ? 'obfuscated_code_not_verifiable' : 'ast_structure_mismatch',
        { asset: p.asset, ...(where ? { detail: `${firstMismatch.type || 'node'} at ${where}` } : {}) });
      continue;
    }
    p.baseline = chosen;
    p.kinds = classifyIdentifiers(chosen.ast);
    if (!p.kinds) f.add('rename_check', 'scope_analysis_failed', { asset: p.asset });
  }
  if (f.failed.size) return finish();

  // 5. Names: new names well formed; globals and property keys renamed only where allowed.
  checks.identifiers = 'passed';
  const candNameAt = prepared.map((p) => {
    const m = new Map();
    for (const [o, c] of p.baseline.cmp.ids) if (p.kinds.get(o) === 'name') m.set(o.start, { name: c.name, renamed: c.name !== o.name });
    for (const [o, c] of p.baseline.cmp.strings) m.set(o.start, { name: c.value, renamed: c.value !== o.value });
    return m;
  });
  for (const p of prepared) {
    const bad = new Set();
    for (const [o, c] of p.baseline.cmp.ids) {
      if (o.name !== c.name && !NEW_NAME_RE.test(c.name)) bad.add(c.name);
    }
    if (bad.size) f.add('identifiers', 'invalid_new_identifier', { asset: p.asset, detail: [...bad][0].slice(0, 100) });
  }
  const readOnly = req.readOnly.map((code) => ({ code, editable: false }));
  const files = [...prepared.map((p) => ({ code: p.baseline.code, path: assets[p.i].filename, editable: true })), ...readOnly];
  const siteRenames = authorizeProperties(files, [...candNameAt, ...readOnly.map(() => new Map())], f);
  for (const [k, p] of prepared.entries()) {
    for (const [o, c] of p.baseline.cmp.ids) {
      if (p.kinds.get(o) === 'name' && o.name !== c.name && siteRenames[k].get(o.start) !== c.name) {
        if (!f.reasons.some((x) => x.detail === `${o.name} -> ${c.name}`)) f.add('rename_check', 'property_or_name_renamed', { asset: p.asset, detail: `${o.name} -> ${c.name}` });
      }
    }
    for (const [o, c] of p.baseline.cmp.strings) {
      if (o.value !== c.value && siteRenames[k].get(o.start) !== c.value) {
        f.add('rename_check', 'string_literal_changed', { asset: p.asset, detail: `line ${o.loc.start.line}` });
      }
    }
  }
  // Top-level bindings of classic scripts are the page's globals: renamed in every script or none.
  const declared = new Map();
  const freeRenames = [];
  for (const p of prepared) {
    for (const [o, c] of p.baseline.cmp.ids) {
      const kind = p.kinds.get(o);
      if (kind === 'program' && o.name !== c.name) {
        if (declared.has(o.name) && declared.get(o.name) !== c.name) f.add('rename_check', 'global_renamed_inconsistently', { asset: p.asset, detail: o.name });
        declared.set(o.name, c.name);
      } else if (kind === 'free') {
        freeRenames.push({ asset: p.asset, from: o.name, to: c.name });
      }
    }
  }
  const bijection = Object.fromEntries(declared);
  if (declared.size) {
    const pageNames = new Set([...PAGE_GLOBALS, ...htmlHandlerNames(req.html)]);
    const readOnlyNames = new Set(htmlHandlerNames(req.html));
    for (const file of files) {
      const g = scriptGlobals(file.code);
      for (const n of [...g.declared, ...g.free]) pageNames.add(n);
      if (!file.editable) for (const n of [...g.declared, ...g.free]) readOnlyNames.add(n);
    }
    const seen = new Map();
    for (const [from, to] of declared) {
      if (pageNames.has(to) || /^on[a-z]+$/.test(to)) f.add('rename_check', 'global_name_taken', { detail: `${from} -> ${to}` });
      if (readOnlyNames.has(from)) f.add('rename_check', 'global_used_by_page_script', { detail: from });
      if (seen.has(to) && seen.get(to) !== from) f.add('rename_check', 'globals_merged', { detail: to });
      seen.set(to, from);
    }
  }
  // A free name another script declares follows that script's rename; any other keeps its name.
  for (const r of freeRenames) {
    const want = has(bijection, r.from) ? bijection[r.from] : r.from;
    if (r.to === want) continue;
    f.add('rename_check', r.to === r.from ? 'global_renamed_inconsistently' : 'free_global_renamed', { asset: r.asset, detail: `${r.from} -> ${r.to}` });
  }
  if (f.failed.size) return finish();

  // 6. Bindings: the rename checker (capture, escape, observed source, unsafe scopes), per asset.
  for (const [k, p] of prepared.entries()) {
    const res = checkJsFormalEquivalence(p.baseline.code, p.program.code, {
      propSiteRenames: siteRenames[k],
      allowedGlobalBijection: declared.size ? bijection : null,
    });
    // As `renameAppProperties` reads the checker: whether an authorized key family escapes is the
    // value flow's call (made above), not the checker's local guess.
    const clauses = (res.unsat_clauses || []).filter((c) => !ESCAPE_CLAUSES.has(c.kind));
    if (!res.formally_equivalent && (clauses.length || !(res.unsat_clauses || []).length)) {
      const clause = clauses[0];
      f.add('rename_check', clause?.kind || res.error || 'not_rename_equivalent', {
        asset: p.asset, ...(clause?.orig_name || clause?.orig_prop ? { detail: `${clause.orig_name || clause.orig_prop} -> ${clause.ren_name || clause.ren_prop || ''}` } : {}),
      });
    }
  }

  // 7. The map relates each shipped identifier to its counterpart (shipped baselines: the same tree).
  const assetChecks = [];
  for (const p of prepared) {
    if (p.baseline.kind === 'shipped') checkIdentifierMappings(p.dm, p.program, p.baseline.cmp.ids, f, p.asset);
    const renamed = p.baseline.cmp.ids.filter(([o, c]) => o.name !== c.name);
    assetChecks.push({
      filename: p.asset, baseline: p.baseline.kind, sources: p.dm.sources.length,
      coverage: p.report.coverage, identifiers_renamed: renamed.length,
      properties_renamed: siteRenames[prepared.indexOf(p)].size,
    });
  }
  checks.assets = assetChecks;
  const report = (p) => ({
    ok: true, tokens: p.report.tokens, mapped: p.report.mapped, coverage: p.report.coverage,
    identifiers: p.report.identifiers, identifiers_mapped: p.report.identifiers_mapped,
    identifier_coverage: p.report.identifier_coverage, unchecked_without_content: 0, mismatches: [],
  });
  const sanitized = prepared.map((p) => sanitizedResult(assets[p.i], p.r, p.dm, report(p)));
  return finish({ response: req.app ? { ok: true, results: sanitized } : sanitized[0] });
}

/** The `verify-contribution` RPC: `{request, response}` -> the verdict, or `{ok: false, error}`
 * (HTTP 400) for a malformed body. */
export async function verifyContributionRpc(params) {
  if (!isDict(params)) return { ok: false, error: 'body must be a JSON object' };
  const unknown = Object.keys(params).filter((k) => k !== 'request' && k !== 'response');
  if (unknown.length) return { ok: false, error: `unknown verify field: ${unknown.sort().join(', ')}` };
  if (!has(params, 'request')) return { ok: false, error: 'request is required' };
  if (!has(params, 'response')) return { ok: false, error: 'response is required' };
  try {
    return await verifyContribution(params.request, params.response);
  } catch (error) {
    if (error instanceof ContributionBodyError) return { ok: false, error: error.message };
    throw error;
  }
}
