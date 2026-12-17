/**
 * SourceMedic Module Architect & Size-Balanced Chunking (`service/src/module_architect.mjs`).
 *
 * Turns raw bundle partitions into a clean, navigable codebase architecture:
 *   1. `rebalanceModuleGroups`: deterministic size balancing that splits oversized clusters
 *      (> ~600 lines / ~22 KB) into manageable modules and merges tiny 1-function shards into
 *      their highest-affinity neighbor.
 *   2. `buildArchitectMessages` + `ARCHITECT_RESPONSE_SCHEMA` + `runModuleArchitect`:
 *      a single fast Phase-1 LLM call over compact module summaries (no full code bodies) that
 *      assigns sensible hierarchical filenames (`src/<domain>/<name>.js`), 1-line summaries,
 *      and optional split/merge refinements.
 *
 * This module is ALSO the canonical prompt/schema contract for training Athelas on the
 * module-architecture naming & chunking task (`sourcemedic.architect.v1`).
 */

export const ARCHITECT_SCHEMA_VERSION = 'sourcemedic.architect.v1';

export const ARCHITECT_SYSTEM_PROMPT = (
  'You are SourceMedic Architect, a JavaScript/TypeScript codebase structure recovery engine. '
  + 'Given compact summaries of partitioned modules extracted from a compiled web bundle (exports, '
  + 'dominant strings, DOM/event triggers, latent data structs, and function signatures), design '
  + 'a clean, idiomatic, developer-friendly file layout under `src/`.\n'
  + 'Rules:\n'
  + '1. Name every non-library module with a concise, meaningful domain path like '
  + '`src/player/controls.js`, `src/feed/home-grid.js`, `src/api/innertube.js`, or '
  + '`src/ui/modal-dialog.js` (use kebab-case, 2–3 path segments max, matching the requested '
  + 'extension — NEVER generic names like `module_0.js`, `http_1.js`, or `misc.js` when domain '
  + 'clues exist).\n'
  + '2. Keep library modules (`library: true`) at their package path under `src/vendor/...` or '
  + '`node_modules/...`.\n'
  + '3. Write a crisp 1-sentence `summary` for each module describing what feature or subsystem '
  + 'it owns so another coding agent can immediately find where to make edits.\n'
  + '4. Merge tiny tightly-coupled helper shards via `merge: [[keepModId, dropModId]]` and split '
  + 'unrelated subsystems inside an oversized module via `split` when clearly warranted.\n'
  + '5. Return ONLY valid JSON matching the requested schema: '
  + '{"rename":{"mod_0":{"path":"src/...","summary":"..."}},"merge":[],"split":[]}.'
);

export const ARCHITECT_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    rename: {
      type: 'object',
      additionalProperties: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          summary: { type: 'string' },
        },
        required: ['path'],
      },
    },
    merge: {
      type: 'array',
      items: {
        type: 'array',
        items: { type: 'string' },
        minItems: 2,
        maxItems: 2,
      },
    },
    split: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          mod_id: { type: 'string' },
          groups: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string' },
                summary: { type: 'string' },
                unit_ids: { type: 'array', items: { type: 'string' } },
              },
              required: ['path', 'unit_ids'],
            },
          },
        },
        required: ['mod_id', 'groups'],
      },
    },
  },
  required: ['rename'],
};

const GENERIC_STEMS = new Set(['app', 'index', 'main', 'bundle', 'chunk', 'entry', 'script', 'base', 'core']);

