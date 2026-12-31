#!/usr/bin/env node
/**
 * Build Athelas Wave-89 — 100% Real-World, Strictly Unseen OSS Training Pool for Harness-10 (`0c3a0f4`).
 *
 * Outputs in `<outDir>` (default: `.local/sourcemedic-wave89-h10/`):
 *   1. `train_arch_rl.jsonl`        — Part A: Expanded Multi-Ext & Larger-Bundle Architect RL Pool
 *   2. `train_arch_sft_anchor.jsonl`— Part A: Strictly repo-disjoint Architect SFT Anchor Pool
 *   3. `train_cluster_prop_rl.jsonl`— Part B: Harness-10 Prop-Heavy Real-World Cluster RL Pool
 *   4. `discovered_repos.json`      — Real-world GitHub OSS repo roster (permissive licenses only)
 *   5. `manifest.json`              — Exact counts, distributions, oracle grades, disk size & audit proof
 *
 * Strict guarantees:
 *   - 100% REAL-WORLD GITHUB OSS REPOS ONLY (`MIT`, `Apache-2.0`, `BSD-3-Clause`, `BSD-2-Clause`, `ISC`).
 *   - ZERO fabricated/synthetic source code, ZERO `__sm_all` barrels, ZERO fabricated/synthetic HTML.
 *   - Real SPA upstream `index.html` ONLY when the repo actually has one (empty HTML for pure libraries).
 *   - Multi-extension Architect targets matching actual repo files: `.js`, `.mjs`, `.cjs`, `.ts`, `.tsx`, `.jsx`.
 *   - Expanded Architect envelope: `3..32` non-lib modules, up to `120 KB` bundle, PLUS `subgroup_ids`
 *     (`sg0`, `sg1`, ...) in split targets when `candidate_subgroups` exist (and explicit `unit_ids`
 *     strictly capped to aliases present in `sample_units`).
 *   - 100% `architect_grader.mjs` + `validateArchitectPlan` oracle validity (`0` `__sm_all`, `0` temp prefixes).
 *   - Part B uses `terser --mangle-props` (preserving DOM/ES/React/Preact/Vue/Solid hook & JSX APIs while
 *     mangling internal app/library/component state properties) + Harness-10 `structural-prepare` + Source Map v3
 *     ground truth, emitting exact `cluster_rl.jsonl` schema with `>= 60%` prop-bearing clusters
 *     (non-empty `property_families` + `gold_properties`).
 *   - Strict sequential execution (`concurrency=1`), `git clone --depth 1` into `/tmp` with immediate `rm -rf`
 *     in `finally`, keeping disk `< 150 MB` and RAM `< 1.5 GB`.
 *   - Zero-overlap enforcement via `research/scripts/r64_seen_ledger.py` (pre-filter + final `--fail-on-overlap` audit).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const require = createRequire(path.join(REPO_ROOT, 'research/scripts/compile_oss_hard_profiles.mjs'));
const hardReq = createRequire(path.join(REPO_ROOT, '.local/hard-compilers/package.json'));

const esbuild = require(path.join(REPO_ROOT, 'service/node_modules/esbuild'));
const { minify: terserMinify } = require(path.join(REPO_ROOT, 'research/node_modules/terser'));
const webpack = hardReq('webpack');
let CLOSURE_JAR = null;
try {
  const cMod = hardReq('google-closure-compiler-java');
  CLOSURE_JAR = typeof cMod === 'string' ? cMod : (cMod?.default || null);
} catch {}
const { parse: babelParse } = require(path.join(REPO_ROOT, 'service/node_modules/@babel/parser'));
const { VISITOR_KEYS } = require(path.join(REPO_ROOT, 'service/node_modules/@babel/types'));

import {
  TraceMap,
  decodedMappings,
  originalPositionFor,
} from '../../service/node_modules/@jridgewell/trace-mapping/dist/trace-mapping.mjs';
import { dispatch } from '../../service/src/ast_rpc_daemon.mjs';
import { lexJs, alignTokens } from '../../service/src/source_map_tools.mjs';
import {
  ARCHITECT_SCHEMA_VERSION,
  SUBSYSTEM_ARCHITECT_RESPONSE_SCHEMA,
  buildArchitectMessages,
  buildArchitectResponseSchema,
  buildSubsystemArchitectMessages,
  buildUnitAliasTables,
  clusterModulesIntoSubsystems,
  deriveBundleStem,
  sanitizeModulePath,
  validateArchitectPlan,
} from '../../service/src/module_architect.mjs';
import {
  assessUnit,
  applyUnitRenameManifest,
  extractUnitIdentifiers,
} from '../../service/src/structural_rename.mjs';
import { buildClusterMessages } from '../../service/src/cluster_prompt.mjs';
import { promptPack } from '../../service/src/structural_restorer.mjs';
import { gradeArchitectPlan, gradeSubsystemPlan } from './architect_grader.mjs';

const DEFAULT_OUT_DIR = path.join(REPO_ROOT, '.local/sourcemedic-wave89-h10');
const ALLOWED_LICENSES = new Set(['mit', 'apache-2.0', 'bsd-3-clause', 'bsd-2-clause', 'isc']);
const ALLOWED_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);
const ALLOWED_BUNDLERS = new Set(['esbuild', 'esbuild_terser', 'webpack5']);

// ===================== Wave-89 Expanded Envelope =====================
const MIN_NONLIB_MODS = 3;
const MAX_NONLIB_MODS = 32;
const MIN_GT_FILES = 3;
const MAX_GT_FILES = 40;
const MIN_GT_DIRS = 2;
const MAX_GT_DIRS = 10;
const MAX_ARCH_PROMPT_BYTES = 48_000;
const MAX_ARCH_TARGET_CHARS = 5_800;
const MIN_CLUE_FRACTION = 0.50;
const MIN_BUNDLE_BYTES = 3_500;
const MAX_BUNDLE_BYTES = 120_000;
const MIN_DELTA_PARTITION_PERTURBED = 0.05;

// Part B (Cluster Prop-Heavy RL) envelope
const MIN_PROP_BUNDLE_BYTES = 1_500;
const MAX_PROP_BUNDLE_BYTES = 180_000;
const MIN_PROP_UNMIN_BYTES = 1_800;
const MAX_PROP_UNMIN_BYTES = 260_000;
const MAX_CLUSTER_PROMPT_BYTES = 36_000;

const BAD_WRAPPER_RE = /(?:^|\/)(?:pkg|package|work|tmp)\//i;
const FORBIDDEN_BARREL_RE = /__sm_all|__sm_barrel/i;
const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const DISAMBIG_RE = /^[A-Za-z_$][A-Za-z0-9_$]{0,2}_[0-9]+$/;

const JS_RESERVED = new Set([
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete',
  'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import',
  'in', 'instanceof', 'let', 'new', 'null', 'return', 'static', 'super', 'switch', 'this', 'throw',
  'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield', 'arguments', 'eval', 'undefined',
  'NaN', 'Infinity', 'implements', 'interface', 'package', 'private', 'protected', 'public',
]);

const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'build', 'out', 'coverage', '__tests__', '__mocks__',
  'test', 'tests', 'spec', 'specs', 'docs', 'examples', 'demo', 'bench', 'benchmarks',
  'scripts', 'fixtures', 'mocks', 'types', '@types', 'assets', 'styles', 'css', 'public',
  'locales', 'i18n', '.github', 'stories', 'storybook', 'e2e', 'cypress', 'playwright',
  'migrations', 'prisma', 'docker', 'pkg', 'package', 'work', 'tmp',
]);

const BAD_NAME_RE = /(?:starter|template|boilerplate|example|demo|tutorial|awesome|course|learn|workshop|portfolio|resume|cv|blog|docs|website|homepage|landing|hello[-_]?world|vite[-_]?plugin|webpack[-_]?plugin|rollup[-_]?plugin|babel[-_]?plugin|eslint|prettier|create[-_]|shadcn[-_]?ui$|^vite$|^rollup$|^esbuild$|^terser$|interview|leetcode|algorithms[-_]?js|cheatsheet|notes|dotfiles|configs?|mirror|fork|clone[-_]|backup|zag[-_]?js|dexie|twind|vanilla[-_]?extract|tanstack[-_]?virtual)/i;
const BAD_DESC_RE = /\b(?:starter|template|boilerplate|awesome list|curated list|tutorial|course|interview|cheatsheet|dotfiles|homework|mirror of|fork of)\b/i;

const NON_ENGLISH_WORD_RE = /\b(?:como|quando|nao|sao|voce|este|esta|todos|todas|pode|pelo|pela|das|uma|erro|conteudo|versao|arquivo|funcao|dados|usuario|por|los|las|una|uno|archivo|funcion|datos|dans|avec|pour|sur|les|des|une|sont|fichier|donnees|und|der|fuer|ein|eine|nicht|wird|datei|daten|het|een|voor|che|della|degli|sono|questo)\b/gi;
const DIACRITIC_WORD_RE = /[A-Za-z]*[\u00c0-\u024f\u1e00-\u1eff][A-Za-z]*/;

function isLikelyNonEnglishText(str) {
  if (typeof str !== 'string' || !str) return false;
  if (DIACRITIC_WORD_RE.test(str)) return true;
  const hits = new Set();
  for (const m of str.matchAll(NON_ENGLISH_WORD_RE)) {
    hits.add(String(m[0]).toLowerCase());
    if (hits.size >= 2) return true;
  }
  return false;
}

const PURE_JS_PARSE_OPTS = {
  sourceType: 'unambiguous',
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  errorRecovery: false,
  plugins: [
    'jsx', 'classProperties', 'classPrivateProperties', 'classPrivateMethods',
    'topLevelAwait', 'decorators-legacy', 'importAttributes',
  ],
};

// Comprehensive reserved property list for `terser --mangle-props`: preserves DOM, Web APIs,
// ES stdlib, and React/Preact/Vue/Solid hooks + JSX props while mangling real internal state/struct keys!
const RESERVED_PROPS = [
  // ES core & collections
  'length', 'prototype', 'constructor', 'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf',
  'propertyIsEnumerable', 'toLocaleString', 'name', 'message', 'stack', 'cause', 'errors',
  'push', 'pop', 'shift', 'unshift', 'slice', 'splice', 'map', 'filter', 'reduce', 'reduceRight',
  'forEach', 'find', 'findIndex', 'findLast', 'findLastIndex', 'some', 'every', 'includes',
  'indexOf', 'lastIndexOf', 'join', 'sort', 'reverse', 'concat', 'flat', 'flatMap', 'fill',
  'copyWithin', 'at', 'of', 'is', 'from', 'fromEntries', 'isArray', 'keys', 'values', 'entries',
  'assign', 'create', 'freeze', 'seal', 'defineProperty', 'defineProperties', 'getOwnPropertyDescriptor',
  'getOwnPropertyNames', 'getPrototypeOf', 'setPrototypeOf', 'get', 'set', 'has', 'delete', 'clear',
  'add', 'size', 'then', 'catch', 'finally', 'resolve', 'reject', 'all', 'allSettled', 'race', 'any',
  'trim', 'trimStart', 'trimEnd', 'split', 'replace', 'replaceAll', 'match', 'matchAll', 'search',
  'test', 'exec', 'source', 'flags', 'global', 'ignoreCase', 'multiline', 'dotAll', 'unicode', 'sticky',
  'lastIndex', 'groups', 'startsWith', 'endsWith', 'toLowerCase', 'toUpperCase', 'localeCompare',
  'normalize', 'padStart', 'padEnd', 'repeat', 'toFixed', 'toPrecision', 'toExponential',
  'charAt', 'charCodeAt', 'codePointAt', 'fromCharCode', 'fromCodePoint', 'substring', 'substr',
  'floor', 'ceil', 'round', 'trunc', 'abs', 'sign', 'min', 'max', 'random', 'pow', 'sqrt', 'cbrt',
  'hypot', 'exp', 'log', 'log2', 'log10', 'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'atan2',
  'now', 'UTC', 'getTime', 'getFullYear', 'getMonth', 'getDate', 'getDay', 'getHours', 'getMinutes',
  'getSeconds', 'getMilliseconds', 'toISOString', 'toJSON', 'parse', 'stringify',
  'byteLength', 'byteOffset', 'buffer', 'subarray', 'setUint8', 'getUint8', 'setUint16', 'getUint16',
  'setUint32', 'getUint32', 'setInt32', 'getInt32', 'setFloat32', 'getFloat32', 'setFloat64', 'getFloat64',
  'default', 'exports', 'module', 'require', '__esModule', 'call', 'apply', 'bind', 'next', 'done', 'return', 'throw',
  // DOM / Browser / Web APIs
  'document', 'window', 'globalThis', 'self', 'navigator', 'location', 'history', 'performance', 'crypto',
  'console', 'warn', 'error', 'info', 'debug', 'trace', 'dir', 'table', 'time', 'timeEnd',
  'getElementById', 'getElementsByClassName', 'getElementsByTagName', 'querySelector', 'querySelectorAll',
  'createElement', 'createElementNS', 'createTextNode', 'createDocumentFragment', 'cloneNode',
  'appendChild', 'removeChild', 'insertBefore', 'replaceChild', 'append', 'prepend', 'after', 'before',
  'addEventListener', 'removeEventListener', 'dispatchEvent', 'setAttribute', 'getAttribute',
  'removeAttribute', 'hasAttribute', 'classList', 'className', 'textContent', 'innerHTML', 'outerHTML',
  'innerText', 'style', 'dataset', 'cssText', 'setProperty', 'getPropertyValue', 'removeProperty',
  'value', 'defaultValue', 'checked', 'defaultChecked', 'disabled', 'selected', 'readOnly', 'required',
  'multiple', 'placeholder', 'autoFocus', 'tabIndex', 'role', 'title', 'alt', 'src', 'href', 'rel',
  'target', 'currentTarget', 'relatedTarget', 'preventDefault', 'stopPropagation', 'stopImmediatePropagation',
  'key', 'code', 'keyCode', 'which', 'type', 'detail', 'bubbles', 'cancelable', 'composed', 'defaultPrevented',
  'clientX', 'clientY', 'pageX', 'pageY', 'offsetX', 'offsetY', 'screenX', 'screenY', 'button', 'buttons',
  'ctrlKey', 'shiftKey', 'altKey', 'metaKey', 'repeat', 'deltaX', 'deltaY', 'deltaZ', 'deltaMode',
  'click', 'submit', 'change', 'input', 'keydown', 'keyup', 'mousedown', 'mouseup', 'mousemove',
  'focus', 'blur', 'children', 'childNodes', 'firstChild', 'lastChild', 'nextSibling', 'previousSibling',
  'parentNode', 'parentElement', 'closest', 'matches', 'contains', 'remove', 'hidden', 'open', 'slot',
  'width', 'height', 'left', 'top', 'right', 'bottom', 'scrollTop', 'scrollLeft', 'scrollWidth', 'scrollHeight',
  'clientWidth', 'clientHeight', 'offsetWidth', 'offsetHeight', 'offsetTop', 'offsetLeft',
  'innerWidth', 'innerHeight', 'outerWidth', 'outerHeight', 'devicePixelRatio', 'scrollTo', 'scrollBy',
  'scrollIntoView', 'getBoundingClientRect', 'getComputedStyle', 'matchMedia', 'media',
  'getContext', 'fillRect', 'strokeRect', 'clearRect', 'beginPath', 'closePath', 'moveTo', 'lineTo',
  'quadraticCurveTo', 'bezierCurveTo', 'arc', 'arcTo', 'rect', 'roundRect', 'ellipse', 'stroke', 'fill',
  'clip', 'save', 'restore', 'scale', 'rotate', 'translate', 'transform', 'setTransform', 'resetTransform',
  'fillStyle', 'strokeStyle', 'lineWidth', 'lineCap', 'lineJoin', 'miterLimit', 'font', 'textAlign',
  'textBaseline', 'fillText', 'strokeText', 'measureText', 'globalAlpha', 'globalCompositeOperation',
  'drawImage', 'createImageData', 'getImageData', 'putImageData', 'createLinearGradient', 'createRadialGradient',
  'addColorStop', 'setLineDash', 'getLineDash', 'shadowBlur', 'shadowColor', 'shadowOffsetX', 'shadowOffsetY',
  'localStorage', 'sessionStorage', 'indexedDB', 'getItem', 'setItem', 'removeItem',
  'URL', 'createObjectURL', 'revokeObjectURL', 'Blob', 'File', 'FileReader', 'FormData', 'URLSearchParams',
  'download', 'pathname', 'hostname', 'origin', 'protocol', 'port', 'hash', 'host',
  'fetch', 'headers', 'status', 'statusText', 'ok', 'url', 'method', 'body', 'mode', 'credentials',
  'cache', 'redirect', 'signal', 'abort', 'json', 'text', 'blob', 'arrayBuffer',
  'requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  'observe', 'unobserve', 'disconnect', 'takeRecords', 'postMessage', 'terminate', 'send', 'close',
  'readyState', 'onopen', 'onmessage', 'onerror', 'onclose', 'dataTransfer', 'files', 'clipboard',
  'writeText', 'readText', 'randomUUID', 'getRandomValues', 'encode', 'decode', 'connect', 'start', 'stop',
  'currentTime', 'destination', 'sampleRate', 'frequency', 'gain', 'setValueAtTime',
  // React / Preact / Vue / Solid hooks, runtime & JSX props
  'useState', 'useRef', 'useEffect', 'useLayoutEffect', 'useMemo', 'useCallback', 'useReducer',
  'useContext', 'useId', 'useTransition', 'useDeferredValue', 'useSyncExternalStore', 'useImperativeHandle',
  'createContext', 'forwardRef', 'memo', 'lazy', 'Suspense', 'Fragment', 'StrictMode',
  'jsx', 'jsxs', 'jsxDEV', 'createElement', 'cloneElement', 'createRoot', 'hydrateRoot', 'render',
  'createSignal', 'createStore', 'createEffect', 'createMemo', 'createResource', 'createMutable',
  'batch', 'untrack', 'onMount', 'onCleanup', 'Show', 'For', 'Switch', 'Match', 'Portal',
  'reactive', 'shallowReactive', 'ref', 'shallowRef', 'computed', 'watch', 'watchEffect',
  'toRef', 'toRefs', 'unref', 'isRef', 'defineComponent', 'defineProps', 'defineEmits', 'onMounted',
  'onUnmounted', 'provide', 'inject', 'nextTick', 'current', 'props', 'state', 'context', 'htmlFor',
  'dangerouslySetInnerHTML', 'onClick', 'onDoubleClick', 'onChange', 'onInput', 'onSubmit', 'onReset',
  'onKeyDown', 'onKeyUp', 'onKeyPress', 'onMouseDown', 'onMouseUp', 'onMouseMove', 'onMouseEnter',
  'onMouseLeave', 'onPointerDown', 'onPointerUp', 'onPointerMove', 'onFocus', 'onBlur', 'onScroll',
  'onWheel', 'onDragStart', 'onDragOver', 'onDrop', 'onContextMenu', 'onTouchStart', 'onTouchMove', 'onTouchEnd',
  'rows', 'cols', 'step', 'html', 'viewBox', 'xmlns', 'strokeWidth', 'fillRule', 'clipRule',
];

let HARNESS_REV = 'unknown';
try {
  HARNESS_REV = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
} catch {}

// ===================== Generic Helpers =====================
function slugify(fullName) {
  return String(fullName || '').replace('/', '__').replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase();
}

function repoShortName(fullName) {
  const name = String(fullName || '').split('/').pop() || 'app';
  const clean = name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  return clean || 'app';
}

function sha256(str) {
  return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest('hex');
}

