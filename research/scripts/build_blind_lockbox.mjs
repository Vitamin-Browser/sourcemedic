#!/usr/bin/env node
/**
 * Build Anti-Overfitting Safeguard #2: SourceMedic / Athelas Blind Lockbox v1
 *
 * Produces TWO strictly unseen, zero-contamination held-out evaluation suites in
 * `.local/blind-lockbox-v1/` (keeping `/tmp` clean after every cloned repo):
 *
 *   1. Lockbox A — Deobfuscation (`deobf-corpus/`, 30 unseen real-world OSS bundles):
 *      - 30 unique unseen MIT/Apache-2.0/BSD/ISC OSS repos across real
 *        `vite_rollup`, `esbuild`, `terser`, `terser_mangle_props`, and `webpack5` builds
 *      - Real ground-truth Source Map v3 + `buildOracle` grading specs
 *      - 100% strict AST parseable AND 100% runnable in stub DOM (`checkLoadableInStubDom`)
 *      - Directly compatible with:
 *        `benchmarks/wide_bench/run.mjs --corpus .local/blind-lockbox-v1/deobf-corpus --slice wide --harnesses sourcemedic`
 *
 *   2. Lockbox B — Architect (`blind_lockbox_arch.jsonl`, 40 unseen real-world OSS rows):
 *      - 40 unique unseen MIT/Apache-2.0/BSD/ISC OSS repos (disjoint from Lockbox A!)
 *      - Enforces ALL `build_wave88_arch.mjs` invariants: zero `__sm_all`, zero `.ts/.tsx/.jsx`,
 *        zero `pkg/package/work/tmp` prefixes, real HTML/DOM for SPAs, balanced tasks
 *        (`architect_v1` / `architect_v1_perturbed_merge` / `architect_v1_perturbed_split` /
 *        `subsystem_stage_a`), and 100% `architect_grader.mjs` oracle valid
 *      - Directly compatible with `research/scripts/eval_architect.py`
 *
 *   3. Permanent Contamination Guard (`research/benchmarks/blind_lockbox_v1_forbidden.json`):
 *      - Records all 70 Lockbox repo names, URLs, slugs, case IDs, prompt hashes,
 *        composite hashes, and bundle code hashes so `r64_seen_ledger.py audit --fail-on-overlap`
 *        permanently blocks any future training dataset from overlapping the Blind Lockbox.
 *
 * Usage:
 *   node research/scripts/build_blind_lockbox.mjs --all
 *   node research/scripts/build_blind_lockbox.mjs --discover-only
 *   node research/scripts/build_blind_lockbox.mjs --build-deobf
 *   node research/scripts/build_blind_lockbox.mjs --build-arch
 *   node research/scripts/build_blind_lockbox.mjs --write-forbidden
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const DEFAULT_OUT_DIR = path.join(REPO_ROOT, '.local/blind-lockbox-v1');
const FORBIDDEN_OUT_PATH = path.join(REPO_ROOT, 'research/benchmarks/blind_lockbox_v1_forbidden.json');

const serviceReq = createRequire(path.join(REPO_ROOT, 'service/package.json'));
const researchReq = createRequire(path.join(REPO_ROOT, 'research/package.json'));
const hardReq = createRequire(path.join(REPO_ROOT, '.local/hard-compilers/package.json'));

const esbuild = serviceReq('esbuild');
const { parse: babelParse } = serviceReq('@babel/parser');
const { minify: terserMinify } = researchReq('terser');
const remappingMod = researchReq('@jridgewell/remapping');
const remapping = remappingMod.default || remappingMod;
const webpack = hardReq('webpack');

import { TraceMap, originalPositionFor } from '../../service/node_modules/@jridgewell/trace-mapping/dist/trace-mapping.mjs';
import { dispatch } from '../../service/src/ast_rpc_daemon.mjs';
import { lexJs, alignTokens } from '../../service/src/source_map_tools.mjs';
import {
  ARCHITECT_RESPONSE_SCHEMA,
  ARCHITECT_SCHEMA_VERSION,
  SUBSYSTEM_ARCHITECT_RESPONSE_SCHEMA,
  buildArchitectMessages,
  buildSubsystemArchitectMessages,
  buildUnitAliasTables,
  clusterModulesIntoSubsystems,
  deriveBundleStem,
  sanitizeModulePath,
} from '../../service/src/module_architect.mjs';
import { gradeArchitectPlan, gradeSubsystemPlan } from './architect_grader.mjs';
import { buildOracle, checkLoadableInStubDom, gradeMap } from '../../benchmarks/wide_bench/grade.mjs';

// ===================== Constants & Invariants =====================
const ALLOWED_LICENSES = new Set(['mit', 'apache-2.0', 'bsd-3-clause', 'bsd-2-clause', 'isc']);

const BAD_NAME_RE = /(?:starter|template|boilerplate|example|demo|tutorial|awesome|course|learn|workshop|portfolio|resume|cv|blog|docs|website|homepage|landing|hello[-_]?world|vite[-_]?plugin|webpack[-_]?plugin|rollup[-_]?plugin|babel[-_]?plugin|eslint|prettier|create[-_]|shadcn[-_]?ui$|^vite$|^rollup$|^esbuild$|^terser$|interview|leetcode|algorithms[-_]?js|cheatsheet|notes|dotfiles|configs?|mirror|fork|clone[-_]|backup|zag[-_]?js|dexie|twind|vanilla[-_]?extract|tanstack[-_]?virtual)/i;
const BAD_DESC_RE = /\b(starter|template|boilerplate|awesome list|curated list|tutorial|course|interview|cheatsheet|dotfiles|homework|mirror of|fork of)\b/i;

// Reject overly generic single-word repo names so blind_lockbox_v1_forbidden.json never causes false positives
const GENERIC_REPO_NAMES = new Set([
  'app', 'api', 'audio', 'video', 'store', 'state', 'router', 'parser', 'utils', 'helpers',
  'client', 'server', 'hooks', 'forms', 'table', 'modal', 'icons', 'theme', 'themes', 'graph',
  'chart', 'editor', 'canvas', 'player', 'logger', 'cache', 'queue', 'events', 'types', 'schema',
  'config', 'plugin', 'engine', 'render', 'studio', 'viewer', 'picker', 'slider', 'select',
  'button', 'dialog', 'drawer', 'layout', 'styles', 'colors', 'models', 'routes', 'checks',
  'guards', 'tokens', 'format', 'crypto', 'matrix', 'vector', 'signal', 'stream', 'worker',
  'bridge', 'socket', 'cookie', 'search', 'filter', 'widget', 'portal', 'scroll', 'resize',
  'common', 'shared', 'global', 'kernel', 'loader', 'runner', 'driver', 'macros', 'script',
  'system', 'module', 'bundle', 'assets', 'public', 'static', 'images', 'chrome', 'mobile',
  'native', 'arcade', 'puzzle', 'tetris', 'chess', 'snake', 'clock', 'timer', 'notes', 'todos',
  'music', 'paint', 'board', 'cards', 'world', 'space', 'light', 'sound', 'media', 'files',
  'tools', 'admin', 'panel', 'lists', 'grids', 'trees', 'views', 'pages', 'react', 'svelte',
  'solid', 'index', 'entry', 'chunk', 'vendor', 'shared', 'core', 'base', 'main', 'test',
  'tests', 'specs', 'bench', 'build', 'dist', 'src', 'lib', 'pkg', 'web', 'cli', 'sdk', 'dom',
]);

const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'build', 'out', 'coverage', '__tests__', '__mocks__',
  'test', 'tests', 'spec', 'specs', 'docs', 'examples', 'demo', 'bench', 'benchmarks',
  'scripts', 'fixtures', 'mocks', 'types', '@types', 'assets', 'styles', 'css', 'scss',
  'images', 'img', 'icons', 'fonts', 'static', 'public', 'locales', 'i18n', '.github',
  'stories', 'storybook', 'e2e', 'cypress', 'playwright', 'migrations', 'prisma', 'docker',
  'pkg', 'package', 'work', 'tmp',
]);

// Wave-88 strict Architect invariants
const MIN_NONLIB_MODS = 3;
const MAX_NONLIB_MODS = 16;
const MIN_GT_FILES = 3;
const MAX_GT_FILES = 20;
const MIN_GT_DIRS = 2;
const MAX_GT_DIRS = 6;
const MAX_ARCH_PROMPT_BYTES = 22_000;
const MAX_ARCH_TARGET_CHARS = 4_200;
const MIN_CLUE_FRACTION = 0.50;
const MIN_ARCH_BUNDLE_BYTES = 3_500;
const MAX_ARCH_BUNDLE_BYTES = 62_000;
const MIN_DELTA_PARTITION_PERTURBED = 0.05;

// Deobf Lockbox A invariants
const MIN_DEOBF_BYTES = 2_800;
const MAX_DEOBF_BYTES = 52_000;
const MIN_DEOBF_LABELS = 15;
const MIN_DEOBF_MANGLE_PROPS = 8;

const DEOBF_PROFILE_TARGETS = {
  vite_rollup: 6,
  esbuild: 6,
  terser: 6,
  terser_mangle_props: 6,
  webpack5: 6,
};

const ARCH_TASK_TARGETS = {
  architect_v1: 12,
  architect_v1_perturbed_merge: 10,
  architect_v1_perturbed_split: 10,
  subsystem_stage_a: 8,
};

const BAD_WRAPPER_RE = /(?:^|\/)(?:pkg|package|work|tmp)\//i;
const BAD_EXT_RE = /\.(?:ts|tsx|mts|cts|jsx)(?:$|\b)/i;
const FORBIDDEN_BARREL_RE = /__sm_all|__sm_barrel/i;
const STRIP_WRAPPER_DIRS_RE = /^(?:src|lib|esm|es|dist|cjs|build|pkg|package|work|tmp|source|packages\/[^/]+)\//i;
const NON_ENGLISH_WORD_RE = /\b(?:para|como|quando|nao|sao|voce|este|esta|todos|todas|pode|pelo|pela|dos|das|uma|erro|conteudo|versao|arquivo|funcao|dados|usuario|con|sin|por|los|las|del|una|uno|archivo|funcion|datos|dans|avec|pour|sur|les|des|une|est|sont|fichier|donnees|und|der|die|das|mit|fuer|ein|eine|nicht|wird|datei|daten|van|het|een|voor|met|che|della|degli|sono|questo)\b/i;

const RESERVED_PROPS = [
  'length', 'prototype', 'constructor', 'toString', 'valueOf', 'name', 'message', 'stack', 'cause',
  'push', 'pop', 'shift', 'unshift', 'slice', 'splice', 'map', 'filter', 'reduce', 'reduceRight', 'forEach',
  'find', 'findIndex', 'findLast', 'some', 'every', 'includes', 'indexOf', 'lastIndexOf', 'join', 'sort',
  'reverse', 'concat', 'flat', 'flatMap', 'fill', 'at', 'from', 'isArray', 'of',
  'keys', 'values', 'entries', 'assign', 'create', 'freeze', 'seal', 'defineProperty', 'defineProperties',
  'getOwnPropertyDescriptor', 'getOwnPropertyNames', 'getPrototypeOf', 'setPrototypeOf', 'hasOwnProperty', 'fromEntries', 'hasOwn',
  'get', 'set', 'has', 'delete', 'clear', 'add', 'size', 'then', 'catch', 'finally', 'resolve', 'reject', 'all', 'race', 'allSettled',
  'trim', 'trimStart', 'trimEnd', 'split', 'replace', 'replaceAll', 'match', 'matchAll', 'search', 'test', 'exec',
  'startsWith', 'endsWith', 'toLowerCase', 'toUpperCase', 'padStart', 'padEnd', 'repeat', 'charAt', 'charCodeAt', 'codePointAt',
  'substring', 'substr', 'toFixed', 'toPrecision', 'toExponential', 'isNaN', 'isFinite', 'isInteger', 'parseInt', 'parseFloat',
  'floor', 'ceil', 'round', 'trunc', 'abs', 'min', 'max', 'random', 'pow', 'sqrt', 'sign', 'sin', 'cos', 'tan', 'atan2', 'log', 'exp',
  'now', 'parse', 'stringify', 'getTime', 'toISOString', 'toJSON',
  'document', 'window', 'globalThis', 'self', 'console', 'log', 'warn', 'error', 'info', 'debug',
  'getElementById', 'querySelector', 'querySelectorAll', 'getElementsByTagName', 'getElementsByClassName',
  'createElement', 'createElementNS', 'createTextNode', 'createDocumentFragment', 'appendChild', 'removeChild',
  'insertBefore', 'replaceChild', 'addEventListener', 'removeEventListener', 'dispatchEvent',
  'setAttribute', 'getAttribute', 'removeAttribute', 'hasAttribute', 'classList', 'className',
  'textContent', 'innerHTML', 'innerText', 'outerHTML', 'style', 'dataset', 'cssText', 'setProperty', 'getPropertyValue',
  'value', 'checked', 'disabled', 'selected', 'hidden', 'open', 'target', 'currentTarget', 'preventDefault', 'stopPropagation',
  'key', 'code', 'type', 'detail', 'click', 'submit', 'change', 'input', 'keydown', 'keyup', 'focus', 'blur',
  'children', 'childNodes', 'firstChild', 'lastChild', 'parentElement', 'parentNode', 'nextSibling', 'previousSibling', 'closest', 'matches', 'contains', 'remove', 'append', 'prepend',
  'width', 'height', 'left', 'top', 'right', 'bottom', 'x', 'y', 'getBoundingClientRect', 'getContext',
  'fillRect', 'clearRect', 'strokeRect', 'beginPath', 'closePath', 'moveTo', 'lineTo', 'stroke', 'fill', 'arc', 'save', 'restore', 'translate', 'scale', 'rotate',
  'fillStyle', 'strokeStyle', 'lineWidth', 'font', 'fillText', 'measureText', 'canvas',
  'localStorage', 'sessionStorage', 'getItem', 'setItem', 'removeItem', 'location', 'href', 'pathname', 'hash', 'origin', 'protocol', 'host',
  'URL', 'createObjectURL', 'revokeObjectURL', 'Blob', 'File', 'FormData', 'Headers', 'Request', 'Response', 'fetch', 'AbortController', 'signal', 'abort',
  'default', 'exports', 'module', 'require', 'call', 'apply', 'bind', 'next', 'done', 'return', 'throw',
  'buffer', 'byteLength', 'byteOffset', 'subarray', 'set', 'read', 'write', 'encode', 'decode',
  'Symbol', 'iterator', 'asyncIterator', 'toStringTag', 'status', 'ok', 'text', 'json', 'arrayBuffer', 'blob',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame',
  'onClick', 'onChange', 'onInput', 'onSubmit', 'onKeyDown', 'id', 'props', 'state', 'ref', 'current',
];

const PARSE_OPTS = {
  sourceType: 'unambiguous',
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  allowImportExportEverywhere: true,
  errorRecovery: false,
  plugins: ['jsx', 'typescript', 'classProperties', 'classPrivateProperties', 'classPrivateMethods', 'decorators-legacy'],
};

let HARNESS_REV = 'unknown';
try {
  HARNESS_REV = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
} catch {}

// ===================== General Utilities =====================
function slugify(fullName) {
  return String(fullName || '').replace('/', '__').replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase();
}

function repoShortName(fullName) {
  const name = String(fullName || '').split('/').pop() || 'app';
  const clean = name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 36);
  return clean || 'app';
}

function stripSmComment(code) {
  return String(code || '').replace(/\n?\/\/# sourceMappingURL=[^\n]*\s*$/m, '').trim();
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function normalizeUserPrompt(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((ln) => ln.replace(/[ \t]+$/g, ''))
    .join('\n')
    .trim();
}

function computeRowHashes(row) {
  const msgs = row.prompt_messages || row.messages || [];
  let prompt = '';
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role === 'user') {
      prompt = normalizeUserPrompt(msgs[i].content);
      break;
    }
  }
  const repo = String(row.repo || '').trim().toLowerCase();
  const asset = String(row.asset || row.filename || row.bundle_stem || '').trim().toLowerCase();
  const clusterId = String(row.cluster_id || '').trim().toLowerCase();
  const variant = String(row.compiler_variant || row.profile || row.variant || '').trim().toLowerCase();
  const task = String(row.task || '').trim().toLowerCase();
  const raKey = (repo || asset || clusterId || variant || task)
    ? `${repo}|${asset}|${clusterId}|${variant}|${task}`
    : '';
  return {
    prompt_hash: sha256(prompt),
    composite_hash: sha256(`${prompt}\n@@repo_asset=${raKey}`),
  };
}

function utf8PromptBytes(msgs) {
  let total = 0;
  for (const m of (msgs || [])) total += Buffer.byteLength(String(m?.content || ''), 'utf8');
  return total;
}

function isStrictParseable(code) {
  if (typeof code !== 'string' || !code.trim()) return false;
  try {
    babelParse(code, PARSE_OPTS);
    return true;
  } catch {
    return false;
  }
}

function composeMap(outerMap, innerMap) {
  if (!innerMap) return outerMap;
  const o = typeof outerMap === 'string' ? JSON.parse(outerMap) : outerMap;
  const i = typeof innerMap === 'string' ? JSON.parse(innerMap) : innerMap;
  if (!o.sourcesContent?.length && i.sourcesContent) o.sourcesContent = [null];
  const innerName = o.sources?.[0] || 'unmin.js';
  const iFixed = { ...i, file: innerName };
  return remapping([o, iFixed], () => null);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ===================== Exclusion Set Loader (Python r64_seen_ledger + ALL .local datasets) =====================
function loadComprehensiveExclusions() {
  const pyCode = `
import json, sys
from pathlib import Path
repo_root = Path(${JSON.stringify(REPO_ROOT)})
sys.path.insert(0, str(repo_root / "research" / "scripts"))
import r64_seen_ledger as r64

try:
    from build_wave38_vite_spa import DEFAULT_REPOS as W38_DEFAULT_REPOS
except Exception:
    W38_DEFAULT_REPOS = []

def add_variants(toks, raw):
    s = str(raw or "").strip()
    if not s:
        return
    toks |= r64._expand_token_variants(s)
    if "/" in s and not s.startswith("http"):
        parts = [p for p in s.lower().split("/") if p]
        if len(parts) == 2:
            owner, name = parts
            for cand in (name, f"{owner}__{name}", f"{owner}-{name}", f"{owner}/{name}"):
                toks |= r64._expand_token_variants(cand)

eval_forb = r64.load_eval_forbidden(repo_root)
exact = set(eval_forb.get("exact_tokens") or ())
sub = set(eval_forb.get("substring_tokens") or ())
seen = set()

ledger = r64.load_ledger()
for k in (ledger.get("item_keys") or {}):
    repo = k.split("|")[0]
    if repo:
        add_variants(seen, repo)

for r in W38_DEFAULT_REPOS:
    if isinstance(r, dict) and r.get("full_name"):
        add_variants(seen, r["full_name"])

local_dir = repo_root / ".local"

# Explicitly ingest ALL Wave 88 repos (manifest + discovered + raw jsonl)
w88_dir = local_dir / "sourcemedic-wave88-arch"
if w88_dir.is_dir():
    w88_man = w88_dir / "manifest.json"
    if w88_man.is_file():
        d = json.loads(w88_man.read_text(encoding="utf-8"))
        for grp in ("rl_repos", "sft_anchor_repos"):
            for r in (d.get("repos") or {}).get(grp) or []:
                add_variants(seen, r)
    for fp in w88_dir.glob("discovered*.json"):
        try:
            d = json.loads(fp.read_text(encoding="utf-8"))
            for r in d.get("arch_repos") or []:
                if isinstance(r, dict) and r.get("full_name"):
                    add_variants(seen, r["full_name"])
        except Exception:
            pass
    for fp in w88_dir.glob("*.jsonl"):
        try:
            with fp.open("r", encoding="utf-8") as fh:
                for line in fh:
                    if not line.strip():
                        continue
                    try:
                        row = json.loads(line)
                    except Exception:
                        continue
                    for k in ("repo", "source_repo"):
                        if row.get(k):
                            add_variants(seen, row[k])
        except Exception:
            pass

# Scan ALL .local/sourcemedic-*, .local/wave*, .local/oss-wave-*, .local/benchmark-corpus-*, .local/source-project-rows-*
for pat in ("sourcemedic-*", "wave*", "oss-wave-*", "benchmark-corpus-*", "source-project-rows-*"):
    for wdir in sorted(local_dir.glob(pat)):
        if not wdir.is_dir():
            continue
        if wdir.name == "blind-lockbox-v1":
            continue
        # Subdirs named after repos (apps/, grader/, _js_sources/, eval/, train/)
        for subname in ("apps", "grader", "_js_sources", "eval", "train"):
            sd = wdir / subname
            if sd.is_dir():
                for ch in sd.iterdir():
                    if ch.is_dir():
                        add_variants(seen, ch.name)
        # Ledger files in source-project-rows-*
        for lf in wdir.glob("ledger-*.json"):
            stem = lf.stem[len("ledger-"):]
            add_variants(seen, stem.split("--")[0])
        # All JSONL files (extract repo / source_repo)
        for fp in wdir.glob("*.jsonl"):
            try:
                with fp.open("r", encoding="utf-8") as fh:
                    for line in fh:
                        if not line.strip():
                            continue
                        try:
                            row = json.loads(line)
                        except Exception:
                            continue
                        for k in ("repo", "source_repo", "sourceRepo", "slug"):
                            if row.get(k):
                                add_variants(seen, row[k])
            except Exception:
                pass
        # All manifest / repo discovery JSONs
        for jp in list(wdir.glob("*repos*.json")) + [wdir / "manifest.json", wdir / "corpus_manifest.json"]:
            if not jp.is_file():
                continue
            try:
                d = json.loads(jp.read_text(encoding="utf-8"))
            except Exception:
                continue
            if not isinstance(d, dict):
                continue
            for lst_k in ("vite_repos", "prop_repos", "webapp_terser_repos", "mp_repos", "arch_repos", "repos", "packages", "apps", "cases", "forbidden_train_repos"):
                val = d.get(lst_k)
                if isinstance(val, list):
                    for it in val:
                        if isinstance(it, str):
                            add_variants(seen, it)
                        elif isinstance(it, dict):
                            for k in ("full_name", "repo", "source_repo", "sourceRepo", "pkg", "slug", "id", "family"):
                                if it.get(k):
                                    add_variants(seen, it[k])
                elif isinstance(val, dict):
                    for sub_v in val.values():
                        if isinstance(sub_v, list):
                            for it in sub_v:
                                if isinstance(it, str):
                                    add_variants(seen, it)

print(json.dumps({
    "eval_exact": sorted(exact),
    "eval_sub": sorted(sub),
    "seen_tokens": sorted(seen),
}))
`;
  const raw = execFileSync('python3', ['-c', pyCode], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const parsed = JSON.parse(raw);
  return {
    evalExact: new Set(parsed.eval_exact),
    evalSub: new Set(parsed.eval_sub),
    seenTokens: new Set(parsed.seen_tokens),
  };
}

function expandRepoVariants(raw) {
  const out = new Set();
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return out;
  out.add(s);
  const cleaned = s
    .replace(/\.(?:m?js|cjs|ts|tsx|jsx|json|map)$/, '')
    .replace(/^(?:npm__|spa__|oss__|webapp__|w\d+(?:app|spa|arch)__|v\d+app__|oss-|lockbox__)/i, '')
    .replace(/@/g, '')
    .replace(/\//g, '__')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '');
  if (cleaned) {
    out.add(cleaned);
    out.add(cleaned.replace(/__/g, '-'));
    out.add(cleaned.replace(/_/g, '-'));
    if (cleaned.includes('__')) {
      const tail = cleaned.split('__').pop().replace(/^[-._]+|[-._]+$/g, '');
      if (tail) {
        out.add(tail);
        out.add(tail.replace(/_/g, '-'));
      }
    }
  }
  return out;
}

function isRepoStrictlyFresh(fullName, exclusions) {
  if (!fullName || !fullName.includes('/')) return { ok: false, reason: 'bad_name' };
  const [owner, name] = fullName.toLowerCase().split('/', 2);
  if (name.length < 5) return { ok: false, reason: 'too_short' };
  if (GENERIC_REPO_NAMES.has(name) || GENERIC_REPO_NAMES.has(name.replace(/[-_]/g, ''))) {
    return { ok: false, reason: 'generic_name' };
  }
  if (BAD_NAME_RE.test(name)) return { ok: false, reason: 'bad_name_re' };
  const cands = [
    fullName,
    name,
    `${owner}__${name}`,
    `${owner}-${name}`,
    `lockbox__${owner}__${name}`,
  ];
  for (const cand of cands) {
    const toks = expandRepoVariants(cand);
    for (const t of toks) {
      if (exclusions.evalExact.has(t)) return { ok: false, reason: `eval_exact:${t}` };
      if (exclusions.seenTokens.has(t)) return { ok: false, reason: `seen:${t}` };
      const norm = t.replace(/__/g, '-').replace(/_/g, '-');
      if (norm.length >= 5) {
        for (const sub of exclusions.evalSub) {
          if (norm === sub || `-${norm}-`.includes(`-${sub}-`)) {
            return { ok: false, reason: `eval_sub:${sub}` };
          }
        }
      }
    }
  }
  return { ok: true, reason: 'ok' };
}

function markRepoUsed(fullName, exclusions) {
  const [owner, name] = fullName.toLowerCase().split('/', 2);
  for (const cand of [fullName, name, `${owner}__${name}`, `${owner}-${name}`]) {
    for (const t of expandRepoVariants(cand)) exclusions.seenTokens.add(t);
  }
}

// ===================== GitHub API Discovery =====================
let _ghToken = null;
function getGhToken() {
  if (!_ghToken) {
    _ghToken = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', timeout: 10_000 }).trim();
  }
  return _ghToken;
}

async function ghApi(endpoint) {
  const url = `https://api.github.com/${endpoint.replace(/^\/+/, '')}`;
  const headers = {
    Authorization: `Bearer ${getGhToken()}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'sourcemedic-blind-lockbox-v1',
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const resp = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
      if (resp.status === 403 || resp.status === 429) {
        const waitMs = 15_000 * (attempt + 1);
        console.error(`  [rate-limit ${resp.status}] sleeping ${waitMs / 1000}s for ${endpoint.slice(0, 60)}...`);
        await sleep(waitMs);
        continue;
      }
      if (resp.status === 404 || resp.status === 422) return null;
      if (!resp.ok) {
        await sleep(1000);
        continue;
      }
      return await resp.json();
    } catch {
      await sleep(1000);
    }
  }
  return null;
}

async function searchGithubRepos(query, { perPage = 100, pages = 1, sort = 'stars', startPage = 1 } = {}) {
  const out = [];
  for (let page = startPage; page < Math.min(11, startPage + pages); page++) {
    const q = encodeURIComponent(query);
    const data = await ghApi(`search/repositories?q=${q}&sort=${sort}&order=desc&per_page=${perPage}&page=${page}`);
    if (!data || !Array.isArray(data.items)) break;
    out.push(...data.items);
    if (data.items.length < perPage) break;
    await sleep(2200);
  }
  return out;
}

const SPA_ENTRY_FILES = new Set([
  'main.tsx', 'main.ts', 'main.jsx', 'main.js',
  'index.tsx', 'index.ts', 'index.jsx', 'index.js',
  'app.tsx', 'app.jsx', 'app.ts', 'app.js',
]);
const LIB_TS_ENTRY_FILES = new Set(['index.ts', 'index.tsx', 'main.ts', 'mod.ts']);
const LIB_JS_ENTRY_FILES = new Set(['index.js', 'index.mjs', 'index.jsx', 'main.js', 'main.mjs', 'app.js']);

async function inspectRepoCandidate(fullName, mode, bucket) {
  const rootItems = await ghApi(`repos/${fullName}/contents`);
  if (!Array.isArray(rootItems)) return null;
  const names = new Map(rootItems.filter((it) => it && typeof it === 'object').map((it) => [String(it.name), it.type]));
  if (!names.has('package.json')) return null;
  if (['next.config.js', 'next.config.mjs', 'next.config.ts', 'nuxt.config.ts', 'nuxt.config.js', 'angular.json', 'astro.config.mjs', 'astro.config.ts'].some((x) => names.has(x))) {
    return null;
  }

  const hasVite = ['ts', 'js', 'mjs', 'mts', 'cjs'].some((ext) => names.has(`vite.config.${ext}`));
  const hasHtml = names.has('index.html');
  const hasTsconfig = names.has('tsconfig.json');
  const isSpa = hasVite || hasHtml;

  // Inspect package.json for framework, dependencies count, workspaces
  let pj = null;
  const pkgObj = await ghApi(`repos/${fullName}/contents/package.json`);
  if (pkgObj && typeof pkgObj.content === 'string') {
    try {
      pj = JSON.parse(Buffer.from(pkgObj.content, 'base64').toString('utf8'));
    } catch {}
  }
  if (!pj) return null;
  const deps = pj.dependencies || {};
  const devDeps = pj.devDependencies || {};
  const allDeps = { ...deps, ...devDeps };
  if (['@sveltejs/kit', 'nuxt', 'next', 'astro', 'vitepress', 'docusaurus', '@remix-run/react', 'electron', 'react-native'].some((k) => k in allDeps)) {
    return null;
  }
  if (pj.workspaces || Object.values(allDeps).some((v) => String(v).startsWith('workspace:'))) {
    return null;
  }

  let fw = 'oss';
  if ('react' in allDeps || 'react-dom' in allDeps) fw = 'react';
  else if ('preact' in allDeps) fw = 'preact';
  else if ('vue' in allDeps) fw = 'vue';
  else if ('svelte' in allDeps) fw = 'svelte';
  else if ('solid-js' in allDeps) fw = 'solid';
  else if (isSpa) fw = 'vanilla-spa';
  else fw = hasTsconfig ? 'vanilla-ts' : 'vanilla-js';

  // Mode-specific directory checks
  if (mode === 'deobf') {
    if (bucket === 'vite_spa') {
      if (!hasVite || !hasHtml || names.get('src') !== 'dir') return null;
      // Prefer lightweight Vite SPAs (vanilla/preact/svelte/solid) so single-file bundle fits <= 52 KB cleanly!
      if (fw === 'react' || fw === 'vue') return null;
      const srcItems = await ghApi(`repos/${fullName}/contents/src`);
      if (!Array.isArray(srcItems)) return null;
      const codeFiles = srcItems.filter((it) => it.type === 'file' && /\.(?:ts|tsx|js|jsx|mjs|svelte)$/.test(String(it.name || '')) && !String(it.name).endsWith('.d.ts')).map((it) => String(it.name));
      if (codeFiles.length < 1) return null;
      return {
        full_name: fullName,
        mode,
        bucket,
        arch_kind: 'spa',
        framework: fw,
        src_dir: 'src',
        subdirs: srcItems.filter((it) => it.type === 'dir' && !SKIP_DIRS.has(String(it.name).toLowerCase())).map((it) => String(it.name)).slice(0, 10),
        entry_files: codeFiles.slice(0, 6),
        dep_count: Object.keys(deps).length,
        has_vite_config: hasVite,
        has_index_html: hasHtml,
        has_tsconfig: hasTsconfig,
        ts_authored: hasTsconfig,
      };
    }

    // Deobf JS/TS library or app: require <= 2 runtime dependencies (self-contained or minimal deps for 100% stub-DOM runnability!)
    if (Object.keys(deps).length > 2) return null;
    const dirsToCheck = ['src', 'lib', 'source', '.'];
    for (const d of dirsToCheck) {
      let subItems = rootItems;
      if (d !== '.') {
        if (names.get(d) !== 'dir') continue;
        subItems = await ghApi(`repos/${fullName}/contents/${d}`);
        if (!Array.isArray(subItems)) continue;
      }
      const codeFiles = subItems
        .filter((it) => it.type === 'file' && /\.(?:ts|tsx|js|jsx|mjs)$/.test(String(it.name || '')) && !String(it.name).endsWith('.d.ts') && !/(?:vite|webpack|rollup|eslint|jest|vitest|babel|postcss|tailwind|prettier)\.config\./i.test(String(it.name || '')))
        .map((it) => String(it.name));
      const lower = new Map(codeFiles.map((f) => [f.toLowerCase(), f]));
      const entries = [...LIB_TS_ENTRY_FILES, ...LIB_JS_ENTRY_FILES, ...SPA_ENTRY_FILES]
        .filter((k) => lower.has(k))
        .map((k) => lower.get(k));
      if (!entries.length) continue;
      const codeDirs = subItems.filter((it) => it.type === 'dir' && !SKIP_DIRS.has(String(it.name).toLowerCase()) && !String(it.name).startsWith('.')).map((it) => String(it.name));
      if (codeFiles.length < 2 && codeDirs.length < 1) continue;
      return {
        full_name: fullName,
        mode,
        bucket,
        arch_kind: isSpa ? 'spa' : (hasTsconfig ? 'ts_pkg_js_bundle' : 'plain_js_oss'),
        framework: fw,
        src_dir: d,
        subdirs: codeDirs.slice(0, 10),
        entry_files: entries.slice(0, 6),
        dep_count: Object.keys(deps).length,
        has_vite_config: hasVite,
        has_index_html: hasHtml,
        has_tsconfig: hasTsconfig,
        ts_authored: hasTsconfig,
      };
    }
    return null;
  }

  // Architect mode: require >= 2 code subdirs + real entry file (exact Wave-88 criteria)
  if (bucket === 'spa') {
    if (!hasHtml || (!hasVite && names.get('src') !== 'dir')) return null;
  } else if (bucket === 'ts_lib') {
    if (isSpa || !hasTsconfig) return null;
  } else {
    if (isSpa || hasTsconfig) return null;
  }

  const dirsToCheck = bucket === 'spa' ? ['src'] : ['src', 'lib', 'source'];
  for (const d of dirsToCheck) {
    let subItems = rootItems;
    if (d !== '.') {
      if (names.get(d) !== 'dir') continue;
      subItems = await ghApi(`repos/${fullName}/contents/${d}`);
      if (!Array.isArray(subItems)) continue;
    }
    const codeDirs = subItems
      .filter((it) => it.type === 'dir' && !SKIP_DIRS.has(String(it.name || '').toLowerCase()) && !String(it.name || '').startsWith('.'))
      .map((it) => String(it.name));
    if (codeDirs.length < 2) continue;

    const codeFiles = subItems
      .filter((it) => it.type === 'file' && /\.(?:ts|tsx|js|jsx|mjs)$/.test(String(it.name || '')) && !String(it.name).endsWith('.d.ts') && !/(?:vite|webpack|rollup|eslint|jest|vitest|babel|postcss|tailwind|prettier)\.config\./i.test(String(it.name || '')))
      .map((it) => String(it.name));
    const lower = new Map(codeFiles.map((f) => [f.toLowerCase(), f]));

    let realEntries = [];
    if (bucket === 'spa') {
      realEntries = [...SPA_ENTRY_FILES].filter((k) => lower.has(k)).map((k) => lower.get(k));
    } else if (bucket === 'ts_lib') {
      if (!codeFiles.some((f) => /\.(?:ts|tsx)$/.test(f))) continue;
      realEntries = [...LIB_TS_ENTRY_FILES].filter((k) => lower.has(k)).map((k) => lower.get(k));
    } else {
      if (codeFiles.some((f) => /\.(?:ts|tsx)$/.test(f))) continue;
      realEntries = [...LIB_JS_ENTRY_FILES].filter((k) => lower.has(k)).map((k) => lower.get(k));
    }
    if (!realEntries.length) continue;

    return {
      full_name: fullName,
      mode: 'arch',
      bucket,
      arch_kind: bucket === 'spa' ? 'spa' : (bucket === 'ts_lib' ? 'ts_pkg_js_bundle' : 'plain_js_oss'),
      framework: fw,
      src_dir: d,
      subdirs: codeDirs.slice(0, 12),
      subdir_count: codeDirs.length,
      entry_files: realEntries.slice(0, 6),
      dep_count: Object.keys(deps).length,
      has_vite_config: hasVite,
      has_index_html: hasHtml,
      has_tsconfig: hasTsconfig,
      ts_authored: Boolean(bucket === 'ts_lib' || hasTsconfig),
    };
  }
  return null;
}

async function discoverLockboxCandidates(outDir, exclusions, { targetDeobf = 100, targetArch = 280 } = {}) {
  const candPath = path.join(outDir, 'discovered_candidates.json');
  const deobfRepos = [];
  const archRepos = [];
  const pickedLower = new Set();
  const ownerCounts = new Map();
  const domainCounts = new Map();

  if (fs.existsSync(candPath)) {
    const prev = JSON.parse(fs.readFileSync(candPath, 'utf8'));
    for (const r of (prev.deobf_repos || [])) {
      deobfRepos.push(r);
      pickedLower.add(r.full_name.toLowerCase());
      markRepoUsed(r.full_name, exclusions);
      const ow = r.full_name.split('/')[0].toLowerCase();
      ownerCounts.set(ow, (ownerCounts.get(ow) || 0) + 1);
      if (r.domain) domainCounts.set(r.domain, (domainCounts.get(r.domain) || 0) + 1);
    }
    for (const r of (prev.arch_repos || [])) {
      archRepos.push(r);
      pickedLower.add(r.full_name.toLowerCase());
      markRepoUsed(r.full_name, exclusions);
      const ow = r.full_name.split('/')[0].toLowerCase();
      ownerCounts.set(ow, (ownerCounts.get(ow) || 0) + 1);
      if (r.domain) domainCounts.set(r.domain, (domainCounts.get(r.domain) || 0) + 1);
    }
  }

  const save = () => {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(candPath, JSON.stringify({
      deobf_count: deobfRepos.length,
      arch_count: archRepos.length,
      deobf_repos: deobfRepos,
      arch_repos: archRepos,
    }, null, 2) + '\n', 'utf8');
  };

  async function inspectBatchConcurrent(items, mode, bucket, domain, cap, targetList, stopCheck) {
    const pre = [];
    for (const it of items) {
      if (it.fork || it.archived || it.disabled || it.is_template) continue;
      const fn = String(it.full_name || '');
      if (!fn || pickedLower.has(fn.toLowerCase())) continue;
      const owner = fn.split('/')[0].toLowerCase();
      if ((ownerCounts.get(owner) || 0) >= 1) continue;
      const lic = String(it.license?.spdx_id || '').toLowerCase();
      if (!ALLOWED_LICENSES.has(lic)) continue;
      if (BAD_DESC_RE.test(String(it.description || ''))) continue;
      if (!isRepoStrictlyFresh(fn, exclusions).ok) continue;
      pre.push({ fn, it, lic, owner });
    }
    let added = 0;
    const CONC = 8;
    for (let i = 0; i < pre.length; i += CONC) {
      if (added >= cap || stopCheck()) break;
      const slice = pre.slice(i, i + CONC);
      const resList = await Promise.all(slice.map(async (c) => ({ c, info: await inspectRepoCandidate(c.fn, mode, bucket) })));
      for (const { c, info } of resList) {
        if (!info || added >= cap || stopCheck()) continue;
        if (pickedLower.has(c.fn.toLowerCase()) || (ownerCounts.get(c.owner) || 0) >= 1) continue;
        info.domain = domain;
        info.stars = Number(c.it.stargazers_count || 0);
        info.license = c.lic;
        info.language = String(c.it.language || '');
        info.size_kb = Number(c.it.size || 0);
        targetList.push(info);
        pickedLower.add(c.fn.toLowerCase());
        ownerCounts.set(c.owner, (ownerCounts.get(c.owner) || 0) + 1);
        domainCounts.set(domain, (domainCounts.get(domain) || 0) + 1);
        markRepoUsed(c.fn, exclusions);
        added++;
        console.log(`  + [${mode.padEnd(5)} ${String(targetList.length).padStart(3)}] ${bucket.padEnd(8)} ${domain.padEnd(18)} ${c.fn} (fw=${info.framework}, lic=${c.lic})`);
      }
    }
    return added;
  }

  console.log(`[lockbox-disc] exclusions: evalExact=${exclusions.evalExact.size}, seenTokens=${exclusions.seenTokens.size}, existing=(deobf=${deobfRepos.length}, arch=${archRepos.length})`);

  // --- Phase 1A: Discover Deobf candidates (Vite lightweight SPAs + zero/low-dep JS/TS libs & apps) ---
  const deobfQueries = [
    ['deobf_vite_canvas2', 'topic:vite canvas language:TypeScript license:mit stars:1..200 archived:false fork:false size:20..1200', 'vite_spa', 10],
    ['deobf_vite_preact2', 'topic:vite preact language:TypeScript license:mit stars:1..250 archived:false fork:false size:20..1500', 'vite_spa', 10],
    ['deobf_vite_svelte2', 'topic:vite svelte language:TypeScript license:mit stars:1..250 archived:false fork:false size:20..1500', 'vite_spa', 10],
    ['deobf_vite_solid2', 'topic:vite solidjs language:TypeScript license:mit stars:1..250 archived:false fork:false size:20..1500', 'vite_spa', 10],
    ['deobf_vite_vanilla2', 'topic:vite language:TypeScript license:mit webgl stars:1..200 archived:false fork:false size:20..1200', 'vite_spa', 10],
    ['deobf_vite_vanilla3', 'topic:vite language:JavaScript license:mit canvas stars:1..200 archived:false fork:false size:15..1200', 'vite_spa', 10],
    ['deobf_vite_vanilla4', 'topic:vite language:TypeScript license:mit synth stars:1..200 archived:false fork:false size:15..1200', 'vite_spa', 10],
    ['deobf_ts_math', 'topic:geometry language:TypeScript license:mit stars:3..400 archived:false fork:false size:15..2500', 'ts_lib', 10],
    ['deobf_ts_graph', 'topic:graph language:TypeScript license:mit stars:3..400 archived:false fork:false size:15..2500', 'ts_lib', 10],
    ['deobf_ts_color', 'topic:color language:TypeScript license:mit stars:3..400 archived:false fork:false size:15..2500', 'ts_lib', 10],
    ['deobf_ts_date', 'topic:date language:TypeScript license:mit stars:3..400 archived:false fork:false size:15..2500', 'ts_lib', 10],
    ['deobf_js_physics', 'topic:physics language:JavaScript license:mit stars:3..400 archived:false fork:false size:15..2500', 'js_lib', 10],
  ];

  const viteSpaCount = () => deobfRepos.filter((r) => r.bucket === 'vite_spa').length;
  for (const [domain, q, bucket, cap] of deobfQueries) {
    if (deobfRepos.length >= targetDeobf && viteSpaCount() >= 25) break;
    if (bucket === 'vite_spa' && viteSpaCount() >= 36) continue;
    if (bucket !== 'vite_spa' && deobfRepos.length - viteSpaCount() >= 70) continue;
    if ((domainCounts.get(domain) || 0) >= cap) continue;

    const items = await searchGithubRepos(q, { perPage: 80, pages: 1, sort: 'stars' });
    await inspectBatchConcurrent(items, 'deobf', bucket, domain, cap, deobfRepos, () => (bucket === 'vite_spa' ? viteSpaCount() >= 36 : deobfRepos.length >= targetDeobf));
    save();
    await sleep(2200);
  }

  // --- Phase 1B: Discover Architect candidates (compact size:25..1300 KB, balanced SPA / TS-lib / JS-lib!) ---
  const archQueries = [
    // Compact real Vite SPAs (size:25..1300 KB -> high clean-bundle yield!)
    ['arch_spa_c_midi', 'topic:vite language:TypeScript license:mit midi stars:1..250 archived:false fork:false size:25..1300', 'spa', 14],
    ['arch_spa_c_md', 'topic:vite language:TypeScript license:mit markdown stars:1..250 archived:false fork:false size:25..1300', 'spa', 14],
    ['arch_spa_c_cal', 'topic:vite language:TypeScript license:mit calendar stars:1..250 archived:false fork:false size:25..1300', 'spa', 14],
    ['arch_spa_c_kanban', 'topic:vite language:TypeScript license:mit kanban stars:1..250 archived:false fork:false size:25..1300', 'spa', 14],
    ['arch_spa_c_draw', 'topic:vite language:TypeScript license:mit drawing stars:1..250 archived:false fork:false size:25..1300', 'spa', 14],
    ['arch_spa_c_map', 'topic:vite language:TypeScript license:mit map stars:1..250 archived:false fork:false size:25..1300', 'spa', 14],
    ['arch_spa_c_calc', 'topic:vite language:TypeScript license:mit calculator stars:1..250 archived:false fork:false size:25..1300', 'spa', 14],
    ['arch_spa_c_time', 'topic:vite language:TypeScript license:mit timeline stars:1..250 archived:false fork:false size:25..1300', 'spa', 14],
    ['arch_spa_c_form', 'topic:vite language:TypeScript license:mit form stars:1..250 archived:false fork:false size:25..1300', 'spa', 14],
    ['arch_spa_c_json', 'topic:vite language:TypeScript license:mit json stars:1..250 archived:false fork:false size:25..1300', 'spa', 14],
    // Compact TS multi-dir OSS libraries (size:25..1300 KB)
    ['arch_ts_c_tok', 'language:TypeScript license:mit tokenizer stars:1..350 archived:false fork:false size:25..1300', 'ts_lib', 16],
    ['arch_ts_c_fsm', 'language:TypeScript license:mit state-machine stars:1..350 archived:false fork:false size:25..1300', 'ts_lib', 16],
    ['arch_ts_c_sched', 'language:TypeScript license:mit scheduler stars:2..300 archived:false fork:false size:25..1300', 'ts_lib', 16],
    ['arch_ts_c_valid', 'language:TypeScript license:mit validator stars:2..300 archived:false fork:false size:25..1300', 'ts_lib', 16],
    ['arch_ts_c_rout', 'language:TypeScript license:mit router stars:2..300 archived:false fork:false size:25..1300', 'ts_lib', 16],
    ['arch_ts_c_store', 'language:TypeScript license:mit store stars:3..300 archived:false fork:false size:25..1300', 'ts_lib', 16],
    ['arch_ts_c_http', 'language:TypeScript license:apache-2.0 client stars:2..300 archived:false fork:false size:25..1300', 'ts_lib', 16],
    // Compact Plain-JS multi-dir OSS libraries (size:25..1300 KB)
    ['arch_js_c_parse', 'language:JavaScript license:mit parser stars:3..300 archived:false fork:false size:25..1300', 'js_lib', 16],
    ['arch_js_c_valid', 'language:JavaScript license:mit validator stars:3..300 archived:false fork:false size:25..1300', 'js_lib', 16],
    ['arch_js_c_rout', 'language:JavaScript license:mit router stars:3..300 archived:false fork:false size:25..1300', 'js_lib', 16],
    ['arch_js_c_sched', 'language:JavaScript license:mit scheduler stars:2..300 archived:false fork:false size:25..1300', 'js_lib', 16],
    ['arch_js_c_graph', 'language:JavaScript license:mit graph stars:3..300 archived:false fork:false size:25..1300', 'js_lib', 16],
    ['arch_js_c_store', 'language:JavaScript license:mit state stars:3..300 archived:false fork:false size:25..1300', 'js_lib', 16],
    // Batch-3 compact multi-dir SPAs & TS/JS libs (richer 45..1600 KB for Stage-A + balanced split/merge)
    ['arch_spa_b3_notes', 'topic:vite language:TypeScript license:mit notes stars:1..300 archived:false fork:false size:45..1600', 'spa', 14],
    ['arch_spa_b3_quiz', 'topic:vite language:TypeScript license:mit quiz stars:1..300 archived:false fork:false size:45..1600', 'spa', 14],
    ['arch_spa_b3_chess', 'topic:vite language:TypeScript license:mit chess stars:1..300 archived:false fork:false size:45..1600', 'spa', 14],
    ['arch_spa_b3_music', 'topic:vite language:TypeScript license:mit music stars:1..300 archived:false fork:false size:45..1600', 'spa', 14],
    ['arch_spa_b3_budget', 'topic:vite language:TypeScript license:mit expense stars:1..300 archived:false fork:false size:45..1600', 'spa', 14],
    ['arch_spa_b3_weather', 'topic:vite language:TypeScript license:mit weather stars:1..300 archived:false fork:false size:45..1600', 'spa', 14],
    ['arch_ts_b3_sdk', 'language:TypeScript license:mit sdk stars:5..250 archived:false fork:false size:45..1600', 'ts_lib', 18],
    ['arch_ts_b3_compiler', 'language:TypeScript license:mit compiler stars:3..300 archived:false fork:false size:45..1600', 'ts_lib', 16],
    ['arch_ts_b3_engine', 'language:TypeScript license:mit engine stars:5..300 archived:false fork:false size:45..1600', 'ts_lib', 16],
    ['arch_js_b3_sdk', 'language:JavaScript license:mit sdk stars:5..300 archived:false fork:false size:45..1600', 'js_lib', 16],
    ['arch_js_b3_engine', 'language:JavaScript license:mit engine stars:5..300 archived:false fork:false size:45..1600', 'js_lib', 16],
    // Batch-4 compact multi-dir SPAs & TS/JS libs (for final 4 Stage-A + perturbed_split rows)
    ['arch_spa_b4_dash', 'topic:vite topic:react language:TypeScript license:mit analytics stars:2..250 archived:false fork:false size:45..1600', 'spa', 14],
    ['arch_spa_b4_chat', 'topic:vite topic:react language:TypeScript license:mit chat stars:2..250 archived:false fork:false size:45..1600', 'spa', 14],
    ['arch_ts_b4_rpc', 'language:TypeScript license:mit protocol stars:3..300 archived:false fork:false size:45..1600', 'ts_lib', 16],
    ['arch_ts_b4_ast', 'language:TypeScript license:mit runtime stars:5..250 archived:false fork:false size:45..1600', 'ts_lib', 16],
    ['arch_ts_b4_ap2', 'language:TypeScript license:apache-2.0 engine stars:3..300 archived:false fork:false size:45..1600', 'ts_lib', 16],
    ['arch_js_b4_lib', 'language:JavaScript license:mit client stars:5..300 archived:false fork:false size:45..1600', 'js_lib', 16],
  ];

  const archBucketCount = (b) => archRepos.filter((r) => r.bucket === b).length;
  const archBucketCap = { spa: 150, ts_lib: 170, js_lib: 100 };

  for (const [domain, q, bucket, cap] of archQueries) {
    if (archRepos.length >= targetArch) break;
    if (archBucketCount(bucket) >= archBucketCap[bucket]) continue;
    if ((domainCounts.get(domain) || 0) >= 1 && !domain.includes('_b4_')) continue;

    const items = await searchGithubRepos(q, { perPage: 80, pages: 1, sort: 'stars' });
    await inspectBatchConcurrent(items, 'arch', bucket, domain, cap, archRepos, () => archBucketCount(bucket) >= archBucketCap[bucket] || archRepos.length >= targetArch);
    save();
    await sleep(2200);
  }

  save();
  console.log(`[lockbox-disc] DONE: deobf_candidates=${deobfRepos.length} (vite_spa=${viteSpaCount()}), arch_candidates=${archRepos.length} (spa=${archBucketCount('spa')}, ts=${archBucketCount('ts_lib')}, js=${archBucketCount('js_lib')})`);
  return { deobf_repos: deobfRepos, arch_repos: archRepos };
}

// ===================== Shared Path Aliases, Entry Resolution, & SPA Context =====================
function loadTsPathAliases(cloneDir, srcRoot) {
  const aliases = [
    { prefix: '@/', target: srcRoot },
    { prefix: '~/', target: srcRoot },
  ];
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
          if (target.startsWith(cloneDir)) aliases.push({ prefix, target });
        }
      }
    } catch {}
  }
  return aliases;
}

function resolveFileWithExtensions(basePath) {
  for (const e of ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.json']) {
    const cand = basePath + e;
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
  }
  if (fs.existsSync(basePath) && fs.statSync(basePath).isDirectory()) {
    for (const idx of ['index.ts', 'index.tsx', 'index.js', 'index.jsx', 'index.mjs']) {
      const cand = path.join(basePath, idx);
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
    }
  }
  return null;
}

function makeExtPlugin(cloneDir, srcRoot, { externalizeBare = true } = {}) {
  const aliases = loadTsPathAliases(cloneDir, srcRoot);
  return {
    name: 'resolve-aliases-and-assets',
    setup(build) {
      build.onResolve({ filter: /\.(css|scss|sass|less|styl|svg|png|jpg|jpeg|gif|webp|ico|woff2?|ttf|eot|wasm|mp3|wav|ogg|mp4|webm)(\?.*)?$/i }, (args) => {
        if (externalizeBare) return { path: args.path, external: true };
        return { path: args.path, namespace: 'stub-asset' };
      });
      build.onLoad({ filter: /.*/, namespace: 'stub-asset' }, () => ({ contents: 'export default "";', loader: 'js' }));
      build.onResolve({ filter: /^[^./]/ }, (args) => {
        if (args.kind === 'entry-point' || path.isAbsolute(args.path) || args.path.startsWith('#')) return null;
        for (const al of aliases) {
          if (args.path.startsWith(al.prefix)) {
            const rel = args.path.slice(al.prefix.length);
            const resolved = resolveFileWithExtensions(path.join(al.target, rel));
            if (resolved) return { path: resolved };
          }
        }
        if (externalizeBare) return { path: args.path, external: true };
        return null;
      });
    },
  };
}