/** Extract a clean, short bundle stem from a shipped filename (e.g. `dist/s/player/abc/base.js` -> `player-base`). */
export function deriveBundleStem(filename = '') {
  const parts = String(filename || '')
    .replace(/\\/g, '/')
    .split('/')
    .filter((p) => p && p !== '.' && p !== '..' && p !== 'src' && p !== 'dist' && p !== 'assets' && p !== 'js' && p !== 'jsbin');
  if (!parts.length) return '';
  const last = parts[parts.length - 1].replace(/\.[a-z0-9]+$/i, '');
  const cleanPart = (p) => String(p || '')
    .replace(/\.[a-f0-9]{6,}$/i, '')
    .replace(/[-_][a-f0-9]{7,}$/i, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
    .slice(0, 28);
  const stem = cleanPart(last);
  if (!stem || GENERIC_STEMS.has(stem) || /^[a-f0-9]{8,}$/i.test(stem)) {
    for (let i = parts.length - 2; i >= 0; i--) {
      const parent = cleanPart(parts[i]);
      if (parent && parent.length >= 2 && !/^[a-f0-9]{6,}$/i.test(parent) && !/^v?\d+$/.test(parent) && !GENERIC_STEMS.has(parent)) {
        return stem && stem !== parent ? `${parent}-${stem}`.slice(0, 32) : parent;
      }
    }
    return stem && !/^[a-f0-9]{8,}$/i.test(stem) ? stem : '';
  }
  return stem;
}

/** Sanitize a proposed module path into a safe `src/...<ext>` relative path with no traversal or collisions. */
export function sanitizeModulePath(rawPath, { ext = '.js', bundleStem = '', fallbackName = 'module', usedPaths = null } = {}) {
  const targetExt = /^\.(?:m?js|cjs|jsx|ts|tsx)$/i.test(ext) ? ext.toLowerCase() : '.js';
  let cleaned = String(rawPath || '')
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\/\/?/i, '')
    .replace(/\\/g, '/');

  // Keep library paths under src/vendor/... rather than polluting root node_modules
  if (cleaned.startsWith('node_modules/')) {
    cleaned = `src/vendor/${cleaned.slice('node_modules/'.length)}`;
  }

  const rawParts = cleaned.split('/').map((seg) =>
    seg.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+|-+$/g, ''),
  ).filter((seg) => seg && seg !== '.' && seg !== '..');

  if (rawParts[0] === 'src') rawParts.shift();
  if (rawParts[0] === 'dist') rawParts.shift();
  if (!rawParts.length) rawParts.push(fallbackName);

  // Strip extension on final segment and apply targetExt (avoiding `.ts` on plain `.js` bundles)
  let leaf = rawParts.pop().replace(/\.(?:m?js|cjs|jsx|ts|tsx)$/i, '');
  if (!leaf) leaf = fallbackName;
  // Cap nesting to 3 segments inside src/ for navigability
  const dirs = rawParts.slice(0, 2);
  if (bundleStem && !dirs.length && !leaf.startsWith(bundleStem)) {
    dirs.push(bundleStem);
  }
  let candidate = ['src', ...dirs, `${leaf}${targetExt}`].join('/');

  if (usedPaths) {
    if (usedPaths.has(candidate)) {
      const dot = candidate.lastIndexOf('.');
      const stem = candidate.slice(0, dot);
      const suf = candidate.slice(dot);
      let n = 2;
      while (usedPaths.has(`${stem}-${n}${suf}`)) n++;
      candidate = `${stem}-${n}${suf}`;
    }
    usedPaths.add(candidate);
  }
  return candidate;
}

/**
 * Rebalance partitioned modules so every non-library module is a manageable size for human & agent
 * editing (default target: <= 24 units and <= ~22 KB / ~600 lines; tiny 1-unit shards merged into
 * their highest-affinity neighbor).
 */
