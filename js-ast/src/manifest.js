// Manifest application: scope-safe binding and property renames as exact span edits, with a
// Source Map v3 kept to word-like tokens.
import * as t from '@babel/types';
import MagicString from 'magic-string';
import remapping from '@jridgewell/remapping';
import { GenMapping, addMapping, setSourceContent, toEncodedMap } from '@jridgewell/gen-mapping';
import { traverse, IDENT_RE, RESERVED_AND_BUILTINS, BROWSER_GLOBALS, parseJsSafe, identityMap, jsLineMapper, toJsLines } from './parse.js';
import { analyzeScopes, collectSnippet } from './scopes.js';

/**
 * The scopes a binding's references and assignments sit in, cached per binding for one planning
 * pass. Planning asks "is this binding used inside that scope?" and "which scopes lie between its
 * uses and its own scope?" for every candidate name; walking every reference again for each
 * question made planning quadratic on bindings with thousands of uses.
 */
class ReferenceScopes {
  constructor() {
    this.toRoot = new Map(); // Binding -> Set of every scope on a use's way up to the program
    this.below = new Map(); // Binding -> { stop, scopes }: the same walks, stopped below `stop`
  }

  /** Is `binding` referenced or assigned anywhere inside `scope`'s subtree? */
  referencedIn(binding, scope) {
    if (!binding) return false;
    let scopes = this.toRoot.get(binding);
    if (!scopes) {
      scopes = new Set();
      // A scope already collected has its whole ancestor chain collected too.
      for (const rp of useSites(binding)) for (let cur = rp.scope; cur && !scopes.has(cur); cur = cur.parent) scopes.add(cur);
      this.toRoot.set(binding, scopes);
    }
    return scopes.has(scope);
  }

  /** The scopes from each use of `binding` up to, not including, `stop`; in first-visit order. */
  between(binding, stop) {
    const cached = this.below.get(binding);
    if (cached?.stop === stop) return cached.scopes;
    const scopes = new Set();
    for (const rp of useSites(binding)) {
      for (let cur = rp.scope; cur && cur !== stop && !scopes.has(cur); cur = cur.parent) scopes.add(cur);
    }
    this.below.set(binding, { stop, scopes });
    return scopes;
  }
}

const useSites = (binding) => [...(binding.referencePaths || []), ...(binding.constantViolations || [])];

// A name Babel counts as bound but that has no declaration: a JS builtin or `arguments`/`undefined`.
const isBuiltinName = (scope, name) => scope.hasBinding(name) && !scope.getBinding(name);

function collectForbiddenNamesForBinding(scope, binding, plannedInScope, plannedBindingByScope, freeGlobalsByScope, uses = new ReferenceScopes()) {
  const forb = new Set([...plannedInScope]);
  for (const n of Object.keys(scope.bindings || {})) {
    if (n !== binding.identifier?.name) forb.add(n);
  }
  for (const g of freeGlobalsByScope?.get(scope) || []) forb.add(g);
  if (plannedBindingByScope) {
    for (let anc = scope.parent; anc; anc = anc.parent) {
      const ancMap = plannedBindingByScope.get(anc);
      if (!ancMap) continue;
      for (const [nm, ancB] of ancMap.entries()) {
        if (uses.referencedIn(ancB, scope)) forb.add(nm);
      }
    }
  }
  for (const cur of uses.between(binding, scope)) {
    for (const n of Object.keys(cur.bindings || {})) forb.add(n);
    if (plannedBindingByScope?.has(cur)) {
      for (const nm of plannedBindingByScope.get(cur).keys()) forb.add(nm);
    }
  }
  return [...forb].filter((n) => !RESERVED_AND_BUILTINS.has(n)).slice(0, 30);
}

/**
 * Is renaming `binding` in `scope` to `newName` lexically safe: no clash with a sibling binding, a
 * referenced outer binding, a child scope that references `binding`, a planned name, a builtin or
 * host global, or a free global read anywhere in the scope's subtree?
 */
