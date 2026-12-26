// Node port of `cluster_prompt.py`: the canonical top-down, UI/DOM-grounded, cluster-joint structural
// restoration prompt and its parser. The model is trained on the Python version's output, so this
// module produces byte-identical messages for the same cluster pack (tests/test_prompt_parity.mjs
// checks it against outputs recorded from Python).

import {
  cpLen, cpSlice, isDict, pyGet, pyItem, pyJsonDumps, pyJsonLoads, pyList, pyOr, pySlice, pyStr, pyStrip, pyTruthy, PY_WS,
} from './py_compat.mjs';

export const SYSTEM_CLUSTER_RESTORE = (
  'You are SourceMedic, a whole-bundle JavaScript/TypeScript structural restoration engine. '
  + 'Given a cohesive cluster of compiled/minified units along with page UI context (optional live '
  + 'screenshot, HTML/DOM outline, per-function DOM/JSX event triggers), call/callback/JSX/handler '
  + 'contexts, shared latent domain structs (TypeScript interfaces), connected already-restored names, '
  + 'and unresolved external callees, restore every unit in the cluster into clean, readable source code.\n'
  + 'How your code is checked (each unit separately, against the original):\n'
  + '- Kept as written when it is provably equivalent: renaming any function, parameter or local is '
  + 'always fine, and so are these rewrites: `true`/`false` for `!0`/`!1`, `undefined` for `void 0`, '
  + '`if` statements for `a && b()`, `a || b()` and `c ? x() : y()`, `if/else` returns for '
  + '`return c ? x : y`, separate statements for comma sequences, one declaration per variable, '
  + 'early returns instead of `else`, `x += 1`, `a.b` for `a["b"]`, `a?.b` and `a ?? b` for '
  + 'their lowered forms, template literals without substitutions.\n'
  + '- Other restructuring is run against the original in a sandbox and kept only if results, '
  + 'calls into other code and argument mutation all match.\n'
  + '- Otherwise only your names are kept, on the original structure. So never change behaviour: '
  + 'keep every string, number, regex, operator and exported name exactly; do not '
  + 'add, drop or reorder calls or side effects; give every variable its own name and never reuse '
  + 'the name of something defined outside the unit for a local.\n'
  + '- Property keys a minifier shortened (`o.h`, `{h: 1}`, `_0x1a`, `$a`) may be given real names: use the '
  + 'same name for the same key everywhere. A key is renamed with the objects it belongs to, across '
  + 'the whole file (an imported module\'s export where it is defined too), only where the '
  + 'objects never leave the code (not serialized, sent, stored, reflected on or shared with the page); '
  + 'keep readable keys, DOM and library properties exactly.\n'
  + 'Rules:\n'
  + '1. Names of things defined outside a unit (other units\' functions, globals) are only proposals: '
  + 'use them consistently, and put the name you would give an unresolved callee in `callee_hints`.\n'
  + '2. Use DOM/event triggers, page content, screenshots, call sites, argument shapes, and latent structs '
  + 'to choose clear domain names for functions, parameters, locals, and `type_names`. Never invent semantic '
  + 'names, types, or units for unused parameters that have no body references and no call-site evidence; '
  + 'keep their original minified name.\n'
  + '3. Return ONLY valid JSON matching the requested schema: '
  + '{"module_path":"src/...","module_summary":"...","units":{"<unit_id>":{"restored_name":"...","summary":"...","code":"..."}},'
  + '"type_names":{},"callee_hints":{},"property_names":{}}.'
);

export const REPAIR_INSTRUCTIONS = (
  'Some units were not kept as you wrote them. For each one below you get what differs from the '
  + 'original (quoted from both), what a runtime comparison found, and which of your names were '
  + 'used. Fix only those problems: keep your names, undo the behaviour changes. Return the same '
  + 'JSON shape with `units` containing only these unit ids: {ids}.'
);

