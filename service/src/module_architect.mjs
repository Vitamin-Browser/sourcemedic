/**
 * SourceMedic Module Architect & Graph-Aware Chunking (`service/src/module_architect.mjs`).
 *
 * Turns raw bundle partitions into a genuine, idiomatic, multi-level codebase file tree under `src/`:
 *   1. `extractArchitecturalClues`: extracts typed high-signal architectural anchors per module
 *      (API endpoints, custom elements/DOM selectors, storage keys, component names, domain tokens).
 *   2. `attachModuleGraphAndLayers`: computes the inter-module dependency graph (`callsModules`,
 *      `calledByModules`, `inDegree`, `outDegree`) and infers architectural layer (`entry`, `ui`,
 *      `api`, `state`, `util`, `vendor`).
 *   3. `rebalanceModuleGroups`: graph-aware size balancing that splits oversized modules along
 *      minimum-affinity call-graph cuts (`segmentRunFn`) rather than blind byte offsets, and
 *      merges tiny 1-function shards into their highest-affinity neighbor.
 *   4. `runModuleArchitect`: 1-shot Architect for <= 48 modules, and automatic 2-level hierarchical
 *      Architect (subsystem directories -> parallel per-subsystem file naming) for huge bundles
 *      (removing any 64-module cliff so 100% of modules get sensible domain paths).
 *
 * Canonical prompt/schema contract for training Athelas (`sourcemedic.architect.v1`).
 */

export const ARCHITECT_SCHEMA_VERSION = 'sourcemedic.architect.v1';

export const ARCHITECT_SYSTEM_PROMPT = (
  'You are SourceMedic Architect, a JavaScript/TypeScript codebase architecture recovery engine. '
  + 'Given compact summaries of partitioned modules extracted from a compiled web bundle — including '
  + 'their inter-module dependency graph (`calls_modules`, `called_by`), inferred layer (`entry`, '
  + '`ui`, `api`, `state`, `util`, `vendor`), typed clues (`endpoints`, `dom_selectors`, '
  + '`storage_keys`, `component_names`, `exports`), DOM event triggers, latent data structs, and '
  + 'function signatures — design a genuine, idiomatic, multi-level directory tree under `src/`.\n'
  + 'Rules:\n'
  + '1. Organize non-library modules into a clean 2–3 level hierarchy by subsystem and layer, e.g. '
  + '`src/player/playback-controls.js`, `src/api/innertube-browse.js`, `src/feed/home-grid.js`, '
  + '`src/state/watch-history.js`, `src/lib/time-format.js` (kebab-case, matching the requested '
  + 'extension — NEVER flat dumps or generic names like `module_0.js`, `part-1.js`, `http_1.js`, '
  + 'or `misc.js` when domain clues exist).\n'
  + '2. Keep library modules (`library: true`) under `src/vendor/...`.\n'
  + '3. Write a crisp 1-sentence `summary` for each module describing the exact feature/subsystem '
  + 'it owns in plain domain language (NEVER cite minified 1–2 letter symbol names like `exporting u, r`) '
  + 'so another coding agent can immediately locate where to make destructive edits.\n'
  + '4. Merge tiny tightly-coupled helper shards via `merge: [[keepModId, dropModId]]` and split '
  + 'unrelated subsystems inside an oversized module via `split` when clearly warranted (use the short '
  + 'unit IDs like `u0`, `u1` from `sample_units` or `subgroup_ids` like `sg0` from `candidate_subgroups`). '
  + 'Every `split` entry MUST partition a module into >= 2 distinct groups — NEVER emit a 1-group split '
  + '(to rename a module without splitting, use `rename` only). '
  + 'Every surviving module path across `rename` and `split` MUST be strictly unique — NEVER assign '
  + 'the same path to two different modules (if two modules belong to the same source file, put '
  + '`[keepModId, dropModId]` in `merge` instead of giving both the same path).\n'
  + '5. Return ONLY valid JSON matching the requested schema: '
  + '{"rename":{"mod_0":{"path":"src/...","summary":"..."}},"merge":[],"split":[]}.'
);

export const SUBSYSTEM_ARCHITECT_SYSTEM_PROMPT = (
  'You are SourceMedic Architect (Stage 1: Subsystem Grouping). Given high-level summaries of '
  + 'module clusters from a large compiled JavaScript/TypeScript bundle, assign each cluster a clean '
  + 'kebab-case subsystem directory under `src/` (e.g. `src/core`, `src/structs`, `src/api`, '
  + '`src/state`, `src/ui`, `src/render`, `src/utils`). Derive every directory name and 1-sentence '
  + 'summary strictly from the cluster clues (`distinctive_tokens`, `api_props`, `exports`, '
  + '`endpoints`, `components`, `error_clues`, `strings`, `latent_types`) — NEVER invent unrelated '
  + 'domains or cite minified symbols like `_m0`. Return ONLY valid JSON: '
  + '{"subsystems":{"sub_0":{"dir":"src/core","summary":"..."}}}.'
);

export const SUBSYSTEM_ARCHITECT_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    subsystems: {
      type: 'object',
      additionalProperties: {
        type: 'object',
        properties: {
          dir: { type: 'string' },
          summary: { type: 'string' },
        },
        required: ['dir'],
      },
    },
  },
  required: ['subsystems'],
};

/** Build an Architect JSON schema dynamically enforcing the requested extension (`^src/.*\\.<ext>$`) and `minItems: 2` on `split.*.groups`. */
export function buildArchitectResponseSchema(ext = '.js') {
  const targetExt = /^\.(?:m?js|cjs|jsx|ts|tsx)$/i.test(String(ext || '')) ? String(ext).toLowerCase() : '.js';
  const extEsc = targetExt.slice(1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pathPattern = `^src/.*\\.${extEsc}$`;
  return {
    type: 'object',
    properties: {
      rename: {
        type: 'object',
        additionalProperties: {
          type: 'object',
          properties: {
            path: { type: 'string', pattern: pathPattern },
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
              minItems: 2,
              items: {
                type: 'object',
                properties: {
                  path: { type: 'string', pattern: pathPattern },
                  summary: { type: 'string' },
                  unit_ids: { type: 'array', items: { type: 'string' } },
                  subgroup_ids: { type: 'array', items: { type: 'string' } },
                },
                required: ['path'],
              },
            },
          },
          required: ['mod_id', 'groups'],
        },
      },
    },
    required: ['rename'],
  };
}

export const ARCHITECT_RESPONSE_SCHEMA = buildArchitectResponseSchema('.js');

const GENERIC_STEMS = new Set(['app', 'index', 'main', 'bundle', 'chunk', 'entry', 'script', 'base', 'core']);

/** Extract a clean, short bundle stem from a shipped filename (e.g. `dist/s/player/abc/base.js` -> `player-base`). */
export function deriveBundleStem(filename = '') {
  const parts = String(filename || '')
    .replace(/\\/g, '/')
    .split('/')
    .filter((p) => p && p !== '.' && p !== '..' && p !== 'src' && p !== 'dist' && p !== 'assets' && p !== 'js' && p !== 'jsbin');
  if (!parts.length) return '';
  const last = parts[parts.length - 1].replace(/\.[a-z0-9]+$/i, '');
  const isMixedHashSuffix = (suffix) => {
    if (!/^[A-Za-z0-9]{7,12}$/.test(suffix)) return false;
    const uppers = (suffix.match(/[A-Z]/g) || []).length;
    const lowers = (suffix.match(/[a-z]/g) || []).length;
    const digits = (suffix.match(/[0-9]/g) || []).length;
    // Vite/Rollup base64url content hashes (e.g. `CYaapO0u`, `B2J3GE0r`, `BEjXOQbb`):
    // either mix digits + upper + lower, or have >= 3 uppercase letters alongside lowercase.
    return (digits >= 1 && uppers >= 1 && lowers >= 1) || (uppers >= 3 && lowers >= 2);
  };
  const cleanPart = (p) => {
    let s = String(p || '')
      .replace(/\.(?:cjs|esm|es|umd|iife)(?:\.(?:production|development|prod|dev|min))?$/i, '')
      .replace(/\.(?:production|development|prod|dev|bundle)$/i, '')
      .replace(/\.[a-f0-9]{6,}$/i, '')
      .replace(/[-_][a-f0-9]{7,}$/i, '');
    const mHash = /[-_]([A-Za-z0-9]{7,12})$/.exec(s);
    if (mHash && isMixedHashSuffix(mHash[1])) {
      s = s.slice(0, mHash.index);
    }
    return s
      .replace(/[^a-zA-Z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase()
      .slice(0, 28);
  };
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
export function sanitizeModulePath(rawPath, { ext = '.js', bundleStem = '', fallbackName = 'module', usedPaths = null, disambiguator = '' } = {}) {
  const targetExt = /^\.(?:m?js|cjs|jsx|ts|tsx)$/i.test(ext) ? ext.toLowerCase() : '.js';
  let cleaned = String(rawPath || '')
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\/\/?/i, '')
    .replace(/\\/g, '/');

  if (cleaned.startsWith('node_modules/')) {
    cleaned = `src/vendor/${cleaned.slice('node_modules/'.length)}`;
  }

  const rawParts = cleaned.split('/').map((seg) =>
    seg.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+|-+$/g, ''),
  ).filter((seg) => seg && seg !== '.' && seg !== '..');

  if (rawParts[0] === 'src') rawParts.shift();
  if (rawParts[0] === 'dist') rawParts.shift();
  if (!rawParts.length) rawParts.push(fallbackName);

  let leaf = rawParts.pop().replace(/\.(?:m?js|cjs|jsx|ts|tsx)$/i, '');
  if (!leaf) leaf = fallbackName;
  // Preserve genuine 2–3 level directory hierarchies (`src/subsystem/layer/file.js`)
  const dirs = rawParts.slice(0, 3);
  if (bundleStem && !dirs.length && !leaf.startsWith(bundleStem)) {
    dirs.push(bundleStem);
  }
  let candidate = ['src', ...dirs, `${leaf}${targetExt}`].join('/');

  if (usedPaths) {
    if (usedPaths.has(candidate)) {
      const dot = candidate.lastIndexOf('.');
      const stem = candidate.slice(0, dot);
      const suf = candidate.slice(dot);
      const cleanDisamb = String(disambiguator || '')
        .trim()
        .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 24);
      const leafLower = leaf.toLowerCase();
      if (
        cleanDisamb &&
        cleanDisamb.length >= 3 &&
        !/^(?:index|module|mod|chunk|utils?|helpers?|common|shared|default|export|fn|func|var|tmp|item|data|value|result)$/.test(cleanDisamb) &&
        !leafLower.includes(cleanDisamb) &&
        !usedPaths.has(`${stem}-${cleanDisamb}${suf}`)
      ) {
        candidate = `${stem}-${cleanDisamb}${suf}`;
      } else {
        let n = 2;
        while (usedPaths.has(`${stem}-${n}${suf}`)) n++;
        candidate = `${stem}-${n}${suf}`;
      }
    }
    usedPaths.add(candidate);
  }
  return candidate;
}