function sanitizeAsciiEnglish(str) {
  str = String(str || '').replace(/\.(tsx|mts|cts|ts)\b/gi, '.js').replace(/\.jsx\b/gi, '.js');
  return String(str || '')
    .replace(/[\u2013\u2014\u2212]/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\u2026/g, '...')
    .replace(/[^\x20-\x7e]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractRealSpaContext(cloneDir, rinfo, slug) {
  let rawHtml = '';
  let htmlScriptEntry = null;
  for (const relHtml of ['index.html', 'public/index.html']) {
    const hp = path.join(cloneDir, relHtml);
    if (fs.existsSync(hp)) {
      try { rawHtml = fs.readFileSync(hp, 'utf8'); break; } catch {}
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
    // Use ONLY real upstream HTML (cleaned of style/inline script bloat & dev .ts/.tsx script tags; zero fabricated DOM!)
    domSummary = rawHtml
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<svg[^>]*>[\s\S]*?<\/svg>/gi, '<svg/>')
      .replace(/<script[^>]*\ssrc\s*=\s*["'][^"']*\.(?:tsx|ts|jsx|mts|cts)["'][^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<script([^>]*\ssrc=[^>]*)>[\s\S]*?<\/script>/gi, '<script$1></script>')
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/data:[^"'\s]{40,}/gi, 'data:...')
      .replace(/[^\x09\x0a\x0d\x20-\x7e]+/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n\s*\n+/g, '\n')
      .trim()
      .slice(0, 1200);
  }

  let pageUrl = '';
  if (rinfo.arch_kind === 'spa' || rawHtml) {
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

  return { rawHtml, domSummary, pageUrl, htmlScriptEntry, inferredSiblings: [], fullName: rinfo.full_name || slug };
}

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
        else if (dot && typeof dot === 'object') cands.push(dot.import, dot.default, dot.source);
      }
      for (const c of cands) {
        if (typeof c !== 'string' || !c) continue;
        if (/(?:^|\/)(?:dist|build|out|cjs|esm)\//i.test(c)) continue;
        if (!/\.(ts|tsx|js|jsx|mjs)$/i.test(c)) continue;
        pushIfFile(path.join(cloneDir, c));
      }
    } catch {}
  }
  for (const ef of (rinfo.entry_files || [])) pushIfFile(path.join(srcRoot, ef));
  const stdNames = rinfo.arch_kind === 'spa'
    ? ['main.tsx', 'main.ts', 'main.jsx', 'main.js', 'index.tsx', 'index.ts', 'index.jsx', 'index.js', 'App.tsx', 'App.jsx', 'App.ts', 'App.js']
    : ['index.ts', 'index.tsx', 'index.js', 'index.mjs', 'index.jsx', 'main.ts', 'main.js', 'mod.ts', 'app.js'];
  for (const nm of stdNames) pushIfFile(path.join(srcRoot, nm));
  return entries;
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

function fillMissingSourcesContent(map, cloneDir) {
  if (!Array.isArray(map.sourcesContent)) map.sourcesContent = [];
  for (let i = 0; i < (map.sources || []).length; i++) {
    if (typeof map.sourcesContent[i] !== 'string') {
      const abs = path.join(cloneDir, map.sources[i]);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        try { map.sourcesContent[i] = fs.readFileSync(abs, 'utf8'); } catch {}
      }
    }
  }
  return map;
}

function buildTranspiledJsMirror(cloneDir, mirrorDir) {
  function walk(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || SKIP_DIRS.has(e.name.toLowerCase())) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(full);
      } else if (/\.(ts|tsx|js|jsx|mjs)$/.test(e.name) && !e.name.endsWith('.d.ts')) {
        const rel = path.relative(cloneDir, full);
        const destRel = rel.replace(/\.(tsx|ts|jsx)$/, '.js');
        const destFull = path.join(mirrorDir, destRel);
        fs.mkdirSync(path.dirname(destFull), { recursive: true });
        try {
          const raw = fs.readFileSync(full, 'utf8');
          const ext = path.extname(e.name).slice(1);
          const loader = ext === 'mjs' ? 'js' : ext;
          const tr = esbuild.transformSync(raw, { loader, jsx: 'automatic', target: 'es2020', format: 'esm' });
          fs.writeFileSync(destFull, tr.code, 'utf8');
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
}

function runWebpackBundle(entryPath, contextDir, outDir, assetName, wpAliases, { externalizeBare = true, iife = true } = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const aliasPrefixes = Object.keys(wpAliases || {});
  return new Promise((resolve, reject) => {
    const compiler = webpack({
      mode: 'production',
      context: contextDir,
      entry: entryPath,
      output: { path: outDir, filename: assetName, iife },
      devtool: 'source-map',
      externals: externalizeBare
        ? [({ request }, cb) => {
            if (request && aliasPrefixes.some((p) => request === p || request.startsWith(p + '/'))) return cb();
            if (request && /\.(css|scss|sass|less|styl|svg|png|jpg|jpeg|gif|webp|ico|woff2?|ttf|eot|wasm|mp3|wav)(\?.*)?$/i.test(request)) {
              return cb(null, 'var globalThis.__sm_asset__');
            }
            if (request && /^[^./]/.test(request) && !path.isAbsolute(request)) {
              return cb(null, 'var globalThis.__sm_ext__');
            }
            return cb();
          }]
        : [({ request }, cb) => {
            if (request && /\.(css|scss|sass|less|styl|svg|png|jpg|jpeg|gif|webp|ico|woff2?|ttf|eot|wasm|mp3|wav)(\?.*)?$/i.test(request)) {
              return cb(null, 'var globalThis.__sm_asset__');
            }
            return cb();
          }],
      resolve: {
        alias: wpAliases || {},
        extensions: ['.js', '.mjs', '.jsx', '.json'],
        extensionAlias: { '.js': ['.js'], '.ts': ['.js'], '.tsx': ['.js'], '.jsx': ['.js'], '.mjs': ['.mjs', '.js'] },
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

// ===================== LOCKBOX A: DEOBFUSCATION BUILDER (30 unseen OSS bundles) =====================
async function buildDeobfProfileBundle(cloneDir, rinfo, slug, profile) {
  const srcRoot = path.join(cloneDir, rinfo.src_dir || 'src');
  if (!fs.existsSync(srcRoot)) return null;
  const spaCtx = extractRealSpaContext(cloneDir, rinfo, slug);
  const shortName = repoShortName(rinfo.full_name);
  const assetName = `${shortName}.js`;
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'lb_deobf_out_'));
  const bunCache = path.join(os.tmpdir(), `lb_bun_${process.pid}_${crypto.randomBytes(3).toString('hex')}`);

  try {
    // STRICTLY real upstream HTML only (empty string for pure JS/TS libraries without index.html — ZERO synthetic HTML!)
    const html = spaCtx.rawHtml ? spaCtx.rawHtml.trim() : '';

    if (profile === 'vite_rollup') {
      fs.mkdirSync(bunCache, { recursive: true });
      const env = {
        ...process.env,
        CI: 'true',
        NODE_OPTIONS: '--max-old-space-size=768',
        BUN_INSTALL_CACHE_DIR: bunCache,
        HUSKY: '0',
        PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
        PUPPETEER_SKIP_DOWNLOAD: '1',
        ELECTRON_SKIP_BINARY_DOWNLOAD: '1',
      };
      execFileSync('bun', ['install', '--no-progress'], { cwd: cloneDir, env, stdio: 'pipe', timeout: 65_000 });
      const vitePkg = path.join(cloneDir, 'node_modules', 'vite', 'dist', 'node', 'index.js');
      const viteBin = path.join(cloneDir, 'node_modules', '.bin', 'vite');
      if (!fs.existsSync(vitePkg) && !fs.existsSync(viteBin)) return null;

      const distDir = path.join(cloneDir, '_lb_vite_dist');
      if (fs.existsSync(vitePkg)) {
        const runner = path.join(cloneDir, '_lb_vite_build.mjs');
        fs.writeFileSync(runner, `
import { build } from ${JSON.stringify(vitePkg)};
await build({
  root: process.cwd(),
  base: './',
  logLevel: 'silent',
  build: {
    outDir: '_lb_vite_dist',
    emptyOutDir: true,
    sourcemap: true,
    assetsInlineLimit: 0,
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});
`, 'utf8');
        try {
          execFileSync(process.execPath, [runner], { cwd: cloneDir, env, stdio: 'pipe', timeout: 65_000 });
        } finally {
          fs.rmSync(runner, { force: true });
        }
      } else {
        execFileSync(viteBin, ['build', '--sourcemap', '--outDir', '_lb_vite_dist', '--emptyOutDir'], {
          cwd: cloneDir, env, stdio: 'pipe', timeout: 65_000,
        });
      }

      if (!fs.existsSync(distDir)) return null;
      const jsFiles = [];
      const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const full = path.join(d, e.name);
          if (e.isDirectory()) walk(full);
          else if (/\.(?:js|mjs)$/.test(e.name) && !e.name.endsWith('.map')) jsFiles.push(full);
        }
      };
      walk(distDir);

      for (const jf of jsFiles) {
        if (!fs.existsSync(jf + '.map')) continue;
        const code = stripSmComment(fs.readFileSync(jf, 'utf8'));
        if (code.length < MIN_DEOBF_BYTES || code.length > MAX_DEOBF_BYTES) continue;
        if (FORBIDDEN_BARREL_RE.test(code)) continue;
        if ((code.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0400-\u04ff]/g) || []).length > 20) continue;
        if (!isStrictParseable(code)) continue;
        if (!checkLoadableInStubDom(code)) continue;
        let map = JSON.parse(fs.readFileSync(jf + '.map', 'utf8'));
        map = fillMissingSourcesContent(normalizeMapSources(map, path.dirname(jf), cloneDir), cloneDir);
        const srcs = (map.sources || []).map(String);
        const firstParty = srcs.filter((s) => !s.includes('node_modules') && !s.startsWith('\0') && !s.startsWith('virtual:'));
        if (!firstParty.length || firstParty.length / Math.max(1, srcs.length) < 0.30) continue;
        const oracle = buildOracle(code, null, map);
        if (oracle.labels.length < MIN_DEOBF_LABELS) continue;
        const distHtmlPath = path.join(distDir, 'index.html');
        const realBuiltHtml = fs.existsSync(distHtmlPath) ? fs.readFileSync(distHtmlPath, 'utf8').trim() : html;
        return {
          assetName: path.basename(jf),
          code,
          map,
          oracle,
          html: realBuiltHtml,
        };
      }
      return null;
    }

    // For esbuild / terser / terser_mangle_props / webpack5:
    // Install lightweight deps if needed (dep_count <= 2) so bundle is 100% self-contained & runnable!
    if ((rinfo.dep_count || 0) > 0) {
      fs.mkdirSync(bunCache, { recursive: true });
      const env = {
        ...process.env,
        CI: 'true',
        BUN_INSTALL_CACHE_DIR: bunCache,
        HUSKY: '0',
        PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
        PUPPETEER_SKIP_DOWNLOAD: '1',
        ELECTRON_SKIP_BINARY_DOWNLOAD: '1',
      };
      try {
        execFileSync('bun', ['install', '--no-progress', '--production'], { cwd: cloneDir, env, stdio: 'pipe', timeout: 45_000 });
      } catch {
        // Proceed anyway if repo actually has no runtime external imports in entry
      }
    }

    const entries = findRealEntryCandidates(cloneDir, srcRoot, rinfo, spaCtx);
    if (!entries.length) return null;

    for (const entryPath of entries) {
      try {
        if (profile === 'esbuild') {
          const outJs = path.join(tmpOut, `${slug}.esbuild.js`);
          await esbuild.build({
            entryPoints: [entryPath],
            bundle: true,
            minify: true,
            jsx: 'automatic',
            sourcemap: 'external',
            sourcesContent: true,
            format: 'iife',
            globalName: '__sm_module__',
            platform: 'browser',
            target: 'es2020',
            plugins: [makeExtPlugin(cloneDir, srcRoot, { externalizeBare: false })],
            outfile: outJs,
            logLevel: 'silent',
          });
          const code = stripSmComment(fs.readFileSync(outJs, 'utf8'));
          if (code.length < MIN_DEOBF_BYTES || code.length > MAX_DEOBF_BYTES) continue;
          if (FORBIDDEN_BARREL_RE.test(code)) continue;
          if ((code.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0400-\u04ff]/g) || []).length > 20) continue;
          if (!isStrictParseable(code) || !checkLoadableInStubDom(code)) continue;
          const map = fillMissingSourcesContent(normalizeMapSources(JSON.parse(fs.readFileSync(outJs + '.map', 'utf8')), tmpOut, cloneDir), cloneDir);
          const oracle = buildOracle(code, null, map);
          if (oracle.labels.length < MIN_DEOBF_LABELS) continue;
          return { assetName, code, map, oracle, html };
        }

        if (profile === 'terser' || profile === 'terser_mangle_props') {
          const unminJs = path.join(tmpOut, `${slug}.unmin.js`);
          await esbuild.build({
            entryPoints: [entryPath],
            bundle: true,
            minify: false,
            jsx: 'automatic',
            sourcemap: 'external',
            sourcesContent: true,
            format: 'iife',
            globalName: '__sm_module__',
            platform: 'browser',
            target: 'es2020',
            plugins: [makeExtPlugin(cloneDir, srcRoot, { externalizeBare: false })],
            outfile: unminJs,
            logLevel: 'silent',
          });
          const unminCode = stripSmComment(fs.readFileSync(unminJs, 'utf8'));
          const unminMap = fillMissingSourcesContent(normalizeMapSources(JSON.parse(fs.readFileSync(unminJs + '.map', 'utf8')), tmpOut, cloneDir), cloneDir);
          if (unminCode.length < 3000 || unminCode.length > 160_000) continue;

          const innerName = 'bundle.unmin.js';
          const mangleOpts = profile === 'terser_mangle_props'
            ? {
                toplevel: false,
                properties: {
                  regex: /^[a-z][A-Za-z0-9_]{2,}$/,
                  reserved: RESERVED_PROPS,
                  keep_quoted: true,
                },
              }
            : { toplevel: false };

          const tRes = await terserMinify(
            { [innerName]: unminCode },
            {
              compress: { passes: 2, sequences: true, booleans: true, conditionals: true },
              mangle: mangleOpts,
              format: { comments: false },
              sourceMap: { filename: assetName, includeSources: true },
            },
          );
          const code = stripSmComment(tRes.code || '');
          if (code.length < MIN_DEOBF_BYTES || code.length > MAX_DEOBF_BYTES) continue;
          if (FORBIDDEN_BARREL_RE.test(code)) continue;
          if ((code.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0400-\u04ff]/g) || []).length > 20) continue;
          if (!isStrictParseable(code) || !checkLoadableInStubDom(code)) continue;

          const composed = composeMap(tRes.map, unminMap);
          const map = fillMissingSourcesContent(composed, cloneDir);
          const oracle = buildOracle(code, null, map);
          if (oracle.labels.length < MIN_DEOBF_LABELS) continue;
          if (profile === 'terser_mangle_props' && (oracle.propLabels?.length || 0) < MIN_DEOBF_MANGLE_PROPS) continue;
          return { assetName, code, map, oracle, html };
        }

        if (profile === 'webpack5') {
          const mirrorDir = path.join(tmpOut, 'wp_mirror');
          const wpOut = path.join(tmpOut, 'wp_out');
          fs.rmSync(mirrorDir, { recursive: true, force: true });
          fs.rmSync(wpOut, { recursive: true, force: true });
          fs.mkdirSync(mirrorDir, { recursive: true });
          buildTranspiledJsMirror(cloneDir, mirrorDir);
          // Symlink node_modules into mirrorDir if present so real deps bundle cleanly
          const nmSrc = path.join(cloneDir, 'node_modules');
          if (fs.existsSync(nmSrc)) {
            try { fs.symlinkSync(nmSrc, path.join(mirrorDir, 'node_modules')); } catch {}
          }
          const relEntry = path.relative(cloneDir, entryPath).replace(/\.(tsx|ts|jsx)$/, '.js');
          const mirrorEntry = path.join(mirrorDir, relEntry);
          if (!fs.existsSync(mirrorEntry)) continue;

          const wpAliases = {};
          for (const al of loadTsPathAliases(cloneDir, srcRoot)) {
            const key = al.prefix.replace(/\/$/, '');
            wpAliases[key] = path.join(mirrorDir, path.relative(cloneDir, al.target));
          }
          const { code, map: rawMap } = await runWebpackBundle(mirrorEntry, mirrorDir, wpOut, assetName, wpAliases, { externalizeBare: false, iife: true });
          if (code.length < MIN_DEOBF_BYTES || code.length > MAX_DEOBF_BYTES) continue;
          if (FORBIDDEN_BARREL_RE.test(code)) continue;
          if ((code.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0400-\u04ff]/g) || []).length > 20) continue;
          if (!isStrictParseable(code) || !checkLoadableInStubDom(code)) continue;

          const map = fillMissingSourcesContent(normalizeMapSources(rawMap, wpOut, mirrorDir), mirrorDir);
          const oracle = buildOracle(code, null, map);
          if (oracle.labels.length < MIN_DEOBF_LABELS) continue;
          return { assetName, code, map, oracle, html };
        }
      } catch {
        // Try next entry candidate
      }
    }
    return null;
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
    fs.rmSync(bunCache, { recursive: true, force: true });
  }
}