export const SYSTEM_CLUSTER_RENAME_MANIFEST = (
  'You are SourceMedic, a whole-bundle JavaScript/TypeScript semantic restoration engine. '
  + 'Given a cohesive cluster of compiled/minified units along with page UI context (optional live '
  + 'screenshot, HTML/DOM outline, per-function DOM/JSX event triggers), enclosing state bindings, '
  + 'call/callback/JSX/handler contexts, shared latent domain structs, connected already-restored names, '
  + 'and safe renamable property families, propose clear, idiomatic domain names for EVERY unit and its '
  + 'minified parameters, locals, outer bindings, and internal property families.\n'
  + 'Rules:\n'
  + '1. Do NOT rewrite the JavaScript code body—return ONLY the compact rename manifest JSON so '
  + 'SourceMedic\'s AST engine applies every rename with 100% guaranteed alpha-equivalence.\n'
  + '2. You MUST include an entry in `units` for EVERY unit ID listed under `## Units To Restore Jointly` '
  + '(using the exact `<unit_id>` key!). For each unit, set `restored_name`, a concise `summary`, and '
  + '`renames`: map EVERY listed local/param binding ID in `Bindings to rename` (in order) to a '
  + 'CONCISE, natural, idiomatic JavaScript identifier—the exact short 1–2 word name a developer '
  + 'actually writes in source code (e.g. `item`, `row`, `card`, `el`, `ev`, `btn`, `idx`, `i`, `key`, '
  + '`val`, `list`, `data`, `state`, `count`, `total`, `err`, `res`, `node`, `cfg`, `opts`). Avoid '
  + 'over-engineered 3–4 word names like `currentReleaseCardContainerElement`. Never map two different '
  + 'bindings in the same unit to the same name, never collide a local with a global or outer reference, '
  + 'and never invent semantic names, types, or units for unused parameters that have no body references '
  + 'and no call-site evidence (keep their original minified name).\n'
  + '3. Put names for unresolved external callees and outer state variables in `callee_hints`, shared '
  + 'struct names in `type_names`, and concise idiomatic internal property family names (keyed by family '
  + 'ID e.g. `f0`, `f1`, using the object-literal `sample` hints) in `property_names`.\n'
  + '4. Return ONLY valid JSON matching the schema: '
  + '{"module_path":"src/...","module_summary":"...","units":{"<unit_id>":{"restored_name":"...","summary":"...","renames":{"e_1":"item","t":"total"}}},'
  + '"type_names":{},"callee_hints":{},"property_names":{}}.'
);

/** The user turn of a repair round: located, per-unit feedback for the units that fell short. */
export function buildRepairMessage(feedbackBlocks, unitIds) {
  const ids = unitIds.map((u) => pyStr(u)).join(', ');
  return REPAIR_INSTRUCTIONS.split('{ids}').join(ids) + '\n\n' + feedbackBlocks.filter((b) => pyTruthy(b)).map(pyStr).join('\n\n');
}

/** `_compact_json`: compact JSON (non-ASCII kept), cut to `maxChars` code points with a `...` marker. */
export function compactJson(obj, maxChars = 12000) {
  const txt = pyJsonDumps(obj, { ensureAscii: false, separators: [',', ':'] });
  return cpLen(txt) <= maxChars ? txt : cpSlice(txt, 0, maxChars - 3) + '...';
}

const dumps = (v) => pyJsonDumps(v);
const join = (items, sep) => items.map(pyStr).join(sep);

/**
 * Build the canonical [system, user] messages for a `GlobalBeliefPropagator` cluster pack. Sections run
 * from most static to most dynamic (page, entry, module, cluster) to maximize KV prefix cache hits.
 */