export function rebalanceModuleGroups(modules, engine, {
  maxUnitsPerModule = 24,
  maxCharsPerModule = 22000,
  minUnitsToKeep = 2,
  minCharsToKeep = 1400,
} = {}) {
  if (!Array.isArray(modules) || !modules.length) return [];

  const unitSize = (uid) => {
    const u = engine?.units?.get(uid);
    if (!u) return 0;
    if (typeof u.code === 'string') return u.code.length;
    if (Number.isInteger(u.start) && Number.isInteger(u.end)) return Math.max(0, u.end - u.start);
    return 0;
  };
  const modChars = (m) => (m.unitIds || []).reduce((sum, uid) => sum + unitSize(uid), 0);

  // 1. Split oversized non-library modules into contiguous manageable slices
  const splitOut = [];
  for (const m of modules) {
    const uids = [...(m.unitIds || [])];
    if (m.library || uids.length <= 1) {
      splitOut.push({ ...m, unitIds: uids });
      continue;
    }
    const totalChars = modChars(m);
    if (uids.length <= maxUnitsPerModule && totalChars <= maxCharsPerModule) {
      splitOut.push({ ...m, unitIds: uids });
      continue;
    }
    // Slice contiguously in source order respecting both maxUnitsPerModule and maxCharsPerModule
    const chunks = [];
    let cur = [];
    let curChars = 0;
    for (const uid of uids) {
      const sz = unitSize(uid);
      if (cur.length > 0 && (cur.length >= maxUnitsPerModule || (curChars + sz > maxCharsPerModule && cur.length >= 2))) {
        chunks.push(cur);
        cur = [];
        curChars = 0;
      }
      cur.push(uid);
      curChars += sz;
    }
    if (cur.length) chunks.push(cur);

    // Avoid leaving a tiny 1-unit tail slice if it fits cleanly into the previous slice
    if (chunks.length >= 2 && chunks[chunks.length - 1].length === 1) {
      const tailSz = unitSize(chunks[chunks.length - 1][0]);
      if (tailSz < maxCharsPerModule * 0.45) {
        chunks[chunks.length - 2].push(...chunks.pop());
      }
    }

    chunks.forEach((chunkUids, idx) => {
      const partPath = chunks.length === 1
        ? m.path
        : String(m.path || `src/${m.id}.js`).replace(/(\.[a-z]+)$/i, `-part${idx + 1}$1`);
      const strings = [];
      const exportsSet = new Set();
      for (const uid of chunkUids) {
        const u = engine?.units?.get(uid);
        if (!u) continue;
        for (const e of (engine.exports?.get(u.name) || [])) exportsSet.add(e);
        for (const s of (u.strings || []).slice(0, 3)) {
          if (strings.length < 10 && !strings.includes(s)) strings.push(s);
        }
      }
      splitOut.push({
        ...m,
        id: chunks.length === 1 ? m.id : `${m.id}_p${idx + 1}`,
        path: partPath,
        unitIds: chunkUids,
        exports: [...exportsSet].sort(),
        strings,
      });
    });
  }

  // 2. Merge tiny non-library shards (< minUnitsToKeep AND < minCharsToKeep) into an adjacent non-library neighbor
  const merged = [];
  for (let i = 0; i < splitOut.length; i++) {
    const m = splitOut[i];
    const isTiny = !m.library && m.unitIds.length < minUnitsToKeep && modChars(m) < minCharsToKeep && !(m.exports || []).length;
    if (isTiny && merged.length > 0) {
      const prev = merged[merged.length - 1];
      if (!prev.library && prev.unitIds.length + m.unitIds.length <= maxUnitsPerModule && modChars(prev) + modChars(m) <= maxCharsPerModule) {
        prev.unitIds.push(...m.unitIds);
        prev.strings = [...new Set([...(prev.strings || []), ...(m.strings || [])])].slice(0, 10);
        prev.latentTypes = [...new Set([...(prev.latentTypes || []), ...(m.latentTypes || [])])];
        continue;
      }
    }
    merged.push(m);
  }

  // If the very first module was tiny and couldn't merge backwards, merge it forward into module[1]
  if (merged.length >= 2) {
    const first = merged[0];
    const second = merged[1];
    const firstTiny = !first.library && first.unitIds.length < minUnitsToKeep && modChars(first) < minCharsToKeep && !(first.exports || []).length;
    if (firstTiny && !second.library && first.unitIds.length + second.unitIds.length <= maxUnitsPerModule && modChars(first) + modChars(second) <= maxCharsPerModule) {
      second.unitIds = [...first.unitIds, ...second.unitIds];
      second.strings = [...new Set([...(first.strings || []), ...(second.strings || [])])].slice(0, 10);
      second.latentTypes = [...new Set([...(first.latentTypes || []), ...(second.latentTypes || [])])];
      merged.shift();
    }
  }

  // Re-index ids cleanly
  return merged.map((m, idx) => ({ ...m, id: `mod_${idx}` }));
}