function isScopeSafeRename(scope, binding, newName, plannedInScope, plannedBindingByScope, freeGlobalsByScope, uses = new ReferenceScopes()) {
  if (!IDENT_RE.test(newName)) return { safe: false, reason: 'invalid_id' };
  if (RESERVED_AND_BUILTINS.has(newName)) return { safe: false, reason: 'reserved_or_builtin' };
  if (plannedInScope.has(newName)) return { safe: false, reason: 'duplicate_in_scope' };
  if (scope.hasOwnBinding(newName) && newName !== binding.identifier.name) {
    return { safe: false, reason: 'own_binding_collision' };
  }
  if (BROWSER_GLOBALS.has(newName) || isBuiltinName(scope, newName)) {
    return { safe: false, reason: 'global_shadow_collision' };
  }
  if (freeGlobalsByScope?.get(scope)?.has(newName)) return { safe: false, reason: 'global_shadow_collision' };
  if (scope.globals && Object.hasOwn(scope.globals, newName)) return { safe: false, reason: 'global_shadow_collision' };
  // A renamed ancestor binding only matters if it is actually referenced inside `scope`.
  if (plannedBindingByScope) {
    for (let anc = scope.parent; anc; anc = anc.parent) {
      const ancB = plannedBindingByScope.get(anc)?.get(newName);
      if (ancB && uses.referencedIn(ancB, scope)) {
        return { safe: false, reason: 'ancestor_planned_shadow_collision' };
      }
    }
  }
  if (scope.hasBinding(newName) && !scope.hasOwnBinding(newName)) {
    if (uses.referencedIn(scope.getBinding(newName), scope)) {
      return { safe: false, reason: 'outer_ref_shadow_collision' };
    }
  }
  // A child scope that references `binding` must not capture it with its own `newName`.
  for (const cur of uses.between(binding, scope)) {
    if (cur.hasOwnBinding(newName)) return { safe: false, reason: 'child_capture_collision' };
    if (plannedBindingByScope?.get(cur)?.has(newName)) return { safe: false, reason: 'child_planned_capture_collision' };
  }
  return { safe: true, reason: 'ok' };
}

/**
 * Every source span that names `binding`: its declaration, references (JSX tags included),
 * assignment targets in any pattern shape, updates, `for-in/of` heads and redeclarations; each
 * with the role that decides how shorthand, import and export forms are rewritten.
 */