export function buildClusterMessages(clusterPack, { mode = 'rewrite' } = {}) {
  const sections = [];
  const get = (d, k, dflt) => pyGet(d, k, dflt);

  const header = pyOr(get(clusterPack, 'app_context_header'), {});
  const uiCtx = pyOr(get(header, 'ui_context'), {});
  if (pyTruthy(uiCtx)) sections.push('## Page & UI Context\n' + compactJson(uiCtx, 2600));

  const entryCtx = pyOr(get(clusterPack, 'entry_context'), []);
  if (pyTruthy(entryCtx)) {
    sections.push('## Entry / Bootstrap Context\n```js\n' + join(pyList(pySlice(entryCtx, 0, 4)), '\n') + '\n```');
  }

  const mod = pyOr(get(clusterPack, 'module'), {});
  const modNeighbors = pyOr(get(mod, 'neighbors'), []);
  sections.push(
    `## Module\npath: ${pyStr(pyOr(get(mod, 'path'), 'src/app.js'))}\n`
    + `exports: ${dumps(pyOr(get(mod, 'exports'), []))}\n`
    + (pyTruthy(get(mod, 'summary')) ? `summary: ${pyStr(pyItem(mod, 'summary'))}\n` : '')
    + (pyTruthy(modNeighbors) ? `neighbors: ${compactJson(pyList(pySlice(modNeighbors, 0, 4)), 480)}\n` : ''),
  );

  const fwHints = pyOr(get(clusterPack, 'framework_hints'), []);
  if (pyTruthy(fwHints)) {
    sections.push('## Framework / Bundler Pattern Hints\n' + pyList(pySlice(fwHints, 0, 4)).map((h) => `- ${pyStr(h)}`).join('\n'));
  }

  const domTrigs = pyOr(get(clusterPack, 'dom_event_triggers'), []);
  if (pyTruthy(domTrigs)) {
    const lines = [];
    for (const t of pyList(pySlice(domTrigs, 0, 20))) {
      const lbl = pyOr(get(t, 'label'), get(t, 'element'), get(t, 'selector'), 'element');
      lines.push(`- \`${pyStr(pyOr(get(t, 'emitted'), get(t, 'symbol')))}\` <- \`${pyStr(get(t, 'event'))}\` on ${pyStr(lbl)} (${pyStr(get(t, 'source'))})`);
    }
    sections.push('## DOM / JSX Event Triggers\n' + lines.join('\n'));
  }

  const latent = pyOr(get(clusterPack, 'latent_types'), []);
  if (pyTruthy(latent)) {
    const ifaces = pyList(pySlice(latent, 0, 8)).map((t) => (
      `// ${pyStr(pyItem(t, 'id'))} (shared across ${pyStr(get(t, 'shared_across_units', 1))} units)\n${pyStr(pyItem(t, 'ts_interface'))}`));
    sections.push('## Latent Domain Structs\n```ts\n' + ifaces.join('\n') + '\n```');
  }

  const enclosing = pyOr(get(clusterPack, 'enclosing_bindings'), {});
  if (pyTruthy(enclosing)) {
    sections.push('## Enclosing State & Module Bindings (non-function declarations referenced by this cluster)\n' + compactJson(enclosing, 2600));
  }

  const renamableProps = pyOr(get(clusterPack, 'renamable_properties'), []);
  if (pyTruthy(renamableProps)) {
    const keep = new Set(['family', 'key', 'sites', 'peer_family', 'alias_hint', 'sample']);
    const compactProps = pyList(pySlice(renamableProps, 0, 24))
      .filter((p) => isDict(p) && pyTruthy(get(p, 'key')))
      .map((p) => Object.fromEntries(Object.entries(p).filter(([k, v]) => keep.has(k) && v !== undefined)));
    if (compactProps.length) {
      sections.push(
        '## Safe Renamable Property Keys (internal to this bundle; rename consistently in code or map family IDs in `property_names`, keep all other keys exact)\n'
        + compactJson(compactProps, 4800),
      );
    }
  }

  const crossImports = pyOr(get(clusterPack, 'cross_file_imports'), {});
  if (pyTruthy(crossImports)) sections.push('## Cross-File Imports & Provider Signatures\n' + compactJson(crossImports, 2400));

  const connected = pyOr(get(clusterPack, 'connected_names'), {});
  if (pyTruthy(connected)) sections.push('## Connected Known Symbols\n' + compactJson(connected, 2000));

  const knownProps = pyOr(get(clusterPack, 'known_prop_names'), {});
  if (pyTruthy(knownProps)) sections.push('## Already-Restored Property Keys (reuse these exact names)\n' + compactJson(knownProps, 1200));

  const inbox = pyOr(get(clusterPack, 'propagation_inbox'), []);
  if (pyTruthy(inbox)) sections.push('## Recent Global Discoveries\n' + compactJson(pySlice(inbox, -6), 1200));

  const extCallees = pyOr(get(clusterPack, 'external_callees_to_name'), []);
  if (pyTruthy(extCallees)) {
    sections.push('## Unresolved External Callees (propose `callee_hints`)\n' + compactJson(pySlice(extCallees, 0, 16), 3000));
  }

  const label = (t) => pyOr(get(t, 'label'), get(t, 'element'), get(t, 'selector'));
  const unitBlocks = [];
  for (const u of pyList(pyOr(get(clusterPack, 'units'), []))) {
    const meta = {
      unit_id: pyItem(u, 'unit_id'),
      emitted_name: pyItem(u, 'emitted_name'),
      exports: pyOr(get(u, 'exports'), []),
    };
    if (pyTruthy(get(u, 'dom_event_triggers'))) {
      meta.dom_triggers = pyList(pySlice(pyItem(u, 'dom_event_triggers'), 0, 5))
        .map((t) => `${pyStr(get(t, 'event'))} on ${pyStr(label(t))}`);
    }
    if (pyTruthy(get(u, 'inherited_dom_triggers'))) {
      meta.inherited_dom_triggers = pyList(pySlice(pyItem(u, 'inherited_dom_triggers'), 0, 5))
        .map((t) => `via ${pyStr(pyOr(get(t, 'via_caller_restored'), get(t, 'via_caller')))}: ${pyStr(get(t, 'event'))} on ${pyStr(label(t))}`);
    }
    if (pyTruthy(get(u, 'caller_sites'))) meta.caller_sites = pySlice(pyItem(u, 'caller_sites'), 0, 10);
    if (pyTruthy(get(u, 'caller_context_2hop'))) meta.caller_context_2hop = pySlice(pyItem(u, 'caller_context_2hop'), 0, 3);
    if (pyTruthy(get(u, 'caller_arg_shapes'))) meta.caller_arg_shapes = pyItem(u, 'caller_arg_shapes');
    if (pyTruthy(get(u, 'return_value_props'))) meta.return_value_props = pyItem(u, 'return_value_props');
    if (pyTruthy(get(u, 'incoming_top_down_hints'))) meta.top_down_hint = pyItem(u, 'incoming_top_down_hints');
    if (pyTruthy(get(u, 'exported_as'))) meta.exported_as = pyItem(u, 'exported_as');
    if (pyTruthy(get(u, 'webpack_runtime_role'))) meta.webpack_runtime_role = pyItem(u, 'webpack_runtime_role');
    if (pyTruthy(get(u, 'top_down_refine_note'))) meta.top_down_refine_note = pyItem(u, 'top_down_refine_note');
    if (mode === 'rename_manifest' && pyTruthy(get(u, 'literal_previews'))) meta.literal_previews = pyItem(u, 'literal_previews');

    const displayCode = pyOr(mode === 'rename_manifest' ? get(u, 'elided_code') : null, get(u, 'code'), '');
    let block = (
      `### Unit \`${pyStr(pyItem(u, 'unit_id'))}\` (emitted: \`${pyStr(pyItem(u, 'emitted_name'))}\`)\n`
      + `Context: ${compactJson(meta, 2400)}\n`
      + `\`\`\`js\n${pyStr(displayCode)}\n\`\`\``
    );
    if (mode === 'rename_manifest') {
      const idsInfo = pyOr(get(u, 'identifiers'), {});
      const ordered = pyOr(get(idsInfo, 'ordered_bindings'), []);
      if (pyTruthy(ordered)) {
        const lines = pyList(pySlice(ordered, 0, 160)).map((b) => (pyTruthy(get(b, 'hint'))
          ? `- \`${pyStr(pyItem(b, 'id'))}\` (${pyStr(pyOr(get(b, 'kind'), 'local'))}): \`${pyStr(pyItem(b, 'hint'))}\``
          : `- \`${pyStr(pyItem(b, 'id'))}\` (${pyStr(pyOr(get(b, 'kind'), 'local'))})`));
        block += '\nBindings to rename (in execution order):\n' + lines.join('\n');
      }
      const outerRefs = pyOr(get(idsInfo, 'outer_refs'), []);
      if (pyTruthy(outerRefs)) block += `\nOuter referenced bindings: ${dumps(pySlice(outerRefs, 0, 32))}`;
    }
    // Known code that resembles the unit (a library function, an earlier recovery): the
    // shipped code may differ, so it guides names and shape and is never copied blindly.
    const similar = pyOr(get(u, 'similar_known'), {});
    const hints = [...(pyTruthy(get(similar, 'code')) ? [similar] : []), ...pyList(pyOr(get(similar, 'nested'), []))];
    hints.forEach((hint, i) => {
      const ref = pyOr(get(hint, 'ref'), {});
      const where = pyTruthy(get(ref, 'package'))
        ? ` from \`${pyStr(get(ref, 'package'))}@${pyStr(get(ref, 'version'))}\` \`${pyStr(get(ref, 'file'))}\``
        : '';
      const what = i === 0 && pyTruthy(get(similar, 'code')) ? 'Similar known code' : 'Known code matching a function inside this unit';
      block += `\n${what}${where} (${pyStr(get(hint, 'level'))} match):\n\`\`\`js\n${pyStr(pyItem(hint, 'code'))}\n\`\`\``;
    });
    unitBlocks.push(block);
  }

  sections.push('## Units To Restore Jointly\n' + unitBlocks.join('\n\n'));

  const sysPrompt = mode === 'rename_manifest' ? SYSTEM_CLUSTER_RENAME_MANIFEST : SYSTEM_CLUSTER_RESTORE;
  return [
    { role: 'system', content: sysPrompt },
    { role: 'user', content: sections.join('\n\n') },
  ];
}