function stripSmComment(code) {
  return String(code || '').replace(/\n?\/\/# sourceMappingURL=[^\n]*\s*$/m, '').trim();
}

function utf8PromptBytes(msgs) {
  let total = 0;
  for (const m of (msgs || [])) total += Buffer.byteLength(String(m?.content || ''), 'utf8');
  return total;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function buildLineIndex(code) {
  const starts = [0];
  for (let i = 0; i < code.length; i++) {
    if (code.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLineCol(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: Math.max(0, offset - lineStarts[lo]) };
}

function looksMinifiedIdent(name) {
  return typeof name === 'string' && (
    name.length <= 2
    || DISAMBIG_RE.test(name)
    || /^_0x[0-9a-f]{3,}$/i.test(name)
    || /^[$_][A-Za-z0-9]{0,2}\$?$/.test(name)
  );
}

function isValidNewIdent(name) {
  return typeof name === 'string'
    && name.length >= 2
    && name.length <= 48
    && IDENT_RE.test(name)
    && !JS_RESERVED.has(name)
    && !DISAMBIG_RE.test(name)
    && !/^_0x[0-9a-f]{3,}$/i.test(name);
}

// ===================== Zero-Overlap Pre-Filter via r64_seen_ledger.py =====================
// NEVER opens or inspects Blind Lockbox files directly — delegates strictly to `r64_seen_ledger.py`!
// Persistent single-load Python helper loads the ledger & prior wave tokens ONCE per discovery run.
function createLedgerFilterWorker({ excludeDirName = '', wavePrefix = 'w89' } = {}) {
  const pyCode = `
import json, sys
from pathlib import Path
repo_root = Path(sys.argv[1])
exclude_dir_name = (sys.argv[2] if len(sys.argv) > 2 else "").strip().lower()
wave_prefix = (sys.argv[3] if len(sys.argv) > 3 else "w89").strip().lower()
sys.path.insert(0, str(repo_root / "research" / "scripts"))
import r64_seen_ledger as r64

ledger = r64.load_ledger()
eval_forb = r64.load_eval_forbidden()

seen_tokens = set()
def add_toks(raw):
    s = str(raw or "").strip()
    if not s:
        return
    seen_tokens.update(r64._expand_token_variants(s))
    if "/" in s:
        owner, name = s.lower().split("/", 1)
        for v in (name, f"{owner}__{name}", f"{owner}-{name}"):
            seen_tokens.update(r64._expand_token_variants(v))

for k in (ledger.get("item_keys") or {}):
    repo = k.split("|")[0]
    if repo:
        add_toks(repo)

local_dir = repo_root / ".local"
for pat in ("sourcemedic-*", "wave*"):
    for wdir in sorted(local_dir.glob(pat)):
        low_name = wdir.name.lower()
        if not wdir.is_dir() or "blind" in low_name or "lockbox" in low_name or (exclude_dir_name and low_name == exclude_dir_name):
            continue
        for fp in wdir.glob("*.jsonl"):
            if fp.name.startswith("raw_") or "blind" in fp.name.lower() or "lockbox" in fp.name.lower():
                continue
            try:
                with fp.open("r", encoding="utf-8") as fh:
                    for line in fh:
                        if not line.strip():
                            continue
                        try:
                            row = json.loads(line)
                        except Exception:
                            continue
                        for k in ("repo", "source_repo", "sourceRepo"):
                            if row.get(k):
                                add_toks(str(row[k]))
            except Exception:
                pass
        for dp in wdir.glob("*repos*.json"):
            if dp.is_file() and "blind" not in dp.name.lower() and "lockbox" not in dp.name.lower():
                try:
                    d = json.loads(dp.read_text(encoding="utf-8"))
                    for lst_k in ("vite_repos", "prop_repos", "webapp_terser_repos", "mp_repos", "arch_repos", "repos"):
                        for it in d.get(lst_k) or []:
                            if isinstance(it, dict) and it.get("full_name"):
                                add_toks(it["full_name"])
                            elif isinstance(it, str):
                                add_toks(it)
                except Exception:
                    pass

sys.stdout.write(json.dumps({"ready": True}) + "\\n")
sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    payload = json.loads(line)
    cands = payload.get("candidates") or []
    for e in (payload.get("extra_seen") or []):
        add_toks(e)
    fresh = []
    for fn in cands:
        if "/" not in fn:
            continue
        owner, name = fn.lower().split("/", 1)
        if len(name) < 3:
            continue
        ok = True
        for probe in (
            {"repo": fn, "source_repo": fn, "repo_url": f"https://github.com/{fn}"},
            {"repo": f"{wave_prefix}arch__{owner}__{name}", "source_repo": fn},
            {"repo": f"{wave_prefix}prop__{owner}__{name}", "source_repo": fn},
        ):
            contam, _ = r64.is_eval_contaminated(probe, eval_forb)
            if contam:
                ok = False
                break
        if not ok:
            continue
        for cand in (fn, name, f"{owner}__{name}", f"{owner}-{name}"):
            toks = r64._expand_token_variants(cand)
            if toks & seen_tokens:
                ok = False
                break
        if ok:
            fresh.append(fn)
    sys.stdout.write(json.dumps({"fresh": fresh}) + "\\n")
    sys.stdout.flush()
`;
  const proc = spawn('python3', ['-c', pyCode, REPO_ROOT, String(excludeDirName || ''), String(wavePrefix || 'w89')], { stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  const waiters = [];
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line && waiters.length) {
        const w = waiters.shift();
        try { w.resolve(JSON.parse(line)); } catch (e) { w.reject(e); }
      }
    }
  });
  proc.on('exit', (code) => {
    while (waiters.length) waiters.shift().reject(new Error(`ledger worker exited ${code}`));
  });
  const nextReply = () => new Promise((resolve, reject) => waiters.push({ resolve, reject }));
  const readyPromise = nextReply();
  return {
    async filter(candidates, extraSeen = []) {
      if (!candidates.length) return new Set();
      await readyPromise;
      const p = nextReply();
      proc.stdin.write(JSON.stringify({ candidates, extra_seen: extraSeen }) + '\n');
      const res = await p;
      return new Set(res.fresh || []);
    },
    close() {
      try { proc.stdin.end(); } catch {}
      try { proc.kill(); } catch {}
    },
  };
}

// ===================== GitHub OSS Discovery (Multi-Ext + Component-State) =====================
let _GH_TOKEN = null;
function getGhToken() {
  if (_GH_TOKEN === null) {
    _GH_TOKEN = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', timeout: 10_000 }).trim();
  }
  return _GH_TOKEN;
}

let _lastGhSearchTs = 0;

async function ghApi(endpoint) {
  const cleanEp = endpoint.replace(/^\/+/, '');
  const isSearch = cleanEp.startsWith('search/');
  const url = `https://api.github.com/${cleanEp}`;
  const headers = {
    Authorization: `Bearer ${getGhToken()}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'sourcemedic-wave89-h10-builder',
  };
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      if (isSearch) {
        const now = Date.now();
        const gap = 2250 - (now - _lastGhSearchTs);
        if (gap > 0) sleepSync(gap);
        _lastGhSearchTs = Date.now();
      }
      const resp = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
      if (resp.status === 403 || resp.status === 429) {
        const retryAfterSec = Number(resp.headers.get('retry-after') || '0');
        const rem = resp.headers.get('x-ratelimit-remaining');
        const resetEpoch = Number(resp.headers.get('x-ratelimit-reset') || '0');
        let waitMs = 15_000 * (attempt + 1);
        if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
          waitMs = Math.min(70_000, Math.max(2000, (retryAfterSec + 1) * 1000));
        } else if (rem === '0' && Number.isFinite(resetEpoch) && resetEpoch > 0) {
          const deltaMs = (resetEpoch * 1000) - Date.now() + 2000;
          if (deltaMs > 0) waitMs = Math.min(70_000, Math.max(2000, deltaMs));
        }
        console.log(`  [gh rate-limit ${resp.status}] sleeping ${(waitMs / 1000).toFixed(1)}s for ${cleanEp.slice(0, 60)}...`);
        sleepSync(waitMs);
        continue;
      }
      if (resp.status === 404) return null;
      if (resp.status === 422) {
        let errBody = '';
        try { errBody = (await resp.text()).slice(0, 240); } catch {}
        console.error(`  [ghApi 422 Unprocessable Entity] ${cleanEp.slice(0, 120)} -> ${errBody}`);
        return null;
      }
      if (!resp.ok) {
        sleepSync(1500);
        continue;
      }
      return await resp.json();
    } catch {
      sleepSync(1500);
    }
  }
  return null;
}

async function searchGithubRepos(query, { perPage = 80, startPage = 1, pages = 1, sort = 'stars' } = {}) {
  const effPerPage = Math.max(1, Math.min(100, Number(perPage) || 80));
  const maxPage = Math.floor(1000 / effPerPage);
  const out = [];
  for (let page = startPage; page < startPage + pages; page++) {
    if (page * effPerPage > 1000 || page > maxPage) {
      console.warn(`  [searchGithubRepos] clamping pagination: page ${page} * per_page ${effPerPage} > 1000 (GitHub Search API cap)`);
      break;
    }
    const q = encodeURIComponent(query);
    const data = await ghApi(`search/repositories?q=${q}&sort=${sort}&order=desc&per_page=${effPerPage}&page=${page}`);
    if (!data || !Array.isArray(data.items)) break;
    out.push(...data.items);
    if (data.items.length < effPerPage) break;
    sleepSync(2100);
  }
  return out;
}

const ENTRY_CANDIDATES_BY_BUCKET = {
  tsx_spa: ['main.tsx', 'index.tsx', 'app.tsx', 'client.tsx', 'entry.tsx', 'main.ts', 'index.ts'],
  jsx_spa: ['main.jsx', 'index.jsx', 'app.jsx', 'client.jsx', 'entry.jsx', 'main.js', 'index.js'],
  ts_lib: ['index.ts', 'main.ts', 'mod.ts', 'index.tsx'],
  mjs_lib: ['index.mjs', 'main.mjs', 'mod.mjs', 'index.js'],
  cjs_lib: ['index.cjs', 'main.cjs', 'index.js'],
  js_lib: ['index.js', 'main.js', 'app.js', 'index.mjs'],
  prop_state: ['main.tsx', 'index.tsx', 'app.tsx', 'main.jsx', 'index.jsx', 'index.ts', 'main.ts', 'index.js'],
};

async function inspectGithubRepo(fullName, bucket) {
  const rootItems = await ghApi(`repos/${fullName}/contents`);
  if (!Array.isArray(rootItems)) return null;
  const names = new Map(rootItems.filter((it) => it && typeof it === 'object').map((it) => [String(it.name), it.type]));
  if (!names.has('package.json')) return null;
  // Skip SSR/meta-framework monorepos that can't be cleanly bundled standalone
  for (const bad of ['next.config.js', 'next.config.mjs', 'next.config.ts', 'nuxt.config.ts', 'nuxt.config.js', 'angular.json', 'astro.config.mjs', 'astro.config.ts']) {
    if (names.has(bad)) return null;
  }

  const hasVite = ['ts', 'js', 'mjs', 'mts', 'cjs'].some((e) => names.has(`vite.config.${e}`));
  let hasHtml = names.has('index.html');
  // Match `extractStrictRealSpaContext`: many real React/Webpack/CRA SPAs place `index.html` under `public/`.
  if (!hasHtml && names.get('public') === 'dir') {
    const pubItems = await ghApi(`repos/${fullName}/contents/public`);
    if (Array.isArray(pubItems) && pubItems.some((it) => it && it.type === 'file' && String(it.name) === 'index.html')) {
      hasHtml = true;
    }
  }
  const hasTsconfig = names.has('tsconfig.json');

  if ((bucket === 'tsx_spa' || bucket === 'jsx_spa') && !hasHtml) return null;

  let pkgJson = null;
  try {
    const pkgObj = await ghApi(`repos/${fullName}/contents/package.json`);
    if (pkgObj && typeof pkgObj.content === 'string') {
      pkgJson = JSON.parse(Buffer.from(pkgObj.content, 'base64').toString('utf8'));
    }
  } catch {}
  if (!pkgJson) return null;
  const deps = { ...(pkgJson.dependencies || {}), ...(pkgJson.devDependencies || {}) };
  if (['@sveltejs/kit', 'nuxt', 'next', 'astro', 'vitepress', 'docusaurus', '@remix-run/react'].some((k) => k in deps)) {
    return null;
  }
  if (pkgJson.workspaces || Object.values(deps).some((v) => String(v).startsWith('workspace:'))) {
    return null;
  }

  let framework = 'oss';
  if ('react' in deps || 'react-dom' in deps) framework = 'react';
  else if ('preact' in deps) framework = 'preact';
  else if ('solid-js' in deps) framework = 'solid';
  else if ('vue' in deps) framework = 'vue';
  else if (hasHtml) framework = 'vanilla-spa';

  const dirsToCheck = (bucket === 'tsx_spa' || bucket === 'jsx_spa')
    ? ['src', 'app']
    : ['src', 'lib', 'source', '.'];

  for (const d of dirsToCheck) {
    let subItems;
    if (d === '.') {
      subItems = rootItems;
    } else {
      if (names.get(d) !== 'dir') continue;
      subItems = await ghApi(`repos/${fullName}/contents/${d}`);
      if (!Array.isArray(subItems)) continue;
    }
    const codeDirs = subItems
      .filter((it) => it && it.type === 'dir' && !String(it.name || '').startsWith('.') && !SKIP_DIRS.has(String(it.name || '').toLowerCase()))
      .map((it) => String(it.name));

    const codeFiles = subItems
      .filter((it) => it && it.type === 'file'
        && /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)$/.test(String(it.name || ''))
        && !String(it.name || '').endsWith('.d.ts')
        && !/(?:vite|webpack|rollup|eslint|jest|vitest|babel|postcss|tailwind|prettier)\.config\./i.test(String(it.name || '')))
      .map((it) => String(it.name));
    const isSpaBucket = (bucket === 'tsx_spa' || bucket === 'jsx_spa');
    if (isSpaBucket ? codeDirs.length < 2 : (codeDirs.length < 1 && codeFiles.length < 4)) continue;
    const lowerMap = new Map(codeFiles.map((f) => [f.toLowerCase(), f]));

    const wantedEntries = ENTRY_CANDIDATES_BY_BUCKET[bucket] || ENTRY_CANDIDATES_BY_BUCKET.js_lib;
    const realEntries = wantedEntries.filter((e) => lowerMap.has(e)).map((e) => lowerMap.get(e));
    if (!realEntries.length) {
      // Also check package.json source/main/module/exports pointing into this dir
      const expRaw = [];
      const ex = pkgJson.exports;
      if (typeof ex === 'string') expRaw.push(ex);
      else if (ex && typeof ex === 'object') {
        const dot = ex['.'] || ex;
        if (typeof dot === 'string') expRaw.push(dot);
        else if (dot && typeof dot === 'object') {
          for (const k of ['source', 'import', 'default', 'require', 'browser']) {
            if (typeof dot[k] === 'string') expRaw.push(dot[k]);
          }
        }
      }
      const pjCands = [pkgJson.source, pkgJson.module, pkgJson.main, ...expRaw]
        .filter((x) => typeof x === 'string' && /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)$/.test(x) && !/(?:^|\/)(?:dist|build|out)\//i.test(x));
      for (const c of pjCands) {
        const bn = path.basename(c).toLowerCase();
        if (lowerMap.has(bn) && !realEntries.includes(lowerMap.get(bn))) realEntries.push(lowerMap.get(bn));
      }
    }
    if (!realEntries.length) continue;

    // Extension sanity check for specialized buckets
    if (bucket === 'mjs_lib' && !codeFiles.some((f) => f.endsWith('.mjs')) && pkgJson.type !== 'module') continue;
    if (bucket === 'cjs_lib' && !codeFiles.some((f) => f.endsWith('.cjs'))) continue;
    if (bucket === 'tsx_spa' && !codeFiles.some((f) => /\.(?:tsx|ts)$/.test(f))) continue;
    if (bucket === 'jsx_spa' && !codeFiles.some((f) => /\.(?:jsx|js)$/.test(f))) continue;

    return {
      full_name: fullName,
      bucket,
      arch_kind: hasHtml ? 'spa' : (hasTsconfig || bucket === 'ts_lib' ? 'ts_lib' : 'js_lib'),
      framework,
      src_dir: d,
      subdirs: codeDirs.slice(0, 12),
      subdir_count: codeDirs.length,
      entry_files: realEntries.slice(0, 6),
      has_vite_config: hasVite,
      has_index_html: hasHtml,
      has_tsconfig: hasTsconfig,
      pkg_type: String(pkgJson.type || ''),
    };
  }
  return null;
}

async function discoverWave89Repos({
  outPath,
  targetTotal = 180,
  smokeMode = false,
  excludeDirName = '',
  wavePrefix = 'w89',
  searchStartPage = 1,
  searchPages = 1,
  searchSort = 'stars',
  allowedBuckets = null,
  queryPack = 'default',
} = {}) {
  const existing = fs.existsSync(outPath) ? JSON.parse(fs.readFileSync(outPath, 'utf8')) : { repos: [] };
  const selected = Array.isArray(existing.repos) ? [...existing.repos] : [];
  const pickedLower = new Set(selected.map((r) => String(r.full_name || '').toLowerCase()));
  const ownerCounts = new Map();
  const bucketCounts = new Map();
  for (const r of selected) {
    const own = String(r.full_name || '').split('/')[0].toLowerCase();
    ownerCounts.set(own, (ownerCounts.get(own) || 0) + 1);
    bucketCounts.set(r.bucket, (bucketCounts.get(r.bucket) || 0) + 1);
  }

  const allowedBucketSet = Array.isArray(allowedBuckets) && allowedBuckets.length ? new Set(allowedBuckets) : null;
  const bucketTargets = smokeMode
    ? { tsx_spa: 2, ts_lib: 2, js_lib: 0, jsx_spa: 0, mjs_lib: 0, cjs_lib: 0, prop_state: 0 }
    : allowedBucketSet
      ? Object.fromEntries(
        ['tsx_spa', 'jsx_spa', 'ts_lib', 'js_lib', 'mjs_lib', 'cjs_lib', 'prop_state'].map((b) => [
          b,
          allowedBucketSet.has(b) ? Math.max(4, Math.ceil(targetTotal / allowedBucketSet.size)) : 0,
        ]),
      )
      : {
        tsx_spa: Math.ceil(targetTotal * 0.24),
        jsx_spa: Math.ceil(targetTotal * 0.12),
        ts_lib: Math.ceil(targetTotal * 0.22),
        js_lib: Math.ceil(targetTotal * 0.14),
        mjs_lib: Math.ceil(targetTotal * 0.10),
        cjs_lib: Math.ceil(targetTotal * 0.08),
        prop_state: Math.ceil(targetTotal * 0.16),
      };

  const frontierQueries = [
    // Frontier Pack v2: genuinely multi-file real-world apps & libs (size>=150KB, incl. >500-star apps & fresh domains!)
    ['f2_tsx_hi_vite', 'topic:react topic:vite language:TypeScript license:mit stars:501..15000 archived:false fork:false size:150..8500', 'tsx_spa'],
    ['f2_tsx_three_webgl', 'language:TypeScript license:mit threejs OR webgl OR babylonjs stars:10..15000 archived:false fork:false size:150..8500', 'tsx_spa'],
    ['f2_tsx_editor_ide', 'language:TypeScript license:mit whiteboard OR diagram OR code-editor OR ide stars:10..15000 archived:false fork:false size:150..8500', 'tsx_spa'],
    ['f2_tsx_chrome_ext', 'language:TypeScript license:mit chrome-extension OR browser-extension OR webextension stars:15..15000 archived:false fork:false size:150..8500', 'tsx_spa'],
    ['f2_tsx_audio_music', 'language:TypeScript license:mit web-audio OR synthesizer OR daw OR music-player stars:10..15000 archived:false fork:false size:120..8500', 'tsx_spa'],
    ['f2_tsx_game_sim', 'language:TypeScript license:mit game-engine OR simulation OR emulator OR roguelike stars:15..15000 archived:false fork:false size:150..8500', 'tsx_spa'],
    ['f2_jsx_hi_react', 'topic:react language:JavaScript license:mit stars:501..15000 archived:false fork:false size:150..8500', 'jsx_spa'],
    ['f2_jsx_chrome_ext', 'language:JavaScript license:mit chrome-extension OR browser-extension OR userscript stars:15..15000 archived:false fork:false size:150..8500', 'jsx_spa'],
    ['f2_jsx_game_canvas', 'language:JavaScript license:mit canvas OR game-engine OR webgl OR emulator stars:15..15000 archived:false fork:false size:150..8500', 'jsx_spa'],
    ['f2_ts_hi_compiler', 'language:TypeScript license:mit compiler OR transpiler OR bundler OR ast stars:351..15000 archived:false fork:false size:150..8500', 'ts_lib'],
    ['f2_ts_db_query', 'language:TypeScript license:mit database OR sqlite OR indexeddb OR orm stars:25..15000 archived:false fork:false size:150..8500', 'ts_lib'],
    ['f2_ts_viz_chart', 'language:TypeScript license:mit chart OR graph OR layout OR geometry stars:25..15000 archived:false fork:false size:150..8500', 'ts_lib'],
    ['f2_ts_protocol_net', 'language:TypeScript license:mit websocket OR webrtc OR mqtt OR protocol stars:25..15000 archived:false fork:false size:150..8500', 'ts_lib'],
    ['f2_ts_spreadsheet', 'language:TypeScript license:mit spreadsheet OR markdown OR richtext OR prosemirror stars:15..15000 archived:false fork:false size:150..8500', 'ts_lib'],
    ['f2_js_hi_engine', 'language:JavaScript license:mit engine OR compiler OR renderer OR physics stars:351..15000 archived:false fork:false size:150..8500', 'js_lib'],
    ['f2_js_crypto_codec', 'language:JavaScript license:mit codec OR compression OR crypto OR binary stars:25..15000 archived:false fork:false size:150..8500', 'js_lib'],
    ['f2_js_chart_map', 'language:JavaScript license:mit leaflet OR mapbox OR chart OR d3 stars:25..15000 archived:false fork:false size:150..8500', 'js_lib'],
    ['f2_prop_zustand_jotai', 'language:TypeScript license:mit zustand OR jotai OR mobx OR xstate stars:10..15000 archived:false fork:false size:120..8500', 'prop_state'],
  ];

  const frontierV3Queries = [
    // Frontier Pack v3: Apache-2.0 / BSD / MIT diverse multi-file SPAs, rich editors, devtools, signals/stores & graphics
    ['f3_tsx_richtext', 'language:TypeScript license:mit tiptap OR codemirror OR lexical OR slate OR monaco stars:10..15000 archived:false fork:false size:140..8500', 'tsx_spa'],
    ['f3_tsx_apache_spa', 'language:TypeScript license:apache-2.0 react OR vite OR dashboard OR studio stars:15..15000 archived:false fork:false size:150..8500', 'tsx_spa'],
    ['f3_tsx_devtools', 'language:TypeScript license:mit devtools OR inspector OR profiler OR debugger OR playground stars:10..15000 archived:false fork:false size:140..8500', 'tsx_spa'],
    ['f3_tsx_media_video', 'language:TypeScript license:mit video-player OR timeline OR canvas-editor OR svg-editor stars:10..15000 archived:false fork:false size:140..8500', 'tsx_spa'],
    ['f3_tsx_notes_pkm', 'language:TypeScript license:mit kanban OR calendar OR notes OR mindmap OR outliner stars:15..15000 archived:false fork:false size:140..8500', 'tsx_spa'],
    ['f3_jsx_apache_spa', 'language:JavaScript license:apache-2.0 react OR canvas OR editor OR dashboard stars:10..15000 archived:false fork:false size:140..8500', 'jsx_spa'],
    ['f3_jsx_media_viz', 'language:JavaScript license:mit audio OR synthesizer OR visualizer OR music OR midi stars:10..15000 archived:false fork:false size:120..8500', 'jsx_spa'],
    ['f3_jsx_tools_ui', 'language:JavaScript license:mit markdown OR diagram OR flowchart OR calendar OR table stars:15..15000 archived:false fork:false size:140..8500', 'jsx_spa'],
    ['f3_ts_apache_lib', 'language:TypeScript license:apache-2.0 parser OR compiler OR graph OR scheduler OR engine stars:15..15000 archived:false fork:false size:140..8500', 'ts_lib'],
    ['f3_ts_math_geo', 'language:TypeScript license:mit geometry OR spatial OR polygon OR pathfinding OR matrix stars:15..15000 archived:false fork:false size:120..8500', 'ts_lib'],
    ['f3_ts_crdt_sync', 'language:TypeScript license:mit crdt OR sync OR reactive OR workflow OR pipeline stars:15..15000 archived:false fork:false size:120..8500', 'ts_lib'],
    ['f3_ts_cli_lint', 'language:TypeScript license:mit linter OR formatter OR typechecker OR analyzer OR resolver stars:15..15000 archived:false fork:false size:120..8500', 'ts_lib'],
    ['f3_js_apache_lib', 'language:JavaScript license:apache-2.0 parser OR renderer OR engine OR graph OR codec stars:15..15000 archived:false fork:false size:140..8500', 'js_lib'],
    ['f3_js_bsd_lib', 'language:JavaScript license:bsd-3-clause graphics OR audio OR parser OR physics OR math stars:15..15000 archived:false fork:false size:120..8500', 'js_lib'],
    ['f3_js_svg_cad', 'language:JavaScript license:mit svg OR cad OR pdf OR font OR raytracer stars:15..15000 archived:false fork:false size:140..8500', 'js_lib'],
    ['f3_prop_signals', 'language:TypeScript license:mit signals OR redux OR pinia OR valtio OR immer stars:10..15000 archived:false fork:false size:120..8500', 'prop_state'],
    ['f3_prop_hooks_ui', 'language:TypeScript license:mit hooks OR headless OR datagrid OR combobox OR form-state stars:15..15000 archived:false fork:false size:120..8500', 'prop_state'],
    ['f3_prop_apache_st', 'language:TypeScript license:apache-2.0 state-management OR store OR reactive OR observable stars:10..15000 archived:false fork:false size:120..8500', 'prop_state'],
  ];

  const defaultQueries = [
    // 1. TSX SPAs (React/Preact/Solid — deep multi-page catalogs for .tsx Architect AND Harness-10 hook-state Cluster Prop RL!)
    ['tsx_react_s1', 'topic:react topic:vite language:TypeScript license:mit stars:4..500 archived:false fork:false size:40..4500', 'tsx_spa'],
    ['tsx_react_app', 'topic:react language:TypeScript license:mit canvas OR editor OR audio OR game OR visualizer stars:3..500 archived:false fork:false size:40..4500', 'tsx_spa'],
    ['tsx_react_tools', 'topic:react language:TypeScript license:mit dashboard OR calendar OR kanban OR diagram OR music stars:3..500 archived:false fork:false size:40..4500', 'tsx_spa'],
    ['tsx_preact', 'topic:preact language:TypeScript license:mit stars:2..500 archived:false fork:false size:25..4200', 'tsx_spa'],
    ['tsx_solid', 'topic:solidjs language:TypeScript license:mit stars:2..500 archived:false fork:false size:25..4200', 'tsx_spa'],
    ['tsx_react_ap2', 'topic:react language:TypeScript license:apache-2.0 stars:3..500 archived:false fork:false size:35..4500', 'tsx_spa'],
    ['tsx_reactjs', 'topic:reactjs language:TypeScript license:mit stars:3..500 archived:false fork:false size:40..4500', 'tsx_spa'],
    ['tsx_react_app_t', 'topic:react-app language:TypeScript license:mit stars:3..500 archived:false fork:false size:40..4500', 'tsx_spa'],

    // 2. JSX SPAs (React/Preact .jsx)
    ['jsx_react_vite', 'topic:react topic:vite language:JavaScript license:mit stars:2..500 archived:false fork:false size:30..4200', 'jsx_spa'],
    ['jsx_preact', 'topic:preact language:JavaScript license:mit stars:2..400 archived:false fork:false size:25..3800', 'jsx_spa'],
    ['jsx_react_app', 'topic:react language:JavaScript license:mit editor OR game OR dashboard OR player OR planner stars:2..400 archived:false fork:false size:35..4200', 'jsx_spa'],
    ['jsx_reactjs', 'topic:reactjs language:JavaScript license:mit stars:2..400 archived:false fork:false size:30..4200', 'jsx_spa'],
    ['jsx_react_app_t', 'topic:react-app language:JavaScript license:mit stars:2..400 archived:false fork:false size:30..4200', 'jsx_spa'],

    // 3. TS Libraries (state machines, parsers, engines, stores, routers, UI primitives — great for .ts Architect & Prop RL!)
    ['ts_engine', 'language:TypeScript license:mit parser OR compiler OR interpreter stars:10..350 archived:false fork:false size:30..3500', 'ts_lib'],
    ['ts_state_store', 'language:TypeScript license:mit state-machine OR store OR scheduler stars:5..350 archived:false fork:false size:25..3500', 'ts_lib'],
    ['ts_graphics_audio', 'language:TypeScript license:mit canvas OR webgl OR audio OR physics stars:5..300 archived:false fork:false size:30..3800', 'ts_lib'],
    ['ts_lib_ap2', 'language:TypeScript license:apache-2.0 router OR validator OR query stars:4..350 archived:false fork:false size:25..3500', 'ts_lib'],

    // 4. Plain JS Libraries (.js)
    ['js_engine', 'language:JavaScript license:mit parser OR interpreter OR virtual-machine stars:8..350 archived:false fork:false size:25..3500', 'js_lib'],
    ['js_graphics', 'language:JavaScript license:mit canvas OR physics OR audio OR graph stars:8..300 archived:false fork:false size:25..3500', 'js_lib'],
    ['js_lib_bsd', 'language:JavaScript license:bsd-3-clause parser OR router OR state stars:3..350 archived:false fork:false size:20..3500', 'js_lib'],
    ['js_lib_isc', 'language:JavaScript license:isc parser OR router OR state stars:3..350 archived:false fork:false size:20..3500', 'js_lib'],

    // 5. ESM .mjs Libraries
    ['mjs_esm_1', 'topic:esm language:JavaScript license:mit stars:3..400 archived:false fork:false size:20..3000', 'mjs_lib'],
    ['mjs_esm_2', '".mjs" language:JavaScript license:mit stars:3..300 archived:false fork:false size:20..3000', 'mjs_lib'],
    ['mjs_esm_3', 'topic:esmodules language:JavaScript license:mit stars:2..400 archived:false fork:false size:20..3000', 'mjs_lib'],
    ['mjs_esm_4', 'topic:es-modules language:JavaScript license:mit stars:2..400 archived:false fork:false size:20..3000', 'mjs_lib'],

    // 6. CommonJS .cjs Libraries
    ['cjs_lib_1', '".cjs" language:JavaScript license:mit stars:2..400 archived:false fork:false size:20..3000', 'cjs_lib'],
    ['cjs_lib_2', 'topic:commonjs language:JavaScript license:mit stars:2..400 archived:false fork:false size:20..3000', 'cjs_lib'],
    ['cjs_lib_3', '".cjs" language:JavaScript license:isc stars:2..400 archived:false fork:false size:20..3000', 'cjs_lib'],
    ['cjs_lib_4', '".cjs" language:JavaScript license:apache-2.0 stars:2..400 archived:false fork:false size:20..3000', 'cjs_lib'],

    // 7. Harness-10 Component-State & Hook-Heavy Prop RL Repos (React/Preact/Vue/Solid hooks & stores)
    ['prop_react_hooks', 'topic:react-hooks language:TypeScript license:mit stars:5..400 archived:false fork:false size:25..3500', 'prop_state'],
    ['prop_solid_js', 'topic:solidjs language:TypeScript license:mit stars:3..350 archived:false fork:false size:25..3500', 'prop_state'],
    ['prop_vue3', 'topic:vue3 language:TypeScript license:mit stars:5..350 archived:false fork:false size:25..3500', 'prop_state'],
    ['prop_composables', 'topic:composables language:TypeScript license:mit stars:5..350 archived:false fork:false size:25..3500', 'prop_state'],
    ['prop_preact_sig', 'topic:preact language:TypeScript license:mit stars:2..350 archived:false fork:false size:20..3500', 'prop_state'],
  ];

  const queries = queryPack === 'v2_frontier'
    ? frontierQueries
    : (queryPack === 'v3_frontier'
      ? frontierV3Queries
      : (queryPack === 'all' ? [...frontierV3Queries, ...frontierQueries, ...defaultQueries] : defaultQueries));

  const save = () => {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify({
      count: selected.length,
      by_bucket: Object.fromEntries(bucketCounts.entries()),
      repos: selected,
    }, null, 2) + '\n', 'utf8');
  };

  const ledgerWorker = createLedgerFilterWorker({ excludeDirName, wavePrefix });
  try {
    for (const [domain, query, bucket] of queries) {
      if ((bucketCounts.get(bucket) || 0) >= (bucketTargets[bucket] || 0)) continue;
      const rawItems = await searchGithubRepos(query, {
        perPage: smokeMode ? 25 : 80,
        startPage: searchStartPage,
        pages: searchPages,
        sort: searchSort,
      });
      const preFiltered = [];
      for (const it of rawItems) {
        if (!it || it.fork || it.archived || it.disabled || it.is_template) continue;
        const fn = String(it.full_name || '');
        if (!fn || pickedLower.has(fn.toLowerCase())) continue;
        const [owner, nameOnly] = fn.split('/');
        if (!owner || !nameOnly || (ownerCounts.get(owner.toLowerCase()) || 0) >= 2) continue;
        const lic = String(it.license?.spdx_id || '').toLowerCase();
        if (!ALLOWED_LICENSES.has(lic)) continue;
        if (BAD_NAME_RE.test(nameOnly) || BAD_DESC_RE.test(String(it.description || ''))) continue;
        preFiltered.push(it);
      }
      const freshSet = await ledgerWorker.filter(
        preFiltered.map((it) => it.full_name),
        selected.map((r) => r.full_name),
      );
      console.log(`[w89-disc] query(${domain}/${bucket}): raw=${rawItems.length} pre=${preFiltered.length} fresh=${freshSet.size} (bucket=${bucketCounts.get(bucket) || 0}/${bucketTargets[bucket]})`);

      for (const it of preFiltered) {
        if ((bucketCounts.get(bucket) || 0) >= (bucketTargets[bucket] || 0)) break;
        const fn = it.full_name;
        if (!freshSet.has(fn) || pickedLower.has(fn.toLowerCase())) continue;
        const info = await inspectGithubRepo(fn, bucket);
        if (!info) continue;
        info.domain = domain;
        info.stars = Number(it.stargazers_count || 0);
        info.license = String(it.license?.spdx_id || '').toLowerCase();
        info.language = String(it.language || '');
        info.size_kb = Number(it.size || 0);
        selected.push(info);
        pickedLower.add(fn.toLowerCase());
        const own = fn.split('/')[0].toLowerCase();
        ownerCounts.set(own, (ownerCounts.get(own) || 0) + 1);
        bucketCounts.set(bucket, (bucketCounts.get(bucket) || 0) + 1);
        console.log(`  + [${selected.length}] ${bucket} ${fn} (fw=${info.framework}, dir=${info.src_dir}, entries=${info.entry_files.slice(0, 2).join(',')}, lic=${info.license})`);
        if (selected.length >= targetTotal) break;
      }
      save();
      if (selected.length >= targetTotal) break;
      sleepSync(1500);
    }
  } finally {
    ledgerWorker.close();
  }
  save();
  return selected;
}

// ===================== Path Aliases, Real Entries & STRICT Real HTML Context =====================
function loadTsPathAliases(cloneDir, srcRoot) {
  const aliases = [
    { prefix: '@/', target: srcRoot },
    { prefix: '~/', target: srcRoot },
  ];
  const seenPrefixes = new Set(aliases.map((a) => a.prefix));
  const baseUrlFallbacks = [];
  const seenBaseDirs = new Set();
  for (const cfgName of ['tsconfig.json', 'tsconfig.app.json', 'jsconfig.json']) {
    const p = path.join(cloneDir, cfgName);
    if (!fs.existsSync(p)) continue;
    try {
      const stripped = fs.readFileSync(p, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '')
        .replace(/,\s*([}\]])/g, '$1');
      const cfg = JSON.parse(stripped);
      const co = cfg?.compilerOptions || {};
      const base = path.resolve(cloneDir, co.baseUrl || '.');
      for (const [k, vals] of Object.entries(co.paths || {})) {
        if (!Array.isArray(vals) || !vals.length) continue;
        if (k.endsWith('/*') && String(vals[0]).endsWith('/*')) {
          const prefix = k.slice(0, -1);
          const target = path.resolve(base, String(vals[0]).slice(0, -1));
          if (target.startsWith(cloneDir) && !seenPrefixes.has(prefix)) {
            seenPrefixes.add(prefix);
            aliases.push({ prefix, target });
          }
        }
      }
      // Support `compilerOptions.baseUrl` even when `paths` is absent: expose immediate
      // non-vendor subdirectories (for both esbuild and Webpack) plus a bare root fallback.
      if (typeof co.baseUrl === 'string' && co.baseUrl.trim() && base.startsWith(cloneDir) && !seenBaseDirs.has(base)) {
        seenBaseDirs.add(base);
        try {
          if (fs.existsSync(base) && fs.statSync(base).isDirectory()) {
            for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
              if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
              const prefix = `${entry.name}/`;
              if (!seenPrefixes.has(prefix)) {
                seenPrefixes.add(prefix);
                baseUrlFallbacks.push({ prefix, target: path.join(base, entry.name) });
              }
            }
          }
        } catch {}
        baseUrlFallbacks.push({ prefix: '', target: base, isBaseUrl: true });
      }
    } catch {}
  }
  return [...aliases, ...baseUrlFallbacks];
}

function resolveFileWithExtensions(basePath) {
  const exts = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json'];
  for (const e of exts) {
    const cand = basePath + e;
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
  }
  if (fs.existsSync(basePath) && fs.statSync(basePath).isDirectory()) {
    for (const idx of ['index.ts', 'index.tsx', 'index.js', 'index.jsx', 'index.mjs', 'index.cjs']) {
      const cand = path.join(basePath, idx);
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
    }
  }
  return null;
}

function makeExtPlugin(cloneDir, srcRoot) {
  const aliases = loadTsPathAliases(cloneDir, srcRoot);
  return {
    name: 'ext-bare-with-aliases',
    setup(build) {
      build.onResolve({
        filter: /(?:\.(?:css|scss|sass|less|styl|svg|png|jpg|jpeg|gif|webp|avif|bmp|tiff?|ico|woff2?|ttf|eot|wasm|mp3|wav|ogg|mp4|webm|glsl|wgsl|vert|frag|txt|md|yaml|yml|toml|csv|xml|html|pdf|glb|gltf|obj|mtl|hdr|exr|bin)(\?.*)?|\?(?:raw|url|worker|sharedworker|inline|react))$/i,
      }, (args) => ({
        path: args.path,
        external: true,
      }));
      build.onResolve({ filter: /^[^./]/ }, (args) => {
        if (args.kind === 'entry-point' || path.isAbsolute(args.path) || args.path.startsWith('#')) return null;
        for (const al of aliases) {
          if (args.path.startsWith(al.prefix)) {
            const rel = args.path.slice(al.prefix.length);
            const resolved = resolveFileWithExtensions(path.join(al.target, rel));
            if (resolved) return { path: resolved };
          }
        }
        return { path: args.path, external: true };
      });
    },
  };
}

/**
 * Extract ONLY real upstream `index.html` when the repo actually has one.
 * ZERO fabricated/synthetic HTML, ZERO synthetic `<main id="app-root">`, ZERO fake `.example` URLs!
 * Pure libraries without `index.html` receive empty `rawHtml: ''`, `domSummary: ''`, `pageUrl: ''`.
 */
function extractStrictRealSpaContext(cloneDir, rinfo, slug) {
  let rawHtml = '';
  let htmlScriptEntry = null;
  for (const relHtml of ['index.html', 'public/index.html']) {
    const hp = path.join(cloneDir, relHtml);
    if (fs.existsSync(hp) && fs.statSync(hp).isFile()) {
      try {
        rawHtml = fs.readFileSync(hp, 'utf8');
        break;
      } catch {}
    }
  }

  let domSummary = '';
  if (rawHtml) {
    for (const m of rawHtml.matchAll(/<script[^>]*\ssrc\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
      const srcAttr = String(m[1] || '').trim();
      if (!srcAttr || /^https?:\/\//i.test(srcAttr)) continue;
      const cleanRel = srcAttr.replace(/^\/+/, '').replace(/^\.\//, '');
      const abs = path.join(cloneDir, cleanRel);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        htmlScriptEntry = abs;
        break;
      }
    }
    // Clean real upstream HTML (strip comments, inline styles/scripts, data URLs; keep real tags verbatim)
    domSummary = rawHtml
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<svg[^>]*>[\s\S]*?<\/svg>/gi, '<svg/>')
      .replace(/<script([^>]*\ssrc=[^>]*)>[\s\S]*?<\/script>/gi, '<script$1></script>')
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/data:[^"'\s]{40,}/gi, 'data:...')
      .replace(/[^\x09\x0a\x0d\x20-\x7e]+/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n\s*\n+/g, '\n')
      .trim()
      .slice(0, 1200);
  }

  // Only real homepage URL from package.json (never synthesize fake URLs)
  let pageUrl = '';
  if (rawHtml) {
    const pkgPath = path.join(cloneDir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pj = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        const hp = String(pj.homepage || '').trim();
        if (/^https?:\/\/[a-z0-9.-]+\.[a-z]{2,}/i.test(hp) && !/github\.com/i.test(hp)) {
          pageUrl = hp.slice(0, 120);
        }
      } catch {}
    }
  }

  return {
    hasRealHtml: Boolean(rawHtml),
    rawHtml: domSummary,
    domSummary,
    pageUrl,
    htmlScriptEntry,
    fullName: rinfo.full_name || slug,
  };
}

/** Find ONLY genuine repo entry points — ZERO synthetic barrels! */
function findRealEntryCandidates(cloneDir, srcRoot, rinfo, spaCtx) {
  const entries = [];
  const pushIfFile = (p) => {
    if (!p) return;
    const abs = path.resolve(p);
    if (abs.startsWith(cloneDir) && fs.existsSync(abs) && fs.statSync(abs).isFile() && !entries.includes(abs)) {
      entries.push(abs);
    }
  };

  if (spaCtx?.htmlScriptEntry) pushIfFile(spaCtx.htmlScriptEntry);

  const pkgPath = path.join(cloneDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pj = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const cands = [pj.source, pj.module, pj.main];
      if (pj.exports && typeof pj.exports === 'object') {
        const dot = pj.exports['.'];
        if (typeof dot === 'string') cands.push(dot);
        else if (dot && typeof dot === 'object') cands.push(dot.import, dot.require, dot.default, dot.source);
      }
      for (const c of cands) {
        if (typeof c !== 'string' || !c) continue;
        if (/(?:^|\/)(?:dist|build|out)\//i.test(c)) continue;
        if (!/\.(?:ts|tsx|js|jsx|mjs|cjs)$/i.test(c)) continue;
        pushIfFile(path.join(cloneDir, c));
      }
    } catch {}
  }

  for (const ef of (rinfo.entry_files || [])) pushIfFile(path.join(srcRoot, ef));
  const stdNames = spaCtx?.hasRealHtml
    ? ['main.tsx', 'main.ts', 'main.jsx', 'main.js', 'index.tsx', 'index.ts', 'index.jsx', 'index.js', 'App.tsx', 'App.jsx', 'App.ts', 'App.js']
    : ['index.ts', 'index.tsx', 'index.js', 'index.mjs', 'index.cjs', 'index.jsx', 'main.ts', 'main.js', 'main.mjs', 'main.cjs', 'mod.ts', 'app.js'];
  for (const nm of stdNames) pushIfFile(path.join(srcRoot, nm));

  return entries;
}

// ===================== Source-Map Normalization & Multi-Ext Detection =====================
const STRIP_WRAPPER_DIRS_RE = /^(?:src|lib|esm|es|dist|cjs|build|pkg|package|work|tmp|source|packages\/[^/]+)\//i;

function stripWrapperDirs(rel) {
  let s = String(rel || '');
  while (STRIP_WRAPPER_DIRS_RE.test(s)) s = s.replace(STRIP_WRAPPER_DIRS_RE, '');
  return s.split('/').filter((p) => p && !/^(?:pkg|package|work|tmp)$/i.test(p)).join('/');
}

function normalizeMapSources(map, mapDir, cloneDir) {
  const normSources = (map.sources || []).map((s) => {
    const cleaned = String(s || '').replace(/\\/g, '/').replace(/^webpack:\/\/[^/]*\//i, '');
    if (cleaned.startsWith('webpack/') || cleaned.startsWith('virtual:') || cleaned.startsWith('\0')) return cleaned;
    const abs = path.resolve(mapDir, cleaned);
    if (abs.startsWith(cloneDir)) return path.relative(cloneDir, abs).replace(/\\/g, '/');
    return cleaned.replace(/^(\.\.\/)+/, '').replace(/^tmp\/[^/]+\//, '');
  });
  return { ...map, sources: normSources };
}

/**
 * Detect the repo's ACTUAL real target file extension (`.js`, `.mjs`, `.cjs`, `.ts`, `.tsx`, `.jsx`)
 * directly from non-vendor source-map `sources` (never inventing an extension absent from the repo!).
 */
function detectRepoTargetExt(map, fallbackExt = '.js') {
  const counts = new Map();
  let total = 0;
  for (const raw of (map.sources || [])) {
    const s = String(raw || '').replace(/\\/g, '/');
    if (!s || s.includes('node_modules/') || s.startsWith('webpack/') || s.startsWith('virtual:') || s.startsWith('\0') || FORBIDDEN_BARREL_RE.test(s)) {
      continue;
    }
    const m = /\.(tsx|ts|jsx|mjs|cjs|js)$/i.exec(s);
    if (!m) continue;
    const ext = `.${m[1].toLowerCase()}`;
    if (!ALLOWED_EXTS.has(ext)) continue;
    counts.set(ext, (counts.get(ext) || 0) + 1);
    total++;
  }
  if (!total) return ALLOWED_EXTS.has(fallbackExt) ? fallbackExt : '.js';
  // Prefer specialized actual repo extensions when meaningfully represented in real repo files
  if ((counts.get('.tsx') || 0) >= 2 && (counts.get('.tsx') || 0) >= total * 0.30) return '.tsx';
  if ((counts.get('.jsx') || 0) >= 2 && (counts.get('.jsx') || 0) >= total * 0.30) return '.jsx';
  if ((counts.get('.mjs') || 0) >= 2 && (counts.get('.mjs') || 0) >= total * 0.35) return '.mjs';
  if ((counts.get('.cjs') || 0) >= 2 && (counts.get('.cjs') || 0) >= total * 0.35) return '.cjs';
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  return ranked[0]?.[0] || '.js';
}

/** Deterministic 0..99 FNV-1a bucket for a repo identifier. */
function deterministicRepoPct(key) {
  const s = String(key || '');
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 100;
}

/**
 * Resolve training target extension: deterministically assign `.js` to ~45% of TypeScript-authored
 * repos (`ts_lib`, `tsx_spa`, or `.ts`/`.tsx` source-map extensions) so Athelas obeys the
 * requested prompt extension instead of overfitting a spurious `TS => .ts` prior.
 */
function resolveTrainingTargetExt(detectedExt, repoKey, rinfo = {}) {
  const baseExt = ALLOWED_EXTS.has(detectedExt) ? detectedExt : '.js';
  const isTsAuthored = (
    rinfo?.bucket === 'ts_lib'
    || rinfo?.bucket === 'tsx_spa'
    || rinfo?.arch_kind === 'ts_lib'
    || baseExt === '.ts'
    || baseExt === '.tsx'
  );
  if (isTsAuthored && (baseExt === '.ts' || baseExt === '.tsx') && deterministicRepoPct(repoKey) < 45) {
    return '.js';
  }
  return baseExt;
}

function normalizeGtSourcePath(rawSource, { ext = '.js' } = {}) {
  let s = String(rawSource || '').trim().replace(/\\/g, '/');
  if (!s) return null;
  s = s.replace(/^webpack:\/\/[^/]*\//i, '').replace(/^file:\/\/\//i, '');
  while (s.startsWith('../')) s = s.slice(3);
  while (s.startsWith('./')) s = s.slice(2);
  if (
    s.startsWith('webpack/')
    || s.includes('entry_wrap.js')
    || FORBIDDEN_BARREL_RE.test(s)
    || s.startsWith('virtual:')
    || s.startsWith('\0')
  ) {
    return null;
  }
  if (s.includes('node_modules/')) {
    const idx = s.lastIndexOf('node_modules/');
    return { path: sanitizeModulePath(`src/vendor/${s.slice(idx + 'node_modules/'.length)}`, { ext }), isVendor: true };
  }
  s = stripWrapperDirs(s);
  if (!s) return null;
  return { path: sanitizeModulePath(`src/${s}`, { ext }), isVendor: false };
}

function countNonVendorDirs(map, ext = '.js') {
  const dirs = new Set();
  for (const s of (map.sources || [])) {
    const norm = normalizeGtSourcePath(s, { ext });
    if (norm && !norm.isVendor) {
      const p = norm.path.replace(/^src\//, '').split('/');
      if (p.length >= 2) dirs.add(p[0]);
    }
  }
  return [...dirs].sort();
}

function shippedAssetExt(targetExt) {
  if (targetExt === '.mjs') return '.mjs';
  if (targetExt === '.cjs') return '.cjs';
  return '.js';
}

// ===================== Clean Real-Entry Bundlers (Part A) =====================
async function bundleWithEsbuild(entryPath, cloneDir, srcRoot, tmpOut, slug, spaCtx) {
  const outJs = path.join(tmpOut, `${slug}.esbuild.js`);
  await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    minify: true,
    jsx: 'automatic',
    loader: { '.js': 'jsx', '.mjs': 'jsx', '.cjs': 'jsx' },
    sourcemap: 'external',
    sourcesContent: true,
    format: 'esm',
    target: 'es2020',
    plugins: [makeExtPlugin(cloneDir, srcRoot)],
    outfile: outJs,
    logLevel: 'silent',
  });
  const code = stripSmComment(fs.readFileSync(outJs, 'utf8'));
  const map = normalizeMapSources(JSON.parse(fs.readFileSync(outJs + '.map', 'utf8')), tmpOut, cloneDir);
  const targetExt = detectRepoTargetExt(map, '.js');
  const dirs = countNonVendorDirs(map, targetExt);
  if (code.length >= MIN_BUNDLE_BYTES && code.length <= MAX_BUNDLE_BYTES && dirs.length >= MIN_GT_DIRS) {
    return {
      filename: `dist/${repoShortName(spaCtx?.fullName || slug)}/bundle${shippedAssetExt(targetExt)}`,
      targetExt,
      code,
      map,
      dirs,
      bundler: 'esbuild',
      html: spaCtx?.hasRealHtml ? spaCtx.domSummary : '',
      domSummary: spaCtx?.hasRealHtml ? spaCtx.domSummary : '',
      pageUrl: spaCtx?.pageUrl || '',
      siblingBundles: [],
    };
  }
  return null;
}

async function bundleWithEsbuildTerser(entryPath, cloneDir, srcRoot, tmpOut, slug, spaCtx) {
  const unminJs = path.join(tmpOut, `${slug}.unmin.js`);
  await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    minify: false,
    jsx: 'automatic',
    loader: { '.js': 'jsx', '.mjs': 'jsx', '.cjs': 'jsx' },
    sourcemap: 'external',
    sourcesContent: true,
    format: 'esm',
    target: 'es2020',
    plugins: [makeExtPlugin(cloneDir, srcRoot)],
    outfile: unminJs,
    logLevel: 'silent',
  });
  const unminCode = stripSmComment(fs.readFileSync(unminJs, 'utf8'));
  const unminMap = normalizeMapSources(JSON.parse(fs.readFileSync(unminJs + '.map', 'utf8')), tmpOut, cloneDir);
  if (unminCode.length < 3000 || unminCode.length > 260_000) return null;

  const targetExt = detectRepoTargetExt(unminMap, '.js');
  const tRes = await terserMinify(
    { 'bundle.unmin.js': unminCode },
    {
      module: true,
      compress: { passes: 2, sequences: true, booleans: true, conditionals: true },
      mangle: { toplevel: true },
      format: { comments: false },
      sourceMap: { content: unminMap, includeSources: true, filename: `${slug}.terser.js` },
    },
  );
  const code = stripSmComment(tRes.code || '');
  const map = JSON.parse(tRes.map);
  if (!map.sourcesContent || map.sourcesContent.some((x) => typeof x !== 'string')) {
    const lk = new Map();
    (unminMap.sources || []).forEach((s, i) => lk.set(s, unminMap.sourcesContent?.[i]));
    map.sourcesContent = (map.sources || []).map((s, i) => map.sourcesContent?.[i] ?? lk.get(s) ?? null);
  }
  const dirs = countNonVendorDirs(map, targetExt);
  if (code.length >= MIN_BUNDLE_BYTES && code.length <= MAX_BUNDLE_BYTES && dirs.length >= MIN_GT_DIRS) {
    return {
      filename: `dist/${repoShortName(spaCtx?.fullName || slug)}/app${shippedAssetExt(targetExt)}`,
      targetExt,
      code,
      map,
      dirs,
      bundler: 'esbuild_terser',
      html: spaCtx?.hasRealHtml ? spaCtx.domSummary : '',
      domSummary: spaCtx?.hasRealHtml ? spaCtx.domSummary : '',
      pageUrl: spaCtx?.pageUrl || '',
      siblingBundles: [],
    };
  }
  return null;
}

function buildTranspiledJsMirror(cloneDir, mirrorDir) {
  const origExtByMirrorRel = new Map();
  function walk(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || SKIP_DIRS.has(e.name.toLowerCase())) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(full);
      } else if (/\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(e.name) && !e.name.endsWith('.d.ts')) {
        const rel = path.relative(cloneDir, full).replace(/\\/g, '/');
        const origExt = path.extname(e.name).toLowerCase();
        const destRel = rel.replace(/\.(?:tsx|ts|jsx)$/, '.js');
        const destFull = path.join(mirrorDir, destRel);
        fs.mkdirSync(path.dirname(destFull), { recursive: true });
        try {
          const raw = fs.readFileSync(full, 'utf8');
          const extKey = origExt.slice(1);
          const loader = (extKey === 'mjs' || extKey === 'cjs') ? 'js' : extKey;
          const tr = esbuild.transformSync(raw, { loader, jsx: 'automatic', target: 'es2020', format: 'esm' });
          fs.writeFileSync(destFull, tr.code, 'utf8');
          origExtByMirrorRel.set(destRel, rel);
        } catch {}
      } else if (e.name.endsWith('.json') && e.name !== 'package-lock.json') {
        const rel = path.relative(cloneDir, full);
        const destFull = path.join(mirrorDir, rel);
        fs.mkdirSync(path.dirname(destFull), { recursive: true });
        try { fs.copyFileSync(full, destFull); } catch {}
      }
    }
  }
  walk(cloneDir);
  return origExtByMirrorRel;
}

function runWebpackBundle(entryPath, contextDir, outDir, assetName, wpAliases) {
  fs.mkdirSync(outDir, { recursive: true });
  const aliasPrefixes = Object.keys(wpAliases || {});
  return new Promise((resolve, reject) => {
    const compiler = webpack({
      mode: 'production',
      context: contextDir,
      entry: entryPath,
      output: { path: outDir, filename: assetName },
      devtool: 'source-map',
      externals: [({ request }, cb) => {
        if (request && aliasPrefixes.some((p) => request === p || request.startsWith(p + '/'))) {
          return cb();
        }
        if (request && /\.(css|scss|sass|less|styl|svg|png|jpg|jpeg|gif|webp|ico|woff2?|ttf|eot|wasm|mp3|wav)(\?.*)?$/i.test(request)) {
          return cb(null, 'var globalThis.__sm_asset__');
        }
        if (request && /^[^./]/.test(request) && !path.isAbsolute(request)) {
          return cb(null, 'var globalThis.__sm_ext__');
        }
        return cb();
      }],
      resolve: {
        alias: wpAliases || {},
        extensions: ['.js', '.mjs', '.cjs', '.jsx', '.json'],
        extensionAlias: { '.js': ['.js'], '.ts': ['.js'], '.tsx': ['.js'], '.jsx': ['.js'], '.mjs': ['.mjs', '.js'], '.cjs': ['.cjs', '.js'] },
      },
      optimization: {
        minimize: true,
        mangleExports: 'size',
        concatenateModules: false,
        usedExports: false,
      },
    });
    compiler.run((err, stats) => {
      compiler.close(() => {});
      if (err) return reject(err);
      if (stats?.hasErrors()) return reject(new Error(stats.toJson({ errors: true }).errors?.[0]?.message || 'webpack error'));
      const outJs = path.join(outDir, assetName);
      const outMap = outJs + '.map';
      if (!fs.existsSync(outJs) || !fs.existsSync(outMap)) return reject(new Error('webpack missing output'));
      const code = stripSmComment(fs.readFileSync(outJs, 'utf8'));
      const map = JSON.parse(fs.readFileSync(outMap, 'utf8'));
      resolve({ code, map });
    });
  });
}

async function bundleWithWebpack5(entryPath, cloneDir, srcRoot, tmpOut, slug, spaCtx) {
  const mirrorDir = path.join(tmpOut, 'wp_mirror');
  const wpOut = path.join(tmpOut, 'wp_out');
  fs.mkdirSync(mirrorDir, { recursive: true });
  const origRelMap = buildTranspiledJsMirror(cloneDir, mirrorDir);
  const relEntry = path.relative(cloneDir, entryPath).replace(/\\/g, '/').replace(/\.(?:tsx|ts|jsx)$/, '.js');
  const mirrorEntry = path.join(mirrorDir, relEntry);
  if (!fs.existsSync(mirrorEntry)) return null;

  const wpAliases = {};
  for (const al of loadTsPathAliases(cloneDir, srcRoot)) {
    const key = al.prefix.replace(/\/$/, '');
    if (!key) continue;
    const relTarget = path.relative(cloneDir, al.target);
    wpAliases[key] = path.join(mirrorDir, relTarget);
  }

  const assetName = `${slug}.webpack5.js`;
  const { code, map: rawMap } = await runWebpackBundle(mirrorEntry, mirrorDir, wpOut, assetName, wpAliases);
  const map = normalizeMapSources(rawMap, wpOut, mirrorDir);
  // Restore real repo extensions (.ts/.tsx/.jsx) onto map.sources from the mirror map!
  map.sources = (map.sources || []).map((s) => origRelMap.get(s) || s);
  const targetExt = detectRepoTargetExt(map, '.js');
  const dirs = countNonVendorDirs(map, targetExt);
  if (code.length >= MIN_BUNDLE_BYTES && code.length <= MAX_BUNDLE_BYTES && dirs.length >= MIN_GT_DIRS) {
    return {
      filename: `dist/${repoShortName(spaCtx?.fullName || slug)}/main${shippedAssetExt(targetExt)}`,
      targetExt,
      code,
      map,
      dirs,
      bundler: 'webpack5',
      html: spaCtx?.hasRealHtml ? spaCtx.domSummary : '',
      domSummary: spaCtx?.hasRealHtml ? spaCtx.domSummary : '',
      pageUrl: spaCtx?.pageUrl || '',
      siblingBundles: [],
    };
  }
  return null;
}

async function bundleRepoForArchitect(cloneDir, rinfo, slug, preferredBundler) {
  const srcRoot = path.join(cloneDir, rinfo.src_dir || 'src');
  if (!fs.existsSync(srcRoot)) return null;
  const spaCtx = extractStrictRealSpaContext(cloneDir, rinfo, slug);
  const entries = findRealEntryCandidates(cloneDir, srcRoot, rinfo, spaCtx);
  if (!entries.length) return null;

  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'w89a_out_'));
  try {
    const order = preferredBundler === 'webpack5'
      ? ['webpack5', 'esbuild_terser', 'esbuild']
      : preferredBundler === 'esbuild_terser'
        ? ['esbuild_terser', 'esbuild']
        : ['esbuild', 'esbuild_terser'];
    for (const bName of order) {
      for (const entryPath of entries) {
        try {
          let b = null;
          if (bName === 'webpack5') b = await bundleWithWebpack5(entryPath, cloneDir, srcRoot, tmpOut, slug, spaCtx);
          else if (bName === 'esbuild_terser') b = await bundleWithEsbuildTerser(entryPath, cloneDir, srcRoot, tmpOut, slug, spaCtx);
          else if (bName === 'esbuild') b = await bundleWithEsbuild(entryPath, cloneDir, srcRoot, tmpOut, slug, spaCtx);
          if (b && ALLOWED_BUNDLERS.has(b.bundler)) return b;
        } catch {}
      }
    }
    return null;
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
}

// ===================== Part A: Architect GT Extraction with Multi-Ext + subgroup_ids =====================
function sanitizeAsciiEnglish(str) {
  return String(str || '')
    .replace(/[\u2013\u2014\u2212]/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\u2026/g, '...')
    .replace(/[^\x20-\x7e]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isCleanEnglishSummary(str) {
  if (typeof str !== 'string') return false;
  const s = str.trim();
  if (s.length < 16 || s.length > 220) return false;
  if (/[^\x20-\x7e]/.test(s)) return false;
  if (!/[a-zA-Z]{3,}/.test(s)) return false;
  if (isLikelyNonEnglishText(s)) return false;
  return true;
}

function allPlanSummariesEnglish(plan) {
  if (!plan || typeof plan !== 'object') return false;
  let cnt = 0;
  for (const v of Object.values(plan.rename || {})) {
    if (!isCleanEnglishSummary(v?.summary)) return false;
    cnt++;
  }
  for (const sp of (plan.split || [])) {
    for (const g of (sp?.groups || [])) {
      if (!isCleanEnglishSummary(g?.summary)) return false;
      cnt++;
    }
  }
  for (const v of Object.values(plan.subsystems || {})) {
    if (!isCleanEnglishSummary(v?.summary)) return false;
    cnt++;
  }
  return cnt > 0;
}

function extractGroundedSummary(gtPath, sourceContent, modMeta) {
  if (typeof sourceContent === 'string' && sourceContent.trim()) {
    const docMatch = sourceContent.slice(0, 600).match(/\/\*\*([\s\S]{15,280}?)\*\//);
    if (docMatch) {
      const raw = docMatch[1].replace(/^\s*\*\s?/gm, ' ').replace(/@\w+[\s\S]*$/g, '').replace(/\s+/g, ' ').trim();
      const norm = sanitizeAsciiEnglish(raw);
      if (
        norm.length >= 18
        && norm.length <= 180
        && !/copyright|license|mit\b|apache/i.test(norm)
        && !isLikelyNonEnglishText(raw)
        && !isLikelyNonEnglishText(norm)
        && /[a-zA-Z]{3,}/.test(norm)
      ) {
        return norm.endsWith('.') ? norm : `${norm}.`;
      }
    }
  }
  const rel = String(gtPath || '').replace(/^src\//, '').replace(/\.(?:m?js|cjs|jsx|ts|tsx)$/i, '');
  const parts = rel.split('/').filter(Boolean);
  const area = sanitizeAsciiEnglish(parts.length >= 2 ? parts.slice(0, -1).join(' / ').replace(/[-_]/g, ' ') : 'application') || 'application';
  const leaf = sanitizeAsciiEnglish((parts[parts.length - 1] || 'module').replace(/[-_]/g, ' ')) || 'module';
  const clues = modMeta?.clues || {};
  const exps = (modMeta?.exports || []).map(sanitizeAsciiEnglish).filter((e) => e.length >= 3 && !/^_m\d+$/i.test(e)).slice(0, 3);
  const eps = (clues.endpoints || []).map(sanitizeAsciiEnglish).filter(Boolean).slice(0, 2);
  const comps = (clues.componentNames || []).map(sanitizeAsciiEnglish).filter(Boolean).slice(0, 2);
  if (eps.length) return `Handles ${area} ${leaf} requests against ${eps.join(', ')}.`;
  if (comps.length) return `Implements ${area} ${leaf} UI behavior for ${comps.join(', ')}.`;
  if (exps.length) return `Provides ${area} ${leaf} functionality exporting ${exps.join(', ')}.`;
  return `Implements ${area} ${leaf} logic and internal helpers.`;
}

function mapUnitsToGtFiles(shippedCode, liftedCode, smapJson, modules, { ext = '.js' } = {}) {
  const trace = new TraceMap(smapJson);
  const shipLines = buildLineIndex(shippedCode);
  const shipToks = lexJs(shippedCode);
  const liftToks = lexJs(liftedCode);
  if (!shipToks?.length || !liftToks?.length) return { unitGtPaths: {}, unitGtVendor: {}, sourceContentByNorm: {} };

  const pairs = alignTokens(liftToks, shipToks);
  const anchors = [];
  for (const [li, si] of pairs) {
    const lt = liftToks[li];
    const st = shipToks[si];
    if (lt && st && Number.isInteger(lt.start) && Number.isInteger(st.start)) anchors.push([lt.start, st.start]);
  }
  anchors.sort((a, b) => a[0] - b[0]);

  const sourceContentByNorm = {};
  const rawSources = smapJson.sources || [];
  const rawContents = smapJson.sourcesContent || [];
  for (let i = 0; i < rawSources.length; i++) {
    const norm = normalizeGtSourcePath(rawSources[i], { ext });
    if (norm && typeof rawContents[i] === 'string' && !sourceContentByNorm[norm.path]) {
      sourceContentByNorm[norm.path] = rawContents[i];
    }
  }

  const lookupShipped = (liftOff) => {
    if (!anchors.length) return -1;
    let lo = 0;
    let hi = anchors.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (anchors[mid][0] < liftOff) lo = mid + 1;
      else hi = mid;
    }
    return anchors[lo]?.[1] ?? -1;
  };

  const unitGtPaths = {};
  const unitGtVendor = {};
  for (const m of modules) {
    for (const sl of (m.slots || [])) {
      const uid = sl.unitId;
      if (!uid || !Number.isInteger(sl.start) || !Number.isInteger(sl.end)) continue;
      const votes = new Map();
      const vendorVotes = new Map();
      const span = Math.max(1, sl.end - sl.start);
      for (let k = 0; k < 7; k++) {
        const lPos = sl.start + Math.floor((span * k) / 7);
        const sPos = lookupShipped(lPos);
        if (sPos < 0 || sPos >= shippedCode.length) continue;
        const orig = originalPositionFor(trace, offsetToLineCol(shipLines, sPos));
        if (!orig?.source) continue;
        const norm = normalizeGtSourcePath(orig.source, { ext });
        if (!norm) continue;
        votes.set(norm.path, (votes.get(norm.path) || 0) + 1);
        vendorVotes.set(norm.path, norm.isVendor);
      }
      if (votes.size) {
        const best = [...votes.entries()].sort((a, b) => b[1] - a[1])[0][0];
        unitGtPaths[uid] = best;
        unitGtVendor[uid] = Boolean(vendorVotes.get(best));
      }
    }
  }
  return { unitGtPaths, unitGtVendor, sourceContentByNorm };
}

/**
 * Synthesize GT Architect plan supporting:
 *   1. Multi-ext paths matching `ext` (`.js`, `.mjs`, `.cjs`, `.ts`, `.tsx`, `.jsx`)
 *   2. `subgroup_ids` (`sg0`, `sg1`, ...) in split targets whenever `m.candidateSubgroups`
 *      partition the module cleanly along GT boundaries!
 *   3. Fallback explicit `unit_ids` strictly capped to aliases present in `sample_units`.
 */
function synthesizeGroundTruthPlan(modules, unitGtPaths, unitGtVendor, sourceContentByNorm, { ext = '.js', allowSplit = true, allowMerge = true } = {}) {
  const { idToAlias, subgroupToUnits } = buildUnitAliasTables(modules);
  const toAlias = (uid) => idToAlias.get(uid) || uid;
  const nonLib = modules.filter((m) => !m.library);
  const rename = {};
  const merge = [];
  const split = [];
  const usedPaths = new Set(modules.filter((m) => m.library).map((m) => m.path));
  let usedSubgroupSplit = false;

  const modAnalysis = new Map();
  for (const m of nonLib) {
    const byGt = new Map();
    for (const uid of (m.unitIds || [])) {
      const gt = unitGtPaths[uid];
      if (!gt) continue;
      if (!byGt.has(gt)) byGt.set(gt, []);
      byGt.get(gt).push(uid);
    }
    const ranked = [...byGt.entries()].sort((a, b) => b[1].length - a[1].length);
    const majPath = ranked[0]?.[0] || null;
    const majCount = ranked[0]?.[1]?.length || 0;
    const totalMapped = [...byGt.values()].reduce((s, a) => s + a.length, 0);
    modAnalysis.set(m.id, { mod: m, byGt, ranked, majPath, majCount, totalMapped });
  }

  const splitModIds = new Set();
  if (allowSplit) {
    for (const m of nonLib) {
      const info = modAnalysis.get(m.id);
      if (!info || info.ranked.length < 2 || (m.unitIds || []).length < 4) continue;

      // Option 1: Try `subgroup_ids` (`sg0`, `sg1`, ...) when `candidateSubgroups` exist!
      let emittedViaSubgroups = false;
      if (Array.isArray(m.candidateSubgroups) && m.candidateSubgroups.length >= 2) {
        const modSgs = [];
        for (const [k, fullList] of subgroupToUnits.entries()) {
          if (!k.startsWith(`${m.id}:sg`)) continue;
          const sgAlias = k.slice(m.id.length + 1);
          const votes = new Map();
          for (const uid of fullList) {
            const gt = unitGtPaths[uid];
            if (!gt || unitGtVendor[uid]) continue;
            votes.set(gt, (votes.get(gt) || 0) + 1);
          }
          if (!votes.size) continue;
          const rankedSg = [...votes.entries()].sort((a, b) => b[1] - a[1]);
          const bestFile = rankedSg[0][0];
          const purity = rankedSg[0][1] / Math.max(1, fullList.filter((u) => unitGtPaths[u]).length);
          const parts = bestFile.replace(/^src\//, '').split('/').filter(Boolean);
          const bestDir = parts.length >= 2 ? parts[0] : 'core';
          modSgs.push({ sgAlias, fullList, bestFile, bestDir, purity });
        }

        // Group subgroups by GT file (or GT dir if > 6 files)
        const byFile = new Map();
        for (const sg of modSgs) {
          if (!byFile.has(sg.bestFile)) byFile.set(sg.bestFile, []);
          byFile.get(sg.bestFile).push(sg);
        }
        let sgGroups = null;
        if (byFile.size >= 2 && byFile.size <= 6) {
          sgGroups = [...byFile.entries()].map(([gtPath, sgs]) => ({
            gtPath,
            sgAliases: sgs.map((x) => x.sgAlias),
            puritySum: sgs.reduce((acc, x) => acc + x.purity, 0) / sgs.length,
            unitCount: sgs.reduce((acc, x) => acc + x.fullList.length, 0),
          }));
        } else {
          const byDir = new Map();
          for (const sg of modSgs) {
            if (!byDir.has(sg.bestDir)) byDir.set(sg.bestDir, { sgs: [], fileVotes: new Map() });
            const rec = byDir.get(sg.bestDir);
            rec.sgs.push(sg);
            rec.fileVotes.set(sg.bestFile, (rec.fileVotes.get(sg.bestFile) || 0) + sg.fullList.length);
          }
          if (byDir.size >= 2 && byDir.size <= 6) {
            sgGroups = [...byDir.entries()].map(([dirKey, rec]) => {
              const topFile = [...rec.fileVotes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
              const gtPath = rec.fileVotes.size === 1 && topFile ? topFile : `src/${dirKey}/${dirKey}-core${ext}`;
              return {
                gtPath,
                sgAliases: rec.sgs.map((x) => x.sgAlias),
                puritySum: rec.sgs.reduce((acc, x) => acc + x.purity, 0) / rec.sgs.length,
                unitCount: rec.sgs.reduce((acc, x) => acc + x.fullList.length, 0),
              };
            });
          }
        }

        if (sgGroups && sgGroups.length >= 2) {
          const meanPurity = sgGroups.reduce((s, g) => s + g.puritySum, 0) / sgGroups.length;
          const coveredUnits = sgGroups.reduce((s, g) => s + g.unitCount, 0);
          if (meanPurity >= 0.60 && coveredUnits >= Math.max(3, Math.floor((m.unitIds || []).length * 0.50))) {
            const groups = sgGroups.map((g) => {
              const cleanPath = sanitizeModulePath(g.gtPath, { ext, usedPaths });
              return {
                path: cleanPath,
                summary: extractGroundedSummary(cleanPath, sourceContentByNorm[g.gtPath], m),
                subgroup_ids: g.sgAliases,
              };
            });
            split.push({ mod_id: m.id, groups });
            splitModIds.add(m.id);
            emittedViaSubgroups = true;
            usedSubgroupSplit = true;
          }
        }
      }

      if (emittedViaSubgroups) continue;

      // Option 2: Fallback explicit `unit_ids` strictly capped to aliases in `sample_units`
      const significantFiles = info.ranked.filter(([, uids]) => uids.length >= 2 && !unitGtVendor[uids[0]]);
      let chosenGroups = null;
      if (significantFiles.length >= 2 && significantFiles.length <= 6) {
        chosenGroups = significantFiles.map(([gtPath, uids]) => ({ gtPath, uids }));
      } else {
        const byDir = new Map();
        for (const [gtPath, uids] of info.ranked) {
          if (unitGtVendor[uids[0]]) continue;
          const parts = gtPath.replace(/^src\//, '').split('/').filter(Boolean);
          const dirKey = parts.length >= 2 ? parts[0] : 'core';
          if (!byDir.has(dirKey)) byDir.set(dirKey, { uids: [], files: new Map() });
          const rec = byDir.get(dirKey);
          rec.uids.push(...uids);
          rec.files.set(gtPath, (rec.files.get(gtPath) || 0) + uids.length);
        }
        const sigDirs = [...byDir.entries()].filter(([, rec]) => rec.uids.length >= 2).sort((a, b) => b[1].uids.length - a[1].uids.length);
        if (sigDirs.length >= 2 && sigDirs.length <= 6) {
          chosenGroups = sigDirs.map(([dirKey, rec]) => {
            const topFile = [...rec.files.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
            const gtPath = rec.files.size === 1 && topFile ? topFile : `src/${dirKey}/${dirKey}-core${ext}`;
            return { gtPath, uids: rec.uids };
          });
        }
      }
      if (chosenGroups && chosenGroups.length >= 2) {
        const uCnt = (m.unitIds || []).length;
        const maxSampleUnits = (uCnt >= 6 || (Number(m.charCount) || 0) >= 8000 || (m.candidateSubgroups || []).length >= 2) ? 36 : 6;
        const visibleUnitIds = new Set((m.sampleUnits || []).slice(0, maxSampleUnits).map((su) => su?.id).filter(Boolean));
        const filteredGroups = visibleUnitIds.size
          ? chosenGroups
            .map(({ gtPath, uids }) => ({ gtPath, uids: uids.filter((u) => visibleUnitIds.has(u)) }))
            .filter(({ uids }) => uids.length > 0)
          : chosenGroups;
        if (filteredGroups.length >= 2) {
          const groups = [];
          const covered = new Set();
          for (const { gtPath, uids } of filteredGroups) {
            const cleanPath = sanitizeModulePath(gtPath, { ext, usedPaths });
            uids.forEach((u) => covered.add(u));
            groups.push({
              path: cleanPath,
              summary: extractGroundedSummary(cleanPath, sourceContentByNorm[gtPath], m),
              unit_ids: uids.map(toAlias),
            });
          }
          const leftovers = (m.unitIds || []).filter((u) => !covered.has(u) && (!visibleUnitIds.size || visibleUnitIds.has(u)));
          if (leftovers.length) groups[0].unit_ids.push(...leftovers.map(toAlias));
          split.push({ mod_id: m.id, groups });
          splitModIds.add(m.id);
        }
      }
    }
  }

  const droppedByMerge = new Set();
  const mergedKeeper = new Map();
  if (allowMerge) {
    for (const m of nonLib) {
      if (splitModIds.has(m.id)) continue;
      const info = modAnalysis.get(m.id);
      if (!info?.majPath || info.totalMapped === 0) continue;
      if (info.majCount / info.totalMapped < 0.65) continue;
      const existingKeeperId = mergedKeeper.get(info.majPath);
      if (!existingKeeperId) {
        mergedKeeper.set(info.majPath, m.id);
      } else {
        const keeper = modAnalysis.get(existingKeeperId).mod;
        if ((keeper.unitIds || []).length + (m.unitIds || []).length <= 28 && (Number(keeper.charCount) || 0) + (Number(m.charCount) || 0) <= 26000) {
          merge.push([existingKeeperId, m.id]);
          droppedByMerge.add(m.id);
        }
      }
    }
  }

  for (const m of nonLib) {
    if (splitModIds.has(m.id) || droppedByMerge.has(m.id)) continue;
    const info = modAnalysis.get(m.id);
    const rawGt = info?.majPath || m.path;
    const cleanPath = sanitizeModulePath(rawGt, { ext, usedPaths });
    rename[m.id] = {
      path: cleanPath,
      summary: extractGroundedSummary(cleanPath, sourceContentByNorm[rawGt], m),
    };
  }
  return { plan: { rename, merge, split }, usedSubgroupSplit };
}

function synthesizeStageAGtDirs(subsystems, unitGtPaths) {
  const out = {};
  const subGtDirs = {};
  for (const sub of subsystems) {
    const dirVotes = new Map();
    for (const m of (sub.modules || [])) {
      for (const uid of (m.unitIds || [])) {
        const gt = unitGtPaths[uid];
        if (!gt || gt.startsWith('src/vendor/')) continue;
        const parts = gt.replace(/^src\//, '').split('/').filter(Boolean);
        const topDir = parts.length >= 2 ? `src/${parts[0]}` : `src/${sub.layer || 'core'}`;
        dirVotes.set(topDir, (dirVotes.get(topDir) || 0) + 1);
      }
    }
    const bestDir = [...dirVotes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || `src/${sub.layer || 'core'}`;
    const label = sanitizeAsciiEnglish(bestDir.replace(/^src\//, '').replace(/[-_]/g, ' ')) || 'core';
    out[sub.id] = {
      dir: bestDir,
      summary: `Owns ${label} modules and related ${sanitizeAsciiEnglish(sub.layer || 'core') || 'core'} logic.`,
    };
    subGtDirs[sub.id] = bestDir;
  }
  return { plan: { subsystems: out }, subGtDirs };
}

function countDistinctSubdirsInPlan(plan) {
  const dirs = new Set();
  const addP = (p) => {
    const parts = String(p || '').replace(/^src\//, '').split('/').filter(Boolean);
    if (parts.length >= 2 && parts[0] !== 'vendor') dirs.add(parts[0]);
  };
  for (const v of Object.values(plan?.rename || {})) addP(v?.path);
  for (const sp of (plan?.split || [])) {
    for (const g of (sp?.groups || [])) addP(g?.path);
  }
  return [...dirs].sort();
}

function computeClueCoverage(nonLibModules) {
  if (!nonLibModules.length) return { withClues: 0, total: 0, ratio: 0 };
  let withClues = 0;
  for (const m of nonLibModules) {
    const c = m.clues || {};
    const hasExport = (m.exports || []).some((e) => typeof e === 'string' && e.length >= 3 && !/^_m\d+$/i.test(e) && !FORBIDDEN_BARREL_RE.test(e));
    const hasComp = (c.componentNames || []).length > 0;
    const hasDom = (c.domSelectors || []).length > 0 || (m.domTriggers || []).length > 0;
    const hasEp = (c.endpoints || []).length > 0;
    const hasDist = (m.distinctiveTokens || []).length > 0;
    const hasTyped = (c.storageKeys || []).length > 0 || (c.errorClues || []).length > 0 || (c.attrClues || []).length > 0 || (c.apiProps || []).length >= 2;
    const hasStr = (m.strings || []).some((s) => typeof s === 'string' && s.trim().length >= 5);
    if (hasExport || hasComp || hasDom || hasEp || hasDist || hasTyped || hasStr) withClues += 1;
  }
  return { withClues, total: nonLibModules.length, ratio: withClues / nonLibModules.length };
}

function hasBadWrapperPrefix(plan, unitGtPaths, subGtDirs, preModules) {
  const check = (p) => typeof p === 'string' && BAD_WRAPPER_RE.test(p);
  if (plan) {
    for (const v of Object.values(plan.rename || {})) if (check(v?.path)) return true;
    for (const sp of (plan.split || [])) {
      for (const g of (sp?.groups || [])) if (check(g?.path)) return true;
    }
    for (const v of Object.values(plan.subsystems || {})) if (check(v?.dir)) return true;
  }
  for (const v of Object.values(unitGtPaths || {})) if (check(v)) return true;
  for (const v of Object.values(subGtDirs || {})) if (check(v)) return true;
  for (const m of (preModules || [])) if (check(m?.path)) return true;
  return false;
}

function hasInvalidMultiExtOrSplit(plan, preModules, unitGtPaths, ext) {
  if (!plan || typeof plan !== 'object') return true;
  const badPath = (p) => typeof p !== 'string' || !p.toLowerCase().endsWith(ext);
  const preModIds = new Set((preModules || []).map((m) => m?.id).filter(Boolean));
  for (const v of Object.values(plan.rename || {})) {
    if (badPath(v?.path)) return true;
  }
  for (const sp of (plan.split || [])) {
    if (!sp || typeof sp.mod_id !== 'string' || !preModIds.has(sp.mod_id)) return true;
    const groups = sp.groups;
    if (!Array.isArray(groups) || groups.length < 2) return true;
    for (const g of groups) {
      const hasU = Array.isArray(g?.unit_ids) && g.unit_ids.length > 0;
      const hasS = Array.isArray(g?.subgroup_ids) && g.subgroup_ids.length > 0;
      if (badPath(g?.path) || (!hasU && !hasS)) return true;
    }
  }
  for (const p of Object.values(unitGtPaths || {})) {
    if (typeof p === 'string' && !p.toLowerCase().endsWith(ext)) return true;
  }
  for (const m of (preModules || [])) {
    if (!m.library && typeof m?.path === 'string' && !m.path.toLowerCase().endsWith(ext)) return true;
  }
  return false;
}

async function extractArchitectRowsFromBundle(bundle, repoLabel, rinfo, { resolution = 1.0, rebalance = true, modeTag = 'standard', emitStageA = false, emitMain = true, wavePrefix = 'w89' } = {}) {
  const shipped = bundle.code;
  const smap = bundle.map;
  if (shipped.length < MIN_BUNDLE_BYTES || shipped.length > MAX_BUNDLE_BYTES) return [];
  if (FORBIDDEN_BARREL_RE.test(shipped)) return [];
  const nonLatinHits = (shipped.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0400-\u04ff]/g) || []).length;
  if (nonLatinHits > 20) return [];

  const targetExt = resolveTrainingTargetExt(bundle.targetExt, rinfo?.full_name || repoLabel, rinfo);
  const skel = await dispatch('structural-skeleton', {
    code: shipped,
    filename: bundle.filename,
    html: bundle.html || '',
    resolution,
    rebalance,
    max_units_per_module: 24,
    max_chars_per_module: 18000,
    deobfuscate: false,
  });
  if (!skel?.ok || !Array.isArray(skel.modules)) return [];

  // Ensure non-library pre_modules paths match `targetExt` cleanly (matching real repo file extension!)
  const usedPrePaths = new Set(skel.modules.filter((m) => m.library).map((m) => m.path));
  const normModules = skel.modules.map((m, idx) => (
    m.library
      ? m
      : { ...m, path: sanitizeModulePath(m.path, { ext: targetExt, fallbackName: `part-${idx + 1}`, usedPaths: usedPrePaths }) }
  ));

  const nonLib = normModules.filter((m) => !m.library);
  if (nonLib.length < MIN_NONLIB_MODS || nonLib.length > MAX_NONLIB_MODS) return [];
  if (nonLib.some((m) => (m.unitIds || []).length <= 1 && Number(m.charCount || 0) > 25000)) return [];

  const clueStats = computeClueCoverage(nonLib);
  if (clueStats.ratio < MIN_CLUE_FRACTION) return [];

  const bundleStem = deriveBundleStem(bundle.filename);
  const { unitGtPaths, unitGtVendor, sourceContentByNorm } = mapUnitsToGtFiles(
    shipped,
    skel.lifted_code || shipped,
    smap,
    normModules,
    { ext: targetExt },
  );
  const mappedUnits = Object.keys(unitGtPaths).length;
  const totalUnits = normModules.reduce((s, m) => s + (m.unitIds || []).length, 0);
  if (mappedUnits < 5 || mappedUnits < totalUnits * 0.50) return [];

  const distinctGtFiles = new Set(Object.values(unitGtPaths).filter((p) => !p.startsWith('src/vendor/')));
  if (distinctGtFiles.size < MIN_GT_FILES || distinctGtFiles.size > MAX_GT_FILES) return [];

  const rows = [];
  const archKind = rinfo.arch_kind || (bundle.html ? 'spa' : 'js_lib');
  const sourceKind = `${wavePrefix}_h10_${targetExt.slice(1)}_${archKind}`;

  // 1. Stage-A Subsystem Grouping row (especially valuable for 8..32 module larger bundles!)
  if (emitStageA && nonLib.length >= 6 && nonLib.length <= MAX_NONLIB_MODS) {
    const subsystems = clusterModulesIntoSubsystems(normModules, {
      targetSubsystems: Math.min(8, Math.max(3, Math.floor(nonLib.length / 2.5))),
      maxPerSubsystem: 8,
    });
    if (subsystems.length >= 2) {
      const stageAMsgs = buildSubsystemArchitectMessages(subsystems, {
        filename: bundle.filename,
        pageUrl: bundle.pageUrl || '',
      });
      const { plan: stageAPlan, subGtDirs } = synthesizeStageAGtDirs(subsystems, unitGtPaths);
      const gradeA = gradeSubsystemPlan({ rawPlan: stageAPlan, subGtDirs });
      const distinctSubDirs = new Set(Object.values(subGtDirs));
      const userPrompt = String(stageAMsgs.find((m) => m.role === 'user')?.content || '');
      const promptBytesA = utf8PromptBytes(stageAMsgs);
      const stageATgt = JSON.stringify(stageAPlan);
      if (
        gradeA.valid
        && gradeA.reward >= 0.85
        && distinctSubDirs.size >= MIN_GT_DIRS
        && distinctSubDirs.size <= MAX_GT_DIRS
        && userPrompt.includes('## Subsystems')
        && !FORBIDDEN_BARREL_RE.test(userPrompt)
        && !FORBIDDEN_BARREL_RE.test(stageATgt)
        && promptBytesA <= MAX_ARCH_PROMPT_BYTES
        && stageATgt.length <= MAX_ARCH_TARGET_CHARS
        && !hasBadWrapperPrefix(stageAPlan, unitGtPaths, subGtDirs, null)
        && allPlanSummariesEnglish(stageAPlan)
      ) {
        rows.push({
          schema_version: ARCHITECT_SCHEMA_VERSION,
          harness_rev: HARNESS_REV,
          task: 'subsystem_stage_a',
          profile: 'module_architect',
          compiler_variant: 'module_architect',
          bundler: bundle.bundler,
          repo: repoLabel,
          source_repo: rinfo.full_name,
          license: rinfo.license || '',
          domain: rinfo.domain || 'oss',
          bucket: rinfo.bucket || archKind,
          arch_kind: archKind,
          framework: rinfo.framework || 'oss',
          source_kind: sourceKind,
          has_dom_context: Boolean(bundle.domSummary),
          filename: bundle.filename,
          ext: targetExt,
          nonlib_mod_count: nonLib.length,
          clue_ratio: Number(clueStats.ratio.toFixed(3)),
          distinct_gt_dirs: [...distinctSubDirs].sort(),
          real_gt_module_count: distinctGtFiles.size,
          prompt_bytes: promptBytesA,
          messages: [...stageAMsgs, { role: 'assistant', content: stageATgt }],
          prompt_messages: stageAMsgs,
          assistant_target: stageATgt,
          response_schema: SUBSYSTEM_ARCHITECT_RESPONSE_SCHEMA,
          gt_plan: stageAPlan,
          sub_gt_dirs: subGtDirs,
          gt_grade: gradeA,
        });
      }
    }
  }

  if (!emitMain) return rows;

  // 2. Main 1-shot Architect row (`architect_v1`, `architect_v1_perturbed_merge`, `architect_v1_perturbed_split`)
  const { plan: gtPlan, usedSubgroupSplit } = synthesizeGroundTruthPlan(
    normModules,
    unitGtPaths,
    unitGtVendor,
    sourceContentByNorm,
    { ext: targetExt },
  );
  const planDirs = countDistinctSubdirsInPlan(gtPlan);
  const minGtReward = modeTag === 'perturbed_merge' ? 0.84 : 0.78;

  if (planDirs.length >= MIN_GT_DIRS && planDirs.length <= MAX_GT_DIRS) {
    const violations = validateArchitectPlan(normModules, gtPlan, { ext: targetExt });
    const grade = gradeArchitectPlan({ rawPlan: gtPlan, preModules: normModules, unitGtPaths, ext: targetExt, bundleStem });
    const okPerturbed = modeTag === 'standard'
      ? true
      : modeTag === 'perturbed_split'
        ? (gtPlan.split.length >= 1 && grade.delta_partition >= MIN_DELTA_PARTITION_PERTURBED)
        : (gtPlan.merge.length >= 1 && grade.delta_partition >= MIN_DELTA_PARTITION_PERTURBED);

    if (violations.length === 0 && grade.valid && grade.reward >= minGtReward && okPerturbed) {
      const msgs = buildArchitectMessages(normModules, {
        filename: bundle.filename,
        pageUrl: bundle.pageUrl || '',
        domSummary: bundle.domSummary || '',
        bundleStem,
        ext: targetExt,
        siblingBundles: bundle.siblingBundles || [],
      });
      const userPrompt = String(msgs.find((m) => m.role === 'user')?.content || '');
      const promptBytes = utf8PromptBytes(msgs);
      const tgtStr = JSON.stringify(gtPlan);
      const compactPre = normModules.map(({ code: _c, ...rest }) => rest);
      const hasSubgroups = nonLib.some((m) => Array.isArray(m.candidateSubgroups) && m.candidateSubgroups.length >= 2);

      if (
        userPrompt.includes('"u0"')
        && !FORBIDDEN_BARREL_RE.test(userPrompt)
        && !FORBIDDEN_BARREL_RE.test(tgtStr)
        && promptBytes <= MAX_ARCH_PROMPT_BYTES
        && tgtStr.length <= MAX_ARCH_TARGET_CHARS
        && !hasBadWrapperPrefix(gtPlan, unitGtPaths, null, compactPre)
        && !hasInvalidMultiExtOrSplit(gtPlan, compactPre, unitGtPaths, targetExt)
        && allPlanSummariesEnglish(gtPlan)
      ) {
        rows.push({
          schema_version: ARCHITECT_SCHEMA_VERSION,
          harness_rev: HARNESS_REV,
          task: modeTag === 'standard' ? 'architect_v1' : `architect_v1_${modeTag}`,
          profile: 'module_architect',
          compiler_variant: 'module_architect',
          bundler: bundle.bundler,
          repo: repoLabel,
          source_repo: rinfo.full_name,
          license: rinfo.license || '',
          domain: rinfo.domain || 'oss',
          bucket: rinfo.bucket || archKind,
          arch_kind: archKind,
          framework: rinfo.framework || 'oss',
          source_kind: sourceKind,
          has_dom_context: Boolean(bundle.domSummary),
          has_candidate_subgroups: hasSubgroups,
          uses_subgroup_ids_split: usedSubgroupSplit,
          filename: bundle.filename,
          ext: targetExt,
          bundle_stem: bundleStem,
          nonlib_mod_count: nonLib.length,
          clue_ratio: Number(clueStats.ratio.toFixed(3)),
          distinct_gt_dirs: planDirs,
          real_gt_module_count: distinctGtFiles.size,
          prompt_bytes: promptBytes,
          messages: [...msgs, { role: 'assistant', content: tgtStr }],
          prompt_messages: msgs,
          assistant_target: tgtStr,
          response_schema: buildArchitectResponseSchema(targetExt),
          gt_plan: gtPlan,
          pre_modules: compactPre,
          unit_gt_paths: unitGtPaths,
          gt_grade: grade,
        });
      }
    }
  }
  return rows;
}

// ===================== Part B: Harness-10 Prop-Heavy Cluster RL Builder =====================
function walkAst(node, fn, parent = null) {
  if (!node || typeof node !== 'object') return;
  fn(node, parent);
  const keys = VISITOR_KEYS[node.type] || [];
  for (const k of keys) {
    const val = node[k];
    if (Array.isArray(val)) for (const c of val) walkAst(c, fn, node);
    else if (val && typeof val === 'object') walkAst(val, fn, node);
  }
}

function stripTsToJs(code) {
  try {
    const out = esbuild.transformSync(String(code || ''), { loader: 'tsx', jsx: 'automatic', target: 'esnext' }).code.trim();
    if (out) {
      babelParse(out, PURE_JS_PARSE_OPTS);
      return out;
    }
  } catch {}
  return null;
}

function collectNamedFunctions(code) {
  let ast;
  try { ast = babelParse(code, PURE_JS_PARSE_OPTS); } catch { return []; }
  const out = [];
  walkAst(ast.program, (node) => {
    if (node.type === 'FunctionDeclaration' && node.id?.name && node.start != null && node.end != null) {
      out.push({
        name: node.id.name,
        start: node.start,
        end: node.end,
        line: node.loc?.start?.line || 1,
        startCol: node.loc?.start?.column || 0,
        endLine: node.loc?.end?.line || 1,
        endCol: node.loc?.end?.column || 0,
        code: code.slice(node.start, node.end),
      });
    } else if (node.type === 'VariableDeclaration' && node.declarations.length === 1) {
      const d = node.declarations[0];
      if (d.id?.type === 'Identifier' && d.init && (d.init.type === 'FunctionExpression' || d.init.type === 'ArrowFunctionExpression')) {
        if (node.start != null && node.end != null) {
          out.push({
            name: d.id.name,
            start: node.start,
            end: node.end,
            line: node.loc?.start?.line || 1,
            startCol: node.loc?.start?.column || 0,
            endLine: node.loc?.end?.line || 1,
            endCol: node.loc?.end?.column || 0,
            code: code.slice(node.start, node.end),
          });
        }
      }
    }
  });
  return out;
}

function indexSourceFunctions(map) {
  const byFile = new Map();
  const sources = map.sources || [];
  const contents = map.sourcesContent || [];
  for (let i = 0; i < sources.length; i++) {
    const txt = contents[i];
    if (typeof txt !== 'string' || txt.length < 25) continue;
    const rawPath = String(sources[i] || `src/file_${i}.js`)
      .replace(/\\/g, '/')
      .replace(/^(\.\.\/)+/, '')
      .replace(/^webpack:\/\/[^/]*\//, '');
    if (FORBIDDEN_BARREL_RE.test(rawPath) || rawPath.includes('node_modules')) continue;
    const cleanRel = stripWrapperDirs(rawPath);
    const authoredPath = cleanRel ? (cleanRel.startsWith('src/') ? cleanRel : `src/${cleanRel}`) : `src/file_${i}.js`;
    let ast;
    try {
      ast = babelParse(txt, {
        sourceType: 'unambiguous',
        allowReturnOutsideFunction: true,
        errorRecovery: true,
        plugins: ['jsx', 'typescript', 'classProperties', 'classPrivateProperties', 'classPrivateMethods', 'topLevelAwait', 'decorators-legacy'],
      });
    } catch { continue; }
    const fns = [];
    walkAst(ast.program, (node) => {
      let name = null;
      const start = node.start;
      const end = node.end;
      const startLine = node.loc?.start?.line;
      const endLine = node.loc?.end?.line;
      if (node.type === 'FunctionDeclaration' && node.id?.name) {
        name = node.id.name;
      } else if (node.type === 'VariableDeclaration' && node.declarations.length === 1) {
        const d = node.declarations[0];
        if (d.id?.type === 'Identifier' && d.init && (d.init.type === 'FunctionExpression' || d.init.type === 'ArrowFunctionExpression')) {
          name = d.id.name;
        }
      } else if (node.type === 'ClassMethod' && node.key?.type === 'Identifier') {
        name = node.key.name;
      }
      if (!name || name.length < 2 || start == null || end == null) return;
      const rawCode = txt.slice(start, end);
      if (rawCode.length < 20 || rawCode.length > 9000) return;
      const cleanJs = node.type === 'ClassMethod' ? null : stripTsToJs(rawCode);
      fns.push({ name, startLine, endLine, code: cleanJs || '', path: authoredPath });
    });
    if (fns.length) byFile.set(i, fns);
  }
  return byFile;
}

function extractTruthSpansFromMap({ code, map }) {
  const byFile = indexSourceFunctions(map);
  if (!byFile.size) return [];
  const trace = new TraceMap(map);
  const decoded = decodedMappings(trace);
  const compiledFns = collectNamedFunctions(code);
  const spans = [];
  const seenKey = new Set();

  for (const cf of compiledFns) {
    if (cf.code.length < 18 || cf.code.length > 12000) continue;
    const votes = new Map();
    for (let ln = cf.line - 1; ln < Math.min(decoded.length, cf.endLine); ln++) {
      for (const seg of (decoded[ln] || [])) {
        if (seg.length < 4) continue;
        const col = seg[0];
        if (ln === cf.line - 1 && col < cf.startCol) continue;
        if (ln === cf.endLine - 1 && col > cf.endCol) continue;
        const srcIdx = seg[1];
        const srcLine = seg[2] + 1;
        const fns = byFile.get(srcIdx);
        if (!fns) continue;
        for (const sf of fns) {
          if (srcLine >= sf.startLine && srcLine <= sf.endLine) {
            const k = `${srcIdx}:${sf.name}:${sf.startLine}`;
            votes.set(k, (votes.get(k) || 0) + 1);
            break;
          }
        }
      }
    }
    if (!votes.size) continue;
    const sorted = [...votes.entries()].sort((a, b) => b[1] - a[1]);
    const [bestKey, bestVotes] = sorted[0];
    const totalVotes = sorted.reduce((s, [, v]) => s + v, 0);
    if (bestVotes < 2 || bestVotes / Math.max(1, totalVotes) < 0.55) continue;
    const [srcIdxStr, sfName, sfLineStr] = bestKey.split(':');
    const sf = byFile.get(Number(srcIdxStr))?.find((x) => x.name === sfName && String(x.startLine) === sfLineStr);
    if (!sf) continue;
    const dedup = `${cf.name}@${cf.start}`;
    if (seenKey.has(dedup)) continue;
    seenKey.add(dedup);
    spans.push({
      name: cf.name,
      start: cf.start,
      end: cf.end,
      suggested_name: sf.name,
      authored_path: sf.path,
      source: sf.code,
    });
  }
  return spans;
}

function matchSpan(spans, start, end) {
  let best = null;
  let bestIou = 0;
  for (const sp of spans) {
    const ov = Math.min(end, sp.end) - Math.max(start, sp.start);
    if (ov <= 0) continue;
    const uni = Math.max(end, sp.end) - Math.min(start, sp.start);
    const iou = ov / Math.max(1, uni);
    if (iou > bestIou) {
      bestIou = iou;
      best = sp;
    }
  }
  return bestIou >= 0.45 ? best : null;
}

/** Zero-offset-shift replacement of trailing ESM `export { ... };` with spaces for closed-world prop analysis. */
function closeWorldForPropAnalysis(code) {
  return String(code || '').replace(/\bexport\s*\{[^}]*\}\s*;?\s*$/s, (m) => ' '.repeat(m.length));
}

function extractIdentAtSourcePos(sourceText, line1, col0) {
  if (typeof sourceText !== 'string' || !line1 || line1 < 1) return '';
  const lines = sourceText.split('\n');
  const ln = lines[line1 - 1];
  if (typeof ln !== 'string' || col0 < 0 || col0 >= ln.length) return '';
  const sub = ln.slice(col0);
  const m = /^([A-Za-z_$][A-Za-z0-9_$]{1,47})\b/.exec(sub);
  return m ? m[1] : '';
}

/**
 * Recover ground-truth local/param renames from Source Map v3 when Terser compressed/mangled
 * the body so direct AST alpha-equivalence against uncompiled source didn't match.
 */
function recoverRenamesFromSourceMap(origCode, shippedCode, shipStart, shipEnd, trace, shipLines, sourceTextByName, orderedBindings, outerRefs) {
  if (!orderedBindings.length || shipStart == null || shipEnd == null || shipEnd <= shipStart) return {};
  const shipSlice = shippedCode.slice(shipStart, shipEnd);
  const origToks = lexJs(origCode);
  const shipToks = lexJs(shipSlice);
  if (!origToks?.length || !shipToks?.length) return {};

  const pairs = alignTokens(origToks, shipToks);
  const bindingIds = new Set(orderedBindings.map((b) => String(b.id || '')));
  // Also map base identifier before `_N` disambiguation back to matching binding IDs if unambiguous
  const baseToBid = new Map();
  for (const b of orderedBindings) {
    const bid = String(b.id || '');
    if (!bid) continue;
    baseToBid.set(bid, bid);
    const m = /^([A-Za-z_$][A-Za-z0-9_$]{0,2})_[0-9]+$/.exec(bid);
    if (m && !bindingIds.has(m[1]) && !baseToBid.has(m[1])) {
      baseToBid.set(m[1], bid);
    }
  }

  const votesByBid = new Map();
  for (const [oi, si] of pairs) {
    const ot = origToks[oi];
    const st = shipToks[si];
    if (!ot || !st) continue;
    const oText = origCode.slice(ot.start, ot.end);
    const bid = baseToBid.get(oText);
    if (!bid) continue;
    const absPos = shipStart + st.start;
    if (absPos < 0 || absPos >= shippedCode.length) continue;
    const origPos = originalPositionFor(trace, offsetToLineCol(shipLines, absPos));
    if (!origPos?.source) continue;
    let cand = (typeof origPos.name === 'string' && isValidNewIdent(origPos.name)) ? origPos.name : '';
    if (!cand) {
      const srcTxt = sourceTextByName.get(origPos.source);
      const extracted = extractIdentAtSourcePos(srcTxt, origPos.line, origPos.column);
      if (isValidNewIdent(extracted)) cand = extracted;
    }
    if (!cand || cand === bid || looksMinifiedIdent(cand)) continue;
    if (!votesByBid.has(bid)) votesByBid.set(bid, new Map());
    const vm = votesByBid.get(bid);
    vm.set(cand, (vm.get(cand) || 0) + 1);
  }

  const forbidden = new Set([...(outerRefs || [])]);
  const usedTargets = new Set();
  const renames = {};
  for (const b of orderedBindings) {
    const bid = String(b.id || '');
    if (!bid) continue;
    const vm = votesByBid.get(bid);
    if (!vm || !vm.size) continue;
    const ranked = [...vm.entries()].sort((a, b) => b[1] - a[1]);
    for (const [cand] of ranked) {
      if (!usedTargets.has(cand) && !forbidden.has(cand) && isValidNewIdent(cand)) {
        renames[bid] = cand;
        usedTargets.add(cand);
        break;
      }
    }
  }
  return renames;
}

async function tryBundleClosureAdvancedProps(entryPath, cloneDir, srcRoot, tmpOut, slug, spaCtx) {
  if (!CLOSURE_JAR) return null;
  try {
    const iifeJs = path.join(tmpOut, `${slug}.iife.js`);
    await esbuild.build({
      entryPoints: [entryPath],
      bundle: true,
      minify: false,
      jsx: 'automatic',
      loader: { '.js': 'jsx', '.mjs': 'jsx', '.cjs': 'jsx' },
      sourcemap: 'external',
      sourcesContent: true,
      format: 'iife',
      target: 'es2020',
      plugins: [makeExtPlugin(cloneDir, srcRoot)],
      outfile: iifeJs,
      logLevel: 'silent',
    });
    const unminCode = stripSmComment(fs.readFileSync(iifeJs, 'utf8'));
    if (unminCode.length < MIN_PROP_UNMIN_BYTES || unminCode.length > MAX_PROP_UNMIN_BYTES) return null;
    const unminMap = normalizeMapSources(JSON.parse(fs.readFileSync(iifeJs + '.map', 'utf8')), tmpOut, cloneDir);
    const normMapPath = path.join(tmpOut, `${slug}.iife.norm.map`);
    fs.writeFileSync(normMapPath, JSON.stringify(unminMap), 'utf8');

    const assetName = `${slug}.closure-adv.js`;
    const outJs = path.join(tmpOut, assetName);
    const outMap = path.join(tmpOut, `${assetName}.map`);
    const propRep = path.join(tmpOut, `${slug}.closure-props.txt`);
    execFileSync('java', [
      '-Xmx768m', '-jar', CLOSURE_JAR,
      '--compilation_level', 'ADVANCED_OPTIMIZATIONS',
      '--language_in', 'ECMASCRIPT_2020',
      '--language_out', 'ECMASCRIPT_2020',
      '--js', iifeJs,
      '--source_map_input', `${iifeJs}|${normMapPath}`,
      '--js_output_file', outJs,
      '--create_source_map', outMap,
      '--source_map_include_content',
      '--property_renaming_report', propRep,
      '--warning_level', 'QUIET',
    ], { stdio: 'pipe', timeout: 45_000 });

    if (!fs.existsSync(outJs) || !fs.existsSync(outMap) || !fs.existsSync(propRep)) return null;
    const code = stripSmComment(fs.readFileSync(outJs, 'utf8'));
    if (code.length < MIN_PROP_BUNDLE_BYTES || code.length > MAX_PROP_BUNDLE_BYTES) return null;
    if (FORBIDDEN_BARREL_RE.test(code)) return null;

    const propMap = {};
    for (const line of fs.readFileSync(propRep, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^([^:]+):(.+)$/);
      if (!m) continue;
      const orig = m[1].trim();
      const mangled = m[2].trim();
      if (orig && mangled && orig !== mangled && isValidNewIdent(orig) && !propMap[mangled]) {
        propMap[mangled] = orig;
      }
    }
    if (Object.keys(propMap).length < 3) return null;

    const map = normalizeMapSources(JSON.parse(fs.readFileSync(outMap, 'utf8')), tmpOut, cloneDir);
    if (!map.sourcesContent || map.sourcesContent.some((x) => typeof x !== 'string')) {
      const lk = new Map();
      (unminMap.sources || []).forEach((s, i) => lk.set(s, unminMap.sourcesContent?.[i]));
      map.sourcesContent = (map.sources || []).map((s, i) => map.sourcesContent?.[i] ?? lk.get(s) ?? null);
    }
    return {
      assetName,
      compilerVariant: 'closure_advanced',
      code,
      map,
      propMap,
      html: spaCtx?.hasRealHtml ? spaCtx.domSummary : '',
    };
  } catch {
    return null;
  }
}

async function bundleRepoWithTerserMangleProps(cloneDir, rinfo, slug, { tryClosure = false } = {}) {
  const srcRoot = path.join(cloneDir, rinfo.src_dir || 'src');
  if (!fs.existsSync(srcRoot)) return null;
  const spaCtx = extractStrictRealSpaContext(cloneDir, rinfo, slug);
  const entries = findRealEntryCandidates(cloneDir, srcRoot, rinfo, spaCtx);
  if (!entries.length) return null;

  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'w89p_out_'));
  try {
    for (const entryPath of entries) {
      if (tryClosure) {
        const closureBnd = await tryBundleClosureAdvancedProps(entryPath, cloneDir, srcRoot, tmpOut, slug, spaCtx);
        if (closureBnd) return closureBnd;
      }
      try {
        const unminJs = path.join(tmpOut, `${slug}.unmin.js`);
        await esbuild.build({
          entryPoints: [entryPath],
          bundle: true,
          minify: false,
          jsx: 'automatic',
          loader: { '.js': 'jsx', '.mjs': 'jsx', '.cjs': 'jsx' },
          sourcemap: 'external',
          sourcesContent: true,
          format: 'esm',
          target: 'es2020',
          plugins: [makeExtPlugin(cloneDir, srcRoot)],
          outfile: unminJs,
          logLevel: 'silent',
        });
        const unminCode = stripSmComment(fs.readFileSync(unminJs, 'utf8'));
        const unminMap = normalizeMapSources(JSON.parse(fs.readFileSync(unminJs + '.map', 'utf8')), tmpOut, cloneDir);
        if (unminCode.length < MIN_PROP_UNMIN_BYTES || unminCode.length > MAX_PROP_UNMIN_BYTES) continue;

        const assetName = `${slug}.terser-props.js`;
        const nameCache = {};
        const tRes = await terserMinify(
          { 'bundle.unmin.js': unminCode },
          {
            module: true,
            nameCache,
            compress: { passes: 2, sequences: true, booleans: true, conditionals: true },
            mangle: {
              toplevel: true,
              properties: {
                regex: /^[a-z][A-Za-z0-9_]{2,}$/,
                reserved: RESERVED_PROPS,
              },
            },
            format: { comments: false },
            sourceMap: { content: unminMap, includeSources: true, filename: assetName },
          },
        );
        const code = stripSmComment(tRes.code || '');
        if (code.length < MIN_PROP_BUNDLE_BYTES || code.length > MAX_PROP_BUNDLE_BYTES) continue;
        if (FORBIDDEN_BARREL_RE.test(code)) continue;
        const map = JSON.parse(tRes.map);
        if (!map.sourcesContent || map.sourcesContent.some((x) => typeof x !== 'string')) {
          const lk = new Map();
          (unminMap.sources || []).forEach((s, i) => lk.set(s, unminMap.sourcesContent?.[i]));
          map.sourcesContent = (map.sources || []).map((s, i) => map.sourcesContent?.[i] ?? lk.get(s) ?? null);
        }
        const propMap = {};
        const rawProps = nameCache?.props?.props || {};
        for (const [origKeyRaw, mangled] of Object.entries(rawProps)) {
          const orig = origKeyRaw.startsWith('$') ? origKeyRaw.slice(1) : origKeyRaw;
          if (typeof mangled === 'string' && mangled && orig && mangled !== orig && isValidNewIdent(orig) && !propMap[mangled]) {
            propMap[mangled] = orig;
          }
        }
        if (Object.keys(propMap).length < 3) continue;
        return {
          assetName,
          compilerVariant: 'terser_mangle_props',
          code,
          map,
          propMap,
          html: spaCtx?.hasRealHtml ? spaCtx.domSummary : '',
        };
      } catch {}
    }
    return null;
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
}

async function extractPropClusterRowsFromBundle(propBundle, rinfo, slug, { maxClusters = 10, wavePrefix = 'w89' } = {}) {
  const { assetName, code, map, propMap, html } = propBundle;
  const variant = propBundle.compilerVariant || 'terser_mangle_props';
  const nonLatinHits = (code.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0400-\u04ff]/g) || []).length;
  if (nonLatinHits > 20) return [];

  const spans = extractTruthSpansFromMap({ code, map });
  if (!spans.length) return [];

  const prepCode = closeWorldForPropAnalysis(code);
  const prep = await dispatch('structural-prepare', {
    code: prepCode,
    filename: assetName,
    html: html || '',
    max_cluster_units: 4,
    max_cluster_chars: 3500,
    deobfuscate: false,
  });
  if (!prep?.ok || !Array.isArray(prep.cluster_packs)) return [];

  const unitSpans = prep.unit_spans || {};
  const truthByUid = new Map();
  const truthByEmitted = new Map();
  const emittedCounts = new Map();

  for (const [uid, us] of Object.entries(unitSpans)) {
    const em = us?.name || '';
    if (em) emittedCounts.set(em, (emittedCounts.get(em) || 0) + 1);
    const sStart = us?.shipped_start ?? us?.start;
    const sEnd = us?.shipped_end ?? us?.end;
    if (sStart == null || sEnd == null) continue;
    let m = matchSpan(spans, Number(sStart), Number(sEnd));
    if (!m && us?.start != null && us?.end != null) {
      m = matchSpan(spans, Number(us.start), Number(us.end));
    }
    if (m) {
      truthByUid.set(uid, m);
      if (em) truthByEmitted.set(em, m);
    }
  }
  if (!truthByUid.size) return [];

  const trace = new TraceMap(map);
  const shipLines = buildLineIndex(code);
  const sourceTextByName = new Map();
  (map.sources || []).forEach((s, i) => {
    if (typeof map.sourcesContent?.[i] === 'string') sourceTextByName.set(s, map.sourcesContent[i]);
  });

  // Prioritize clusters with Harness-10 `renamable_properties`!
  const scoredPacks = [];
  for (const pack of prep.cluster_packs) {
    const pUnits = pack.units || [];
    const matched = pUnits.filter((u) => truthByUid.has(u.unit_id)).length;
    if (!matched) continue;
    const nProps = (pack.renamable_properties || []).length;
    scoredPacks.push({ hasProps: nProps > 0 ? 1 : 0, nProps, matched, nUnits: pUnits.length, pack });
  }
  scoredPacks.sort((a, b) => (b.hasProps - a.hasProps) || (b.nProps - a.nProps) || (b.matched - a.matched) || (b.nUnits - a.nUnits));

  const rows = [];
  let nonPropCount = 0;
  const repoLabel = `${wavePrefix}prop__${slug}`;

  for (const { pack } of scoredPacks) {
    if (rows.length >= maxClusters) break;
    const pUnits = pack.units || [];
    const renProps = Array.isArray(pack.renamable_properties) ? pack.renamable_properties : [];

    // Cap non-prop clusters per repo to keep the pool overwhelmingly prop-heavy!
    if (renProps.length === 0 && nonPropCount >= 2) continue;

    // Resolve family_id -> gold original property name from Terser nameCache
    const famProps = {};
    const keyToFamilies = new Map();
    for (const entry of renProps) {
      if (!entry || typeof entry !== 'object') continue;
      const fam = String(entry.family || '').trim();
      const key = String(entry.key || '').trim();
      if (!fam || !key) continue;
      if (!keyToFamilies.has(key)) keyToFamilies.set(key, []);
      keyToFamilies.get(key).push(fam);
      const orig = propMap[key];
      if (orig && isValidNewIdent(orig) && orig !== key) {
        famProps[fam] = orig;
      }
    }

    const unitsTarget = {};
    const origUnits = {};
    const goldLocalRenames = {};
    const matchedPaths = [];
    const validUids = [];
    let maxUnitBindings = 0;
    let totalOrderedBindings = 0;
    let maxUnitOuterRefs = 0;
    let maxUnitRenames = 0;
    let totalRenCnt = 0;
    const ownerCounts = new Map();
    const ownerNames = new Set();
    let addEventListenerUnits = 0;

    for (const u of pUnits) {
      const uid = u.unit_id;
      const orig = u.code || '';
      const gt = truthByUid.get(uid);
      if (!orig || !gt) continue;
      const us = unitSpans[uid] || {};
      const idsInfo = u.identifiers || extractUnitIdentifiers(orig);
      const orderedBindings = idsInfo.ordered_bindings || [];
      const outerRefs = idsInfo.outer_refs || [];

      let renamesMap = {};
      let propProposals = {};

      // Path 1: Direct AST structural alignment via `assessUnit`
      if (gt.source) {
        try {
          const astCheck = assessUnit(orig, gt.source, { allowTested: false });
          if (astCheck?.tier === 'proven') {
            const ownRen = astCheck.own_renames || {};
            const locRen = astCheck.local_renames || {};
            for (const b of orderedBindings) {
              const bid = String(b.id || '');
              if (!bid) continue;
              if (b.kind === 'top_binding' && ownRen[bid] && isValidNewIdent(ownRen[bid])) renamesMap[bid] = ownRen[bid];
              else if (locRen[bid] && isValidNewIdent(locRen[bid])) renamesMap[bid] = locRen[bid];
              else if (ownRen[bid] && isValidNewIdent(ownRen[bid])) renamesMap[bid] = ownRen[bid];
            }
            propProposals = astCheck.prop_proposals || {};
            for (const [pk, pv] of Object.entries(propProposals)) {
              if (pk && pv && pk !== pv && isValidNewIdent(pv)) {
                for (const fam of (keyToFamilies.get(pk) || [])) {
                  if (!famProps[fam]) famProps[fam] = pv;
                }
              }
            }
          }
        } catch {}
      }

      // Path 2: Source Map v3 exact token alignment fallback (essential for Terser-compressed & prop-mangled units!)
      // Always prefer exact `shipped_start`/`shipped_end`, else `gt.start`/`gt.end` (both in shippedCode coordinates!)
      if (Object.keys(renamesMap).length === 0 && orderedBindings.length > 0) {
        renamesMap = recoverRenamesFromSourceMap(
          orig,
          code,
          us.shipped_start ?? gt.start,
          us.shipped_end ?? gt.end,
          trace,
          shipLines,
          sourceTextByName,
          orderedBindings,
          outerRefs,
        );
      }

      const restoredName = isValidNewIdent(gt.suggested_name) ? gt.suggested_name : u.emitted_name;

      // Resolve unambiguous per-unit prop_renames for round-trip verification
      const unitPropRenames = {};
      for (const entry of renProps) {
        const fam = String(entry?.family || '');
        const key = String(entry?.key || '');
        if (!fam || !key || !famProps[fam]) continue;
        if (entry.unit_occs && typeof entry.unit_occs === 'object' && !(uid in entry.unit_occs)) continue;
        if ((keyToFamilies.get(key) || []).length === 1) {
          unitPropRenames[key] = famProps[fam];
        }
      }

      // Mandatory round-trip `applyUnitRenameManifest` proof gate!
      let vman = applyUnitRenameManifest(orig, {
        restored_name: restoredName,
        renames: renamesMap,
        prop_renames: unitPropRenames,
      });
      if (vman?.rejected_names && Object.keys(vman.rejected_names).length > 0) {
        for (const rk of Object.keys(vman.rejected_names)) {
          delete renamesMap[rk];
        }
        vman = applyUnitRenameManifest(orig, {
          restored_name: restoredName,
          renames: renamesMap,
          prop_renames: unitPropRenames,
        });
      }
      if (!vman || vman.tier !== 'proven' || Object.keys(vman.rejected_names || {}).length > 0) continue;

      const nUnitRen = Object.keys(renamesMap).length;
      if (restoredName === u.emitted_name && nUnitRen === 0 && Object.keys(famProps).length === 0) continue;
      // Avoid contradictory manifest targets where >= 4 bindings are requested yet 0 gold local renames exist
      if (orderedBindings.length >= 4 && nUnitRen === 0 && Object.keys(famProps).length === 0) continue;

      validUids.push(uid);
      matchedPaths.push(gt.authored_path);
      origUnits[uid] = orig;
      goldLocalRenames[uid] = { ...renamesMap };
      unitsTarget[uid] = {
        restored_name: restoredName,
        summary: `Restored ${restoredName} from ${gt.authored_path}`,
        renames: renamesMap,
      };
      maxUnitBindings = Math.max(maxUnitBindings, orderedBindings.length);
      totalOrderedBindings += orderedBindings.length;
      maxUnitOuterRefs = Math.max(maxUnitOuterRefs, outerRefs.length);
      maxUnitRenames = Math.max(maxUnitRenames, nUnitRen);
      totalRenCnt += nUnitRen;
      if (us.owner_name) {
        ownerNames.add(us.owner_name);
        ownerCounts.set(us.owner_name, (ownerCounts.get(us.owner_name) || 0) + 1);
      }
      if (/\baddEventListener\s*\(/.test(orig)) addEventListenerUnits++;
    }

    if (!validUids.length) continue;

    // Drop contradictory rows where Safe Renamable Property Keys are prompted yet we have zero gold property_names
    if (renProps.length > 0 && Object.keys(famProps).length === 0) continue;

    // External callee hints
    const clusterCalleeByName = new Map();
    for (const uid of validUids) {
      for (const cidTarget of (unitSpans[uid]?.callee_ids || [])) {
        const tm = truthByUid.get(cidTarget);
        const cname = unitSpans[cidTarget]?.name;
        if (tm && cname) clusterCalleeByName.set(cname, tm);
      }
    }
    const calleeHintsTarget = {};
    for (const ext of (pack.external_callees_to_name || [])) {
      const em = ext?.emitted;
      if (!em) continue;
      let tm = clusterCalleeByName.get(em);
      if (!tm && (emittedCounts.get(em) || 0) === 1) tm = truthByEmitted.get(em);
      if (tm && isValidNewIdent(tm.suggested_name) && tm.suggested_name !== em) {
        calleeHintsTarget[em] = { name: tm.suggested_name, role: `helper in ${tm.authored_path}` };
      }
    }

    // Dominant authored path
    const pathVotes = new Map();
    for (const mp of matchedPaths) pathVotes.set(mp, (pathVotes.get(mp) || 0) + 1);
    const dominantPath = [...pathVotes.entries()].sort((a, b) => b[1] - a[1])[0][0];
    if (BAD_WRAPPER_RE.test(dominantPath) || FORBIDDEN_BARREL_RE.test(dominantPath)) continue;

    const supervisedPack = {
      ...pack,
      units: pUnits.filter((u) => Object.prototype.hasOwnProperty.call(unitsTarget, u.unit_id)),
      external_callees_to_name: (pack.external_callees_to_name || []).filter((c) => c?.emitted && Object.prototype.hasOwnProperty.call(calleeHintsTarget, c.emitted)),
    };

    const messages = buildClusterMessages(promptPack(supervisedPack), { mode: 'rename_manifest' });
    const promptBytes = utf8PromptBytes(messages);
    if (promptBytes > MAX_CLUSTER_PROMPT_BYTES) continue;

    const manifestTgt = {
      module_path: dominantPath,
      module_summary: `Recovered module ${dominantPath} (${validUids.length} functions)`,
      units: unitsTarget,
      type_names: {},
      callee_hints: calleeHintsTarget,
      property_names: famProps,
    };

    const propSlots = renProps.reduce((acc, p) => (famProps[p?.family] ? acc + Math.max(1, Number(p?.sites || 1)) : acc), 0);
    const propFamCount = Object.keys(famProps).length;
    const sameOwnerMaxGroup = ownerCounts.size ? Math.max(...ownerCounts.values()) : 0;

    if (propFamCount === 0) nonPropCount++;

    rows.push({
      task: 'cluster_restore',
      cluster_mode: 'rename_manifest',
      split: 'train',
      harness_rev: HARNESS_REV,
      repo: repoLabel,
      asset: assetName,
      cluster_id: pack.cluster_id,
      compiler_variant: variant,
      profile: variant,
      module_path: dominantPath,
      unit_count: validUids.length,
      ren_cnt: totalRenCnt,
      target_tiers: { proven: validUids.length },
      type_name_count: 0,
      callee_hint_count: Object.keys(calleeHintsTarget).length,
      prop_family_count: propFamCount,
      prop_slots: propSlots,
      prop_cnt: propFamCount,
      renamable_properties: renProps,
      property_families: renProps.filter((p) => p?.family && Object.prototype.hasOwnProperty.call(famProps, p.family)),
      gold_properties: famProps,
      taken_prop_names: Array.isArray(pack.taken_prop_names) ? pack.taken_prop_names : (prep.taken_prop_names || []),
      max_unit_bindings: maxUnitBindings,
      total_ordered_bindings: totalOrderedBindings,
      max_unit_outer_refs: maxUnitOuterRefs,
      has_giant_unit_40: maxUnitBindings >= 40,
      max_unit_renames: maxUnitRenames,
      has_giant_renames_40: maxUnitRenames >= 40,
      same_owner_max_group: sameOwnerMaxGroup,
      is_same_owner_cluster: sameOwnerMaxGroup >= 2,
      owner_names: [...ownerNames].sort(),
      has_add_event_listener: addEventListenerUnits > 0,
      add_event_listener_units: addEventListenerUnits,
      screenshot_path: null,
      messages,
      assistant_target: JSON.stringify(manifestTgt),
      original_units: origUnits,
      _gold_local_renames: goldLocalRenames,
      framework: rinfo.framework || 'oss-prop-heavy',
      source_repo: rinfo.full_name,
      license: rinfo.license || '',
      domain: rinfo.domain || 'oss',
      source_track: `${wavePrefix}_h10_${variant}`,
      source_bucket: `${wavePrefix}_h10_${variant}_manifest`,
    });
  }
  return rows;
}

// ===================== Finalization, Disjoint Splits & Audit =====================
function writeJsonl(filePath, rows) {
  fs.writeFileSync(filePath, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8');
}

function getDirBytes(dirPath) {
  let total = 0;
  for (const e of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, e.name);
    if (e.isDirectory()) total += getDirBytes(full);
    else total += fs.statSync(full).size;
  }
  return total;
}

function runSeenLedgerAudit(files) {
  const existing = files.filter((f) => fs.existsSync(f) && fs.statSync(f).size > 0);
  if (!existing.length) return { ok: false, output: 'No non-empty JSONL files to audit.' };
  try {
    const out = execFileSync(
      'python3',
      [path.join(REPO_ROOT, 'research/scripts/r64_seen_ledger.py'), 'audit', '--fail-on-overlap', ...existing],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 120_000 },
    );
    return { ok: true, output: out.trim() };
  } catch (err) {
    return {
      ok: false,
      output: String(err?.stdout || '') + '\n' + String(err?.stderr || err?.message || err),
    };
  }
}

// ===================== Main Sequential Orchestrator (concurrency=1) =====================
async function main() {
  const args = process.argv.slice(2);
  const hasFlag = (f) => args.includes(f);
  const getArg = (flag, def = null) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : def;
  };

  const smokeMode = hasFlag('--smoke');
  const discoverOnly = hasFlag('--discover-only');
  const skipDiscover = hasFlag('--skip-discover');
  const noAudit = hasFlag('--no-audit');
  const outDir = path.resolve(getArg('--out-dir', DEFAULT_OUT_DIR));
  const reposFile = path.resolve(getArg('--repos-file', path.join(outDir, 'discovered_repos.json')));
  const targetArchRepos = Number(getArg('--target-arch-repos', smokeMode ? '2' : '60'));
  const minSpaArchRepos = Number(getArg('--min-spa-arch-repos', smokeMode ? '0' : String(Math.max(1, Math.floor(targetArchRepos * 0.25)))));
  const targetPropRepos = Number(getArg('--target-prop-repos', smokeMode ? '2' : '36'));
  const maxPropClustersPerRepo = Number(getArg('--max-prop-clusters-per-repo', smokeMode ? '6' : '10'));
  const closurePropEvery = Math.max(0, Number(getArg('--closure-prop-every', '0')) || 0);
  const sftAnchorFrac = Number(getArg('--sft-anchor-frac', '0.20'));
  const minPropShare = Number(getArg('--min-prop-share', '0.65'));
  const repoLimit = Number(getArg('--limit', smokeMode ? '2' : '0'));
  const waveTag = String(getArg('--wave-tag', path.basename(outDir).replace(/^sourcemedic-/, '') || 'wave89-h10'));
  const wavePrefix = String(getArg('--wave-prefix', waveTag.replace(/^wave/i, 'w').replace(/[^a-z0-9]/gi, '').slice(0, 6) || 'w89'));
  const searchStartPage = Math.max(1, Number(getArg('--search-start-page', '1')));
  const searchPages = Math.max(1, Number(getArg('--search-pages', '1')));
  const searchSort = String(getArg('--search-sort', 'stars'));
  const queryPack = String(getArg('--query-pack', 'default'));
  const bucketsRaw = String(getArg('--buckets', '') || '').trim();
  const allowedBuckets = bucketsRaw ? bucketsRaw.split(',').map((s) => s.trim()).filter(Boolean) : null;

  fs.mkdirSync(outDir, { recursive: true });
  console.log(`[${waveTag}] Start (harness=${HARNESS_REV}, outDir=${outDir}, smoke=${smokeMode}, searchPage=${searchStartPage}+${searchPages}, sort=${searchSort}, queryPack=${queryPack}, buckets=${allowedBuckets ? allowedBuckets.join(',') : 'all'}, concurrency=1)`);

  // Step 1: Discover strictly unseen real-world GitHub OSS repos (or load existing)
  let allRepos;
  if (!skipDiscover && (!fs.existsSync(reposFile) || discoverOnly)) {
    const wantDiscover = smokeMode
      ? 4
      : (repoLimit > 0 ? Math.max(repoLimit * 2, 40) : Math.max(180, targetArchRepos * 3));
    allRepos = await discoverWave89Repos({
      outPath: reposFile,
      targetTotal: wantDiscover,
      smokeMode,
      excludeDirName: path.basename(outDir),
      wavePrefix,
      searchStartPage,
      searchPages,
      searchSort,
      allowedBuckets,
      queryPack,
    });
    if (discoverOnly) {
      console.log(`[${waveTag}] --discover-only complete: ${allRepos.length} repos saved to ${reposFile}`);
      return;
    }
  } else {
    const raw = JSON.parse(fs.readFileSync(reposFile, 'utf8'));
    allRepos = Array.isArray(raw) ? raw : (raw.repos || raw.arch_repos || []);
  }

  // Interleave buckets so multi-ext (.js/.mjs/.cjs/.ts/.tsx/.jsx) and prop-state repos are evenly mixed
  const byBucket = new Map();
  for (const r of allRepos) {
    const b = r.bucket || 'js_lib';
    if (!byBucket.has(b)) byBucket.set(b, []);
    byBucket.get(b).push(r);
  }
  const bucketKeys = [...byBucket.keys()];
  const interleaved = [];
  const maxBucketLen = Math.max(0, ...[...byBucket.values()].map((arr) => arr.length));
  for (let k = 0; k < maxBucketLen; k++) {
    for (const bk of bucketKeys) {
      const arr = byBucket.get(bk);
      if (k < arr.length) interleaved.push(arr[k]);
    }
  }

  const logPath = path.join(outDir, '_wave89_log.json');
  const rawArchPath = path.join(outDir, '_raw_arch_all.jsonl');
  const rawPropPath = path.join(outDir, '_raw_cluster_prop_all.jsonl');

  const doneLog = fs.existsSync(logPath) ? JSON.parse(fs.readFileSync(logPath, 'utf8')) : { repos: {} };
  const archRowsAll = [];
  const propRowsAll = [];
  const seenArchPromptHashes = new Set();
  const seenPropPromptHashes = new Set();
  const archQualifiedRepos = new Set();
  const spaArchQualifiedRepos = new Set();
  const propQualifiedRepos = new Set();

  if (fs.existsSync(rawArchPath)) {
    for (const line of fs.readFileSync(rawArchPath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line);
        archRowsAll.push(r);
        archQualifiedRepos.add(r.source_repo);
        if (r.arch_kind === 'spa' || r.has_dom_context) spaArchQualifiedRepos.add(r.source_repo);
        const u = String((r.prompt_messages || []).find((m) => m.role === 'user')?.content || '');
        if (u) seenArchPromptHashes.add(sha256(u.trim()));
      } catch {}
    }
  }
  if (fs.existsSync(rawPropPath)) {
    for (const line of fs.readFileSync(rawPropPath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line);
        propRowsAll.push(r);
        if ((r.prop_family_count || 0) > 0) propQualifiedRepos.add(r.source_repo);
        const u = String((r.messages || []).find((m) => m.role === 'user')?.content || '');
        if (u) seenPropPromptHashes.add(sha256(u.trim()));
      } catch {}
    }
  }

  console.log(`[${waveTag}] Loaded ${interleaved.length} candidate repos (existing archRepos=${archQualifiedRepos.size}/${targetArchRepos}, spaArchRepos=${spaArchQualifiedRepos.size}/${minSpaArchRepos}, propRepos=${propQualifiedRepos.size}/${targetPropRepos})`);

  const bundlerCycle = ['esbuild_terser', 'esbuild', 'webpack5'];
  let bundlerIdx = 0;
  let attempted = 0;
  const isSpaCandidate = (r) => Boolean(r && (r.arch_kind === 'spa' || r.has_index_html || r.bucket === 'tsx_spa' || r.bucket === 'jsx_spa'));

  // Step 2: Sequential clone -> bundle -> extract -> immediate rm -rf!
  for (let i = 0; i < interleaved.length; i++) {
    const remainingSpaCands = interleaved.slice(i).some((r) => r?.full_name && !doneLog.repos[r.full_name] && isSpaCandidate(r));
    const needSpaArch = spaArchQualifiedRepos.size < minSpaArchRepos && remainingSpaCands;
    if (archQualifiedRepos.size >= targetArchRepos && !needSpaArch && propQualifiedRepos.size >= targetPropRepos) {
      console.log(`[${waveTag}] Targets reached! archRepos=${archQualifiedRepos.size} (spa=${spaArchQualifiedRepos.size}), propRepos=${propQualifiedRepos.size}`);
      break;
    }
    if (repoLimit > 0 && attempted >= repoLimit && (archQualifiedRepos.size > 0 || propQualifiedRepos.size > 0)) {
      console.log(`[${waveTag}] Reached --limit ${repoLimit}`);
      break;
    }
    if (repoLimit > 0 && attempted >= repoLimit * 3) {
      console.log(`[${waveTag}] Reached max smoke attempts (${repoLimit * 3})`);
      break;
    }

    const rinfo = interleaved[i];
    const fn = rinfo.full_name;
    if (!fn || doneLog.repos[fn]) continue;

    const repoIsSpa = isSpaCandidate(rinfo);
    // Reserve slots for SPA Architect repos so pure library repos cannot crowd out SPA Arch rows.
    const nonSpaArchCap = Math.max(0, targetArchRepos - minSpaArchRepos);
    const nonSpaArchCount = Math.max(0, archQualifiedRepos.size - spaArchQualifiedRepos.size);
    const needArch = repoIsSpa
      ? (archQualifiedRepos.size < targetArchRepos || spaArchQualifiedRepos.size < minSpaArchRepos)
      : (archQualifiedRepos.size < targetArchRepos && (!remainingSpaCands || nonSpaArchCount < nonSpaArchCap));
    const needProp = propQualifiedRepos.size < targetPropRepos;
    if (!needArch && !needProp) continue;
    const slug = slugify(fn);
    const cloneDir = fs.mkdtempSync(path.join(os.tmpdir(), `${wavePrefix}_${slug.slice(0, 14)}_`));
    const t0 = Date.now();
    let repoArchCount = 0;
    let repoPropCount = 0;
    let repoPropBearingCount = 0;
    let detectedExt = '';
    attempted++;

    try {
      execFileSync('git', ['clone', '--depth', '1', '--single-branch', `https://github.com/${fn}.git`, cloneDir], {
        stdio: 'pipe',
        timeout: 55_000,
      });

      // ---- Part A: Expanded Multi-Ext & Larger-Bundle Architect ----
      if (needArch) {
        const prefBundler = bundlerCycle[bundlerIdx++ % bundlerCycle.length];
        const bnd = await bundleRepoForArchitect(cloneDir, rinfo, slug, prefBundler);
        if (bnd) {
          detectedExt = bnd.targetExt;
          const repoLabel = `${wavePrefix}arch__${slug}`;
          const emitArch = (r) => {
            const u = String((r.prompt_messages || []).find((m) => m.role === 'user')?.content || '');
            const ph = sha256(u.trim());
            if (seenArchPromptHashes.has(ph)) return false;
            seenArchPromptHashes.add(ph);
            archRowsAll.push(r);
            fs.appendFileSync(rawArchPath, JSON.stringify(r) + '\n', 'utf8');
            repoArchCount++;
            return true;
          };

          let gotStd = false;
          let gotStageA = false;
          let gotMerge = false;
          let gotSplit = false;

          for (const res of [1.0, 1.35, 0.8, 1.65]) {
            if (gotStd) break;
            try {
              const rows = await extractArchitectRowsFromBundle(bnd, repoLabel, rinfo, {
                resolution: res, rebalance: true, modeTag: 'standard', emitStageA: !gotStageA, emitMain: true, wavePrefix,
              });
              for (const r of rows) {
                if (r.task === 'subsystem_stage_a' && !gotStageA && emitArch(r)) gotStageA = true;
                if (r.task === 'architect_v1' && !gotStd && emitArch(r)) gotStd = true;
              }
            } catch {}
          }
          if (!gotStageA) {
            for (const resA of [1.5, 2.0]) {
              if (gotStageA) break;
              try {
                const rows = await extractArchitectRowsFromBundle(bnd, repoLabel, rinfo, {
                  resolution: resA, rebalance: true, modeTag: 'standard', emitStageA: true, emitMain: false, wavePrefix,
                });
                for (const r of rows) {
                  if (r.task === 'subsystem_stage_a' && !gotStageA && emitArch(r)) gotStageA = true;
                }
              } catch {}
            }
          }
          for (const cfg of [
            { resolution: 1.9, rebalance: false },
            { resolution: 2.3, rebalance: false },
            { resolution: 1.45, rebalance: false },
          ]) {
            if (gotMerge) break;
            try {
              const rows = await extractArchitectRowsFromBundle(bnd, repoLabel, rinfo, {
                ...cfg, modeTag: 'perturbed_merge', emitStageA: false, emitMain: true, wavePrefix,
              });
              for (const r of rows) {
                if (r.task === 'architect_v1_perturbed_merge' && !gotMerge && emitArch(r)) gotMerge = true;
              }
            } catch {}
          }
          for (const cfg of [
            { resolution: 0.45, rebalance: false },
            { resolution: 0.30, rebalance: false },
            { resolution: 0.20, rebalance: false },
            { resolution: 0.12, rebalance: false },
            { resolution: 0.65, rebalance: false },
            { resolution: 0.55, rebalance: true },
          ]) {
            if (gotSplit) break;
            try {
              const rows = await extractArchitectRowsFromBundle(bnd, repoLabel, rinfo, {
                ...cfg, modeTag: 'perturbed_split', emitStageA: false, emitMain: true, wavePrefix,
              });
              for (const r of rows) {
                if (r.task === 'architect_v1_perturbed_split' && !gotSplit && emitArch(r)) gotSplit = true;
              }
            } catch {}
          }
          if (repoArchCount > 0) {
            archQualifiedRepos.add(fn);
            if (repoIsSpa || bnd.html) spaArchQualifiedRepos.add(fn);
          }
        }
      }

      // ---- Part B: Harness-10 Prop-Heavy Real-World Cluster RL ----
      if (needProp) {
        const tryClosure = closurePropEvery > 0 && ((propQualifiedRepos.size % closurePropEvery) === 0);
        const propBnd = await bundleRepoWithTerserMangleProps(cloneDir, rinfo, slug, { tryClosure });
        if (propBnd) {
          const cRows = await extractPropClusterRowsFromBundle(propBnd, rinfo, slug, {
            maxClusters: maxPropClustersPerRepo,
            wavePrefix,
          });
          for (const r of cRows) {
            const u = String((r.messages || []).find((m) => m.role === 'user')?.content || '');
            const ph = sha256(u.trim());
            if (seenPropPromptHashes.has(ph)) continue;
            seenPropPromptHashes.add(ph);
            propRowsAll.push(r);
            fs.appendFileSync(rawPropPath, JSON.stringify(r) + '\n', 'utf8');
            repoPropCount++;
            if ((r.prop_family_count || 0) > 0) repoPropBearingCount++;
          }
          if (repoPropBearingCount > 0) propQualifiedRepos.add(fn);
        }
      }

      const elapsedS = Number(((Date.now() - t0) / 1000).toFixed(1));
      doneLog.repos[fn] = {
        ok: repoArchCount > 0 || repoPropCount > 0,
        bucket: rinfo.bucket,
        framework: rinfo.framework,
        ext: detectedExt,
        arch_rows: repoArchCount,
        prop_rows: repoPropCount,
        prop_bearing_rows: repoPropBearingCount,
        elapsed_s: elapsedS,
      };
      console.log(
        `[w89-h10] (${attempted}/${interleaved.length}) ${fn} [${rinfo.bucket}/${rinfo.framework}${detectedExt ? `/${detectedExt}` : ''}] `
        + `arch=+${repoArchCount} (repos=${archQualifiedRepos.size}/${targetArchRepos}) `
        + `prop=+${repoPropCount} (bearing=${repoPropBearingCount}, repos=${propQualifiedRepos.size}/${targetPropRepos}) ${elapsedS}s`,
      );
    } catch (err) {
      doneLog.repos[fn] = { ok: false, reason: String(err?.message || err).slice(0, 140), bucket: rinfo.bucket };
      console.log(`[w89-h10] (${attempted}/${interleaved.length}) ERR ${fn}: ${doneLog.repos[fn].reason}`);
    } finally {
      fs.rmSync(cloneDir, { recursive: true, force: true });
      fs.writeFileSync(logPath, JSON.stringify(doneLog, null, 2) + '\n', 'utf8');
    }
  }

  // Step 3: Split Part A into strictly repo-disjoint `train_arch_rl.jsonl` & `train_arch_sft_anchor.jsonl`
  const archRepoList = [...new Set(archRowsAll.map((r) => r.source_repo))].sort();
  const nSftRepos = archRepoList.length >= 2
    ? Math.max(1, Math.round(archRepoList.length * sftAnchorFrac))
    : 0;
  // Deterministic stride selection so SFT anchor spans every extension & bucket evenly
  const sftRepoSet = new Set();
  if (nSftRepos > 0) {
    const step = archRepoList.length / nSftRepos;
    for (let k = 0; k < nSftRepos; k++) {
      sftRepoSet.add(archRepoList[Math.min(archRepoList.length - 1, Math.floor(k * step))]);
    }
  }
  const archRlRows = archRowsAll.filter((r) => !sftRepoSet.has(r.source_repo));
  const archSftRows = archRowsAll.filter((r) => sftRepoSet.has(r.source_repo));

  // Step 4: Enforce >= minPropShare (default >= 65%, well above >= 60% floor) on Part B Cluster RL
  const propBearing = propRowsAll.filter((r) => (r.prop_family_count || 0) > 0 && Object.keys(r.gold_properties || {}).length > 0 && (r.property_families || []).length > 0);
  const propNonBearing = propRowsAll.filter((r) => !((r.prop_family_count || 0) > 0 && Object.keys(r.gold_properties || {}).length > 0 && (r.property_families || []).length > 0));
  const maxAllowedNonProp = propBearing.length > 0
    ? Math.floor((propBearing.length * (1 - minPropShare)) / minPropShare)
    : 0;
  const clusterPropFinal = [...propBearing, ...propNonBearing.slice(0, maxAllowedNonProp)];

  const archRlPath = path.join(outDir, 'train_arch_rl.jsonl');
  const archSftPath = path.join(outDir, 'train_arch_sft_anchor.jsonl');
  const clusterPropPath = path.join(outDir, 'train_cluster_prop_rl.jsonl');

  writeJsonl(archRlPath, archRlRows);
  writeJsonl(archSftPath, archSftRows);
  writeJsonl(clusterPropPath, clusterPropFinal);

  // Step 5: Compute summary metrics & run mandatory `r64_seen_ledger.py audit --fail-on-overlap`
  const extDist = {};
  const taskDist = {};
  let subgroupSplitRows = 0;
  let validOracleCount = 0;
  let rewardSum = 0;
  let modCountMax = 0;
  for (const r of archRowsAll) {
    extDist[r.ext || '.js'] = (extDist[r.ext || '.js'] || 0) + 1;
    taskDist[r.task || 'unknown'] = (taskDist[r.task || 'unknown'] || 0) + 1;
    if (r.uses_subgroup_ids_split) subgroupSplitRows++;
    if (r.gt_grade?.valid) validOracleCount++;
    rewardSum += Number(r.gt_grade?.reward || 0);
    if ((r.nonlib_mod_count || 0) > modCountMax) modCountMax = r.nonlib_mod_count;
  }

  const propFwDist = {};
  let totalPropFamilies = 0;
  let propBearingFinal = 0;
  for (const r of clusterPropFinal) {
    propFwDist[r.framework || 'oss'] = (propFwDist[r.framework || 'oss'] || 0) + 1;
    totalPropFamilies += Number(r.prop_family_count || 0);
    if ((r.prop_family_count || 0) > 0 && (r.property_families || []).length > 0 && Object.keys(r.gold_properties || {}).length > 0) {
      propBearingFinal++;
    }
  }

  const auditRes = noAudit
    ? { ok: true, output: 'skipped (--no-audit)' }
    : runSeenLedgerAudit([archRlPath, archSftPath, clusterPropPath]);

  const diskBytes = getDirBytes(outDir);
  const manifest = {
    wave: waveTag,
    harness_rev: HARNESS_REV,
    created_at: new Date().toISOString(),
    smoke_mode: smokeMode,
    part_a_architect: {
      total_rows: archRowsAll.length,
      rl_rows: archRlRows.length,
      sft_anchor_rows: archSftRows.length,
      total_repos: archRepoList.length,
      rl_repos: archRepoList.length - sftRepoSet.size,
      sft_anchor_repos: sftRepoSet.size,
      ext_distribution: extDist,
      task_distribution: taskDist,
      subgroup_ids_split_rows: subgroupSplitRows,
      max_nonlib_mod_count: modCountMax,
      oracle_valid_rate: archRowsAll.length ? Number((validOracleCount / archRowsAll.length).toFixed(4)) : 0,
      oracle_mean_reward: archRowsAll.length ? Number((rewardSum / archRowsAll.length).toFixed(4)) : 0,
    },
    part_b_cluster_prop_rl: {
      total_rows: clusterPropFinal.length,
      total_repos: new Set(clusterPropFinal.map((r) => r.source_repo)).size,
      prop_bearing_rows: propBearingFinal,
      prop_bearing_share: clusterPropFinal.length ? Number((propBearingFinal / clusterPropFinal.length).toFixed(4)) : 0,
      total_gold_prop_families: totalPropFamilies,
      mean_prop_families_per_bearing_row: propBearingFinal ? Number((totalPropFamilies / propBearingFinal).toFixed(2)) : 0,
      framework_distribution: propFwDist,
    },
    disk_usage_mb: Number((diskBytes / (1024 * 1024)).toFixed(2)),
    zero_overlap_audit: auditRes,
  };

  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  console.log('\n[w89-h10] SUMMARY:\n' + JSON.stringify(manifest, null, 2));

  if (!noAudit && !auditRes.ok) {
    console.error('[w89-h10] FATAL: r64_seen_ledger.py audit --fail-on-overlap FAILED!');
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