function collectBindingIdNodes(binding) {
  const nodes = [];
  const seen = new Set();
  const name = binding.identifier?.name;
  const addNode = (node, role, parentNode = null) => {
    if (!node || typeof node.start !== 'number' || typeof node.end !== 'number') return;
    if (seen.has(node.start)) return;
    seen.add(node.start);
    nodes.push({ node, role, parentNode });
  };
  const isShorthandValue = (parent, grandParent, node) =>
    (t.isObjectProperty(parent) && parent.shorthand && parent.value === node)
    || (t.isAssignmentPattern(parent) && parent.left === node && t.isObjectProperty(grandParent)
      && grandParent.shorthand && grandParent.value === parent);

  if (binding.identifier) {
    let declRole = 'decl';
    let declParent = binding.path.parent || null;
    if (t.isImportSpecifier(binding.path.node)) {
      const { imported, local } = binding.path.node;
      if (imported && local && imported.start === local.start) declRole = 'import_shorthand';
    } else {
      const locate = (np) => {
        if (np.node !== binding.identifier) return;
        const p = np.parent;
        declParent = p;
        if (isShorthandValue(p, np.parentPath?.parent, np.node)) declRole = 'shorthand_decl';
      };
      if (binding.path.node === binding.identifier) {
        locate(binding.path);
      } else {
        try {
          binding.path.traverse({ Identifier(np) { if (np.node === binding.identifier) { locate(np); np.stop(); } } });
        } catch { /* keep the plain declaration role */ }
      }
    }
    addNode(binding.identifier, declRole, declParent);
  }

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

  // Assignment targets: any destructuring shape, rest elements and for-in/of heads included.
  const collectPattern = (node, parent, grandParent) => {
    if (!node) return;
    if (t.isIdentifier(node)) {
      if (node.name === name) addNode(node, isShorthandValue(parent, grandParent, node) ? 'shorthand_decl' : 'assign', parent);
    } else if (t.isArrayPattern(node)) {
      for (const el of node.elements) collectPattern(el, node, parent);
    } else if (t.isObjectPattern(node)) {
      for (const prop of node.properties) {
        if (t.isObjectProperty(prop)) collectPattern(prop.value, prop, node);
        else if (t.isRestElement(prop)) collectPattern(prop.argument, prop, node);
      }
    } else if (t.isRestElement(node)) {
      collectPattern(node.argument, node, parent);
    } else if (t.isAssignmentPattern(node)) {
      collectPattern(node.left, node, parent);
    }
  };
  for (const cv of binding.constantViolations || []) {
    const n = cv.node;
    if (t.isAssignmentExpression(n)) collectPattern(n.left, n, null);
    else if (t.isUpdateExpression(n)) { if (t.isIdentifier(n.argument, { name })) addNode(n.argument, 'update', n); }
    else if (t.isVariableDeclarator(n)) collectPattern(n.id, n, null);
    else if (t.isForXStatement(n)) { if (!t.isVariableDeclaration(n.left)) collectPattern(n.left, n, null); }
    else if ((t.isFunctionDeclaration(n) || t.isClassDeclaration(n)) && n.id?.name === name) addNode(n.id, 'decl', n);
    else collectPattern(n, cv.parent, null); // a redeclared parameter
  }
  return nodes;
}

// `<Card>`: the whole tag name, not the object of `<ui.Card>`.
const isJsxTag = (path) => path.isJSXIdentifier() && (path.parentPath.isJSXOpeningElement() || path.parentPath.isJSXClosingElement());

// The `export <declaration>` statement that names `binding` (null for default exports and others).
function exportingDeclaration(binding) {
  let p = binding.path;
  if (p?.isVariableDeclarator()) p = p.parentPath;
  const parent = p?.parentPath;
  return parent?.isExportNamedDeclaration() && parent.node.declaration === p.node ? parent.node : null;
}

// Record the replaced text as the `names` entry of the edit, so the map keeps the original name.
const STORE_NAME = { storeName: true };

/**
 * The map of a MagicString edit, kept to the start of every word-like token (identifier, keyword,
 * string, number, template, regexp) of the output. A per-character map would also pin punctuation to
 * whatever segment precedes it once chained through another stage, which misaligns later token pairing.
 *
 * `spans` holds `[line, column, endLine, endColumn]` per word-like token (see `wordTokenSpans`). The
 * edit's map is read in `hires: 'boundary'` mode, which keeps every per-character segment except
 * those inside a run of word characters; with identical values. A token starts and ends either next
 * to a non-word character or at an edit, so no position looked up here is ever one of the dropped
 * segments, and the boundary map is a fraction of the per-character one on a large file.
 */