async function buildLockboxDeobf(outDir, candidates) {
  const corpusDir = path.join(outDir, 'deobf-corpus');
  const aliasLink = path.join(outDir, 'blind_lockbox_deobf');
  const manPath = path.join(corpusDir, 'manifest.json');
  fs.mkdirSync(corpusDir, { recursive: true });

  let cases = [];
  const usedRepos = new Set();
  const byProfile = { vite_rollup: 0, esbuild: 0, terser: 0, terser_mangle_props: 0, webpack5: 0 };

  if (fs.existsSync(manPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(manPath, 'utf8'));
      cases = prev.cases || [];
      for (const c of cases) {
        usedRepos.add(String(c.sourceRepo || '').toLowerCase());
        byProfile[c.profile] = (byProfile[c.profile] || 0) + 1;
      }
    } catch {}
  }

  const totalTarget = Object.values(DEOBF_PROFILE_TARGETS).reduce((a, b) => a + b, 0);
  console.log(`[lockbox-deobf] Starting build: existing=${cases.length}/${totalTarget}, byProfile=${JSON.stringify(byProfile)}`);

  const saveManifest = () => {
    const profiles = Object.keys(DEOBF_PROFILE_TARGETS).filter((p) => (byProfile[p] || 0) > 0);
    const bySplit = {};
    const byFramework = {};
    const smokeIds = [];
    const seenSmoke = new Set();
    for (const c of cases) {
      bySplit[c.split] = (bySplit[c.split] || 0) + 1;
      byFramework[c.framework] = (byFramework[c.framework] || 0) + 1;
      if (!seenSmoke.has(c.profile)) {
        seenSmoke.add(c.profile);
        smokeIds.push(c.id);
      }
    }
    const manifest = {
      schema: 'sourcemedic.blind-lockbox-deobf.v1',
      totalCases: cases.length,
      profiles,
      byProfile,
      bySplit,
      byFramework,
      forbidden_train_repos: [...new Set(cases.flatMap((c) => [c.sourceRepo, slugify(c.sourceRepo), c.domain]))].sort(),
      zero_contamination_verified: true,
      slices: {
        wideIds: cases.map((c) => c.id),
        smokeIds,
      },
      cases,
    };
    fs.writeFileSync(manPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    // Maintain symlink alias blind_lockbox_deobf -> deobf-corpus
    try {
      if (fs.existsSync(aliasLink) || fs.lstatSync(aliasLink)) fs.rmSync(aliasLink, { recursive: true, force: true });
    } catch {}
    fs.symlinkSync('deobf-corpus', aliasLink);
  };

  // Partition candidates: vite_spa first for vite_rollup, then libs for remaining profiles
  const viteCands = candidates.filter((r) => r.bucket === 'vite_spa');
  const libCands = candidates.filter((r) => r.bucket !== 'vite_spa');

  const pickNeededLibProfile = () => {
    const order = ['terser_mangle_props', 'webpack5', 'terser', 'esbuild'];
    let best = null;
    let bestDeficit = 0;
    for (const p of order) {
      const def = (DEOBF_PROFILE_TARGETS[p] || 0) - (byProfile[p] || 0);
      if (def > bestDeficit) {
        bestDeficit = def;
        best = p;
      }
    }
    return best;
  };

  const tryRepo = async (rinfo, profileList) => {
    const fn = rinfo.full_name;
    if (usedRepos.has(fn.toLowerCase())) return false;
    const slug = slugify(fn);
    const cloneDir = fs.mkdtempSync(path.join(os.tmpdir(), `lb_deobf_${slug.slice(0, 14)}_`));
    try {
      execFileSync('git', ['clone', '--depth', '1', '--single-branch', `https://github.com/${fn}.git`, cloneDir], {
        stdio: 'pipe', timeout: 50_000,
      });
      for (const profile of profileList) {
        if ((byProfile[profile] || 0) >= (DEOBF_PROFILE_TARGETS[profile] || 0)) continue;
        const built = await buildDeobfProfileBundle(cloneDir, rinfo, slug, profile);
        if (!built) continue;
        const family = `lb-${repoShortName(fn)}`;
        const caseId = `${family}--${profile}`;
        const inDir = path.join(corpusDir, 'inputs', caseId);
        const mapDir = path.join(corpusDir, 'grader', family, profile);
        fs.mkdirSync(inDir, { recursive: true });
        fs.mkdirSync(mapDir, { recursive: true });
        fs.writeFileSync(path.join(inDir, built.assetName), built.code, 'utf8');
        if (built.html) {
          fs.writeFileSync(path.join(inDir, 'index.html'), built.html, 'utf8');
        }
        fs.writeFileSync(path.join(mapDir, `${built.assetName}.map`), JSON.stringify(built.map), 'utf8');
        fs.writeFileSync(path.join(mapDir, `${built.assetName}.oracle.json`), JSON.stringify(built.oracle), 'utf8');

        const split = profile === 'vite_rollup' ? 'oss-spa-vite' : (rinfo.ts_authored ? 'oss-ts-lib' : 'oss-js-lib');
        cases.push({
          id: caseId,
          family,
          sourceRepo: fn,
          repoUrl: `https://github.com/${fn}`,
          license: rinfo.license || '',
          domain: repoShortName(fn),
          framework: rinfo.framework || 'oss',
          split,
          profile,
          multiModuleEsm: false,
          chromeTestable: false,
          hasScreenshot: false,
          hasRealHtml: Boolean(built.html),
          assets: [built.assetName],
          bytes: built.code.length,
          codeSha256: sha256(built.code),
          oracleLabels: built.oracle.labels.length,
          oracleProps: built.oracle.propLabels?.length || 0,
          parseable: true,
          runnable: true,
        });
        usedRepos.add(fn.toLowerCase());
        byProfile[profile] = (byProfile[profile] || 0) + 1;
        saveManifest();
        console.log(`  [deobf ${String(cases.length).padStart(2)}/${totalTarget}] + ${caseId} (${fn}, ${built.code.length}B, labels=${built.oracle.labels.length}, props=${built.oracle.propLabels?.length || 0})`);
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      fs.rmSync(cloneDir, { recursive: true, force: true });
    }
  };

  // First fill vite_rollup from viteCands
  for (const r of viteCands) {
    if ((byProfile.vite_rollup || 0) >= DEOBF_PROFILE_TARGETS.vite_rollup) break;
    await tryRepo(r, ['vite_rollup']);
  }

  // Next fill terser_mangle_props, webpack5, terser, esbuild from libCands (and leftover viteCands if needed!)
  const pool = [...libCands, ...viteCands];
  for (const r of pool) {
    if (cases.length >= totalTarget) break;
    const primary = pickNeededLibProfile();
    if (!primary) break;
    // Try primary needed profile first; if terser_mangle_props has <8 prop labels, allow fallback to another needed profile
    const fallbacks = ['terser_mangle_props', 'webpack5', 'terser', 'esbuild'].filter(
      (p) => p !== primary && (byProfile[p] || 0) < (DEOBF_PROFILE_TARGETS[p] || 0),
    );
    await tryRepo(r, [primary, ...fallbacks]);
  }

  saveManifest();
  console.log(`[lockbox-deobf] DONE: ${cases.length}/${totalTarget} bundles | byProfile=${JSON.stringify(byProfile)}`);
  return cases;
}

// ===================== LOCKBOX B: ARCHITECT BUILDER (40 unseen OSS rows, Wave-88 invariants) =====================
function buildLineIndex(code) {
  const starts = [0];
  for (let i = 0; i < code.length; i++) if (code.charCodeAt(i) === 10) starts.push(i + 1);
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

function stripWrapperDirs(rel) {
  let s = String(rel || '');
  while (STRIP_WRAPPER_DIRS_RE.test(s)) s = s.replace(STRIP_WRAPPER_DIRS_RE, '');
  return s.split('/').filter((p) => p && !/^(?:pkg|package|work|tmp)$/i.test(p)).join('/');
}

function normalizeGtSourcePath(rawSource, { ext = '.js' } = {}) {
  let s = String(rawSource || '').trim().replace(/\\/g, '/');
  if (!s) return null;
  s = s.replace(/^webpack:\/\/[^/]*\//i, '').replace(/^file:\/\/\//i, '');
  while (s.startsWith('../')) s = s.slice(3);
  while (s.startsWith('./')) s = s.slice(2);
  if (s.startsWith('webpack/') || s.includes('entry_wrap.js') || FORBIDDEN_BARREL_RE.test(s) || s.startsWith('virtual:') || s.startsWith('\0')) {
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

function countNonVendorDirs(map) {
  const dirs = new Set();
  for (const s of (map.sources || [])) {
    const norm = normalizeGtSourcePath(s);
    if (norm && !norm.isVendor) {
      const p = norm.path.replace(/^src\//, '').split('/');
      if (p.length >= 2) dirs.add(p[0]);
    }
  }
  return [...dirs].sort();
}

function hasInvalidExtOrSplit(plan, preModules = null, unitGtPaths = null, ext = '.js') {
  if (!plan || typeof plan !== 'object') return true;
  const badPath = (p) => typeof p !== 'string' || !p.endsWith(ext) || BAD_EXT_RE.test(p);
  const preModIds = Array.isArray(preModules) ? new Set(preModules.map((m) => m?.id).filter(Boolean)) : null;
  for (const v of Object.values(plan.rename || {})) if (badPath(v?.path)) return true;
  for (const sp of (plan.split || [])) {
    if (!sp || typeof sp.mod_id !== 'string' || !sp.mod_id) return true;
    if (preModIds && !preModIds.has(sp.mod_id)) return true;
    const groups = sp?.groups;
    if (!Array.isArray(groups) || groups.length < 2) return true;
    for (const g of groups) if (badPath(g?.path) || !Array.isArray(g?.unit_ids) || g.unit_ids.length === 0) return true;
  }
  if (unitGtPaths) for (const p of Object.values(unitGtPaths)) if (typeof p === 'string' && BAD_EXT_RE.test(p)) return true;
  if (Array.isArray(preModules)) for (const m of preModules) if (typeof m?.path === 'string' && BAD_EXT_RE.test(m.path)) return true;
  return false;
}

function hasBadWrapperPrefix(plan, unitGtPaths, subGtDirs, preModules) {
  const check = (p) => typeof p === 'string' && BAD_WRAPPER_RE.test(p);
  if (plan) {
    for (const v of Object.values(plan.rename || {})) if (check(v?.path)) return true;
    for (const sp of (plan.split || [])) for (const g of (sp?.groups || [])) if (check(g?.path)) return true;
    for (const v of Object.values(plan.subsystems || {})) if (check(v?.dir)) return true;
  }
  for (const v of Object.values(unitGtPaths || {})) if (check(v)) return true;
  for (const v of Object.values(subGtDirs || {})) if (check(v)) return true;
  for (const m of (preModules || [])) if (check(m?.path)) return true;
  return false;
}

function isCleanEnglishSummary(str) {
  if (typeof str !== 'string') return false;
  const s = str.trim();
  if (s.length < 16 || s.length > 220) return false;
  if (/[^\x20-\x7e]/.test(s)) return false;
  if (!/[a-zA-Z]{3,}/.test(s)) return false;
  if (NON_ENGLISH_WORD_RE.test(s) || BAD_EXT_RE.test(s)) return false;
  return true;
}

function allPlanSummariesEnglish(plan) {
  if (!plan || typeof plan !== 'object') return false;
  let cnt = 0;
  for (const v of Object.values(plan.rename || {})) { if (!isCleanEnglishSummary(v?.summary)) return false; cnt++; }
  for (const sp of (plan.split || [])) for (const g of (sp?.groups || [])) { if (!isCleanEnglishSummary(g?.summary)) return false; cnt++; }
  for (const v of Object.values(plan.subsystems || {})) { if (!isCleanEnglishSummary(v?.summary)) return false; cnt++; }
  return cnt > 0;
}

function extractGroundedSummary(gtPath, sourceContent, modMeta) {
  if (typeof sourceContent === 'string' && sourceContent.trim()) {
    const docMatch = sourceContent.slice(0, 600).match(/\/\*\*([\s\S]{15,280}?)\*\//);
    if (docMatch) {
      const raw = docMatch[1].replace(/^\s*\*\s?/gm, ' ').replace(/@\w+[\s\S]*$/g, '').replace(/\s+/g, ' ').trim();
      const norm = sanitizeAsciiEnglish(raw);
      if (norm.length >= 18 && norm.length <= 180 && !/copyright|license|mit\b|apache/i.test(norm) && !NON_ENGLISH_WORD_RE.test(norm) && !BAD_EXT_RE.test(norm) && /[a-zA-Z]{3,}/.test(norm)) {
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

function synthesizeGroundTruthPlan(modules, unitGtPaths, unitGtVendor, sourceContentByNorm, { ext = '.js' } = {}) {
  const { idToAlias } = buildUnitAliasTables(modules);
  const toAlias = (uid) => idToAlias.get(uid) || uid;
  const nonLib = modules.filter((m) => !m.library);
  const rename = {};
  const merge = [];
  const split = [];
  const usedPaths = new Set(modules.filter((m) => m.library).map((m) => m.path));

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
  for (const m of nonLib) {
    const info = modAnalysis.get(m.id);
    if (!info || info.ranked.length < 2 || (m.unitIds || []).length < 4) continue;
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
      const groups = [];
      const covered = new Set();
      for (const { gtPath, uids } of chosenGroups) {
        const cleanPath = sanitizeModulePath(gtPath, { ext, usedPaths });
        uids.forEach((u) => covered.add(u));
        groups.push({ path: cleanPath, summary: extractGroundedSummary(cleanPath, sourceContentByNorm[gtPath], m), unit_ids: uids.map(toAlias) });
      }
      const leftovers = (m.unitIds || []).filter((u) => !covered.has(u));
      if (leftovers.length) groups[0].unit_ids.push(...leftovers.map(toAlias));
      split.push({ mod_id: m.id, groups });
      splitModIds.add(m.id);
    }
  }

  const droppedByMerge = new Set();
  const mergedKeeper = new Map();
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

  for (const m of nonLib) {
    if (splitModIds.has(m.id) || droppedByMerge.has(m.id)) continue;
    const info = modAnalysis.get(m.id);
    const rawGt = info?.majPath || m.path;
    const cleanPath = sanitizeModulePath(rawGt, { ext, usedPaths });
    rename[m.id] = { path: cleanPath, summary: extractGroundedSummary(cleanPath, sourceContentByNorm[rawGt], m) };
  }
  return { rename, merge, split };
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
  for (const sp of (plan?.split || [])) for (const g of (sp?.groups || [])) addP(g?.path);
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

async function bundleRepoForArchitect(cloneDir, rinfo, slug, targetBundler) {
  const srcRoot = path.join(cloneDir, rinfo.src_dir || 'src');
  if (!fs.existsSync(srcRoot)) return null;
  const spaCtx = extractRealSpaContext(cloneDir, rinfo, slug);
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'lb_arch_out_'));
  const bunCache = path.join(os.tmpdir(), `lb_abun_${process.pid}_${crypto.randomBytes(3).toString('hex')}`);

  try {
    if (targetBundler === 'vite_rollup' && rinfo.has_vite_config) {
      fs.mkdirSync(bunCache, { recursive: true });
      const env = {
        ...process.env, CI: 'true', NODE_OPTIONS: '--max-old-space-size=768',
        BUN_INSTALL_CACHE_DIR: bunCache, HUSKY: '0',
        PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1', PUPPETEER_SKIP_DOWNLOAD: '1', ELECTRON_SKIP_BINARY_DOWNLOAD: '1',
      };
      try {
        execFileSync('bun', ['install', '--no-progress'], { cwd: cloneDir, env, stdio: 'pipe', timeout: 65_000 });
        const vitePkg = path.join(cloneDir, 'node_modules', 'vite', 'dist', 'node', 'index.js');
        if (fs.existsSync(vitePkg)) {
          const runner = path.join(cloneDir, '_lb_arch_vite.mjs');
          fs.writeFileSync(runner, `
import { build } from ${JSON.stringify(vitePkg)};
await build({
  root: process.cwd(), logLevel: 'silent',
  build: { outDir: '_lb_arch_vite', emptyOutDir: true, sourcemap: true, rollupOptions: { output: { manualChunks(id) { return String(id || '').replace(/\\\\/g, '/').includes('/node_modules/') ? 'vendor' : undefined; } } } },
});
`, 'utf8');
          try { execFileSync(process.execPath, [runner], { cwd: cloneDir, env, stdio: 'pipe', timeout: 65_000 }); } finally { fs.rmSync(runner, { force: true }); }
          const distDir = path.join(cloneDir, '_lb_arch_vite');
          if (fs.existsSync(distDir)) {
            const allJs = [];
            const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (/\.(?:js|mjs)$/.test(e.name) && !e.name.endsWith('.map')) allJs.push(f); } };
            walk(distDir);
            for (const jf of allJs.filter((x) => !/vendor/i.test(path.basename(x)) && fs.existsSync(x + '.map'))) {
              const code = stripSmComment(fs.readFileSync(jf, 'utf8'));
              if (code.length < MIN_ARCH_BUNDLE_BYTES || code.length > MAX_ARCH_BUNDLE_BYTES) continue;
              const map = fillMissingSourcesContent(normalizeMapSources(JSON.parse(fs.readFileSync(jf + '.map', 'utf8')), path.dirname(jf), cloneDir), cloneDir);
              const dirs = countNonVendorDirs(map);
              if (dirs.length < MIN_GT_DIRS) continue;
              return {
                filename: `dist/${repoShortName(rinfo.full_name)}/${path.basename(jf)}`,
                code, map, dirs, bundler: 'vite_rollup',
                html: spaCtx.domSummary || spaCtx.rawHtml || '',
                domSummary: spaCtx.domSummary || '',
                pageUrl: spaCtx.pageUrl || '',
                siblingBundles: allJs.filter((o) => o !== jf).map((o) => path.basename(o)).slice(0, 8),
              };
            }
          }
        }
      } catch {}
    }

    if (rinfo.framework === 'vue' || rinfo.framework === 'svelte') return null;
    const entries = findRealEntryCandidates(cloneDir, srcRoot, rinfo, spaCtx);
    if (!entries.length) return null;

    const order = targetBundler === 'webpack5' ? ['webpack5', 'esbuild_terser', 'esbuild']
      : targetBundler === 'esbuild_terser' ? ['esbuild_terser', 'esbuild']
      : ['esbuild', 'esbuild_terser'];

    for (const bName of order) {
      for (const entryPath of entries) {
        try {
          if (bName === 'esbuild') {
            const outJs = path.join(tmpOut, `${slug}.esbuild.js`);
            await esbuild.build({
              entryPoints: [entryPath], bundle: true, minify: true, jsx: 'automatic',
              sourcemap: 'external', sourcesContent: true, format: 'esm', target: 'es2020',
              plugins: [makeExtPlugin(cloneDir, srcRoot, { externalizeBare: true })], outfile: outJs, logLevel: 'silent',
            });
            const code = stripSmComment(fs.readFileSync(outJs, 'utf8'));
            const map = normalizeMapSources(JSON.parse(fs.readFileSync(outJs + '.map', 'utf8')), tmpOut, cloneDir);
            const dirs = countNonVendorDirs(map);
            if (code.length >= MIN_ARCH_BUNDLE_BYTES && code.length <= MAX_ARCH_BUNDLE_BYTES && dirs.length >= MIN_GT_DIRS) {
              return {
                filename: `dist/${repoShortName(rinfo.full_name)}/bundle.js`, code, map, dirs, bundler: 'esbuild',
                html: spaCtx.domSummary || spaCtx.rawHtml || '', domSummary: spaCtx.domSummary || '', pageUrl: spaCtx.pageUrl || '', siblingBundles: spaCtx.inferredSiblings || [],
              };
            }
          } else if (bName === 'esbuild_terser') {
            const unminJs = path.join(tmpOut, `${slug}.unmin.js`);
            await esbuild.build({
              entryPoints: [entryPath], bundle: true, minify: false, jsx: 'automatic',
              sourcemap: 'external', sourcesContent: true, format: 'esm', target: 'es2020',
              plugins: [makeExtPlugin(cloneDir, srcRoot, { externalizeBare: true })], outfile: unminJs, logLevel: 'silent',
            });
            const unminCode = stripSmComment(fs.readFileSync(unminJs, 'utf8'));
            const unminMap = normalizeMapSources(JSON.parse(fs.readFileSync(unminJs + '.map', 'utf8')), tmpOut, cloneDir);
            if (unminCode.length < 3000 || unminCode.length > 150_000) continue;
            const tRes = await terserMinify({ 'bundle.unmin.js': unminCode }, {
              module: true, compress: { passes: 2, sequences: true, booleans: true, conditionals: true },
              mangle: { toplevel: true }, format: { comments: false },
              sourceMap: { content: unminMap, includeSources: true, filename: `${slug}.terser.js` },
            });
            const code = stripSmComment(tRes.code || '');
            const map = JSON.parse(tRes.map);
            if (!map.sourcesContent || map.sourcesContent.some((x) => typeof x !== 'string')) {
              const lk = new Map();
              (unminMap.sources || []).forEach((s, i) => lk.set(s, unminMap.sourcesContent?.[i]));
              map.sourcesContent = (map.sources || []).map((s, i) => map.sourcesContent?.[i] ?? lk.get(s) ?? null);
            }
            const dirs = countNonVendorDirs(map);
            if (code.length >= MIN_ARCH_BUNDLE_BYTES && code.length <= MAX_ARCH_BUNDLE_BYTES && dirs.length >= MIN_GT_DIRS) {
              return {
                filename: `dist/${repoShortName(rinfo.full_name)}/app.js`, code, map, dirs, bundler: 'esbuild_terser',
                html: spaCtx.domSummary || spaCtx.rawHtml || '', domSummary: spaCtx.domSummary || '', pageUrl: spaCtx.pageUrl || '', siblingBundles: spaCtx.inferredSiblings || [],
              };
            }
          } else if (bName === 'webpack5') {
            const mirrorDir = path.join(tmpOut, 'wp_mirror');
            const wpOut = path.join(tmpOut, 'wp_out');
            fs.rmSync(mirrorDir, { recursive: true, force: true });
            fs.rmSync(wpOut, { recursive: true, force: true });
            fs.mkdirSync(mirrorDir, { recursive: true });
            buildTranspiledJsMirror(cloneDir, mirrorDir);
            const relEntry = path.relative(cloneDir, entryPath).replace(/\.(tsx|ts|jsx)$/, '.js');
            const mirrorEntry = path.join(mirrorDir, relEntry);
            if (!fs.existsSync(mirrorEntry)) continue;
            const wpAliases = {};
            for (const al of loadTsPathAliases(cloneDir, srcRoot)) {
              wpAliases[al.prefix.replace(/\/$/, '')] = path.join(mirrorDir, path.relative(cloneDir, al.target));
            }
            const { code, map: rawMap } = await runWebpackBundle(mirrorEntry, mirrorDir, wpOut, `${slug}.webpack5.js`, wpAliases, { externalizeBare: true, iife: true });
            const map = normalizeMapSources(rawMap, wpOut, mirrorDir);
            const dirs = countNonVendorDirs(map);
            if (code.length >= MIN_ARCH_BUNDLE_BYTES && code.length <= MAX_ARCH_BUNDLE_BYTES && dirs.length >= MIN_GT_DIRS) {
              return {
                filename: `dist/${repoShortName(rinfo.full_name)}/main.js`, code, map, dirs, bundler: 'webpack5',
                html: spaCtx.domSummary || spaCtx.rawHtml || '', domSummary: spaCtx.domSummary || '', pageUrl: spaCtx.pageUrl || '', siblingBundles: spaCtx.inferredSiblings || [],
              };
            }
          }
        } catch {}
      }
    }
    return null;
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
    fs.rmSync(bunCache, { recursive: true, force: true });
  }
}

async function extractArchitectRowForTask(bundle, repoLabel, rinfo, desiredTask) {
  const shipped = bundle.code;
  const smap = bundle.map;
  if (shipped.length < MIN_ARCH_BUNDLE_BYTES || shipped.length > MAX_ARCH_BUNDLE_BYTES) return null;
  if (FORBIDDEN_BARREL_RE.test(shipped)) return null;
  if ((shipped.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0400-\u04ff]/g) || []).length > 20) return null;

  const cfgs = desiredTask === 'subsystem_stage_a'
    ? [{ resolution: 1.0, rebalance: true }, { resolution: 1.5, rebalance: true }, { resolution: 1.9, rebalance: true }]
    : desiredTask === 'architect_v1_perturbed_merge'
      ? [{ resolution: 1.9, rebalance: false }, { resolution: 2.3, rebalance: false }, { resolution: 1.45, rebalance: false }, { resolution: 2.8, rebalance: false }, { resolution: 1.6, rebalance: true }]
      : desiredTask === 'architect_v1_perturbed_split'
        ? [{ resolution: 0.45, rebalance: false }, { resolution: 0.30, rebalance: false }, { resolution: 0.60, rebalance: false }, { resolution: 0.75, rebalance: false }, { resolution: 0.20, rebalance: false }]
        : [{ resolution: 1.0, rebalance: true }, { resolution: 1.35, rebalance: true }, { resolution: 0.8, rebalance: true }, { resolution: 1.65, rebalance: true }];

  const ext = '.js';
  const bundleStem = deriveBundleStem(bundle.filename);
  const archKind = rinfo.arch_kind || 'plain_js_oss';
  const sourceKind = archKind === 'spa' ? 'lockbox_spa_architect' : (archKind === 'ts_pkg_js_bundle' ? 'lockbox_ts_pkg_js_architect' : 'lockbox_plain_js_architect');

  for (const cfg of cfgs) {
    const skel = await dispatch('structural-skeleton', {
      code: shipped,
      filename: bundle.filename,
      html: bundle.html || '',
      resolution: cfg.resolution,
      rebalance: cfg.rebalance,
      max_units_per_module: 24,
      max_chars_per_module: 18000,
      deobfuscate: false,
    });
    if (!skel?.ok || !Array.isArray(skel.modules)) continue;
    const nonLib = skel.modules.filter((m) => !m.library);
    if (nonLib.length < MIN_NONLIB_MODS || nonLib.length > MAX_NONLIB_MODS) continue;
    if (nonLib.some((m) => (m.unitIds || []).length <= 1 && Number(m.charCount || 0) > 25000)) continue;

    const clueStats = computeClueCoverage(nonLib);
    if (clueStats.ratio < MIN_CLUE_FRACTION) continue;

    const { unitGtPaths, unitGtVendor, sourceContentByNorm } = mapUnitsToGtFiles(shipped, skel.lifted_code || shipped, smap, skel.modules, { ext });
    const mappedUnits = Object.keys(unitGtPaths).length;
    const totalUnits = skel.modules.reduce((s, m) => s + (m.unitIds || []).length, 0);
    if (mappedUnits < 5 || mappedUnits < totalUnits * 0.50) continue;

    const distinctGtFiles = new Set(Object.values(unitGtPaths).filter((p) => !p.startsWith('src/vendor/')));
    if (distinctGtFiles.size < MIN_GT_FILES || distinctGtFiles.size > MAX_GT_FILES) continue;

    if (desiredTask === 'subsystem_stage_a') {
      if (nonLib.length < 6) continue;
      const subsystems = clusterModulesIntoSubsystems(skel.modules, {
        targetSubsystems: Math.min(6, Math.max(3, Math.floor(nonLib.length / 2.2))),
        maxPerSubsystem: 6,
      });
      if (subsystems.length < 2) continue;
      const stageAMsgs = buildSubsystemArchitectMessages(subsystems, { filename: bundle.filename, pageUrl: bundle.pageUrl || '' });
      const { plan: stageAPlan, subGtDirs } = synthesizeStageAGtDirs(subsystems, unitGtPaths);
      const gradeA = gradeSubsystemPlan({ rawPlan: stageAPlan, subGtDirs });
      const distinctSubDirs = new Set(Object.values(subGtDirs));
      const userPrompt = String(stageAMsgs.find((m) => m.role === 'user')?.content || '');
      const promptBytesA = utf8PromptBytes(stageAMsgs);
      const stageATgt = JSON.stringify(stageAPlan);
      if (
        gradeA.valid &&
        gradeA.reward >= 0.85 &&
        distinctSubDirs.size >= MIN_GT_DIRS &&
        distinctSubDirs.size <= MAX_GT_DIRS &&
        userPrompt.includes('## Subsystems') &&
        !FORBIDDEN_BARREL_RE.test(userPrompt) &&
        !FORBIDDEN_BARREL_RE.test(stageATgt) &&
        promptBytesA <= MAX_ARCH_PROMPT_BYTES &&
        stageATgt.length <= MAX_ARCH_TARGET_CHARS &&
        !hasBadWrapperPrefix(stageAPlan, unitGtPaths, subGtDirs, null) &&
        allPlanSummariesEnglish(stageAPlan)
      ) {
        return {
          schema_version: ARCHITECT_SCHEMA_VERSION,
          harness_rev: HARNESS_REV,
          task: 'subsystem_stage_a',
          profile: 'module_architect',
          compiler_variant: 'module_architect',
          bundler: bundle.bundler,
          repo: repoLabel,
          source_repo: rinfo.full_name,
          repo_url: `https://github.com/${rinfo.full_name}`,
          license: rinfo.license || '',
          domain: rinfo.domain || 'oss',
          bucket: rinfo.bucket || archKind,
          arch_kind: archKind,
          framework: rinfo.framework || (archKind === 'spa' ? 'spa' : 'oss'),
          source_kind: sourceKind,
          ts_authored_js_bundle: Boolean(rinfo.ts_authored || archKind === 'ts_pkg_js_bundle'),
          has_dom_context: Boolean(bundle.domSummary || bundle.pageUrl),
          filename: bundle.filename,
          ext,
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
        };
      }
      continue;
    }

    const gtPlan = synthesizeGroundTruthPlan(skel.modules, unitGtPaths, unitGtVendor, sourceContentByNorm, { ext });
    const planDirs = countDistinctSubdirsInPlan(gtPlan);
    if (planDirs.length < MIN_GT_DIRS || planDirs.length > MAX_GT_DIRS) continue;

    const grade = gradeArchitectPlan({ rawPlan: gtPlan, preModules: skel.modules, unitGtPaths, ext, bundleStem });
    const minGtReward = desiredTask === 'architect_v1' ? 0.78 : 0.85;
    const okPerturbed = desiredTask === 'architect_v1'
      ? true
      : desiredTask === 'architect_v1_perturbed_split'
        ? (gtPlan.split.length >= 1 && grade.delta_partition >= MIN_DELTA_PARTITION_PERTURBED)
        : (gtPlan.merge.length >= 1 && grade.delta_partition >= MIN_DELTA_PARTITION_PERTURBED);

    if (!grade.valid || grade.reward < minGtReward || !okPerturbed) continue;

    const msgs = buildArchitectMessages(skel.modules, {
      filename: bundle.filename,
      pageUrl: bundle.pageUrl || '',
      domSummary: bundle.domSummary || '',
      bundleStem,
      ext,
      siblingBundles: bundle.siblingBundles || [],
    });
    const userPrompt = String(msgs.find((m) => m.role === 'user')?.content || '');
    const promptBytes = utf8PromptBytes(msgs);
    const tgtStr = JSON.stringify(gtPlan);
    const compactPre = skel.modules.map(({ code: _c, ...rest }) => rest);
    const hasSubgroups = nonLib.some((m) => Array.isArray(m.candidateSubgroups) && m.candidateSubgroups.length >= 2);

    if (
      userPrompt.includes('"u0"') &&
      !FORBIDDEN_BARREL_RE.test(userPrompt) &&
      !FORBIDDEN_BARREL_RE.test(tgtStr) &&
      promptBytes <= MAX_ARCH_PROMPT_BYTES &&
      tgtStr.length <= MAX_ARCH_TARGET_CHARS &&
      !hasBadWrapperPrefix(gtPlan, unitGtPaths, null, compactPre) &&
      !hasInvalidExtOrSplit(gtPlan, compactPre, unitGtPaths, ext) &&
      allPlanSummariesEnglish(gtPlan)
    ) {
      return {
        schema_version: ARCHITECT_SCHEMA_VERSION,
        harness_rev: HARNESS_REV,
        task: desiredTask,
        profile: 'module_architect',
        compiler_variant: 'module_architect',
        bundler: bundle.bundler,
        repo: repoLabel,
        source_repo: rinfo.full_name,
        repo_url: `https://github.com/${rinfo.full_name}`,
        license: rinfo.license || '',
        domain: rinfo.domain || 'oss',
        bucket: rinfo.bucket || archKind,
        arch_kind: archKind,
        framework: rinfo.framework || (archKind === 'spa' ? 'spa' : 'oss'),
        source_kind: sourceKind,
        ts_authored_js_bundle: Boolean(rinfo.ts_authored || archKind === 'ts_pkg_js_bundle'),
        has_dom_context: Boolean(bundle.domSummary || bundle.pageUrl),
        has_candidate_subgroups: hasSubgroups,
        filename: bundle.filename,
        ext,
        bundle_stem: bundleStem,
        nonlib_mod_count: nonLib.length,
        clue_ratio: Number(clueStats.ratio.toFixed(3)),
        distinct_gt_dirs: planDirs,
        real_gt_module_count: distinctGtFiles.size,
        prompt_bytes: promptBytes,
        messages: [...msgs, { role: 'assistant', content: tgtStr }],
        prompt_messages: msgs,
        assistant_target: tgtStr,
        response_schema: ARCHITECT_RESPONSE_SCHEMA,
        gt_plan: gtPlan,
        pre_modules: compactPre,
        unit_gt_paths: unitGtPaths,
        gt_grade: grade,
      };
    }
  }
  return null;
}

async function buildLockboxArch(outDir, candidates, deobfUsedLower) {
  const outFile = path.join(outDir, 'blind_lockbox_arch.jsonl');
  const logFile = path.join(outDir, '_arch_build_log.json');
  fs.mkdirSync(outDir, { recursive: true });

  const doneLog = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : { repos: {} };
  const rows = [];
  const usedRepos = new Set([...deobfUsedLower]);
  const seenPromptHashes = new Set();
  const byTask = { architect_v1: 0, architect_v1_perturbed_merge: 0, architect_v1_perturbed_split: 0, subsystem_stage_a: 0 };

  if (fs.existsSync(outFile)) {
    for (const line of fs.readFileSync(outFile, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const r = JSON.parse(line);
      rows.push(r);
      usedRepos.add(String(r.source_repo || '').toLowerCase());
      seenPromptHashes.add(computeRowHashes(r).prompt_hash);
      byTask[r.task] = (byTask[r.task] || 0) + 1;
    }
  }

  const totalTarget = Object.values(ARCH_TASK_TARGETS).reduce((a, b) => a + b, 0);
  console.log(`[lockbox-arch] Starting build: existing=${rows.length}/${totalTarget}, byTask=${JSON.stringify(byTask)}`);

  // Interleave SPA / ts_lib / js_lib buckets for maximum architectural diversity
  const byB = { spa: [], ts_lib: [], js_lib: [] };
  for (const r of candidates) (byB[r.bucket] || byB.js_lib).push(r);
  const interleaved = [];
  const maxLen = Math.max(byB.spa.length, byB.ts_lib.length, byB.js_lib.length);
  for (let k = 0; k < maxLen; k++) {
    if (k < byB.spa.length) interleaved.push(byB.spa[k]);
    if (k < byB.ts_lib.length) interleaved.push(byB.ts_lib[k]);
    if (k < byB.js_lib.length) interleaved.push(byB.js_lib[k]);
  }

  const nonViteCycle = ['esbuild_terser', 'webpack5', 'esbuild'];
  let nonViteIdx = 0;

  // Task priority: hardest constraints first when still needed
  const getTaskOrderByDeficit = () => {
    const tasks = ['subsystem_stage_a', 'architect_v1_perturbed_split', 'architect_v1_perturbed_merge', 'architect_v1'];
    return tasks
      .filter((t) => (byTask[t] || 0) < (ARCH_TASK_TARGETS[t] || 0))
      .sort((a, b) => {
        const ra = ((ARCH_TASK_TARGETS[a] - (byTask[a] || 0)) / ARCH_TASK_TARGETS[a]);
        const rb = ((ARCH_TASK_TARGETS[b] - (byTask[b] || 0)) / ARCH_TASK_TARGETS[b]);
        return rb - ra;
      });
  };

  for (let i = 0; i < interleaved.length; i++) {
    if (rows.length >= totalTarget) break;
    const rinfo = interleaved[i];
    const fn = rinfo.full_name;
    if (usedRepos.has(fn.toLowerCase()) || doneLog.repos[fn]) continue;

    const isSfcSpa = rinfo.framework === 'vue' || rinfo.framework === 'svelte';
    const wantVite = Boolean(rinfo.has_vite_config) && (isSfcSpa || (i % 4 === 0));
    const targetBundler = wantVite ? 'vite_rollup' : nonViteCycle[nonViteIdx++ % nonViteCycle.length];

    const slug = slugify(fn);
    const repoLabel = `lockbox__${slug}`;
    const cloneDir = fs.mkdtempSync(path.join(os.tmpdir(), `lb_arch_${slug.slice(0, 14)}_`));

    try {
      execFileSync('git', ['clone', '--depth', '1', '--single-branch', `https://github.com/${fn}.git`, cloneDir], {
        stdio: 'pipe', timeout: 50_000,
      });
      const tryBundlers = [targetBundler];
      if (targetBundler !== 'esbuild') tryBundlers.push('esbuild');
      if (targetBundler !== 'esbuild_terser') tryBundlers.push('esbuild_terser');

      let emitted = null;
      let usedBundler = targetBundler;
      let anyBundle = false;
      for (const bTarget of tryBundlers) {
        if (emitted) break;
        const bundle = await bundleRepoForArchitect(cloneDir, rinfo, slug, bTarget);
        if (!bundle) continue;
        anyBundle = true;
        usedBundler = bundle.bundler;
        for (const task of getTaskOrderByDeficit()) {
          const candRow = await extractArchitectRowForTask(bundle, repoLabel, rinfo, task);
          if (!candRow) continue;
          const { prompt_hash } = computeRowHashes(candRow);
          if (seenPromptHashes.has(prompt_hash)) continue;
          emitted = candRow;
          seenPromptHashes.add(prompt_hash);
          break;
        }
      }
      if (!anyBundle) {
        doneLog.repos[fn] = { ok: false, reason: 'no_clean_bundle' };
      } else if (emitted) {
        fs.appendFileSync(outFile, JSON.stringify(emitted) + '\n', 'utf8');
        rows.push(emitted);
        usedRepos.add(fn.toLowerCase());
        byTask[emitted.task] = (byTask[emitted.task] || 0) + 1;
        doneLog.repos[fn] = { ok: true, task: emitted.task, bundler: usedBundler, bucket: rinfo.bucket };
        console.log(
          `  [arch ${String(rows.length).padStart(2)}/${totalTarget}] + ${emitted.task.padEnd(28)} ${fn} [${rinfo.bucket}/${usedBundler}] ` +
          `mods=${emitted.nonlib_mod_count} dirs=${emitted.distinct_gt_dirs.length} reward=${emitted.gt_grade.reward.toFixed(3)} dom=${emitted.has_dom_context}`,
        );
      } else {
        doneLog.repos[fn] = { ok: false, reason: 'failed_envelope_or_task_quota', bundler: usedBundler };
      }
    } catch (err) {
      doneLog.repos[fn] = { ok: false, reason: String(err?.message || err).slice(0, 100) };
    } finally {
      fs.rmSync(cloneDir, { recursive: true, force: true });
      fs.writeFileSync(logFile, JSON.stringify(doneLog, null, 2) + '\n', 'utf8');
    }
  }

  console.log(`[lockbox-arch] DONE: ${rows.length}/${totalTarget} rows | byTask=${JSON.stringify(byTask)}`);
  return rows;
}

// ===================== Write Permanent Contamination Guard & Combined Manifest =====================
function writeForbiddenAndManifest(outDir) {
  const deobfManPath = path.join(outDir, 'deobf-corpus', 'manifest.json');
  const archPath = path.join(outDir, 'blind_lockbox_arch.jsonl');

  const deobfMan = fs.existsSync(deobfManPath) ? JSON.parse(fs.readFileSync(deobfManPath, 'utf8')) : { cases: [] };
  const archRows = fs.existsSync(archPath)
    ? fs.readFileSync(archPath, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
    : [];

  const repos = [];
  const repoTokens = new Set();
  const repoUrls = new Set();
  const promptHashes = new Set();
  const compositeHashes = new Set();
  const bundleCodeHashes = new Set();

  for (const c of (deobfMan.cases || [])) {
    const fn = String(c.sourceRepo || '');
    const sl = slugify(fn);
    const shortName = repoShortName(fn);
    const url = c.repoUrl || `https://github.com/${fn}`;
    repos.push({
      suite: 'deobf',
      full_name: fn,
      slug: sl,
      repo_name: shortName,
      url,
      license: c.license || '',
      profile: c.profile,
      case_id: c.id,
      framework: c.framework || '',
    });
    for (const tok of [fn, sl, shortName, c.family, c.id]) if (tok) repoTokens.add(String(tok).toLowerCase());
    repoUrls.add(url.toLowerCase());
    if (c.codeSha256) bundleCodeHashes.add(c.codeSha256);
  }

  for (const r of archRows) {
    const fn = String(r.source_repo || '');
    const sl = slugify(fn);
    const shortName = repoShortName(fn);
    const url = r.repo_url || `https://github.com/${fn}`;
    const { prompt_hash, composite_hash } = computeRowHashes(r);
    repos.push({
      suite: 'architect',
      full_name: fn,
      slug: sl,
      repo_name: shortName,
      url,
      license: r.license || '',
      task: r.task,
      bundler: r.bundler || '',
      bucket: r.bucket || '',
      has_dom_context: Boolean(r.has_dom_context),
    });
    for (const tok of [fn, sl, shortName, r.repo]) if (tok) repoTokens.add(String(tok).toLowerCase());
    repoUrls.add(url.toLowerCase());
    if (prompt_hash) promptHashes.add(prompt_hash);
    if (composite_hash) compositeHashes.add(composite_hash);
  }

  const deobfRepoSet = new Set(repos.filter((r) => r.suite === 'deobf').map((r) => r.full_name.toLowerCase()));
  const archRepoSet = new Set(repos.filter((r) => r.suite === 'architect').map((r) => r.full_name.toLowerCase()));
  const crossOverlap = [...deobfRepoSet].filter((r) => archRepoSet.has(r));

  const forbiddenDoc = {
    schema_version: 'sourcemedic.blind_lockbox_forbidden.v1',
    lockbox_id: 'blind-lockbox-v1',
    created_at: new Date().toISOString(),
    counts: {
      total_repos: new Set(repos.map((r) => r.full_name.toLowerCase())).size,
      deobf_bundles: (deobfMan.cases || []).length,
      deobf_repos: deobfRepoSet.size,
      arch_rows: archRows.length,
      arch_repos: archRepoSet.size,
      cross_suite_overlap: crossOverlap.length,
      prompt_hashes: promptHashes.size,
      composite_hashes: compositeHashes.size,
      bundle_code_hashes: bundleCodeHashes.size,
    },
    repos: repos.sort((a, b) => `${a.suite}:${a.full_name}`.localeCompare(`${b.suite}:${b.full_name}`)),
    repo_tokens: [...repoTokens].sort(),
    repo_urls: [...repoUrls].sort(),
    prompt_hashes: [...promptHashes].sort(),
    composite_hashes: [...compositeHashes].sort(),
    bundle_code_hashes: [...bundleCodeHashes].sort(),
  };

  fs.mkdirSync(path.dirname(FORBIDDEN_OUT_PATH), { recursive: true });
  fs.writeFileSync(FORBIDDEN_OUT_PATH, JSON.stringify(forbiddenDoc, null, 2) + '\n', 'utf8');

  // Also write a combined manifest inside `.local/blind-lockbox-v1/manifest.json`
  const combinedManifest = {
    schema_version: 'sourcemedic.blind_lockbox_manifest.v1',
    lockbox_id: 'blind-lockbox-v1',
    created_at: forbiddenDoc.created_at,
    counts: forbiddenDoc.counts,
    deobf_by_profile: deobfMan.byProfile || {},
    arch_by_task: archRows.reduce((acc, r) => { acc[r.task] = (acc[r.task] || 0) + 1; return acc; }, {}),
    arch_by_bucket: archRows.reduce((acc, r) => { acc[r.bucket || 'unknown'] = (acc[r.bucket || 'unknown'] || 0) + 1; return acc; }, {}),
    arch_by_bundler: archRows.reduce((acc, r) => { acc[r.bundler || 'unknown'] = (acc[r.bundler || 'unknown'] || 0) + 1; return acc; }, {}),
    arch_spa_dom_rows: archRows.filter((r) => r.has_dom_context).length,
    paths: {
      deobf_corpus: path.join(outDir, 'deobf-corpus'),
      deobf_alias: path.join(outDir, 'blind_lockbox_deobf'),
      arch_jsonl: archPath,
      forbidden_guard: FORBIDDEN_OUT_PATH,
    },
  };
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(combinedManifest, null, 2) + '\n', 'utf8');
  console.log(`[lockbox-guard] Wrote ${FORBIDDEN_OUT_PATH} & ${path.join(outDir, 'manifest.json')}`);
  console.log(JSON.stringify(combinedManifest, null, 2));
}

async function main() {
  const argv = new Set(process.argv.slice(2));
  const outIdx = process.argv.indexOf('--out-dir');
  const outDir = outIdx >= 0 && process.argv[outIdx + 1] ? path.resolve(process.argv[outIdx + 1]) : DEFAULT_OUT_DIR;

  const doAll = argv.has('--all') || (!argv.has('--discover-only') && !argv.has('--build-deobf') && !argv.has('--build-arch') && !argv.has('--write-forbidden'));
  const doDisc = doAll || argv.has('--discover-only');
  const doDeobf = doAll || argv.has('--build-deobf');
  const doArch = doAll || argv.has('--build-arch');
  const doForb = doAll || argv.has('--write-forbidden');

  fs.mkdirSync(outDir, { recursive: true });
  const candPath = path.join(outDir, 'discovered_candidates.json');
  let cands = fs.existsSync(candPath) ? JSON.parse(fs.readFileSync(candPath, 'utf8')) : { deobf_repos: [], arch_repos: [] };

  if (doDisc) {
    const exclusions = loadComprehensiveExclusions();
    cands = await discoverLockboxCandidates(outDir, exclusions);
  }

  let deobfUsedLower = new Set();
  if (doDeobf) {
    const cases = await buildLockboxDeobf(outDir, cands.deobf_repos || []);
    deobfUsedLower = new Set(cases.map((c) => String(c.sourceRepo || '').toLowerCase()));
  } else {
    const dm = path.join(outDir, 'deobf-corpus', 'manifest.json');
    if (fs.existsSync(dm)) {
      const prev = JSON.parse(fs.readFileSync(dm, 'utf8'));
      deobfUsedLower = new Set((prev.cases || []).map((c) => String(c.sourceRepo || '').toLowerCase()));
    }
  }

  if (doArch) {
    await buildLockboxArch(outDir, cands.arch_repos || [], deobfUsedLower);
  }

  if (doForb) {
    writeForbiddenAndManifest(outDir);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