/** Build the [system, user] messages for the Phase-1 Module Architect naming & chunking call. */
export function buildArchitectMessages(modules, { filename = 'app.js', pageUrl = '', domSummary = '', bundleStem = '', ext = '.js' } = {}) {
  const summaries = (modules || []).slice(0, 64).map((m) => ({
    id: m.id,
    current_path: m.path,
    library: Boolean(m.library),
    unit_count: (m.unitIds || []).length,
    approx_chars: Number(m.charCount || 0) || undefined,
    exports: (m.exports || []).slice(0, 12),
    strings: (m.strings || []).slice(0, 8).map((s) => String(s).slice(0, 80)),
    latent_types: (m.latentTypes || []).slice(0, 6),
    dom_triggers: (m.domTriggers || []).slice(0, 6),
    sample_units: (m.sampleUnits || []).slice(0, 6),
  }));

  const headerLines = [
    `Bundle file: ${filename}`,
    ...(bundleStem ? [`Bundle namespace suggestion: src/${bundleStem}/... (extension: ${ext})`] : [`Target extension: ${ext}`]),
    ...(pageUrl ? [`Page URL: ${pageUrl}`] : []),
    ...(domSummary ? [`Page DOM outline:\n${String(domSummary).slice(0, 1200)}`] : []),
    '',
    '## Partitioned Modules To Name & Organize',
    JSON.stringify(summaries, null, 2),
    '',
    'Return ONLY JSON: {"rename":{"mod_0":{"path":"src/...","summary":"..."}},"merge":[],"split":[]}',
  ];

  return [
    { role: 'system', content: ARCHITECT_SYSTEM_PROMPT },
    { role: 'user', content: headerLines.join('\n') },
  ];
}

function parseJsonLoose(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw;
  try { return JSON.parse(candidate); } catch {}
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(candidate.slice(start, end + 1)); } catch {}
  }
  return null;
}

/**
 * Invoke a single fast LLM call (if `client` supports `.complete` / `.chat` / `.generate`) to name
 * and refine the module layout. Never throws; returns `{ applied, modules, plan }`.
 */