function wordTokenMap(ms, spans, { source, file, content, code }) {
  const decoded = ms.generateDecodedMap({ source, file, includeContent: true, hires: 'boundary' });
  decoded.mappings = toJsLines(decoded.mappings, code);
  const originalOf = jsLineMapper(content) || ((line, column) => [line, column]);
  const original = (segment) => {
    const [line, column] = originalOf(segment[2], segment[3]);
    return { line: line + 1, column };
  };
  const gen = new GenMapping({ file });
  setSourceContent(gen, source, content);
  const byColumn = new Map(); // line -> Map<generated column, segment>, built on first use
  const at = (line, column) => {
    let columns = byColumn.get(line);
    if (!columns) {
      columns = new Map((decoded.mappings[line - 1] || []).filter((s) => s.length >= 4).map((s) => [s[0], s]));
      byColumn.set(line, columns);
    }
    return columns.get(column);
  };
  for (let i = 0; i < spans.length; i += 4) {
    const line = spans[i];
    const column = spans[i + 1];
    const start = at(line, column);
    if (start) {
      const entry = { generated: { line, column }, source, original: original(start) };
      if (start.length === 5) entry.name = decoded.names[start[4]];
      addMapping(gen, entry);
    }
    // The end of the token pins whatever follows it to the right place when this map is chained.
    const endLine = spans[i + 2];
    const end = endLine ? at(endLine, spans[i + 3]) : null;
    if (end) addMapping(gen, { generated: { line: endLine, column: spans[i + 3] }, source, original: original(end) });
  }
  return toEncodedMap(gen);
}

/**
 * The word-like tokens (`tokensOf` kinds starting with a letter) of a parse made with `tokens: true`,
 * packed as `[line, column, endLine, endColumn]` (endLine 0: unknown) so the parse itself, and its
 * per-token objects, can be dropped before the map is built.
 */
function wordTokenSpans(tokens) {
  const spans = new Int32Array((tokens?.length || 0) * 4);
  let n = 0;
  for (const tok of tokens || []) {
    if (!tok?.loc?.start || tok.type?.label === 'eof') continue;
    const kind = tok.type?.label === 'name' ? 'id' : String(tok.type?.label || 'tok');
    if (!/^[A-Za-z]/.test(kind)) continue;
    spans[n++] = tok.loc.start.line;
    spans[n++] = tok.loc.start.column;
    spans[n++] = tok.loc.end?.line || 0;
    spans[n++] = tok.loc.end?.column || 0;
  }
  return spans.slice(0, n);
}

/** Parse the rewritten code; throws if it gained syntax errors. Returns its word-like token spans. */
function verifiedWordTokenSpans(code, inputErrors) {
  const verified = parseJsSafe(code, { tokens: true });
  if ((verified.errors?.length || 0) > inputErrors) throw new Error('rewrite introduced a syntax error');
  return wordTokenSpans(verified.tokens);
}

// ---------------------------------------------------------------------------------------------
// Manifest application
// ---------------------------------------------------------------------------------------------

/**
 * Apply a rename manifest to normalized code with exact span edits (MagicString), so everything
 * but the renamed identifiers stays byte-identical, and verify the result still parses.
 *
 * `bindingsMap` keys: `s<N>:<name>` (scoped, see `indexScopes`), `<name>@<line>`, or a bare `<name>`
 * (every scope, or only the program scope with `bareKeyScope: 'root'`).
 *
 * A rename that would collide (sibling, captured, shadowed or free-global name, builtin) is skipped
 * and counted, so the projection always matches the manifest; with `disambiguate: true` it instead
 * takes the first free `<name>2..39` and records that in `stats.applied_map`.
 *
 * Renames never change a module's interface: `export const a` becomes `const x; export { x as a }`.
 * Scopes containing `eval`/`with`, names the `hazards` analyzer protects, `inlineHandlerNames`
 * (globals named by HTML attributes) and `forbiddenRootNames` (another chunk's top level) are left alone.
 *
 * `propRenames` renames the property name at every non-computed position (member access, object and
 * class keys). A caller needing smarter planning passes `extend(ctx)` instead, which runs after the
 * binding edits with `{ ast, code, ms, stats, shorthandOverwrites, plannedBindingByScope, hazards,
 * scopeToId, idToScope }` and may add its own edits to `ms`.
 */