const FENCE_RE = new RegExp(`\`\`\`(?:json)?[${PY_WS}]*([\\s\\S]*?)\`\`\``, 'iu');

function loadsDict(text) {
  try {
    const obj = pyJsonLoads(text);
    return isDict(obj) ? obj : null;
  } catch {
    return null;
  }
}

const SALVAGE_NONEMPTY_DICT_KEYS = ['units', 'property_names', 'callee_hints', 'type_names', 'subsystems'];

function salvageTruncatedJson(text) {
  const start = text.indexOf('{');
  if (start < 0) return null;
  let inStr = false;
  let escape = false;
  const stack = [];
  const candidates = [];
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === '{' || ch === '[') {
      stack.push(ch);
    } else if (ch === '}' || ch === ']') {
      if (!stack.length) break;
      const expected = ch === '}' ? '{' : '[';
      if (stack[stack.length - 1] !== expected) break;
      stack.pop();
      if (stack.length) candidates.push([i + 1, [...stack]]);
    } else if (ch === ',' && stack.length >= 2) {
      candidates.push([i, [...stack]]);
    }
  }
  if (!candidates.length) return null;
  const recent = candidates.slice(-32).reverse();
  for (const [pos, st] of recent) {
    let prefix = text.slice(start, pos).trimEnd();
    if (prefix.endsWith(',')) prefix = prefix.slice(0, -1).trimEnd();
    let suffix = '';
    for (let j = st.length - 1; j >= 0; j--) suffix += st[j] === '{' ? '}' : ']';
    const obj = loadsDict(prefix + suffix);
    if (obj && SALVAGE_NONEMPTY_DICT_KEYS.some((k) => isDict(obj[k]) && Object.keys(obj[k]).length > 0)) {
      return obj;
    }
  }
  return null;
}

/**
 * Parse a model's JSON cluster-restoration response, stripping optional markdown fences.
 * Returns `[obj, ok]` like Python's `(obj, ok)` tuple.
 */
export function parseClusterJson(raw) {
  let text = pyStrip(pyStr(pyTruthy(raw) ? raw : ''));
  if (!text) return [{}, false];
  const fence = FENCE_RE.exec(text);
  if (fence) text = pyStrip(fence[1]);
  const whole = loadsDict(text);
  if (whole) return [whole, true];
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const inner = loadsDict(text.slice(start, end + 1));
    if (inner) return [inner, true];
  }
  const salvaged = salvageTruncatedJson(text);
  if (salvaged) return [salvaged, true];
  return [{}, false];
}