const API_ENDPOINT_RE = /^(?:https?:\/\/[^\s"'<>]{6,100}|\/(?:api|v\d+|graphql|youtubei|rpc|rest|auth|oauth|search|feed|watch|browse|player|stream|metrics|log|config)[^\s"'<>]{0,80})$/i;
const KNOWN_COMPONENT_PREFIX_RE = /^(?:ytd|ytp|yt|tp-yt|shreddit|faceplate|gh|app|ui|nav|modal|dialog|player|video|feed|card|sidebar|miniplayer|cast)-[a-z][a-z0-9-]{2,40}$/i;
const SELECTOR_RE = /^(?:[.#][a-zA-Z_-][a-zA-Z0-9_-]{2,48}|\[(?:data|aria)-[a-z0-9_-]+(?:=[^\]]+)?\])$/;
const HEX_COLOR_RE = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}(?:[0-9a-f]{2})?)$/i;
const VUE_SCOPE_ATTR_RE = /^data-v-[0-9a-f]{6,12}$/i;
const UUID_TEMPLATE_RE = /^x{4,}-x{4,}/i;
const API_CODE_RE = /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon|navigator\.sendBeacon)\b|\/(?:api|v\d+|graphql|youtubei)\//i;
const UI_CODE_RE = /\b(?:createElement|querySelector|querySelectorAll|attachShadow|customElements|addEventListener|innerHTML|classList|getBoundingClientRect|IntersectionObserver|MutationObserver|requestAnimationFrame|createElementNS)\b/;
const STATE_CODE_RE = /\b(?:localStorage|sessionStorage|indexedDB|BroadcastChannel|createStore|useReducer|useState|dispatch|subscribe|getState|setState)\b/;

/**
 * Extract high-signal typed architectural clues for a module's units:
 * API endpoints, DOM selectors/custom elements, storage keys, component/class names, and layer signals.
 */
const COMMON_JS_PROPS = new Set([
  'length', 'prototype', 'constructor', 'toString', 'valueOf', 'hasOwnProperty', 'call', 'apply', 'bind',
  'push', 'pop', 'shift', 'unshift', 'slice', 'splice', 'concat', 'join', 'split', 'indexOf', 'includes',
  'forEach', 'map', 'filter', 'reduce', 'find', 'some', 'every', 'sort', 'keys', 'values', 'entries',
  'assign', 'create', 'defineProperty', 'freeze', 'from', 'isArray', 'parse', 'stringify', 'then', 'catch',
  'finally', 'resolve', 'reject', 'replace', 'match', 'test', 'exec', 'trim', 'toLowerCase', 'toUpperCase',
  'charAt', 'charCodeAt', 'substring', 'startsWith', 'endsWith', 'floor', 'ceil', 'round', 'random', 'abs',
  // DOM / browser / stdlib boilerplate so `api_props` surfaces genuine domain struct fields & methods
  'addEventListener', 'removeEventListener', 'querySelector', 'querySelectorAll', 'createElement', 'createElementNS',
  'appendChild', 'removeChild', 'insertBefore', 'replaceChild', 'getAttribute', 'setAttribute', 'removeAttribute',
  'hasAttribute', 'classList', 'className', 'dataset', 'style', 'target', 'currentTarget', 'preventDefault',
  'stopPropagation', 'innerHTML', 'outerHTML', 'textContent', 'innerText', 'parentNode', 'parentElement',
  'childNodes', 'children', 'firstChild', 'lastChild', 'nextSibling', 'previousSibling', 'getBoundingClientRect',
  'dispatchEvent', 'contains', 'matches', 'closest', 'focus', 'blur', 'click', 'value', 'checked', 'disabled',
  'hidden', 'title', 'type', 'name', 'href', 'width', 'height', 'left', 'right', 'bottom', 'options', 'result',
  'error', 'message', 'stack', 'status', 'headers', 'body', 'json', 'text', 'clone', 'clear', 'delete', 'size',
  'next', 'done', 'state', 'props', 'context', 'default', 'exports', 'module', 'require', 'window', 'document',
  'console', 'globalThis', 'undefined', 'Promise', 'Symbol', 'Object', 'Array', 'Number', 'String', 'Boolean',
  'Function', 'Error', 'RegExp', 'Date', 'Math', 'JSON', 'WeakMap', 'WeakSet', 'Uint8Array', 'ArrayBuffer',
  'log', 'warn', 'info', 'debug', 'trace', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
]);

export function extractArchitecturalClues(unitIds, engine) {
  const endpoints = [];
  const domSelectors = [];
  const storageKeys = [];
  const componentNames = [];
  const errorClues = [];
  const attrClues = [];
  const propCounts = new Map();
  let hasApi = false;
  let hasUi = false;
  let hasState = false;

  const pushUniq = (arr, val, limit) => {
    const clean = String(val || '').trim();
    if (!clean || arr.length >= limit || arr.includes(clean)) return;
    arr.push(clean);
  };

  for (const uid of unitIds || []) {
    const u = engine?.units?.get(uid);
    if (!u) continue;
    const code = typeof u.code === 'string' ? u.code : '';
    if (code) {
      if (!hasApi && API_CODE_RE.test(code)) hasApi = true;
      if (!hasUi && UI_CODE_RE.test(code)) hasUi = true;
      if (!hasState && STATE_CODE_RE.test(code)) hasState = true;
      for (const m of code.matchAll(/\b(?:localStorage|sessionStorage)\.(?:getItem|setItem|removeItem)\(\s*['"]([^'"]{2,48})['"]/g)) {
        pushUniq(storageKeys, m[1], 6);
      }
      for (const m of code.matchAll(/\bcustomElements\.define\(\s*['"]([a-z0-9-]+)['"]/gi)) {
        pushUniq(componentNames, m[1], 8);
        hasUi = true;
      }
      for (const m of code.matchAll(/\bdisplayName\s*=\s*['"]([A-Za-z0-9_$-]{3,40})['"]/g)) {
        pushUniq(componentNames, m[1], 8);
        hasUi = true;
      }
      for (const m of code.matchAll(/\bclass\s+([A-Z][A-Za-z0-9_]{2,36})\b/g)) {
        pushUniq(componentNames, m[1], 8);
      }
      for (const m of code.matchAll(/\b(?:throw\s+new\s+\w*Error|console\.(?:warn|error))\(\s*['"]([^'"]{4,72})['"]/g)) {
        pushUniq(errorClues, m[1], 4);
      }
      for (const m of code.matchAll(/['"]((?:data|aria)-[a-z0-9-]{2,32})['"]/gi)) {
        const attr = m[1].toLowerCase();
        if (!VUE_SCOPE_ATTR_RE.test(attr)) pushUniq(attrClues, attr, 6);
      }
      for (const m of code.matchAll(/['"]data-(?:scope|part)['"]\s*[,:]\s*['"]([a-z0-9_-]{2,32})['"]/gi)) {
        pushUniq(attrClues, `part:${m[1].toLowerCase()}`, 6);
        hasUi = true;
      }
      for (const m of code.matchAll(/\.([a-zA-Z_$][a-zA-Z0-9_$]{3,32})\b/g)) {
        const p = m[1];
        if (!COMMON_JS_PROPS.has(p) && !/^[A-Z0-9_]{1,3}$/.test(p)) {
          propCounts.set(p, (propCounts.get(p) || 0) + 1);
        }
      }
    }
    if (u.name && /^[A-Z][A-Za-z0-9_]{3,36}$/.test(u.name)) {
      pushUniq(componentNames, u.name, 8);
    }
    for (const raw of u.strings || []) {
      const s = String(raw || '').trim();
      if (s.length < 3 || s.length > 110) continue;
      if (UUID_TEMPLATE_RE.test(s)) continue;
      if (API_ENDPOINT_RE.test(s)) {
        pushUniq(endpoints, s, 8);
        hasApi = true;
      } else if (KNOWN_COMPONENT_PREFIX_RE.test(s)) {
        pushUniq(domSelectors, s, 8);
        pushUniq(componentNames, s, 8);
        hasUi = true;
      } else if (SELECTOR_RE.test(s) && !HEX_COLOR_RE.test(s)) {
        pushUniq(domSelectors, s, 8);
        hasUi = true;
      } else if (/^(?:data|aria)-[a-z0-9-]{2,32}$/i.test(s) && !VUE_SCOPE_ATTR_RE.test(s)) {
        pushUniq(attrClues, s.toLowerCase(), 6);
      }
    }
  }

  const apiProps = [...propCounts.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, 10)
    .map(([p]) => p);

  return { endpoints, domSelectors, storageKeys, componentNames, errorClues, attrClues, apiProps, hasApi, hasUi, hasState };
}

/**
 * Compute inter-module call graph (`callsModules`, `calledByModules`, `inDegree`, `outDegree`)
 * and infer each module's architectural layer (`vendor`, `api`, `ui`, `state`, `entry`, `util`, `feature`).
 */
export function attachModuleGraphAndLayers(modules, engine) {
  if (!Array.isArray(modules) || !modules.length) return modules || [];
  const unitToMod = new Map();
  for (const m of modules) {
    for (const uid of m.unitIds || []) unitToMod.set(uid, m.id);
  }

  const outEdges = new Map(modules.map((m) => [m.id, new Map()])); // modId -> Map(targetModId -> weight)
  const inEdges = new Map(modules.map((m) => [m.id, new Map()]));

  for (const m of modules) {
    for (const uid of m.unitIds || []) {
      const u = engine?.units?.get(uid);
      if (!u) continue;
      const targets = new Set(u.calleeIds || []);
      for (const calleeName of (u.freeCallees || u.callees || [])) {
        for (const tid of (engine.byName?.get(calleeName) || [])) targets.add(tid);
      }
      for (const tid of targets) {
        const targetMod = unitToMod.get(tid);
        if (!targetMod || targetMod === m.id) continue;
        outEdges.get(m.id).set(targetMod, (outEdges.get(m.id).get(targetMod) || 0) + 1);
        inEdges.get(targetMod).set(m.id, (inEdges.get(targetMod).get(m.id) || 0) + 1);
      }
    }
  }

  for (const m of modules) {
    const outList = [...(outEdges.get(m.id)?.entries() || [])].sort((a, b) => b[1] - a[1]).slice(0, 8);
    const inList = [...(inEdges.get(m.id)?.entries() || [])].sort((a, b) => b[1] - a[1]).slice(0, 8);
    m.callsModules = outList.map(([id, weight]) => ({ id, weight }));
    m.calledByModules = inList.map(([id, weight]) => ({ id, weight }));
    m.outDegree = outEdges.get(m.id)?.size || 0;
    m.inDegree = inEdges.get(m.id)?.size || 0;

    const clues = m.clues || extractArchitecturalClues(m.unitIds, engine);
    m.clues = clues;

    if (m.library) {
      m.layer = 'vendor';
    } else if (clues.hasApi && clues.endpoints.length > 0 && !clues.hasUi) {
      m.layer = 'api';
    } else if (clues.hasUi || (m.domTriggers || []).length > 0 || clues.componentNames.length > 0) {
      m.layer = 'ui';
    } else if (clues.hasState && clues.storageKeys.length > 0) {
      m.layer = 'state';
    } else if (clues.hasApi) {
      m.layer = 'api';
    } else if (m.inDegree >= 3 && m.outDegree <= 1) {
      m.layer = 'lib';
    } else if (m.inDegree === 0 && m.outDegree >= 2) {
      m.layer = 'entry';
    } else if (clues.hasState) {
      m.layer = 'state';
    } else {
      m.layer = 'core';
    }
  }

  // Compute bundle-wide TF-IDF discriminative tokens per non-library module so the Architect
  // immediately sees what distinguishes sibling modules (filtering app-wide repeated tokens).
  const nonLib = modules.filter((m) => !m.library);
  if (nonLib.length >= 2) {
    const tfPerMod = new Map();
    const df = new Map();
    const tokenize = (raw) => String(raw || '')
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 3 && !SUBSYSTEM_STOP_TOKENS.has(t) && !/^\d+$/.test(t) && !/^[0-9a-f]{6,}$/.test(t));

    for (const m of nonLib) {
      const tf = new Map();
      const addAll = (arr, weight = 1) => {
        for (const item of (arr || [])) {
          for (const tok of tokenize(item)) tf.set(tok, (tf.get(tok) || 0) + weight);
        }
      };
      addAll(m.exports, 3);
      addAll(m.clues?.componentNames, 3);
      addAll(m.clues?.endpoints, 2.5);
      addAll(m.clues?.apiProps, 2);
      addAll(m.clues?.errorClues, 2);
      addAll(m.clues?.attrClues, 2);
      addAll(m.clues?.storageKeys, 2);
      addAll((m.strings || []).slice(0, 10), 1);
      tfPerMod.set(m.id, tf);
      for (const tok of tf.keys()) df.set(tok, (df.get(tok) || 0) + 1);
    }
    const maxDf = Math.max(1, Math.floor(nonLib.length * 0.30));
    for (const m of nonLib) {
      const tf = tfPerMod.get(m.id);
      if (!tf) continue;
      const scored = [];
      for (const [tok, count] of tf.entries()) {
        const docFreq = df.get(tok) || 1;
        if (nonLib.length >= 4 && docFreq > maxDf) continue;
        const idf = Math.log((nonLib.length + 1) / (docFreq + 0.5));
        scored.push([tok, count * idf]);
      }
      scored.sort((a, b) => b[1] - a[1] || b[0].length - a[0].length);
      m.distinctiveTokens = scored.slice(0, 6).map(([t]) => t);
    }
  }
  return modules;
}

/**
 * Graph-aware size balancing: splits oversized non-library modules along minimum-affinity
 * call-graph cuts (`segmentRunFn`) rather than arbitrary byte offsets, and merges tiny 1-unit
 * shards into their highest-affinity neighbor (by call-graph edge weight first, then adjacency).
 */
export function rebalanceModuleGroups(modules, engine, {
  maxUnitsPerModule = 36,
  maxCharsPerModule = 24000,
  minCharsToKeep = 4200,
  adj = null,
  twoM = 0,
  degree = null,
  segmentRunFn = null,
} = {}) {
  if (!Array.isArray(modules) || !modules.length) return [];

  const unitSize = (uid) => {
    const u = engine?.units?.get(uid);
    if (!u) return 0;
    if (typeof u.code === 'string') return u.code.length;
    if (Number.isInteger(u.start) && Number.isInteger(u.end)) return Math.max(0, u.end - u.start);
    return 0;
  };
  const groupChars = (uids) => uids.reduce((sum, uid) => sum + unitSize(uid), 0);

  const splitContiguousFallback = (uids) => {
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
    if (chunks.length >= 2 && chunks[chunks.length - 1].length === 1 && unitSize(chunks[chunks.length - 1][0]) < maxCharsPerModule * 0.45) {
      chunks[chunks.length - 2].push(...chunks.pop());
    }
    return chunks;
  };

  const splitGraphAware = (uids, depth = 0) => {
    if (uids.length <= 1 || (uids.length <= maxUnitsPerModule && groupChars(uids) <= maxCharsPerModule)) {
      return [uids];
    }
    if (segmentRunFn && adj && degree && twoM > 0 && depth < 4) {
      // Escalate Potts density to cut cleanly along minimum-affinity call-graph boundaries
      for (const mult of [3, 8, 20, 50]) {
        const segs = segmentRunFn(uids, adj, { twoM, degree, density: 0.01 * mult, maxLen: maxUnitsPerModule });
        if (segs.length >= 2) {
          const out = [];
          for (const seg of segs) out.push(...splitGraphAware(seg, depth + 1));
          return out;
        }
      }
    }
    return splitContiguousFallback(uids);
  };

  // 1. Split oversized non-library modules
  const splitOut = [];
  for (const m of modules) {
    const uids = [...(m.unitIds || [])];
    if (m.library || uids.length <= 1) {
      splitOut.push({ ...m, unitIds: uids, charCount: groupChars(uids) });
      continue;
    }
    if (uids.length <= maxUnitsPerModule && groupChars(uids) <= maxCharsPerModule) {
      splitOut.push({ ...m, unitIds: uids, charCount: groupChars(uids) });
      continue;
    }
    const chunks = splitGraphAware(uids);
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
        charCount: groupChars(chunkUids),
        exports: [...exportsSet].sort(),
        strings,
      });
    });
  }

  // 2. Iteratively merge small non-library shards (< minCharsToKeep, ~110 lines) into their
  //    highest-affinity neighbor (by call-graph edge weight first, else adjacent), smallest first,
  //    so bundles produce crisp ~150–500 line modules instead of dozens of tiny 20-line fragments!
  const affinityBetween = (a, b) => {
    if (!adj) return 0;
    const bSet = new Set(b.unitIds);
    let w = 0;
    for (const uid of a.unitIds) {
      for (const [v, edgeW] of adj.get(uid) || []) {
        if (bSet.has(v)) w += edgeW;
      }
    }
    return w;
  };

  const tokenOverlap = (a, b) => {
    const ta = moduleAffinityTokens(a);
    const tb = moduleAffinityTokens(b);
    let n = 0;
    for (const t of ta) if (tb.has(t)) n++;
    return n;
  };

  let kept = splitOut.map((m) => ({ ...m, unitIds: [...m.unitIds], charCount: groupChars(m.unitIds) }));
  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    // Process smallest non-library modules first so tiny helpers fold cleanly into cohesive parents
    const order = kept
      .map((m, idx) => ({ idx, chars: m.charCount }))
      .sort((a, b) => a.chars - b.chars)
      .map((x) => x.idx);
    const removed = new Set();
    for (const i of order) {
      if (removed.has(i)) continue;
      const m = kept[i];
      if (m.library || m.explicitBoundary || m.charCount >= minCharsToKeep) continue;
      const isTinyShard = m.charCount < 1400 && m.unitIds.length <= 2;
      let bestIdx = -1;
      let bestScore = -1;
      for (let j = 0; j < kept.length; j++) {
        if (j === i || removed.has(j)) continue;
        const cand = kept[j];
        if (cand.library || cand.explicitBoundary) continue;
        if (cand.unitIds.length + m.unitIds.length > maxUnitsPerModule) continue;
        if (cand.charCount + m.charCount > maxCharsPerModule) continue;
        const aff = affinityBetween(m, cand);
        const sharedToks = aff > 0 ? 0 : tokenOverlap(m, cand);
        const sameLayer = Boolean(m.layer && m.layer !== 'core' && m.layer === cand.layer);
        // Reserve blind bundle-order proximity merges ONLY for genuinely tiny <1.4 KB shards;
        // medium-small modules require call-graph affinity, shared domain tokens, or matching layer.
        if (!isTinyShard && aff <= 0 && sharedToks < 2 && !sameLayer) continue;
        const prox = Math.abs(j - i) === 1 ? 0.35 : (Math.abs(j - i) === 2 ? 0.1 : 0);
        const score = aff + sharedToks * 0.6 + (sameLayer ? 0.45 : 0) + prox;
        if (score > bestScore && score > 0) {
          bestScore = score;
          bestIdx = j;
        }
      }
      if (bestIdx >= 0) {
        const target = kept[bestIdx];
        target.unitIds.push(...m.unitIds);
        target.charCount = groupChars(target.unitIds);
        target.exports = [...new Set([...(target.exports || []), ...(m.exports || [])])].sort();
        target.strings = [...new Set([...(target.strings || []), ...(m.strings || [])])].slice(0, 12);
        target.latentTypes = [...new Set([...(target.latentTypes || []), ...(m.latentTypes || [])])];
        removed.add(i);
        changed = true;
      }
    }
    if (!changed) break;
    kept = kept.filter((_, i) => !removed.has(i));
  }

  return kept.map((m, idx) => ({ ...m, id: `mod_${idx}` }));
}

const SUBSYSTEM_STOP_TOKENS = new Set([
  'src', 'app', 'index', 'main', 'module', 'part', 'core', 'util', 'utils', 'lib', 'data', 'item', 'items',
  'value', 'type', 'name', 'true', 'false', 'null', 'undefined', 'error', 'string', 'number', 'object',
  'function', 'default', 'return', 'click', 'change', 'input', 'button', 'style', 'class', 'http', 'https',
]);

function moduleAffinityTokens(m) {
  const toks = new Set();
  const addFrom = (raw) => {
    for (const tok of String(raw || '').toLowerCase().split(/[^a-z0-9]+/)) {
      if (tok.length >= 3 && !SUBSYSTEM_STOP_TOKENS.has(tok) && !/^\d+$/.test(tok)) toks.add(tok);
    }
  };
  for (const e of (m.exports || [])) addFrom(e);
  for (const s of (m.strings || []).slice(0, 8)) addFrom(s);
  const clues = m.clues || {};
  for (const ep of (clues.endpoints || [])) addFrom(ep);
  for (const cn of (clues.componentNames || [])) addFrom(cn);
  for (const sk of (clues.storageKeys || [])) addFrom(sk);
  return toks;
}

function modulePrefixAnchors(m) {
  const anchors = new Set();
  const clues = m.clues || {};
  for (const cn of (clues.componentNames || [])) {
    const seg = String(cn).toLowerCase().split(/[-_]/)[0];
    if (seg.length >= 3) anchors.add(`comp:${seg}`);
  }
  for (const ep of (clues.endpoints || [])) {
    const parts = String(ep).replace(/^https?:\/\/[^/]+/i, '').split(/[?#]/)[0].split('/').filter((s) => s && !/^v\d+$/i.test(s) && s !== 'api');
    if (parts[0] && parts[0].length >= 3) anchors.add(`ep:${parts[0].toLowerCase()}`);
  }
  for (const sk of (clues.storageKeys || [])) {
    const seg = String(sk).toLowerCase().split(/[:._/-]/)[0];
    if (seg.length >= 3) anchors.add(`store:${seg}`);
  }
  return anchors;
}

/**
 * Group a large list of modules (> 48) into ~4–16 cohesive subsystems using greedy agglomerative
 * affinity over inter-module call edges + shared architectural anchors/tokens (with gentle layer
 * tie-breaking) so UI/API/state files for the same feature stay together under `src/<feature>/`.
 */
export function clusterModulesIntoSubsystems(modules, { targetSubsystems = 12, maxPerSubsystem = 22 } = {}) {
  const nonLib = (modules || []).filter((m) => !m.library);
  if (nonLib.length <= maxPerSubsystem) {
    return [{ id: 'sub_0', layer: 'app', modules: nonLib }];
  }
  const n = nonLib.length;
  const targetK = Math.max(2, Math.min(targetSubsystems, Math.ceil(n / 10)));
  const idToIdx = new Map(nonLib.map((m, i) => [m.id, i]));
  const tokenSets = nonLib.map(moduleAffinityTokens);
  const anchorSets = nonLib.map(modulePrefixAnchors);

  // Build symmetric pairwise module affinity matrix (sparse Map per module).
  const pairAff = Array.from({ length: n }, () => new Map());
  const addEdge = (i, j, w) => {
    if (i === j || w <= 0) return;
    pairAff[i].set(j, (pairAff[i].get(j) || 0) + w);
    pairAff[j].set(i, (pairAff[j].get(i) || 0) + w);
  };

  for (let i = 0; i < n; i++) {
    const m = nonLib[i];
    for (const e of (m.callsModules || [])) {
      const j = idToIdx.get(e.id);
      if (j !== undefined) addEdge(i, j, Math.min(12, Number(e.weight || 1)) * 3.0);
    }
    for (const e of (m.calledByModules || [])) {
      const j = idToIdx.get(e.id);
      if (j !== undefined) addEdge(i, j, Math.min(12, Number(e.weight || 1)) * 1.5);
    }
    if (i + 1 < n) addEdge(i, i + 1, 0.25); // gentle bundle proximity tie-breaker
  }

  for (let i = 0; i < n; i++) {
    const ai = anchorSets[i];
    const ti = tokenSets[i];
    for (let j = i + 1; j < n; j++) {
      let sharedAnchors = 0;
      for (const a of ai) if (anchorSets[j].has(a)) sharedAnchors++;
      let sharedToks = 0;
      if (ti.size && tokenSets[j].size) {
        for (const t of ti) if (tokenSets[j].has(t)) sharedToks++;
      }
      const unionToks = ti.size + tokenSets[j].size - sharedToks;
      const jaccard = unionToks > 0 ? sharedToks / unionToks : 0;
      const layerBonus = nonLib[i].layer && nonLib[i].layer === nonLib[j].layer ? 0.4 : 0;
      const w = sharedAnchors * 2.5 + jaccard * 4.0 + layerBonus;
      if (w > 0.35) addEdge(i, j, w);
    }
  }

  // Greedy agglomerative clustering up to `maxPerSubsystem` and down to `targetK`.
  const clusters = nonLib.map((_, i) => [i]);
  const active = new Set(clusters.map((_, i) => i));

  const clusterAff = (ca, cb) => {
    let sum = 0;
    for (const i of ca) {
      const row = pairAff[i];
      for (const j of cb) sum += (row.get(j) || 0);
    }
    return sum / Math.sqrt(ca.length * cb.length);
  };

  while (active.size > targetK) {
    let bestA = -1;
    let bestB = -1;
    let bestScore = -1;
    const ids = [...active];
    for (let p = 0; p < ids.length; p++) {
      const a = ids[p];
      for (let q = p + 1; q < ids.length; q++) {
        const b = ids[q];
        if (clusters[a].length + clusters[b].length > maxPerSubsystem) continue;
        const score = clusterAff(clusters[a], clusters[b]);
        if (score > bestScore) {
          bestScore = score;
          bestA = a;
          bestB = b;
        }
      }
    }
    if (bestA < 0 || bestScore <= 0.05) break;
    clusters[bestA].push(...clusters[bestB]);
    active.delete(bestB);
  }

  // Pack tiny remaining clusters (< 3 modules) into their best-affinity neighbor if space permits.
  for (const cid of [...active]) {
    if (!active.has(cid) || clusters[cid].length >= 3 || active.size <= 2) continue;
    let bestTarget = -1;
    let bestScore = -1;
    for (const other of active) {
      if (other === cid || clusters[other].length + clusters[cid].length > maxPerSubsystem) continue;
      const score = clusterAff(clusters[cid], clusters[other]);
      if (score > bestScore) {
        bestScore = score;
        bestTarget = other;
      }
    }
    if (bestTarget >= 0) {
      clusters[bestTarget].push(...clusters[cid]);
      active.delete(cid);
    }
  }

  const ordered = [...active]
    .map((cid) => {
      const idxs = [...clusters[cid]].sort((a, b) => a - b);
      const mods = idxs.map((i) => nonLib[i]);
      const layerCounts = new Map();
      for (const m of mods) layerCounts.set(m.layer || 'core', (layerCounts.get(m.layer || 'core') || 0) + 1);
      const topLayer = [...layerCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 'core';
      return { minIdx: idxs[0], layer: topLayer, modules: mods };
    })
    .sort((a, b) => a.minIdx - b.minIdx);

  return ordered.map((s, idx) => ({
    id: `sub_${idx}`,
    layer: s.layer,
    modules: s.modules,
  }));
}

const STAGE_A_BOILERPLATE_STRINGS = new Set([
  'undefined', 'null', 'true', 'false', 'object', 'string', 'number', 'boolean', 'function',
  'symbol', 'bigint', 'development', 'production', 'node_env', 'default', 'prototype',
  'constructor', 'length', 'name', 'value', 'error', 'warning',
]);

/** Build the [system, user] messages for Stage A (Subsystem Grouping) on mega-bundles (> 48 modules). */
export function buildSubsystemArchitectMessages(subsystems, { filename = 'app.js', pageUrl = '' } = {}) {
  const subSummaries = (subsystems || []).map((s) => {
    const mods = s.modules || [];
    const rawExports = [...new Set(mods.flatMap((m) => m.exports || []))];
    const cleanExports = rawExports.filter((e) => e.length >= 3 && !/^_m\d+$/i.test(e) && !/^[a-z]\d+$/i.test(e));
    const sampleExports = (cleanExports.length ? cleanExports : rawExports.filter((e) => !/^_m\d+$/i.test(e))).slice(0, 12);
    const sampleEndpoints = [...new Set(mods.flatMap((m) => m.clues?.endpoints || []))].slice(0, 6);
    const sampleComponents = [...new Set(mods.flatMap((m) => m.clues?.componentNames || []))].slice(0, 8);
    const sampleApiProps = [...new Set(mods.flatMap((m) => m.clues?.apiProps || []))].slice(0, 12);
    const sampleErrorClues = [...new Set(mods.flatMap((m) => m.clues?.errorClues || []))].slice(0, 4);
    const sampleAttrClues = [...new Set(mods.flatMap((m) => m.clues?.attrClues || []))].slice(0, 6);
    const distinctiveTokens = [...new Set(mods.flatMap((m) => m.distinctiveTokens || []))].slice(0, 10);
    const latentTypes = [...new Set(mods.flatMap((m) => m.latentTypes || []))].slice(0, 6);
    const sampleStrings = [...new Set(mods.flatMap((m) => m.strings || []))]
      .filter((str) => {
        const low = String(str || '').trim().toLowerCase();
        return low.length >= 3 && !STAGE_A_BOILERPLATE_STRINGS.has(low);
      })
      .map((str) => String(str).slice(0, 70))
      .slice(0, 10);
    const sampleUnitNames = [...new Set(mods.flatMap((m) => (m.sampleUnits || []).map((u) => u?.name).filter((n) => n && n.length >= 4 && !/^_m\d+$/i.test(n))))].slice(0, 10);

    const out = {
      id: s.id,
      layer: s.layer,
      module_count: mods.length,
    };
    if (sampleExports.length) out.sample_exports = sampleExports;
    if (distinctiveTokens.length) out.distinctive_tokens = distinctiveTokens;
    if (sampleApiProps.length) out.api_props = sampleApiProps;
    if (sampleEndpoints.length) out.sample_endpoints = sampleEndpoints;
    if (sampleComponents.length) out.sample_components = sampleComponents;
    if (sampleErrorClues.length) out.error_clues = sampleErrorClues;
    if (sampleAttrClues.length) out.attr_clues = sampleAttrClues;
    if (latentTypes.length) out.latent_types = latentTypes;
    if (sampleUnitNames.length) out.sample_units = sampleUnitNames;
    if (sampleStrings.length) out.sample_strings = sampleStrings;
    return out;
  });
  return [
    { role: 'system', content: SUBSYSTEM_ARCHITECT_SYSTEM_PROMPT },
    { role: 'user', content: `Bundle: ${filename}${pageUrl ? `\nPage URL: ${pageUrl}` : ''}\n\n## Subsystems\n${subSummaries.map((s) => JSON.stringify(s)).join('\n')}` },
  ];
}

/**
 * Build deterministic short aliases (`u0`, `u1`, ... and `sg0`, `sg1`, ...) for a bundle's units
 * and `candidateSubgroups` so the Architect never has to transcribe 50-char byte-offset unit IDs.
 */
export function buildUnitAliasTables(modules) {
  const idToAlias = new Map();
  const aliasToId = new Map();
  const subgroupToUnits = new Map(); // `modId:sgIdx` and `sgK` -> full unitIds[]
  const subgroupIdsByMod = new Map(); // `modId` -> [sgAlias, ...] aligned with candidateSubgroups.slice(0, 6)
  let uIdx = 0;
  // Pass 1: collect all unitIds across all modules before resolving candidateSubgroups.
  for (const m of (modules || [])) {
    for (const uid of (m.unitIds || [])) {
      if (!idToAlias.has(uid)) {
        const alias = `u${uIdx++}`;
        idToAlias.set(uid, alias);
        aliasToId.set(alias, uid);
      }
    }
  }
  // Pass 2: assign deterministic sg aliases now that every unitId is indexed.
  let sgIdx = 0;
  for (const m of (modules || [])) {
    if (Array.isArray(m.candidateSubgroups)) {
      const modSgIds = [];
      for (const sg of m.candidateSubgroups.slice(0, 6)) {
        const sgAlias = `sg${sgIdx++}`;
        const fullIds = (sg.unit_ids || []).filter((u) => idToAlias.has(u));
        subgroupToUnits.set(sgAlias, fullIds);
        subgroupToUnits.set(`${m.id}:${sgAlias}`, fullIds);
        modSgIds.push(sgAlias);
      }
      subgroupIdsByMod.set(m.id, modSgIds);
    }
  }
  return { idToAlias, aliasToId, subgroupToUnits, subgroupIdsByMod };
}

function summarizeModuleForArchitect(m, aliasTables = null) {
  const clues = m.clues || {};
  const idToAlias = aliasTables?.idToAlias || null;
  const mapUid = (uid) => (idToAlias?.get(uid) || uid);
  const unitCount = (m.unitIds || []).length;
  const maxSampleUnits = (unitCount >= 6 || (Number(m.charCount) || 0) >= 8000 || (m.candidateSubgroups || []).length >= 2) ? 36 : 6;

  // Compact object: omit empty arrays and default/zero fields to cut Architect prompt tokens ~45–55%.
  const summary = {
    id: m.id,
    current_path: m.path,
    layer: m.layer || (m.library ? 'vendor' : 'core'),
    unit_count: unitCount,
  };
  if (m.library) summary.library = true;
  if (Number(m.charCount || 0) > 0) summary.approx_chars = Number(m.charCount);
  if (m.inDegree) summary.in_degree = m.inDegree;
  if (m.outDegree) summary.out_degree = m.outDegree;
  const callsMods = (m.callsModules || []).slice(0, 5).map((e) => e.id);
  if (callsMods.length) summary.calls_modules = callsMods;
  const calledBy = (m.calledByModules || []).slice(0, 5).map((e) => e.id);
  if (calledBy.length) summary.called_by = calledBy;
  const exps = (m.exports || []).slice(0, 10);
  if (exps.length) summary.exports = exps;
  const eps = (clues.endpoints || []).slice(0, 5);
  if (eps.length) summary.endpoints = eps;
  const sels = (clues.domSelectors || []).slice(0, 6);
  if (sels.length) summary.dom_selectors = sels;
  const skeys = (clues.storageKeys || []).slice(0, 4);
  if (skeys.length) summary.storage_keys = skeys;
  const comps = (clues.componentNames || []).slice(0, 6);
  if (comps.length) summary.component_names = comps;
  const errClues = (clues.errorClues || []).slice(0, 4);
  if (errClues.length) summary.error_clues = errClues;
  const attrClues = (clues.attrClues || []).slice(0, 6);
  if (attrClues.length) summary.attr_clues = attrClues;
  const apiProps = (clues.apiProps || []).slice(0, 10);
  if (apiProps.length) summary.api_props = apiProps;
  const distToks = (m.distinctiveTokens || []).slice(0, 6);
  if (distToks.length) summary.distinctive_tokens = distToks;
  const strs = (m.strings || []).slice(0, 6).map((s) => String(s).slice(0, 70));
  if (strs.length) summary.strings = strs;
  const ltypes = (m.latentTypes || []).slice(0, 5);
  if (ltypes.length) summary.latent_types = ltypes;
  const dtrigs = (m.domTriggers || []).slice(0, 5);
  if (dtrigs.length) summary.dom_triggers = dtrigs;

  const sampleUnits = (m.sampleUnits || []).slice(0, maxSampleUnits).map((su) => ({
    id: mapUid(su.id),
    name: su.name,
    ...(su.signature ? { sig: String(su.signature).slice(0, 60) } : {}),
    ...(Array.isArray(su.strings) && su.strings.length ? { strings: su.strings.slice(0, 2) } : {}),
  }));
  if (sampleUnits.length) summary.sample_units = sampleUnits;

  if (Array.isArray(m.candidateSubgroups) && m.candidateSubgroups.length >= 2) {
    // Use deterministic sg aliases aligned by module & order from `buildUnitAliasTables`.
    const modSgIds = aliasTables?.subgroupIdsByMod?.get(m.id) || null;
    summary.candidate_subgroups = m.candidateSubgroups.slice(0, 6).map((sg, sgOrderIdx) => {
      const mapped = (sg.unit_ids || []).map(mapUid);
      let sgId = modSgIds?.[sgOrderIdx] || null;
      if (!sgId && aliasTables?.subgroupToUnits) {
        const targetIds = (sg.unit_ids || []).filter((u) => !idToAlias || idToAlias.has(u));
        for (const [k, fullList] of aliasTables.subgroupToUnits.entries()) {
          if (k.startsWith(`${m.id}:sg`) && fullList.length === targetIds.length
            && fullList.every((u, idx) => u === targetIds[idx])) {
            sgId = k.slice(m.id.length + 1);
            break;
          }
        }
      }
      return {
        ...(sgId ? { id: sgId } : {}),
        unit_ids: mapped,
        ...(sg.exports?.length ? { exports: sg.exports } : {}),
        ...(sg.endpoints?.length ? { endpoints: sg.endpoints } : {}),
        ...(sg.components?.length ? { components: sg.components } : {}),
        ...(sg.strings?.length ? { strings: sg.strings } : {}),
      };
    });
  }
  return summary;
}

/** Build the [system, user] messages for the Phase-1 Module Architect naming & chunking call. */
export function buildArchitectMessages(modules, {
  filename = 'app.js',
  pageUrl = '',
  domSummary = '',
  bundleStem = '',
  ext = '.js',
  subsystemDir = '',
  siblingBundles = [],
} = {}) {
  const aliasTables = buildUnitAliasTables(modules);
  const summaries = (modules || []).map((m) => summarizeModuleForArchitect(m, aliasTables));

  const headerLines = [
    `Bundle file: ${filename}`,
    ...(subsystemDir ? [`Assigned subsystem root: ${subsystemDir}/... (extension: ${ext})`]
      : bundleStem ? [`Suggested namespace: src/${bundleStem}/... or domain folders under src/... (extension: ${ext})`] : [`Target extension: ${ext}`]),
    ...(siblingBundles.length ? [`Other bundles in this site: ${siblingBundles.slice(0, 8).join(', ')}`] : []),
    ...(pageUrl ? [`Page URL: ${pageUrl}`] : []),
    ...(domSummary ? [`Page DOM outline:\n${String(domSummary).slice(0, 1200)}`] : []),
    '',
    '## Partitioned Modules To Name & Organize',
    summaries.map((s) => JSON.stringify(s)).join('\n'),
    '',
    `Return ONLY JSON: {"rename":{"mod_0":{"path":"src/...","summary":"..."}},"merge":[],"split":[]}. Every surviving "path" MUST be unique and end with "${ext}" (use "merge" instead of duplicate paths).`,
  ];

  return [
    { role: 'system', content: ARCHITECT_SYSTEM_PROMPT },
    { role: 'user', content: headerLines.join('\n') },
  ];
}

/** Find the index of the matching closing delimiter (`}` or `]`) for a JSON container, string-aware. */
function findMatchingClose(src, openIdx, openCh, closeCh) {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Skip whitespace starting at `i`. */
function skipWs(src, i) {
  while (i < src.length && (src[i] === ' ' || src[i] === '\t' || src[i] === '\n' || src[i] === '\r')) i++;
  return i;
}

/** Parse a JSON string token starting at `quoteIdx` (`"`), returning `{ value, nextIdx }` or `null`. */
function scanJsonString(src, quoteIdx) {
  if (src[quoteIdx] !== '"') return null;
  let esc = false;
  for (let i = quoteIdx + 1; i < src.length; i++) {
    const ch = src[i];
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (ch === '"') {
      try {
        return { value: JSON.parse(src.slice(quoteIdx, i + 1)), nextIdx: i + 1 };
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** Locate the start index of a top-level property value (e.g. `"rename": {`, `"merge": [`, `"split": [`). */
function findTopLevelKeyValueStart(src, keyName) {
  let searchFrom = 0;
  while (searchFrom < src.length) {
    const rootStart = src.indexOf('{', searchFrom);
    if (rootStart < 0) return -1;
    let i = rootStart + 1;
    let depth = 1;
    let inStr = false;
    let esc = false;
    while (i < src.length && depth > 0) {
      const ch = src[i];
      if (inStr) {
        if (esc) { esc = false; i++; continue; }
        if (ch === '\\') { esc = true; i++; continue; }
        if (ch === '"') inStr = false;
        i++;
        continue;
      }
      if (ch === '"') {
        if (depth === 1) {
          const str = scanJsonString(src, i);
          if (!str) return -1;
          const afterKey = skipWs(src, str.nextIdx);
          if (src[afterKey] === ':') {
            const valStart = skipWs(src, afterKey + 1);
            if (str.value === keyName) return valStart;
            i = valStart;
            continue;
          }
          i = str.nextIdx;
          continue;
        }
        inStr = true;
        i++;
        continue;
      }
      if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') depth--;
      i++;
    }
    if (depth === 0) {
      searchFrom = i;
      continue;
    }
    return -1;
  }
  return -1;
}

/**
 * Structurally salvage completed `rename`, `merge`, and `split` entries (or Stage-A `subsystems`
 * entries) when a large Architect JSON response truncates at `max_tokens` (accepting arbitrary key
 * order inside objects).
 */
export function salvageTruncatedArchitectJson(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;

  // Stage-A Subsystem Grouping salvage: `{"subsystems":{"sub_0":{"dir":"src/...","summary":"..."},...}}`
  if (!raw.includes('"rename"') && raw.includes('"subsystems"')) {
    const subsystems = {};
    const subStart = findTopLevelKeyValueStart(raw, 'subsystems');
    if (subStart >= 0 && raw[subStart] === '{') {
      let i = subStart + 1;
      while (i < raw.length) {
        i = skipWs(raw, i);
        if (i >= raw.length || raw[i] === '}') break;
        if (raw[i] === ',') { i++; continue; }
        if (raw[i] !== '"') break;
        const keyTok = scanJsonString(raw, i);
        if (!keyTok) break;
        let j = skipWs(raw, keyTok.nextIdx);
        if (raw[j] !== ':') break;
        j = skipWs(raw, j + 1);
        if (raw[j] !== '{') break;
        const closeObj = findMatchingClose(raw, j, '{', '}');
        if (closeObj < 0) break;
        try {
          const obj = JSON.parse(raw.slice(j, closeObj + 1));
          if (obj && typeof obj === 'object' && typeof obj.dir === 'string' && obj.dir.trim()) {
            const entry = { dir: obj.dir.trim() };
            if (typeof obj.summary === 'string' && obj.summary.trim()) entry.summary = obj.summary.trim();
            subsystems[keyTok.value] = entry;
          }
        } catch { /* skip malformed entry */ }
        i = closeObj + 1;
      }
    }
    return Object.keys(subsystems).length ? { subsystems } : null;
  }

  if (!raw.includes('"rename"')) return null;

  const rename = {};
  const renameStart = findTopLevelKeyValueStart(raw, 'rename');
  if (renameStart >= 0 && raw[renameStart] === '{') {
    let i = renameStart + 1;
    while (i < raw.length) {
      i = skipWs(raw, i);
      if (i >= raw.length || raw[i] === '}') break;
      if (raw[i] === ',') { i++; continue; }
      if (raw[i] !== '"') break;
      const keyTok = scanJsonString(raw, i);
      if (!keyTok) break;
      let j = skipWs(raw, keyTok.nextIdx);
      if (raw[j] !== ':') break;
      j = skipWs(raw, j + 1);
      if (raw[j] !== '{') break;
      const closeObj = findMatchingClose(raw, j, '{', '}');
      if (closeObj < 0) break;
      try {
        const obj = JSON.parse(raw.slice(j, closeObj + 1));
        if (obj && typeof obj === 'object' && typeof obj.path === 'string' && obj.path.trim()) {
          const entry = { path: obj.path.trim() };
          if (typeof obj.summary === 'string' && obj.summary.trim()) entry.summary = obj.summary.trim();
          rename[keyTok.value] = entry;
        }
      } catch { /* skip malformed entry */ }
      i = closeObj + 1;
    }
  }

  const merge = [];
  const mergeStart = findTopLevelKeyValueStart(raw, 'merge');
  if (mergeStart >= 0 && raw[mergeStart] === '[') {
    let i = mergeStart + 1;
    while (i < raw.length) {
      i = skipWs(raw, i);
      if (i >= raw.length || raw[i] === ']') break;
      if (raw[i] === ',') { i++; continue; }
      if (raw[i] !== '[') break;
      const closeArr = findMatchingClose(raw, i, '[', ']');
      if (closeArr < 0) break;
      try {
        const pair = JSON.parse(raw.slice(i, closeArr + 1));
        if (Array.isArray(pair) && pair.length === 2
            && typeof pair[0] === 'string' && typeof pair[1] === 'string'
            && pair[0] && pair[1] && pair[0] !== pair[1]) {
          merge.push([pair[0], pair[1]]);
        }
      } catch { /* skip malformed pair */ }
      i = closeArr + 1;
    }
  }

  const split = [];
  const splitStart = findTopLevelKeyValueStart(raw, 'split');
  if (splitStart >= 0 && raw[splitStart] === '[') {
    let i = splitStart + 1;
    while (i < raw.length) {
      i = skipWs(raw, i);
      if (i >= raw.length || raw[i] === ']') break;
      if (raw[i] === ',') { i++; continue; }
      if (raw[i] !== '{') break;
      const closeObj = findMatchingClose(raw, i, '{', '}');
      if (closeObj < 0) break;
      try {
        const sp = JSON.parse(raw.slice(i, closeObj + 1));
        if (sp && typeof sp === 'object' && typeof sp.mod_id === 'string' && sp.mod_id
            && Array.isArray(sp.groups) && sp.groups.length >= 2) {
          split.push(sp);
        }
      } catch { /* skip malformed split */ }
      i = closeObj + 1;
    }
  }

  if (!Object.keys(rename).length && !split.length) return null;
  return { rename, merge, split };
}

/** Parse Architect JSON (strict first, then structural truncation salvage), reporting whether salvage was used. */
export function parseArchitectJson(text) {
  const raw = String(text || '').trim();
  if (!raw) return { plan: null, salvaged: false };
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw;
  try {
    const parsed = JSON.parse(candidate);
    return { plan: parsed, salvaged: false };
  } catch {}
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1));
      return { plan: parsed, salvaged: false };
    } catch {}
  }
  const salvaged = salvageTruncatedArchitectJson(candidate);
  return { plan: salvaged, salvaged: Boolean(salvaged) };
}

function parseJsonLoose(text) {
  return parseArchitectJson(text).plan;
}

/** Fraction of non-library input modules addressed by `plan` (via `rename`, `merge`, or `split`). */
export function architectPlanCoverage(modules, plan) {
  const nonLib = (Array.isArray(modules) ? modules : []).filter((m) => m && !m.library);
  if (!nonLib.length) return { covered: 0, total: 0, coverage: 1.0, missing: [] };
  if (!plan || typeof plan !== 'object') return { covered: 0, total: nonLib.length, coverage: 0.0, missing: nonLib.map((m) => m.id) };
  const addressed = new Set();
  if (plan.rename && typeof plan.rename === 'object') {
    for (const [mid, info] of Object.entries(plan.rename)) {
      if (info && typeof info === 'object' && typeof info.path === 'string' && info.path.trim()) addressed.add(mid);
    }
  }
  for (const pair of (Array.isArray(plan.merge) ? plan.merge : [])) {
    if (Array.isArray(pair) && pair.length === 2 && pair[0] !== pair[1]) addressed.add(pair[1]);
  }
  for (const sp of (Array.isArray(plan.split) ? plan.split : [])) {
    if (sp && typeof sp === 'object' && typeof sp.mod_id === 'string' && Array.isArray(sp.groups) && sp.groups.length >= 1) {
      addressed.add(sp.mod_id);
    }
  }
  const missing = nonLib.filter((m) => !addressed.has(m.id)).map((m) => m.id);
  const covered = nonLib.length - missing.length;
  return { covered, total: nonLib.length, coverage: covered / nonLib.length, missing };
}

/**
 * Re-index modules sequentially to `mod_0..mod_{N-1}` and remap/deduplicate `callsModules` and
 * `calledByModules` using each module's pre-reindex `id` and `_originIds` (from merges/splits)
 * so neighbor context never points to stale IDs.
 */
export function reindexAndRemapModuleGraph(modules, { ext = null, usedPaths = null } = {}) {
  const list = Array.isArray(modules) ? modules : [];
  const oldToNew = new Map(); // oldId -> Set<newId>
  const addOrigin = (oid, nid) => {
    if (!oid) return;
    let s = oldToNew.get(oid);
    if (!s) { s = new Set(); oldToNew.set(oid, s); }
    s.add(nid);
  };
  const nextIds = list.map((_, idx) => `mod_${idx}`);
  for (let idx = 0; idx < list.length; idx++) {
    const m = list[idx];
    const nid = nextIds[idx];
    addOrigin(m.id, nid);
    if (Array.isArray(m._originIds)) {
      for (const oid of m._originIds) addOrigin(oid, nid);
    } else if (m._originIds instanceof Set) {
      for (const oid of m._originIds) addOrigin(oid, nid);
    }
  }
  const remapEdges = (edges, selfId) => {
    if (!Array.isArray(edges) || !edges.length) return [];
    const weights = new Map();
    for (const e of edges) {
      const rawId = typeof e === 'string' ? e : e?.id;
      const w = typeof e === 'object' && e !== null && Number.isFinite(Number(e.weight)) ? Number(e.weight) : 1;
      const mapped = oldToNew.get(rawId);
      if (!mapped) continue;
      for (const nid of mapped) {
        if (nid === selfId) continue;
        weights.set(nid, (weights.get(nid) || 0) + w);
      }
    }
    return [...weights.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([id, weight]) => ({ id, weight }));
  };
  return list.map((m, idx) => {
    const nid = nextIds[idx];
    const { _originIds, ...rest } = m;
    const remappedCalls = Array.isArray(m.callsModules) ? remapEdges(m.callsModules, nid) : m.callsModules;
    const remappedCalledBy = Array.isArray(m.calledByModules) ? remapEdges(m.calledByModules, nid) : m.calledByModules;
    const out = {
      ...rest,
      id: nid,
      ...(Array.isArray(remappedCalls) ? { callsModules: remappedCalls, outDegree: remappedCalls.length } : {}),
      ...(Array.isArray(remappedCalledBy) ? { calledByModules: remappedCalledBy, inDegree: remappedCalledBy.length } : {}),
    };
    if (ext && usedPaths) {
      out.path = m.library
        ? (usedPaths.has(m.path) ? sanitizeModulePath(m.path, { ext, usedPaths }) : (usedPaths.add(m.path), m.path))
        : sanitizeModulePath(m.path, { ext, fallbackName: `module-${idx}`, usedPaths });
    }
    return out;
  });
}

async function callArchitectClient(client, messages, { maxTokens = 2048, schema = ARCHITECT_RESPONSE_SCHEMA, temperature = 0.0 } = {}) {
  if (!client) return '';
  try {
    // Primary path: real SourceMedic `ModelClient` (`OpenAICompatibleClient`, `PiClient`, etc.)
    if (typeof client.sampleJson === 'function') {
      const samples = await client.sampleJson({
        messages,
        jsonSchema: schema,
        temperature,
        maxTokens,
        numSamples: 1,
      });
      const first = Array.isArray(samples) ? samples[0] : samples;
      if (first && typeof first === 'object') {
        const parsed = first.parsed && typeof first.parsed === 'object' && Object.keys(first.parsed).length
          ? first.parsed
          : (first.manifest && typeof first.manifest === 'object' && Object.keys(first.manifest).length ? first.manifest : null);
        if (parsed) return JSON.stringify(parsed);
        if (typeof first.raw === 'string' && first.raw.trim()) return first.raw;
        if (typeof first.raw_text === 'string' && first.raw_text.trim()) return first.raw_text;
      }
      return '';
    }
    if (typeof client.sampleManifest === 'function') {
      const samples = await client.sampleManifest({
        messages,
        jsonSchema: schema,
        temperature,
        maxTokens,
        numSamples: 1,
      });
      const first = Array.isArray(samples) ? samples[0] : samples;
      if (first && typeof first === 'object') {
        if (first.manifest && typeof first.manifest === 'object' && Object.keys(first.manifest).length) {
          return JSON.stringify(first.manifest);
        }
        if (typeof first.raw === 'string' && first.raw.trim()) return first.raw;
      }
      return '';
    }
    if (typeof client.generate === 'function') {
      const resp = await client.generate(messages, {
        maxTokens,
        max_tokens: maxTokens,
        temperature,
        jsonSchema: schema,
        responseFormat: { type: 'json_object' },
      });
      return typeof resp === 'string' ? resp : String(resp?.text ?? resp?.content ?? resp?.choices?.[0]?.message?.content ?? '');
    }
    if (typeof client.complete === 'function') {
      const resp = await client.complete(messages, { maxTokens, temperature });
      return typeof resp === 'string' ? resp : String(resp?.text ?? resp?.content ?? '');
    }
    if (typeof client.chat === 'function') {
      const resp = await client.chat(messages, { maxTokens, temperature });
      return typeof resp === 'string' ? resp : String(resp?.text ?? resp?.content ?? '');
    }
  } catch {}
  return '';
}

export function applyArchitectPlan(list, plan, { ext = '.js', bundleStem = '', usedPaths = new Set() } = {}) {
  const { aliasToId, subgroupToUnits } = buildUnitAliasTables(list);
  const byId = new Map(list.map((m) => [m.id, {
    ...m,
    unitIds: [...(m.unitIds || [])],
    _originIds: [...new Set([m.id, ...(Array.isArray(m._originIds) ? m._originIds : [])])],
    ...(Array.isArray(m.slots) ? { slots: [...m.slots] } : {}),
  }]));
  const pickDisambiguator = (mod) => (
    (Array.isArray(mod?.exports) && mod.exports.find((e) => typeof e === 'string' && e.length >= 3 && e !== 'default'))
    || (Array.isArray(mod?.domTriggers) && mod.domTriggers[0])
    || ''
  );

  // Determine which modules will be renamed, dropped via merge, or replaced via valid >=2-group split
  // so we can pre-seed `usedPaths` with all surviving untouched module paths (preventing collisions
  // when a split child or rename proposes a path already owned by an untouched module).
  // Normalize any degenerate 1-group split entries into effective renames so production
  // callers preserve the model's semantic path & summary instead of dropping them on the floor.
  const effectiveRename = { ...(plan.rename || {}) };
  for (const sp of (Array.isArray(plan.split) ? plan.split : [])) {
    if (sp && typeof sp === 'object' && typeof sp.mod_id === 'string' && Array.isArray(sp.groups) && sp.groups.length === 1) {
      const grp = sp.groups[0];
      const existing = effectiveRename[sp.mod_id];
      const hasExistingPath = Boolean(existing && typeof existing === 'object' && typeof existing.path === 'string' && existing.path.trim());
      if (grp && typeof grp.path === 'string' && grp.path.trim() && !hasExistingPath) {
        effectiveRename[sp.mod_id] = {
          path: grp.path,
          ...(typeof grp.summary === 'string' && grp.summary.trim() ? { summary: grp.summary } : {}),
        };
      }
    }
  }
  const renamedIds = new Set(Object.keys(effectiveRename));
  const droppedIds = new Set();
  {
    const simRedirect = new Map();
    const simResolve = (id) => {
      let cur = id;
      const seen = new Set();
      while (simRedirect.has(cur) && !seen.has(cur)) {
        seen.add(cur);
        cur = simRedirect.get(cur);
      }
      return cur;
    };
    for (const pair of (Array.isArray(plan.merge) ? plan.merge : [])) {
      if (!Array.isArray(pair) || pair.length !== 2) continue;
      const kId = simResolve(pair[0]);
      const dId = simResolve(pair[1]);
      const km = byId.get(kId);
      const dm = byId.get(dId);
      if (!km || !dm || km === dm || km.library || dm.library) continue;
      droppedIds.add(dId);
      simRedirect.set(dId, kId);
    }
  }
  const validSplitIds = new Set(
    (Array.isArray(plan.split) ? plan.split : [])
      .filter((sp) => sp && typeof sp === 'object' && Array.isArray(sp.groups) && sp.groups.length >= 2)
      .map((sp) => sp.mod_id),
  );
  // Pre-seed `usedPaths` with all surviving untouched/library module paths.
  for (const mod of byId.values()) {
    if (mod.library || (!renamedIds.has(mod.id) && !droppedIds.has(mod.id) && !validSplitIds.has(mod.id))) {
      if (mod.path) usedPaths.add(sanitizeModulePath(mod.path, { ext }));
    }
  }
  // Collect explicit target paths of valid split groups so duplicate-rename disambiguation never
  // steals a split child's explicitly requested path.
  const splitTargetPaths = new Set();
  for (const sp of (Array.isArray(plan.split) ? plan.split : [])) {
    if (!sp || typeof sp !== 'object' || !Array.isArray(sp.groups) || sp.groups.length < 2) continue;
    for (const grp of sp.groups) {
      if (grp && typeof grp.path === 'string' && grp.path.trim()) {
        splitTargetPaths.add(sanitizeModulePath(grp.path, { ext, bundleStem, usedPaths: null }));
      }
    }
  }
  // Two-pass rename path assignment:
  //   Pass 1: non-colliding surviving renames claim their exact requested path immediately (and
  //           dropped-merge / valid-split sources assign without burning `usedPaths`).
  //   Pass 2: only colliding duplicate renames are disambiguated, avoiding both `usedPaths` AND
  //           explicit split target paths so disambiguation never steals an unrelated module's path.
  const collidingRenames = [];
  for (const [mid, info] of Object.entries(effectiveRename)) {
    const mod = byId.get(mid);
    if (!mod || mod.library || !info || typeof info !== 'object') continue;
    if (typeof info.summary === 'string' && info.summary.trim()) {
      mod.summary = info.summary.trim().slice(0, 200);
    }
    if (typeof info.path === 'string' && info.path.trim()) {
      const basePath = sanitizeModulePath(info.path, {
        ext,
        bundleStem,
        fallbackName: mid,
        usedPaths: null,
      });
      if (validSplitIds.has(mid) || droppedIds.has(mid)) {
        mod.path = basePath;
      } else if (!usedPaths.has(basePath)) {
        mod.path = basePath;
        usedPaths.add(basePath);
      } else {
        collidingRenames.push([mid, mod, info]);
      }
    }
  }
  for (const [mid, mod, info] of collidingRenames) {
    const guardUsed = new Set([...usedPaths, ...splitTargetPaths]);
    mod.path = sanitizeModulePath(info.path, {
      ext,
      bundleStem,
      fallbackName: mid,
      usedPaths: guardUsed,
      disambiguator: pickDisambiguator(mod),
    });
    usedPaths.add(mod.path);
  }
  const redirect = new Map();
  const resolveId = (id) => {
    let cur = id;
    const seen = new Set();
    while (redirect.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = redirect.get(cur);
    }
    return cur;
  };
  for (const pair of (Array.isArray(plan.merge) ? plan.merge : [])) {
    if (!Array.isArray(pair) || pair.length !== 2) continue;
    const keepId = resolveId(pair[0]);
    const dropId = resolveId(pair[1]);
    const keep = byId.get(keepId);
    const drop = byId.get(dropId);
    if (!keep || !drop || keep === drop || keep.library || drop.library) continue;
    for (const uid of drop.unitIds) {
      if (!keep.unitIds.includes(uid)) keep.unitIds.push(uid);
    }
    if (Array.isArray(keep.slots) || Array.isArray(drop.slots)) {
      const seenSlot = new Set((keep.slots || []).map((s) => s?.unitId).filter(Boolean));
      keep.slots = [...(keep.slots || [])];
      for (const sl of (drop.slots || [])) {
        if (!sl?.unitId || !seenSlot.has(sl.unitId)) {
          if (sl?.unitId) seenSlot.add(sl.unitId);
          keep.slots.push(sl);
        }
      }
    }
    keep.unitCount = keep.unitIds.length;
    keep.charCount = (Number(keep.charCount) || 0) + (Number(drop.charCount) || 0);
    keep.exports = [...new Set([...(keep.exports || []), ...(drop.exports || [])])].sort();
    keep.strings = [...new Set([...(keep.strings || []), ...(drop.strings || [])])].slice(0, 10);
    keep.latentTypes = [...new Set([...(keep.latentTypes || []), ...(drop.latentTypes || [])])];
    keep.domTriggers = [...new Set([...(keep.domTriggers || []), ...(drop.domTriggers || [])])].slice(0, 6);
    keep._originIds = [...new Set([...(keep._originIds || [keep.id]), ...(drop._originIds || [drop.id])])];
    if (Array.isArray(keep.callsModules) || Array.isArray(drop.callsModules)) {
      keep.callsModules = [...(keep.callsModules || []), ...(drop.callsModules || [])];
    }
    if (Array.isArray(keep.calledByModules) || Array.isArray(drop.calledByModules)) {
      keep.calledByModules = [...(keep.calledByModules || []), ...(drop.calledByModules || [])];
    }
    if (Array.isArray(keep.sampleUnits) || Array.isArray(drop.sampleUnits)) {
      keep.sampleUnits = [...(keep.sampleUnits || []), ...(drop.sampleUnits || [])].slice(0, 36);
    }
    keep._planMutated = true;
    redirect.set(dropId, keepId);
    byId.delete(dropId);
  }
  for (const sp of (Array.isArray(plan.split) ? plan.split : [])) {
    if (!sp || typeof sp !== 'object' || !Array.isArray(sp.groups) || sp.groups.length < 2) continue;
    const orig = byId.get(resolveId(sp.mod_id));
    if (!orig || orig.library) continue;
    const origSet = new Set(orig.unitIds);
    const assigned = new Set();
    const materialized = [];
    for (let gIdx = 0; gIdx < sp.groups.length; gIdx++) {
      const grp = sp.groups[gIdx];
      const expanded = [];
      for (const sgId of (Array.isArray(grp?.subgroup_ids) ? grp.subgroup_ids : [])) {
        const sgUnits = subgroupToUnits.get(`${orig.id}:${sgId}`) || subgroupToUnits.get(sgId) || [];
        expanded.push(...sgUnits);
      }
      for (const rawUid of (Array.isArray(grp?.unit_ids) ? grp.unit_ids : [])) {
        expanded.push(aliasToId.get(rawUid) || rawUid);
      }
      const uids = [];
      for (const u of expanded) {
        if (origSet.has(u) && !assigned.has(u)) {
          assigned.add(u);
          uids.push(u);
        }
      }
      if (!uids.length) continue;
      materialized.push({ gIdx, grp, uids });
    }
    if (materialized.length >= 2) {
      const origChars = Number(orig.charCount) || 0;
      const origUnitLen = Math.max(1, (orig.unitIds || []).length);
      // Two-pass path assignment across split children so colliding children never steal a sibling's explicit path.
      const basePaths = materialized.map(({ gIdx, grp }) => sanitizeModulePath(grp?.path, {
        ext,
        bundleStem,
        fallbackName: `${orig.id}_${gIdx}`,
        usedPaths: null,
      }));
      const chosenPaths = new Array(materialized.length).fill(null);
      const collidingIdx = [];
      for (let i = 0; i < materialized.length; i++) {
        if (!usedPaths.has(basePaths[i])) {
          chosenPaths[i] = basePaths[i];
          usedPaths.add(basePaths[i]);
        } else {
          collidingIdx.push(i);
        }
      }
      for (const i of collidingIdx) {
        const { gIdx, grp } = materialized[i];
        chosenPaths[i] = sanitizeModulePath(grp?.path, {
          ext,
          bundleStem,
          fallbackName: `${orig.id}_${gIdx}`,
          usedPaths,
          disambiguator: pickDisambiguator(orig),
        });
      }
      const newMods = materialized.map(({ gIdx, grp, uids }, i) => {
        const uidSet = new Set(uids);
        const grpSlots = Array.isArray(orig.slots) ? orig.slots.filter((s) => uidSet.has(s?.unitId)) : undefined;
        const grpSampleUnits = Array.isArray(orig.sampleUnits) ? orig.sampleUnits.filter((s) => uidSet.has(s?.id)) : undefined;
        return {
          ...orig,
          id: `${orig.id}_s${gIdx}`,
          path: chosenPaths[i],
          summary: typeof grp?.summary === 'string' && grp.summary.trim() ? grp.summary.trim().slice(0, 200) : orig.summary,
          unitIds: uids,
          unitCount: uids.length,
          charCount: Math.round(origChars * (uids.length / origUnitLen)),
          _originIds: [...(orig._originIds || [orig.id])],
          ...(grpSlots !== undefined ? { slots: grpSlots } : {}),
          ...(grpSampleUnits !== undefined ? { sampleUnits: grpSampleUnits } : {}),
          _planMutated: true,
        };
      });
      const leftovers = orig.unitIds.filter((u) => !assigned.has(u));
      if (leftovers.length) {
        const lastMod = newMods[newMods.length - 1];
        const leftSet = new Set(leftovers);
        lastMod.unitIds.push(...leftovers);
        lastMod.unitCount = lastMod.unitIds.length;
        lastMod.charCount = Math.round(origChars * (lastMod.unitIds.length / origUnitLen));
        if (Array.isArray(orig.slots)) {
          lastMod.slots = [...(lastMod.slots || []), ...orig.slots.filter((s) => leftSet.has(s?.unitId))];
        }
      }
      byId.delete(orig.id);
      for (const nm of newMods) byId.set(nm.id, nm);
    } else if (materialized.length === 1) {
      // Remaining 1-group split (e.g. second group had only invalid/empty unit_ids): demote cleanly
      // to a rename on `orig` without burning any phantom split path in `usedPaths`.
      const onlyGrp = materialized[0].grp;
      const targetPath = (onlyGrp && typeof onlyGrp.path === 'string' && onlyGrp.path.trim())
        ? onlyGrp.path
        : orig.path;
      if (onlyGrp && typeof onlyGrp.summary === 'string' && onlyGrp.summary.trim()) {
        orig.summary = onlyGrp.summary.trim().slice(0, 200);
      }
      if (targetPath) {
        orig.path = sanitizeModulePath(targetPath, {
          ext,
          bundleStem,
          fallbackName: orig.id,
          usedPaths,
          disambiguator: pickDisambiguator(orig),
        });
      }
    } else if (orig.path) {
      // Split did not materialize into any non-empty group, so `orig` survives: ensure its
      // path is registered/deduplicated in `usedPaths`.
      orig.path = sanitizeModulePath(orig.path, {
        ext,
        bundleStem,
        fallbackName: orig.id,
        usedPaths,
        disambiguator: pickDisambiguator(orig),
      });
    }
  }
  return [...byId.values()].filter((m) => m.unitIds.length > 0);
}

/** Rebuild a skeleton module's `code`, `lineCount`, `charCount`, and `unitCount` from per-unit snippets. */
export function rebuildSkeletonModule(mod, { filename = 'app.js', unitSnippets = null } = {}) {
  const clean = { ...mod };
  delete clean._planMutated;
  delete clean._carriedForward;
  if (!unitSnippets || typeof unitSnippets !== 'object') return clean;
  const parts = [];
  const nextSlots = [];
  const slotByUid = new Map((Array.isArray(clean.slots) ? clean.slots : []).map((s) => [s.unitId, s]));
  for (const uid of (clean.unitIds || [])) {
    const snippet = unitSnippets[uid];
    if (typeof snippet === 'string' && snippet.trim()) {
      parts.push(snippet);
      const sl = slotByUid.get(uid);
      if (sl) nextSlots.push(sl);
    }
  }
  if (!parts.length) return clean;
  const header = `// [sourcemedic: skeleton — semantic naming in progress for ${filename}]\n`
    + (clean.summary ? `// ${clean.summary}\n` : '') + '\n';
  const code = `${header}${parts.join('\n\n')}\n`;
  return {
    ...clean,
    unitCount: (clean.unitIds || []).length,
    slots: nextSlots.length ? nextSlots : (clean.slots || []),
    code,
    lineCount: code.split('\n').length,
    charCount: code.length,
  };
}

/**
 * Validate a parsed Architect plan against the input modules and target extension, returning exact
 * violation strings (`groups.length < 2`, unknown `mod_id`/`unit_id`/`subgroup_id`, wrong extension,
 * self-merge, traversal, empty split group, or duplicate target paths).
 */
export function validateArchitectPlan(modules, plan, { ext = '.js' } = {}) {
  const violations = [];
  if (!plan || typeof plan !== 'object') return ['plan is not a JSON object'];
  const list = Array.isArray(modules) ? modules : [];
  const targetExt = /^\.(?:m?js|cjs|jsx|ts|tsx)$/i.test(String(ext || '')) ? String(ext).toLowerCase() : '.js';
  const validModIds = new Set(list.map((m) => m.id));
  const { aliasToId, subgroupToUnits } = buildUnitAliasTables(list);
  const allFullUnitIds = new Set(list.flatMap((m) => m.unitIds || []));
  const modUnitSets = new Map(list.map((m) => [m.id, new Set(m.unitIds || [])]));

  if (!plan.rename || typeof plan.rename !== 'object' || Array.isArray(plan.rename)) {
    violations.push('plan.rename must be an object');
  }
  if (plan.merge !== undefined && !Array.isArray(plan.merge)) {
    violations.push('plan.merge must be an array');
  }
  if (plan.split !== undefined && !Array.isArray(plan.split)) {
    violations.push('plan.split must be an array');
  }

  const droppedByMerge = new Set();
  if (Array.isArray(plan.merge)) {
    for (const pair of plan.merge) {
      if (!Array.isArray(pair) || pair.length !== 2) {
        violations.push('merge entry must be a 2-element [keepModId, dropModId] array');
        continue;
      }
      if (!validModIds.has(pair[0])) violations.push(`merge references unknown mod_id "${pair[0]}"`);
      if (!validModIds.has(pair[1])) violations.push(`merge references unknown mod_id "${pair[1]}"`);
      if (pair[0] === pair[1]) violations.push(`merge contains self-merge ["${pair[0]}", "${pair[1]}"]`);
      else droppedByMerge.add(pair[1]);
    }
  }

  const splitModIds = new Set();
  if (Array.isArray(plan.split)) {
    for (const sp of plan.split) {
      if (sp && typeof sp === 'object' && typeof sp.mod_id === 'string' && Array.isArray(sp.groups) && sp.groups.length >= 2) {
        splitModIds.add(sp.mod_id);
      }
    }
  }

  const seenPaths = new Map(); // normalized path -> owner label
  const checkUniquePath = (rawP, owner) => {
    const norm = sanitizeModulePath(rawP, { ext: targetExt });
    const prev = seenPaths.get(norm);
    if (prev && prev !== owner) {
      violations.push(`duplicate target path "${norm}" used by both ${prev} and ${owner}`);
    } else if (!prev) {
      seenPaths.set(norm, owner);
    }
  };

  if (plan.rename && typeof plan.rename === 'object' && !Array.isArray(plan.rename)) {
    for (const [mid, info] of Object.entries(plan.rename)) {
      if (!validModIds.has(mid)) {
        violations.push(`rename references unknown mod_id "${mid}"`);
        continue;
      }
      if (!info || typeof info !== 'object' || typeof info.path !== 'string' || !info.path.trim()) {
        violations.push(`rename["${mid}"] must have a non-empty string path`);
        continue;
      }
      const p = info.path.trim();
      if (p.includes('..')) {
        violations.push(`rename["${mid}"].path "${p}" contains forbidden path traversal ".."`);
      }
      if (!p.toLowerCase().endsWith(targetExt)) {
        violations.push(`rename["${mid}"].path "${p}" does not end with "${targetExt}"`);
      }
      if (!droppedByMerge.has(mid) && !splitModIds.has(mid)) {
        checkUniquePath(p, `rename["${mid}"]`);
      }
    }
  }

  if (Array.isArray(plan.split)) {
    for (const sp of plan.split) {
      if (!sp || typeof sp !== 'object') {
        violations.push('split entry must be an object');
        continue;
      }
      const modId = sp.mod_id;
      const modKnown = typeof modId === 'string' && validModIds.has(modId);
      if (!modKnown) violations.push(`split references unknown mod_id "${modId}"`);
      if (!Array.isArray(sp.groups) || sp.groups.length < 2) {
        const cnt = Array.isArray(sp.groups) ? sp.groups.length : 0;
        violations.push(`split for "${modId}" has ${cnt} group(s) (must have >= 2 distinct groups; use "rename" instead of a 1-group split)`);
      }
      const modUids = modKnown ? modUnitSets.get(modId) : null;
      const groups = Array.isArray(sp.groups) ? sp.groups : [];
      for (let gIdx = 0; gIdx < groups.length; gIdx++) {
        const grp = groups[gIdx];
        const hasUids = Array.isArray(grp?.unit_ids) && grp.unit_ids.length > 0;
        const hasSgs = Array.isArray(grp?.subgroup_ids) && grp.subgroup_ids.length > 0;
        if (!grp || typeof grp !== 'object' || typeof grp.path !== 'string' || !grp.path.trim()) {
          violations.push(`split["${modId}"] group ${gIdx} must have a non-empty string path`);
        } else {
          const gp = grp.path.trim();
          if (gp.includes('..')) {
            violations.push(`split["${modId}"] group path "${gp}" contains forbidden path traversal ".."`);
          }
          if (!gp.toLowerCase().endsWith(targetExt)) {
            violations.push(`split["${modId}"] group path "${gp}" does not end with "${targetExt}"`);
          }
          if (groups.length >= 2 || seenPaths.get(sanitizeModulePath(gp, { ext: targetExt })) !== `rename["${modId}"]`) {
            checkUniquePath(gp, `split["${modId}"].groups[${gIdx}]`);
          }
        }
        if (!hasUids && !hasSgs) {
          violations.push(`split["${modId}"] group ${gIdx} must specify non-empty unit_ids or subgroup_ids`);
        }
        for (const rawUid of (Array.isArray(grp?.unit_ids) ? grp.unit_ids : [])) {
          const fullUid = aliasToId.get(rawUid) || rawUid;
          if (!allFullUnitIds.has(fullUid) || (modUids && !modUids.has(fullUid))) {
            violations.push(`split["${modId}"] references unknown unit_id "${rawUid}"`);
          }
        }
        for (const sgId of (Array.isArray(grp?.subgroup_ids) ? grp.subgroup_ids : [])) {
          if (!subgroupToUnits.has(`${modId}:${sgId}`) && !subgroupToUnits.has(sgId)) {
            violations.push(`split["${modId}"] references unknown subgroup_id "${sgId}"`);
          }
        }
      }
    }
  }
  return violations;
}

/**
 * Deterministically normalize a parsed Architect plan after corrective retry so live runtime never
 * drops a plan over recoverable `split_too_few_groups` (1-group split), wrong extension, or
 * `duplicate_path` collisions across surviving `rename` and `split.groups` entries.
 */
export function normalizeArchitectPlan(modules, plan, { ext = '.js', bundleStem = '' } = {}) {
  if (!plan || typeof plan !== 'object') return plan;
  const list = Array.isArray(modules) ? modules : [];
  const byId = new Map(list.map((m) => [m.id, m]));
  const targetExt = /^\.(?:m?js|cjs|jsx|ts|tsx)$/i.test(String(ext || '')) ? String(ext).toLowerCase() : '.js';
  const fixExt = (rawP) => {
    const s = String(rawP || '').trim();
    if (!s || s.includes('..')) return s;
    if (/\.(?:m?js|cjs|jsx|ts|tsx)$/i.test(s)) return s.replace(/\.(?:m?js|cjs|jsx|ts|tsx)$/i, targetExt);
    return `${s}${targetExt}`;
  };

  const outRename = {};
  if (plan.rename && typeof plan.rename === 'object' && !Array.isArray(plan.rename)) {
    for (const [mid, info] of Object.entries(plan.rename)) {
      if (info && typeof info === 'object') {
        const copy = { ...info };
        if (typeof copy.path === 'string' && copy.path.trim()) copy.path = fixExt(copy.path);
        outRename[mid] = copy;
      }
    }
  }

  const outMerge = Array.isArray(plan.merge) ? plan.merge.map((p) => (Array.isArray(p) ? [...p] : p)) : [];
  const droppedByMerge = new Set(outMerge.filter((p) => Array.isArray(p) && p.length === 2).map((p) => p[1]));

  const outSplit = [];
  if (Array.isArray(plan.split)) {
    for (const sp of plan.split) {
      if (!sp || typeof sp !== 'object' || typeof sp.mod_id !== 'string' || !Array.isArray(sp.groups)) continue;
      if (sp.groups.length === 0) continue;
      if (sp.groups.length === 1) {
        const g0 = sp.groups[0];
        if (g0 && typeof g0 === 'object' && typeof g0.path === 'string' && g0.path.trim() && !outRename[sp.mod_id]) {
          outRename[sp.mod_id] = {
            path: fixExt(g0.path),
            ...(typeof g0.summary === 'string' && g0.summary.trim() ? { summary: g0.summary.trim() } : {}),
          };
        }
        continue;
      }
      outSplit.push({
        ...sp,
        groups: sp.groups.map((grp) => (
          grp && typeof grp === 'object' && typeof grp.path === 'string' && grp.path.trim()
            ? { ...grp, path: fixExt(grp.path) }
            : grp
        )),
      });
    }
  }

  const validSplitIds = new Set(outSplit.filter((sp) => sp.groups.length >= 2).map((sp) => sp.mod_id));
  const pickNormDisambiguator = (mod) => (
    (Array.isArray(mod?.exports) && mod.exports.find((e) => typeof e === 'string' && e.length >= 3 && e !== 'default'))
    || (Array.isArray(mod?.domTriggers) && mod.domTriggers[0])
    || ''
  );
  const usedPaths = new Set();
  for (const [mid, info] of Object.entries(outRename)) {
    if (droppedByMerge.has(mid) || validSplitIds.has(mid)) continue;
    if (info && typeof info.path === 'string' && info.path.trim() && !info.path.includes('..')) {
      const mod = byId.get(mid);
      const disamb = mod ? pickNormDisambiguator(mod) : mid;
      info.path = sanitizeModulePath(info.path, {
        ext: targetExt,
        bundleStem,
        fallbackName: mid,
        usedPaths,
        disambiguator: disamb || mid,
      });
    }
  }
  for (const sp of outSplit) {
    const mod = byId.get(sp.mod_id);
    const baseDisamb = mod ? pickNormDisambiguator(mod) : sp.mod_id;
    for (let gIdx = 0; gIdx < sp.groups.length; gIdx++) {
      const grp = sp.groups[gIdx];
      if (grp && typeof grp.path === 'string' && grp.path.trim() && !grp.path.includes('..')) {
        grp.path = sanitizeModulePath(grp.path, {
          ext: targetExt,
          bundleStem,
          fallbackName: `${sp.mod_id}_${gIdx}`,
          usedPaths,
          disambiguator: `${baseDisamb || sp.mod_id}-g${gIdx + 1}`,
        });
      }
    }
  }

  return { ...plan, rename: outRename, merge: outMerge, split: outSplit };
}

/**
 * Invoke the Phase-1 Module Architect (1-shot for <= 48 modules; automatic 2-level hierarchical
 * subsystem->file naming for large bundles so 100% of modules get genuine domain paths).
 */
export async function runModuleArchitect(client, modules, {
  filename = 'app.js',
  pageUrl = '',
  domSummary = '',
  bundleStem = '',
  ext = '.js',
  siblingBundles = [],
  usedPaths = null,
  maxTokens = 2400,
} = {}) {
  const list = Array.isArray(modules) ? modules.map((m) => ({ ...m, unitIds: [...(m.unitIds || [])] })) : [];
  if (!list.length) return { applied: false, modules: list, plan: null };
  const nonLib = list.filter((m) => !m.library);
  if (!nonLib.length || !client) return { applied: false, modules: list, plan: null };

  const targetExt = /^\.(?:m?js|cjs|jsx|ts|tsx)$/i.test(String(ext || '')) ? String(ext).toLowerCase() : '.js';
  const schema = buildArchitectResponseSchema(targetExt);
  const sharedUsed = usedPaths || new Set();

  const hasPlanEntries = (p) => Boolean(
    p && typeof p === 'object' && p.rename && typeof p.rename === 'object'
    && (Object.keys(p.rename).length || (Array.isArray(p.split) && p.split.length)),
  );

  // Helper: 1-shot targeted corrective retry when a parsed Architect plan violates schema/reference rules.
  const formatPlanViolation = (v) => {
    const mSplit = /^split for "([^"]+)" has (\d+) group\(s\)/.exec(v);
    if (mSplit) {
      const [, modId] = mSplit;
      return `${v} — remove "${modId}" from "split" (or split it into >= 2 distinct non-empty groups with unique paths) and put its single path in "rename["${modId}"]".`;
    }
    const m = /^duplicate target path "([^"]+)" used by both (rename\["([^"]+)"\]|split\["([^"]+)"\]\.groups\[\d+\]) and (rename\["([^"]+)"\]|split\["([^"]+)"\]\.groups\[\d+\])$/.exec(v);
    if (!m) return v;
    const [, dupPath, ownerA, renA, splitA, ownerB, renB, splitB] = m;
    const modA = renA || splitA;
    const modB = renB || splitB;
    if (modA && modB && modA !== modB) {
      return `${v} — colliding pair (${modA}, ${modB}): if same source file, use "merge": [["${modA}", "${modB}"]] (and omit "${modB}" from "rename"); otherwise give "${modA}" and "${modB}" distinct leaf filenames instead of "${dupPath}".`;
    }
    return `${v} — give ${ownerA} and ${ownerB} distinct leaf filenames instead of "${dupPath}".`;
  };

  const maybeCorrectPlan = async (targetMods, baseMsgs, rawText, plan, effMaxTokens) => {
    const violations = validateArchitectPlan(targetMods, plan, { ext: targetExt });
    if (!violations.length) return plan;
    const origCov = architectPlanCoverage(targetMods, plan).coverage;
    const formattedViolations = violations.slice(0, 6).map(formatPlanViolation);
    const retryMsgs = [
      ...baseMsgs,
      { role: 'assistant', content: (rawText || JSON.stringify(plan)).slice(0, 6000) },
      {
        role: 'user',
        content: `Your previous Architect plan has validation violation(s):\n- ${formattedViolations.join('\n- ')}\n`
          + `Fix these violation(s) and return ONLY valid JSON matching {"rename":{...},"merge":[],"split":[]} `
          + `(every surviving path must be unique and end with "${targetExt}" — use "merge": [[keepModId, dropModId]] if two modules belong to the same source file — `
          + `every split entry must have >= 2 distinct non-empty groups, and every mod_id/unit_id/subgroup_id must exist in the input).`,
      },
    ];
    const retryRaw = await callArchitectClient(client, retryMsgs, { maxTokens: effMaxTokens, schema });
    const retryPlan = parseJsonLoose(retryRaw);
    let chosen = plan;
    if (hasPlanEntries(retryPlan)) {
      const retryViolations = validateArchitectPlan(targetMods, retryPlan, { ext: targetExt });
      const retryCov = architectPlanCoverage(targetMods, retryPlan).coverage;
      if (retryViolations.length < violations.length && retryCov >= Math.min(0.8, origCov)) chosen = retryPlan;
    }
    return normalizeArchitectPlan(targetMods, chosen, { ext: targetExt, bundleStem });
  };

  // Case 1: Standard bundle (<= 48 non-library modules) -> 1 single Architect call (with dynamic token budget & retry)
  if (nonLib.length <= 48) {
    const effMaxTokens = Math.min(6144, Math.max(maxTokens, nonLib.length * 115 + 700));
    const messages = buildArchitectMessages(list, { filename, pageUrl, domSummary, bundleStem, ext: targetExt, siblingBundles });
    let rawText = await callArchitectClient(client, messages, { maxTokens: effMaxTokens, schema });
    let parsed = parseArchitectJson(rawText);
    let plan = parsed.plan;
    const nonJsonOrTruncated = !hasPlanEntries(plan);
    // Only retry when the model returned unparseable/empty/truncated/low-coverage text (not when a mock/legacy server returned valid non-architect JSON)
    let wasValidOtherJson = false;
    if (nonJsonOrTruncated && rawText) {
      try { const o = JSON.parse(rawText.trim()); if (o && typeof o === 'object') wasValidOtherJson = true; } catch {}
    }
    const covInfo0 = hasPlanEntries(plan) ? architectPlanCoverage(list, plan) : { coverage: 0, missing: nonLib.map((m) => m.id) };
    const cov0 = covInfo0.coverage;
    const needsRetry = !wasValidOtherJson && (nonJsonOrTruncated || parsed.salvaged || cov0 < 0.8);
    if (needsRetry) {
      const missingList = (covInfo0.missing || []).slice(0, 16);
      const missingNote = missingList.length ? ` Missing modules: ${missingList.join(', ')}.` : '';
      const reasonHint = parsed.salvaged
        ? `Your previous reply was truncated mid-JSON.${missingNote}`
        : (nonJsonOrTruncated
          ? 'Your previous reply was truncated or invalid JSON.'
          : `Your previous reply only covered ${Math.round(cov0 * 100)}% of non-library modules.${missingNote}`);
      const retryMsgs = [
        ...messages,
        { role: 'assistant', content: (rawText || '{}').slice(0, 400) },
        { role: 'user', content: `${reasonHint} Return ONLY valid compact JSON matching {"rename":{"mod_0":{"path":"src/...","summary":"..."}},"merge":[],"split":[]} covering ALL non-library modules with concise 1-sentence summaries.` },
      ];
      const retryRaw = await callArchitectClient(client, retryMsgs, { maxTokens: effMaxTokens, schema });
      const retryParsed = parseArchitectJson(retryRaw);
      if (hasPlanEntries(retryParsed.plan)) {
        const retryCov = architectPlanCoverage(list, retryParsed.plan).coverage;
        if (nonJsonOrTruncated || (!retryParsed.salvaged && parsed.salvaged) || retryCov > cov0) {
          rawText = retryRaw;
          plan = retryParsed.plan;
        }
      }
    }
    if (!hasPlanEntries(plan)) {
      return { applied: false, modules: list, plan: null };
    }
    plan = await maybeCorrectPlan(list, messages, rawText, plan, effMaxTokens);
    const updated = applyArchitectPlan(list, plan, { ext: targetExt, bundleStem, usedPaths: new Set(sharedUsed) });
    const out = reindexAndRemapModuleGraph(updated, { ext: targetExt, usedPaths: sharedUsed });
    return { applied: true, modules: out, plan };
  }

  // Case 2: Large mega-bundle (> 48 modules) -> 2-level hierarchical Architect (zero 64-module cliff!)
  const subsystems = clusterModulesIntoSubsystems(list, { targetSubsystems: 12, maxPerSubsystem: 22 });
  const stageAMsgs = buildSubsystemArchitectMessages(subsystems, { filename, pageUrl });
  const stageAPlan = parseJsonLoose(await callArchitectClient(client, stageAMsgs, {
    maxTokens: 1600,
    schema: SUBSYSTEM_ARCHITECT_RESPONSE_SCHEMA,
  }));
  const subDirs = stageAPlan?.subsystems && typeof stageAPlan.subsystems === 'object' ? stageAPlan.subsystems : {};

  // Stage B: name modules inside each subsystem concurrently (batches of 4)
  const libMods = list.filter((m) => m.library);
  const resolvedMods = [...libMods];
  let anyApplied = false;
  const CONCURRENCY = 4;
  for (let i = 0; i < subsystems.length; i += CONCURRENCY) {
    const batch = subsystems.slice(i, i + CONCURRENCY);
    const results = await Promise.all(batch.map(async (sub) => {
      const assignedDir = String(subDirs[sub.id]?.dir || `src/${bundleStem || 'app'}/${sub.layer}`).replace(/\/+$/, '');
      const assignedStem = assignedDir.replace(/^src\//, '');
      const subMaxTokens = Math.min(6144, Math.max(1800, sub.modules.length * 115 + 700));
      const msgs = buildArchitectMessages(sub.modules, {
        filename, pageUrl, domSummary: '', bundleStem, ext: targetExt, subsystemDir: assignedDir, siblingBundles,
      });
      let subRaw = await callArchitectClient(client, msgs, { maxTokens: subMaxTokens, schema });
      let subParsed = parseArchitectJson(subRaw);
      let plan = subParsed.plan;
      const subCovInfo0 = hasPlanEntries(plan) ? architectPlanCoverage(sub.modules, plan) : { coverage: 0, missing: sub.modules.map((m) => m.id) };
      const subCov0 = subCovInfo0.coverage;
      if (!hasPlanEntries(plan) || subParsed.salvaged || subCov0 < 0.8) {
        const missingNote = (subCovInfo0.missing || []).length ? ` Missing modules: ${subCovInfo0.missing.slice(0, 16).join(', ')}.` : '';
        const retryMsgs = [
          ...msgs,
          { role: 'assistant', content: (subRaw || '{}').slice(0, 400) },
          { role: 'user', content: `Return ONLY valid compact JSON matching {"rename":{...},"merge":[],"split":[]} covering ALL modules in this subsystem with concise 1-sentence summaries.${missingNote}` },
        ];
        const retryRaw = await callArchitectClient(client, retryMsgs, { maxTokens: subMaxTokens, schema });
        const retryParsed = parseArchitectJson(retryRaw);
        if (hasPlanEntries(retryParsed.plan)) {
          const retryCov = architectPlanCoverage(sub.modules, retryParsed.plan).coverage;
          if (!hasPlanEntries(plan) || (!retryParsed.salvaged && subParsed.salvaged) || retryCov > subCov0) {
            subRaw = retryRaw;
            plan = retryParsed.plan;
          }
        }
      }
      if (hasPlanEntries(plan)) {
        plan = await maybeCorrectPlan(sub.modules, msgs, subRaw, plan, subMaxTokens);
        anyApplied = true;
        return applyArchitectPlan(sub.modules, plan, { ext: targetExt, bundleStem: assignedStem, usedPaths: new Set() });
      }
      return sub.modules;
    }));
    for (const mods of results) resolvedMods.push(...mods);
  }

  if (!anyApplied) return { applied: false, modules: list, plan: null };
  const out = reindexAndRemapModuleGraph(resolvedMods, { ext: targetExt, usedPaths: sharedUsed });
  return { applied: true, modules: out, plan: { hierarchical: true, subsystems: subDirs } };
}

/**
 * Carry forward locked module filenames & summaries from a previous upstream deploy's `module_plan`.
 * Matches new skeleton modules to prior entries via explicit bundler IDs, shared exports,
 * architectural clues (endpoints, components, DOM selectors, storage keys), strings, and unitIds
 * so user Git edits three-way-merge cleanly across upstream deploys.
 */
export function applyPriorModulePlan(modules, priorPlan, { ext = '.js', usedPaths = null } = {}) {
  const list = Array.isArray(modules) ? modules : [];
  const priors = Array.isArray(priorPlan) ? priorPlan.filter((p) => p && typeof p.path === 'string' && p.path.trim()) : [];
  if (!list.length || !priors.length) {
    return { modules: list, matchedCount: 0, unmatchedCount: list.filter((m) => !m.library).length };
  }

  const normSet = (arr) => new Set((Array.isArray(arr) ? arr : []).map((x) => String(x || '').trim()).filter(Boolean));
  const clueSet = (obj) => {
    const c = obj?.clues && typeof obj.clues === 'object' ? obj.clues : {};
    return normSet([
      ...(c.endpoints || []),
      ...(c.componentNames || []),
      ...(c.domSelectors || []),
      ...(c.storageKeys || []),
    ]);
  };
  const overlapCount = (a, b) => {
    let n = 0;
    for (const v of a) if (b.has(v)) n++;
    return n;
  };
  const isExplicitBundlerId = (id) => typeof id === 'string' && /^(?:wrap|exp|mod_webpack):/i.test(id);

  const priorFeatures = priors.map((p, idx) => ({
    idx,
    entry: p,
    exports: normSet(p.exports),
    clues: clueSet(p),
    strings: normSet(p.strings),
    unitIds: normSet(p.unitIds),
  }));

  // Score all (newModIdx, priorIdx) candidate pairs and assign greedily by highest score.
  const candidates = [];
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (m.library) continue;
    const mExports = normSet(m.exports);
    const mClues = clueSet(m);
    const mStrings = normSet(m.strings);
    const mUnits = normSet(m.unitIds);
    for (const pf of priorFeatures) {
      let score = 0;
      if (isExplicitBundlerId(m.id) && m.id === pf.entry.id) score += 100;
      const sharedExports = overlapCount(mExports, pf.exports);
      const sharedClues = overlapCount(mClues, pf.clues);
      const sharedStrings = overlapCount(mStrings, pf.strings);
      const sharedUnits = overlapCount(mUnits, pf.unitIds);
      score += sharedExports * 12 + sharedClues * 8 + Math.min(20, sharedStrings * 2) + sharedUnits * 10;
      if (score >= 12) {
        candidates.push({ modIdx: i, priorIdx: pf.idx, score });
      }
    }
  }
  candidates.sort((a, b) => b.score - a.score || a.modIdx - b.modIdx || a.priorIdx - b.priorIdx);

  const assignedMod = new Map();
  const usedPrior = new Set();
  for (const c of candidates) {
    if (assignedMod.has(c.modIdx) || usedPrior.has(c.priorIdx)) continue;
    assignedMod.set(c.modIdx, priors[c.priorIdx]);
    usedPrior.add(c.priorIdx);
  }

  const sharedUsed = usedPaths || new Set();
  let matchedCount = 0;
  let unmatchedCount = 0;
  const out = list.map((m, idx) => {
    const prior = assignedMod.get(idx);
    if (!prior) {
      if (!m.library) unmatchedCount += 1;
      return m;
    }
    matchedCount += 1;
    const lockedPath = sanitizeModulePath(prior.path, { ext, fallbackName: `module-${idx}`, usedPaths: sharedUsed });
    return {
      ...m,
      path: lockedPath,
      summary: prior.summary || m.summary || null,
      layer: prior.layer || m.layer || 'core',
      _carriedForward: true,
    };
  });

  return { modules: out, matchedCount, unmatchedCount };
}