export function applyJsManifest(normalizedCode, bindingsMap = {}, {
  virtualPath = 'src/module.js',
  propRenames = {},
  normSourceMap = null,
  forbiddenRootNames = new Set(),
  inlineHandlerNames = new Set(),
  recordCollisions = true,
  disambiguate = false,
  bareKeyScope = 'all',
  hazards = null,
  extend = null,
} = {}) {
  const src = String(normalizedCode || '');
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
  if (!src.trim()) {
    stats.syntax_verified = true;
    return { ok: true, code: src, sourcemap: null, stats };
  }
  const hasBindings = Boolean(bindingsMap) && Object.keys(bindingsMap).length > 0;
  const hasProps = Boolean(propRenames) && Object.keys(propRenames).length > 0;
  const noop = (extra = {}) => {
    stats.syntax_verified = true;
    Object.assign(stats, extra);
    return { ok: true, code: src, sourcemap: normSourceMap || identityMap(src, virtualPath), stats };
  };
  if (!hasBindings && !hasProps && !extend) return noop();

  const planned = planManifestEdits(src, bindingsMap, stats, noop, hasProps, {
    propRenames, forbiddenRootNames, inlineHandlerNames, recordCollisions, disambiguate, bareKeyScope, hazards, extend,
  });
  if (planned.result) return planned.result;
  const { ms, inputErrors } = planned;

  const outCode = ms.toString();
  let spans;
  try {
    spans = verifiedWordTokenSpans(outCode, inputErrors);
    stats.syntax_verified = true;
  } catch (err) {
    return { ok: false, error: `post_rename_syntax_error: ${err.message}`, code: src, sourcemap: null, stats };
  }

  let sourcemap = wordTokenMap(ms, spans, { source: normSourceMap ? 'normalized.js' : virtualPath, file: virtualPath, content: src, code: outCode });
  if (normSourceMap) {
    // Chain normalize (`original.min.js -> normalized.js`) with this stage (`normalized.js -> renamed.js`).
    try {
      const chained = remapping([sourcemap, normSourceMap], () => null);
      if (chained?.mappings) {
        sourcemap = chained;
        stats.sourcemap_chained = true;
      }
    } catch { /* keep the single-stage map */ }
  }
  return { ok: true, code: outCode, sourcemap, stats };
}

/**
 * The span edits of `applyJsManifest` (binding renames, export rewrites, `extend` and property
 * renames) on a MagicString; or `result` when the manifest cannot be applied. Kept apart so the AST
 * and its scope analysis are garbage once planning is done: the verification parse that follows
 * needs as much memory again on a large bundle.
 */