export async function runModuleArchitect(client, modules, {
  filename = 'app.js',
  pageUrl = '',
  domSummary = '',
  bundleStem = '',
  ext = '.js',
  maxTokens = 2048,
} = {}) {
  const list = Array.isArray(modules) ? modules.map((m) => ({ ...m, unitIds: [...(m.unitIds || [])] })) : [];
  if (!list.length) return { applied: false, modules: list, plan: null };
  const nonLib = list.filter((m) => !m.library);
  if (!nonLib.length || !client) return { applied: false, modules: list, plan: null };

  const messages = buildArchitectMessages(list, { filename, pageUrl, domSummary, bundleStem, ext });
  let rawText = '';
  try {
    if (typeof client.generate === 'function') {
      const resp = await client.generate(messages, {
        maxTokens,
        max_tokens: maxTokens,
        temperature: 0.1,
        jsonSchema: ARCHITECT_RESPONSE_SCHEMA,
        responseFormat: { type: 'json_object' },
      });
      rawText = typeof resp === 'string' ? resp : String(resp?.text ?? resp?.content ?? resp?.choices?.[0]?.message?.content ?? '');
    } else if (typeof client.complete === 'function') {
      const resp = await client.complete(messages, { maxTokens, temperature: 0.1 });
      rawText = typeof resp === 'string' ? resp : String(resp?.text ?? resp?.content ?? '');
    } else if (typeof client.chat === 'function') {
      const resp = await client.chat(messages, { maxTokens, temperature: 0.1 });
      rawText = typeof resp === 'string' ? resp : String(resp?.text ?? resp?.content ?? '');
    }
  } catch {
    return { applied: false, modules: list, plan: null };
  }

  const plan = parseJsonLoose(rawText);
  if (!plan || typeof plan !== 'object' || !plan.rename || typeof plan.rename !== 'object') {
    return { applied: false, modules: list, plan: null };
  }

  const byId = new Map(list.map((m) => [m.id, m]));
  const usedPaths = new Set();

  // 1. Apply renames & summaries
  for (const [mid, info] of Object.entries(plan.rename || {})) {
    const mod = byId.get(mid);
    if (!mod || mod.library || !info || typeof info !== 'object') continue;
    if (typeof info.path === 'string' && info.path.trim()) {
      mod.path = sanitizeModulePath(info.path, { ext, bundleStem: '', fallbackName: mid, usedPaths });
    }
    if (typeof info.summary === 'string' && info.summary.trim()) {
      mod.summary = info.summary.trim().slice(0, 200);
    }
  }

  // 2. Apply safe merges
  for (const pair of (Array.isArray(plan.merge) ? plan.merge : [])) {
    if (!Array.isArray(pair) || pair.length !== 2) continue;
    const [keepId, dropId] = pair;
    const keep = byId.get(keepId);
    const drop = byId.get(dropId);
    if (!keep || !drop || keep === drop || keep.library || drop.library) continue;
    for (const uid of drop.unitIds) {
      if (!keep.unitIds.includes(uid)) keep.unitIds.push(uid);
    }
    keep.exports = [...new Set([...(keep.exports || []), ...(drop.exports || [])])].sort();
    keep.strings = [...new Set([...(keep.strings || []), ...(drop.strings || [])])].slice(0, 10);
    byId.delete(dropId);
  }

  // 3. Apply valid splits (only if all referenced unit_ids belong to that module)
  for (const sp of (Array.isArray(plan.split) ? plan.split : [])) {
    if (!sp || typeof sp !== 'object' || !Array.isArray(sp.groups) || sp.groups.length < 2) continue;
    const orig = byId.get(sp.mod_id);
    if (!orig || orig.library) continue;
    const origSet = new Set(orig.unitIds);
    const assigned = new Set();
    const newMods = [];
    for (let gIdx = 0; gIdx < sp.groups.length; gIdx++) {
      const grp = sp.groups[gIdx];
      const uids = (Array.isArray(grp?.unit_ids) ? grp.unit_ids : []).filter((u) => origSet.has(u) && !assigned.has(u));
      if (!uids.length) continue;
      uids.forEach((u) => assigned.add(u));
      newMods.push({
        ...orig,
        id: `${orig.id}_s${gIdx}`,
        path: sanitizeModulePath(grp.path, { ext, bundleStem: '', fallbackName: `${orig.id}_${gIdx}`, usedPaths }),
        summary: typeof grp.summary === 'string' && grp.summary.trim() ? grp.summary.trim().slice(0, 200) : orig.summary,
        unitIds: uids,
      });
    }
    if (newMods.length >= 2) {
      const leftovers = orig.unitIds.filter((u) => !assigned.has(u));
      if (leftovers.length) newMods[newMods.length - 1].unitIds.push(...leftovers);
      byId.delete(orig.id);
      for (const nm of newMods) byId.set(nm.id, nm);
    }
  }

  // Guarantee unique sanitized paths for every remaining module
  const finalUsed = new Set();
  const out = [...byId.values()].filter((m) => m.unitIds.length > 0).map((m, idx) => ({
    ...m,
    id: `mod_${idx}`,
    path: m.library
      ? (finalUsed.has(m.path) ? sanitizeModulePath(m.path, { ext, usedPaths: finalUsed }) : (finalUsed.add(m.path), m.path))
      : sanitizeModulePath(m.path, { ext, fallbackName: `module-${idx}`, usedPaths: finalUsed }),
  }));

  return { applied: true, modules: out, plan };
}