function planManifestEdits(src, bindingsMap, stats, noop, hasProps, {
  propRenames, forbiddenRootNames, inlineHandlerNames, recordCollisions, disambiguate, bareKeyScope, hazards, extend,
}) {
  let ast;
  try {
    ast = parseJsSafe(src);
  } catch (err) {
    return { result: { ok: false, error: `parse_error: ${err.message}`, code: src, sourcemap: null, stats } };
  }
  const inputErrors = ast.errors?.length || 0;

  const { scopeToId, idToScope, evalScopes, freeGlobalsByScope, aliased } = analyzeScopes(ast);
  const hz = hazards ? hazards(ast) : null;
  if (hz?.sourceSensitive) {
    return { result: noop({ skipped: stats.requested, noop_reason: 'observed_function_source' }) };
  }
  const uses = new ReferenceScopes();

  // Scoped (`s2:e`), line-keyed (`e@14`) and bare (`e`) manifest keys.
  const scopedLookup = new Map();
  const linedLookup = new Map();
  const bareLookup = new Map();
  for (const [rawKey, rawVal] of Object.entries(bindingsMap || {})) {
    if (typeof rawVal !== 'string' || !rawVal.trim()) continue;
    const val = rawVal.trim();
    if (rawKey.includes(':')) scopedLookup.set(rawKey, val);
    else if (/@\d+$/.test(rawKey)) linedLookup.set(rawKey, val);
    else bareLookup.set(rawKey, val);
  }

  const ms = new MagicString(src);
  const plannedBindingByScope = new Map(); // Babel Scope -> Map<chosen name, Binding>
  const shorthandOverwrites = new Map(); // start offset -> { origKey, valName }
  const renamedIdentifiers = new Set(); // a class name is one identifier bound in two scopes: rename it once
  const exportedRenames = new Map(); // ExportNamedDeclaration -> Map<declared name, new name>
  // `end` of an identifier span: type annotations and `?` are part of the node but not of the name.
  const nameEnd = (node) => (typeof node.name === 'string' && src.startsWith(node.name, node.start) ? node.start + node.name.length : node.end);

  const detail = (scopedKey, origName, proposed, reason, scope, binding, plannedInScope) => {
    if (!recordCollisions || stats.collision_details.length >= 40) return;
    stats.collision_details.push({
      key: scopedKey,
      orig_name: origName,
      attempted_name: proposed,
      reason,
      parent_scope: scope.parent ? (scopeToId.get(scope.parent) || null) : null,
      kind: binding.kind,
      snippet: collectSnippet(src, binding),
      forbidden_names: collectForbiddenNamesForBinding(scope, binding, plannedInScope, plannedBindingByScope, freeGlobalsByScope, uses),
    });
  };

  for (const [sid, scope] of idToScope.entries()) {
    if (evalScopes.has(scope)) continue;
    const isRoot = sid === 's0';
    const plannedInScope = new Set();
    const plannedMap = new Map();
    plannedBindingByScope.set(scope, plannedMap);

    for (const [origName, binding] of Object.entries(scope.bindings)) {
      if (isRoot && inlineHandlerNames.has(origName)) continue;
      const scopedKey = `${sid}:${origName}`;
      const line = binding.identifier?.loc?.start?.line;
      let proposed = scopedLookup.get(scopedKey)
        ?? (line ? linedLookup.get(`${origName}@${line}`) : undefined)
        ?? (bareKeyScope === 'all' || isRoot ? bareLookup.get(origName) : undefined);
      if (!proposed) continue;
      if (hz?.has?.(binding) && proposed !== origName) {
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
      if (binding.identifier && renamedIdentifiers.has(binding.identifier)) continue;
      if (aliased.has(binding)) {
        stats.skipped++;
        detail(scopedKey, origName, proposed, 'sloppy_mode_alias', scope, binding, plannedInScope);
        continue;
      }
      // JSX reads a lowercase tag as an HTML element, not as the component.
      if (/^[a-z]/.test(proposed) && (binding.referencePaths || []).some(isJsxTag)) proposed = proposed[0].toUpperCase() + proposed.slice(1);

      if (!IDENT_RE.test(proposed) || RESERVED_AND_BUILTINS.has(proposed)) {
        stats.invalid_names++;
        detail(scopedKey, origName, proposed, 'invalid_or_reserved', scope, binding, plannedInScope);
        continue;
      }

      const rootClash = (name) => isRoot && forbiddenRootNames?.has(name);
      let check = isScopeSafeRename(scope, binding, proposed, plannedInScope, plannedBindingByScope, freeGlobalsByScope, uses);
      if (check.safe && rootClash(proposed)) check = { safe: false, reason: 'cross_chunk_root_collision' };
      if (!check.safe) {
        stats.collisions++;
        detail(scopedKey, origName, proposed, check.reason, scope, binding, plannedInScope);
        let fixed = null;
        if (disambiguate) {
          for (let suffix = 2; suffix <= 39 && !fixed; suffix++) {
            const cand = `${proposed}${suffix}`;
            const res = isScopeSafeRename(scope, binding, cand, plannedInScope, plannedBindingByScope, freeGlobalsByScope, uses);
            if (res.safe && !rootClash(cand)) fixed = cand;
          }
        }
        if (!fixed) {
          stats.skipped++;
          continue;
        }
        proposed = fixed;
      }

      const sites = collectBindingIdNodes(binding);
      if (!sites.length) {
        stats.skipped++;
        continue;
      }
      let okEdit = true;
      for (const { node, role } of sites) {
        try {
          const end = nameEnd(node);
          if (role === 'shorthand_ref' || role === 'shorthand_decl') {
            ms.overwrite(node.start, end, `${origName}: ${proposed}`, STORE_NAME);
            shorthandOverwrites.set(node.start, { origKey: origName, valName: proposed });
          } else if (role === 'export_shorthand') {
            ms.overwrite(node.start, end, `${proposed} as ${origName}`, STORE_NAME);
          } else if (role === 'import_shorthand') {
            ms.overwrite(node.start, end, `${origName} as ${proposed}`, STORE_NAME);
          } else {
            ms.overwrite(node.start, end, proposed, STORE_NAME);
          }
        } catch {
          okEdit = false;
        }
      }
      if (!okEdit) continue;
      if (binding.identifier) renamedIdentifiers.add(binding.identifier);
      plannedInScope.add(proposed);
      plannedMap.set(proposed, binding);
      stats.applied++;
      stats.applied_map[scopedKey] = proposed;
      const exporting = exportingDeclaration(binding);
      if (exporting) {
        if (!exportedRenames.has(exporting)) exportedRenames.set(exporting, new Map());
        exportedRenames.get(exporting).set(origName, proposed);
      }
    }
  }

  // `export function a(){}` with `a` renamed: keep the exported name by declaring plainly and
  // exporting `x as a`, for every name the declaration exports.
  for (const [exporting, renamed] of exportedRenames) {
    const specifiers = Object.keys(t.getBindingIdentifiers(exporting.declaration, false, true))
      .map((name) => (renamed.has(name) ? `${renamed.get(name)} as ${name}` : name));
    ms.remove(exporting.start, exporting.declaration.start);
    ms.appendLeft(exporting.end, `\nexport { ${specifiers.join(', ')} };`);
  }

  if (typeof extend === 'function') {
    extend({ ast, code: src, ms, stats, shorthandOverwrites, plannedBindingByScope, hazards: hz, scopeToId, idToScope });
  }

  if (hasProps) {
    if (hz?.nameSensitive) stats.property_renames_excluded = 'name_reflection';
    else renamePropertyPositions(ast, ms, propRenames, stats, shorthandOverwrites);
  }
  return { ms, inputErrors };
}

/**
 * Rename property names at every non-computed property-name position (member access, object and
 * class keys), the exact set of positions the reverse splice engine inverts. A shorthand `{ a }`
 * is desugared to `{ next: a }`, coordinated with any binding rename of the same span.
 */
function renamePropertyPositions(ast, ms, propRenames, stats, shorthandOverwrites) {
  const rename = (id, { shorthand = false } = {}) => {
    if (!t.isIdentifier(id) || typeof id.start !== 'number') return;
    const next = Object.hasOwn(propRenames, id.name) ? propRenames[id.name] : null;
    if (!next || typeof next !== 'string' || !IDENT_RE.test(next) || RESERVED_AND_BUILTINS.has(next)) return;
    const value = shorthand ? `${next}: ${shorthandOverwrites.get(id.start)?.valName ?? id.name}` : next;
    ms.overwrite(id.start, id.start + id.name.length, value, STORE_NAME);
    stats.applied_prop_map[id.name] = next;
    stats.props_applied++;
  };
  traverse(ast, {
    'MemberExpression|OptionalMemberExpression'(p) {
      if (!p.node.computed) rename(p.node.property);
    },
    ObjectProperty(p) {
      if (!p.node.computed) rename(p.node.key, { shorthand: p.node.shorthand });
    },
    'ObjectMethod|ClassMethod|ClassProperty|ClassAccessorProperty'(p) {
      if (!p.node.computed && !(p.node.type === 'ClassMethod' && p.node.kind === 'constructor')) rename(p.node.key);
    },
  });
}
