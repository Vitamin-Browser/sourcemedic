#!/usr/bin/env node
/** SourceMedic HTTP service (default `127.0.0.1:47822`): the Node port of `scripts/server.py`.
 *
 * Routes: `GET /v1/health`, `GET /metrics`, `POST /v1/map` (whole-bundle structural restoration and
 * validated Source Map v3 generation), `POST /v1/map/verify` (static check of a contributed map) and, with `--serve-index`, `POST /v1/index/{lookup,publish,files}`.
 * Inference uses any OpenAI-compatible server (`--backend openai_compat`: vLLM, SGLang, llama.cpp,
 * Ollama, Gemini, OpenAI), Vitamin's Pi provider accounts (`--backend pi`), or zero-network
 * `--mock-mode` (native + Layer-1 lifted maps). Tinker needs the Python server (`serve.py`).
 *
 * Programmatic use: `startServer(options)` → `{url, host, port, close()}`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getRpcPool } from '../src/local_rpc.mjs';
import {
  BadRequestError, MapService, MODEL_ALIAS, PayloadTooLargeError, checkRuntimeIsolation, isReadOnlyNamespace,
} from '../src/map_service.mjs';
import { BACKENDS, makeModelClient } from '../src/model_clients.mjs';
import { DEFAULT_TINKER_BASE_MODEL, resolveAthelasCheckpoint, resolveDefaultEffort } from '../src/model_release.mjs';
import {
  PyError, isDict, parsePyFloat, parsePyInt, pyFloat, pyJsonDumps, pyJsonLoads, pyLen, pyRepr, pyRound, pySlice, pyStrip,
  pyUtf8Decode, truthy,
} from '../src/py_semantics.mjs';

export const SERVICE_NAME = 'sourcemedic';
export const DEFAULT_MODEL = DEFAULT_TINKER_BASE_MODEL;
export const DEFAULT_BASE_URL = 'http://127.0.0.1:8000';
const ALL_BACKENDS = [...new Set(['openai_compat', 'tinker', 'pi', ...BACKENDS])];
const TINKER_MESSAGE = 'The Tinker backend needs the Python SourceMedic server (Tinker\'s sampling client is Python-only): '
  + 'run `python3 serve.py --backend tinker ...`, or use --backend openai_compat (with --base-url) or --backend pi here.';

/** Raised when the Node server is asked for the Tinker backend. */
export class TinkerUnsupportedError extends Error {
  constructor() {
    super(TINKER_MESSAGE);
    this.name = 'TinkerUnsupportedError';
  }
}

/** Python's `PermissionError` (HTTP 403 on the index routes). */
class PermissionDenied extends Error {
  constructor(message) {
    super(message);
    this.name = 'PermissionError';
  }
}

/** `openai_compat`, `pi` or `tinker`. `auto` picks `pi` when `--provider` / `--pi-accounts-dir` is set,
 * `tinker` when no `--base-url` is given and a Tinker key or checkpoint is, otherwise an
 * OpenAI-compatible server (by default vLLM on :8000). */
export function resolveBackend(rawBackend, { baseUrl = '', checkpoint = '', provider = '', piAccountsDir = '', env = process.env } = {}) {
  const b = pyStrip(String(rawBackend || 'auto')).toLowerCase();
  if (b && b !== 'auto') {
    if (!ALL_BACKENDS.includes(b)) {
      throw new PyError('ValueError', `Unsupported --backend ${pyRepr(rawBackend)}: use openai_compat (with --base-url), pi, or tinker`);
    }
    return b;
  }
  if (!baseUrl && (provider || piAccountsDir || env.SOURCEMEDIC_PROVIDER || env.SOURCEMEDIC_PI_ACCOUNTS_DIR)) return 'pi';
  if (!baseUrl && (checkpoint || env.SOURCEMEDIC_CHECKPOINT || env.TINKER_CHECKPOINT || env.TINKER_API_KEY)) return 'tinker';
  return 'openai_compat';
}

/** SOURCEMEDIC_<name>, falling back to the legacy SLIVERBACK_<legacy> variable. */
function envValue(env, name, legacy = null, dflt = '') {
  let value = env[`SOURCEMEDIC_${name}`];
  if (value === undefined && legacy) value = env[`SLIVERBACK_${legacy}`];
  return pyStrip(String(value !== undefined ? value : dflt));
}

function envNumber(env, name, legacy, dflt) {
  const raw = envValue(env, name, legacy);
  if (!raw) return dflt;
  const value = parsePyFloat(raw);
  if (value === null) {
    const error = new Error(`SOURCEMEDIC_${name} must be a number, got ${pyRepr(raw)}`);
    error.exitCode = 1;
    throw error;
  }
  return value;
}

/** The limits `server.py` reads from the environment at import (here: when a server starts). */
export function serverLimits(env = process.env) {
  const maxConcurrent = Math.max(2, Math.trunc(envNumber(env, 'MAX_CONCURRENT_REQUESTS', 'MAX_CONCURRENT_REQUESTS', 16)));
  return {
    // Only a guard against a body that would exhaust the machine's memory, not a policy limit.
    maxBodyBytes: Math.max(1 << 20, Math.trunc(envNumber(env, 'MAX_BODY_BYTES', null, 256 * 1024 * 1024))),
    maxConcurrentRequests: maxConcurrent,
    maxConnections: Math.max(maxConcurrent * 4, Math.trunc(envNumber(env, 'MAX_CONNECTIONS', null, 64))),
    requestSocketTimeoutS: envNumber(env, 'REQUEST_TIMEOUT_S', 'REQUEST_TIMEOUT_S', 30),
    drainTimeoutS: envNumber(env, 'DRAIN_TIMEOUT_S', null, 60),
  };
}

export const BODY_TOO_LARGE_REMEDY = 'Map fewer scripts per request (the SourceMedic client falls back to one per request and reports it), '
  + 'or raise SOURCEMEDIC_MAX_BODY_BYTES on this server.';
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const ALLOWED_CORS_ORIGIN_RE = /^(?:https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?|(?:chrome|moz)-extension:\/\/[A-Za-z0-9_-]{8,64})$/i;
const INDEX_NAMESPACE_RE = /^[A-Za-z0-9_.-]{1,64}$/;

/** `Path(p).resolve()`: absolute, with symlinks of the existing part resolved. */
function resolvePath(p) {
  const abs = path.resolve(String(p));
  try {
    return fs.realpathSync(abs);
  } catch {
    const parent = path.dirname(abs);
    if (parent === abs) return abs;
    return path.join(resolvePath(parent), path.basename(abs));
  }
}

/** The default library index (`build_library_index.mjs --default` writes it). */
export function defaultLibraryIndex(env = process.env) {
  if (env.SOURCEMEDIC_LIBRARY_INDEX) return env.SOURCEMEDIC_LIBRARY_INDEX;
  const cache = env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(cache, 'sourcemedic', 'library-index.jsonl.gz');
}

/** Resolvers of known units from `--library-index` (read) and `--recovery-cache` (read and publish),
 * each a JSONL index path or the URL of an index service. The default library index is read
 * whenever it exists, unless `--no-default-index`. */
export function indexSpecs(args, env = process.env) {
  const key = String(args.index_api_key || envValue(env, 'INDEX_API_KEY') || '') || null;
  const out = [];
  const libraries = (args.library_index || []).map(String);
  const dflt = defaultLibraryIndex(env);
  const isUrl = (s) => /^https?:\/\//.test(s);
  if (!args.no_default_index && fs.existsSync(dflt) && !libraries.includes('default')
      && !libraries.filter((s) => !isUrl(s)).map(resolvePath).includes(resolvePath(dflt))) {
    libraries.unshift('default');
  }
  for (let [spec, publish] of [...libraries.map((s) => [s, false]), ...(args.recovery_cache || []).map((s) => [s, true])]) {
    spec = pyStrip(String(spec));
    if (spec === 'default') {
      spec = String(dflt);
      if (!fs.existsSync(dflt)) continue;
    }
    if (!spec) continue;
    if (isUrl(spec)) out.push({ kind: 'remote', url: spec, api_key: key, publish });
    else out.push({ kind: 'file', path: resolvePath(spec), publish, ...(publish ? { origin: 'cache' } : {}) });
  }
  return out;
}

// --- Command line (argparse) -------------------------------------------------------------------

const OPTIONS = [
  { flags: ['--host'], dest: 'host', default: '127.0.0.1', help: 'Bind host (default: 127.0.0.1)' },
  { flags: ['--port'], dest: 'port', type: 'int', default: 47822, help: 'Bind port (default: 47822)' },
  {
    flags: ['--backend'], dest: 'backend', choices: ['auto', ...ALL_BACKENDS], envDefault: ['SOURCEMEDIC_BACKEND', 'auto'],
    help: 'openai_compat: any OpenAI-compatible server at --base-url (vLLM, SGLang, llama.cpp, Ollama, Gemini, OpenAI); pi: Pi provider accounts; tinker: Python server only. Default auto',
  },
  { flags: ['--provider'], dest: 'provider', default: '', help: 'Pi provider ID for --backend pi' },
  { flags: ['--pi-accounts-dir'], dest: 'pi_accounts_dir', default: '', help: 'Directory holding Pi provider credentials for --backend pi' },
  { flags: ['--model'], dest: 'model', default: '', help: "Served model name (default: asked from the server's /v1/models)" },
  { flags: ['--athelas-only'], dest: 'athelas_only', action: 'store_true', hidden: true },
  { flags: ['--athelas-checkpoint', '--checkpoint'], dest: 'athelas_checkpoint', default: '', help: 'Tinker checkpoint URI for the Athelas adapter' },
  { flags: ['--allow-base-model'], dest: 'allow_base_model', action: 'store_true', help: 'Explicitly use the unadapted Tinker base when no Athelas checkpoint is supplied' },
  { flags: ['--base-url'], dest: 'base_url', default: '', help: 'OpenAI-compatible server (or SOURCEMEDIC_BASE_URL), with or without /v1' },
  { flags: ['--api-key'], dest: 'api_key', default: '', help: 'API key for the OpenAI-compatible server (or SOURCEMEDIC_UPSTREAM_API_KEY)' },
  { flags: ['--inbound-api-key'], dest: 'inbound_api_key', default: '', help: 'Bearer key required on POST routes (default: $SOURCEMEDIC_API_KEY; open only on loopback when unset)' },
  { flags: ['--effort'], dest: 'effort', type: 'float', default: null, help: 'Reasoning effort (default: from release_manifest.json or SOURCEMEDIC_EFFORT)' },
  { flags: ['--max-tokens'], dest: 'max_tokens', type: 'int', default: 8192, help: 'Max generation tokens per cluster (default: 8192)' },
  {
    flags: ['--cluster-mode'], dest: 'cluster_mode', choices: ['auto', 'rewrite', 'rename_manifest'], envDefault: ['SOURCEMEDIC_CLUSTER_MODE', 'auto'],
    help: 'Cluster decoding mode: auto (default), rewrite, or rename_manifest',
  },
  { flags: ['--release-manifest'], dest: 'release_manifest', default: '', help: 'Optional path to config/release_manifest.json for provenance exposure' },
  { flags: ['--require-isolation'], dest: 'require_isolation', action: 'store_true', help: 'Exit at startup unless the Bubblewrap runtime-isolation self-check passes' },
  { flags: ['--skip-isolation-check'], dest: 'skip_isolation_check', action: 'store_true', hidden: true },
  { flags: ['--mock-mode'], dest: 'mock_mode', action: 'store_true', help: 'Zero-network deterministic mock mode for CI/testing' },
  { flags: ['--library-index'], dest: 'library_index', action: 'append', default: [], help: 'Index of known units (JSONL path or index service URL); repeatable' },
  { flags: ['--no-default-index'], dest: 'no_default_index', action: 'store_true', help: 'Do not read the default library index' },
  { flags: ['--recovery-cache'], dest: 'recovery_cache', action: 'append', default: [], help: 'Index that also receives every unit recovery proves or tests; repeatable' },
  { flags: ['--index-api-key'], dest: 'index_api_key', default: '', help: 'Bearer key for index service URLs (or SOURCEMEDIC_INDEX_API_KEY)' },
  { flags: ['--serve-index'], dest: 'serve_index', default: '', help: 'Host /v1/index/lookup and /v1/index/publish from <dir>/<namespace>.jsonl[.gz]' },
  { flags: ['--index-read-only'], dest: 'index_read_only', action: 'append', default: null, help: 'Hosted namespace that cannot be published to over HTTP (default: public); repeatable' },
];

/** An argparse-style command-line error (exit status 2). */
export class ArgumentError extends Error {
  constructor(message, usage) {
    super(message);
    this.name = 'ArgumentError';
    this.usage = usage;
    this.exitCode = 2;
  }
}

function usageText(prog) {
  const metavar = (o) => (o.choices ? `{${o.choices.join(',')}}` : o.dest.toUpperCase());
  const parts = OPTIONS.filter((o) => !o.hidden).map((o) => (o.action === 'store_true' ? `[${o.flags[0]}]` : `[${o.flags[0]} ${metavar(o)}]`));
  return `usage: ${prog} [-h] ${parts.join(' ')}`;
}

function helpText(prog) {
  const lines = [usageText(prog), '', 'SourceMedic HTTP service (Node). Tinker needs the Python server (serve.py).', '', 'options:', '  -h, --help            show this help message and exit'];
  for (const o of OPTIONS) {
    if (o.hidden) continue;
    const flag = o.action === 'store_true' ? o.flags.join(', ') : o.flags.map((f) => `${f} ${o.choices ? `{${o.choices.join(',')}}` : o.dest.toUpperCase()}`).join(', ');
    lines.push(`  ${flag}`, `                        ${o.help || ''}`);
  }
  return `${lines.join('\n')}\n`;
}

/** Parse `serve.py`'s command line (same flags, defaults, environment defaults and errors). */
export function parseArgs(argv = [], { env = process.env, prog = 'serve.mjs' } = {}) {
  const ns = {};
  for (const o of OPTIONS) {
    if (o.envDefault) ns[o.dest] = env[o.envDefault[0]] ?? o.envDefault[1];
    else if (o.action === 'store_true') ns[o.dest] = false;
    else ns[o.dest] = Array.isArray(o.default) ? [...o.default] : o.default;
  }
  const usage = usageText(prog);
  const fail = (message) => { throw new ArgumentError(message, usage); };
  const longFlags = OPTIONS.flatMap((o) => o.flags.map((f) => [f, o]));
  const lookup = (flag) => {
    const exact = longFlags.find(([f]) => f === flag);
    if (exact) return exact;
    const matches = longFlags.filter(([f]) => f.startsWith(flag));
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) fail(`ambiguous option: ${flag} could match ${matches.map(([f]) => f).join(', ')}`);
    return null;
  };
  const extras = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i]);
    if (arg === '-h' || arg === '--help') {
      const error = new ArgumentError('', usage);
      error.help = helpText(prog);
      error.exitCode = 0;
      throw error;
    }
    if (!arg.startsWith('--') || arg === '--') { extras.push(arg); continue; }
    const eq = arg.indexOf('=');
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    const found = lookup(flag);
    if (!found) { extras.push(arg); continue; }
    const [, o] = found;
    if (o.action === 'store_true') {
      if (eq > 0) fail(`argument ${o.flags.join('/')}: ignored explicit argument ${pyRepr(arg.slice(eq + 1))}`);
      ns[o.dest] = true;
      continue;
    }
    let value;
    if (eq > 0) value = arg.slice(eq + 1);
    else if (i + 1 < argv.length && !(String(argv[i + 1]).startsWith('-') && !/^-\d+(\.\d+)?$/.test(String(argv[i + 1])))) value = String(argv[++i]);
    else fail(`argument ${o.flags.join('/')}: expected one argument`);
    if (o.type === 'int') {
      const v = parsePyInt(value);
      if (v === null) fail(`argument ${o.flags.join('/')}: invalid int value: ${pyRepr(value)}`);
      value = v;
    } else if (o.type === 'float') {
      const v = parsePyFloat(value);
      if (v === null) fail(`argument ${o.flags.join('/')}: invalid float value: ${pyRepr(value)}`);
      value = v;
    }
    if (o.choices && !o.choices.includes(value)) {
      fail(`argument ${o.flags.join('/')}: invalid choice: ${pyRepr(value)} (choose from ${o.choices.join(', ')})`);
    }
    if (o.action === 'append') ns[o.dest] = [...(ns[o.dest] || []), value];
    else ns[o.dest] = value;
  }
  if (extras.length) fail(`unrecognized arguments: ${extras.join(' ')}`);
  return ns;
}

/** The argparse namespace for `startServer`'s camelCase options (`argv` may carry flags too). */
function argsFromOptions(options, env) {
  const args = parseArgs(options.argv || [], { env });
  const map = {
    host: 'host', port: 'port', backend: 'backend', provider: 'provider', piAccountsDir: 'pi_accounts_dir', model: 'model',
    checkpoint: 'athelas_checkpoint', athelasCheckpoint: 'athelas_checkpoint', allowBaseModel: 'allow_base_model',
    baseUrl: 'base_url', apiKey: 'api_key', inboundApiKey: 'inbound_api_key', effort: 'effort', maxTokens: 'max_tokens',
    clusterMode: 'cluster_mode', releaseManifest: 'release_manifest', requireIsolation: 'require_isolation',
    skipIsolationCheck: 'skip_isolation_check', mockMode: 'mock_mode', libraryIndex: 'library_index',
    noDefaultIndex: 'no_default_index', recoveryCache: 'recovery_cache', indexApiKey: 'index_api_key',
    serveIndex: 'serve_index', indexReadOnly: 'index_read_only',
  };
  for (const [k, dest] of Object.entries(map)) {
    if (options[k] !== undefined) args[dest] = ['library_index', 'recovery_cache', 'index_read_only'].includes(dest) && !Array.isArray(options[k]) ? [options[k]] : options[k];
  }
  return args;
}

// --- Runtime -----------------------------------------------------------------------------------

/** A counting semaphore whose `acquire(timeoutMs)` gives up after a while (Python's `BoundedSemaphore`). */
class Semaphore {
  constructor(n) {
    this.available = n;
    this.waiters = [];
  }

  acquire(timeoutMs) {
    if (this.available > 0) {
      this.available--;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const waiter = { resolve, timer: null };
      waiter.timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        resolve(false);
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  release() {
    const next = this.waiters.shift();
    if (next) {
      clearTimeout(next.timer);
      next.resolve(true);
    } else {
      this.available++;
    }
  }
}

/** Inference client, request handling state and metrics (`ModelServerRuntime`). */
export class ModelServerRuntime {
  static async create(args, { env = process.env, limits = serverLimits(env) } = {}) {
    const runtime = new ModelServerRuntime(args, { env, limits });
    if (!runtime.mockMode) {
      // Initialize the inference client eagerly so authentication or configuration errors fail at startup.
      await runtime.getClient();
    }
    return runtime;
  }

  constructor(args, { env = process.env, limits = serverLimits(env) } = {}) {
    this.args = args;
    this.env = env;
    this.limits = limits;
    this.mockMode = Boolean(args.mock_mode);
    // The host the socket really binds: an empty host is every interface, so not loopback.
    this.bindHost = pyStrip(String(args.host ?? '127.0.0.1'));
    this.isLoopback = ['127.0.0.1', 'localhost', '::1'].includes(this.bindHost);
    this.inboundApiKey = pyStrip(String(args.inbound_api_key || envValue(env, 'API_KEY', 'MODEL_API_KEY')));
    this.releaseManifestPath = String(args.release_manifest || '');
    this.releaseManifest = null;
    if (this.releaseManifestPath && isFile(this.releaseManifestPath)) {
      try {
        this.releaseManifest = pyJsonLoads(fs.readFileSync(this.releaseManifestPath, 'utf8'));
      } catch {
        this.releaseManifest = null;
      }
    }
    const rawBaseUrl = pyStrip(String(args.base_url || env.SOURCEMEDIC_BASE_URL || ''));
    const rawCkpt = pyStrip(String(args.athelas_checkpoint || ''));
    this.provider = pyStrip(String(args.provider || env.SOURCEMEDIC_PROVIDER || ''));
    this.piAccountsDir = pyStrip(String(args.pi_accounts_dir || env.SOURCEMEDIC_PI_ACCOUNTS_DIR || env.VITAMIN_PI_ACCOUNTS_DIR || ''));
    this.backend = resolveBackend(String(args.backend || 'auto'), {
      baseUrl: rawBaseUrl, checkpoint: rawCkpt, provider: this.provider, piAccountsDir: this.piAccountsDir, env,
    });
    if (this.backend === 'tinker' && !this.mockMode) throw new TinkerUnsupportedError();
    this.baseUrl = rawBaseUrl || (this.backend === 'openai_compat' ? DEFAULT_BASE_URL : '');
    this.apiKey = pyStrip(String(args.api_key || env.SOURCEMEDIC_UPSTREAM_API_KEY || ''));
    const rawModel = pyStrip(String(args.model || env.SOURCEMEDIC_MODEL || ''));
    // OpenAI-compatible and Pi backends discover the model automatically when omitted (`auto`).
    this.baseModel = rawModel || (this.backend === 'tinker' ? DEFAULT_MODEL : 'auto');
    let rawEffort = args.effort ?? null;
    if (rawEffort === null) {
      const envEff = pyStrip(env.SOURCEMEDIC_EFFORT || '');
      if (envEff) {
        rawEffort = parsePyFloat(envEff);
        if (rawEffort === null) throw new PyError('ValueError', `could not convert string to float: ${pyRepr(envEff)}`);
      }
    }
    this.effort = resolveDefaultEffort(rawEffort, { releaseManifest: this.releaseManifestPath || null });
    this.maxTokens = Math.max(256, Math.trunc(args.max_tokens || 8192));
    this.checkpoint = rawCkpt;
    if (!this.mockMode) {
      if (this.backend === 'tinker' && this.baseModel !== DEFAULT_MODEL && !this.checkpoint) {
        throw new PyError('ValueError', 'A custom Tinker model requires an explicit --athelas-checkpoint');
      }
      this.checkpoint = resolveAthelasCheckpoint(this.checkpoint, {
        backend: this.backend, releaseManifest: this.releaseManifestPath || null, allowBaseModel: Boolean(args.allow_base_model),
      });
    }
    this._client = null;
    this._clientPromise = null;
    this._modelReady = false;
    this.requestSemaphore = new Semaphore(limits.maxConcurrentRequests);
    this.stats = { requests: 0, errors: 0, total_latency_ms: 0.0 };
    this.responses = new Map();
    this.inFlight = 0;
    this.draining = false;
    this.indexes = indexSpecs(args, env);
    // Hosting an index service: namespaces are `<dir>/<namespace>.jsonl`; `public` and any
    // `--index-read-only` namespace cannot be published to over HTTP.
    this.indexDir = String(args.serve_index || '');
    this.indexReadOnly = new Set(args.index_read_only || ['public']);
    this.clusterMode = String(args.cluster_mode || env.SOURCEMEDIC_CLUSTER_MODE || 'auto');
    this.mapService = new MapService({
      getClient: () => this.getClient(),
      mockMode: this.mockMode,
      maxTokens: this.maxTokens,
      indexes: this.indexes,
      indexDir: this.indexDir,
      indexReadOnly: this.indexReadOnly,
      clusterMode: this.clusterMode,
      provenance: {
        checkpoint: this.checkpoint || null,
        backend: this.backend,
        base_model: this.baseModel,
        ...(this.provider ? { provider: this.provider } : {}),
      },
    });
  }

  get isolation() { return this.mapService.isolation; }

  set isolation(value) { this.mapService.isolation = value; }

  isRequestAuthorized(headers) {
    if (!this.inboundApiKey) {
      if (this.isLoopback) return [true, ''];
      return [false, 'inbound_api_key_required'];
    }
    const hdrKey = pyStrip(headers['x-sliverback-key'] || '');
    const auth = pyStrip(headers.authorization || '');
    const bearer = auth.toLowerCase().startsWith('bearer ') ? pyStrip(auth.slice(7)) : '';
    const candidate = bearer || hdrKey;
    if (candidate) {
      const a = Buffer.from(candidate, 'utf8');
      const b = Buffer.from(this.inboundApiKey, 'utf8');
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) return [true, ''];
    }
    return [false, 'unauthorized'];
  }

  async getClient() {
    if (this.mockMode) return null;
    if (this._client) return this._client;
    this._clientPromise ??= (async () => {
      const client = await makeModelClient({
        backend: this.backend,
        provider: this.provider,
        model: this.baseModel,
        checkpoint: this.checkpoint,
        baseUrl: this.baseUrl,
        apiKey: this.apiKey,
        piAccountsDir: this.piAccountsDir,
        effort: this.effort,
      });
      if (client?.provider) {
        this.provider = String(client.provider);
        this.mapService.provenance.provider = this.provider;
      }
      if (client?.model && (this.baseModel === 'auto' || this.backend === 'pi')) {
        this.baseModel = String(client.model);
        this.mapService.provenance.base_model = this.baseModel;
      }
      this._client = client;
      return client;
    })();
    try {
      return await this._clientPromise;
    } catch (error) {
      this._clientPromise = null;
      throw error;
    }
  }

  async close() {
    const client = this._client;
    this._client = null;
    this._clientPromise = null;
    if (client) {
      try { await client.close(); } catch { /* closing anyway */ }
    }
  }

  recordMetric(latencyMs, isError = false, { route = 'other', status = 0 } = {}) {
    this.stats.requests += 1;
    if (isError) this.stats.errors += 1;
    this.stats.total_latency_ms += Number(latencyMs);
    const key = JSON.stringify([route, status]);
    this.responses.set(key, (this.responses.get(key) || 0) + 1);
  }

  recordInference(succeeded) { this._modelReady = Boolean(succeeded); }

  healthPayload({ authenticated = true } = {}) {
    const reqs = this.stats.requests;
    const errs = this.stats.errors;
    const avgMs = reqs > 0 ? pyRound(this.stats.total_latency_ms / reqs, 2) : 0.0;
    const loaded = this._client !== null;
    // Hide checkpoint URIs on unauthenticated health requests when an inbound key is configured.
    const redactUris = Boolean(this.inboundApiKey && !authenticated);
    const ckpt = this.checkpoint;
    const iso = this.isolation;
    const modelInfo = {
      model: this.baseModel,
      checkpoint: redactUris ? null : ckpt,
      checkpoint_uri: redactUris ? null : (ckpt || null),
      has_checkpoint: Boolean(ckpt),
      loaded: this.mockMode ? true : loaded,
      ready: this.mockMode || this._modelReady,
      backend: this.backend,
      ...(this.provider ? { provider: this.provider } : {}),
    };
    return {
      ok: true,
      service: SERVICE_NAME,
      backend: this.backend,
      mock_mode: this.mockMode,
      draining: this.draining,
      auth_required: Boolean(this.inboundApiKey || !this.isLoopback),
      checkpoints: { [MODEL_ALIAS]: redactUris ? Boolean(ckpt) : ckpt },
      distinct_checkpoints: ckpt ? 1 : 0,
      loaded_clients: loaded ? 1 : 0,
      inference_budget: { effort: pyFloat(this.effort), max_tokens: this.maxTokens },
      capabilities: {
        runtime_isolation: iso.available ?? null,
        runtime_isolation_error: truthy(iso.available) ? null : (iso.error ?? null),
        app_mapping: true,
        library_indexes: this.indexes.filter((i) => !truthy(i.publish)).length,
        recovery_caches: this.indexes.filter((i) => truthy(i.publish)).length,
        index_hosting: Boolean(this.indexDir),
      },
      release_manifest: isDict(this.releaseManifest)
        ? {
          release_id: this.releaseManifest.release_id ?? null,
          prompt_version: this.releaseManifest.prompt_version ?? null,
          renderer: this.releaseManifest.renderer ?? null,
        }
        : null,
      models: { [MODEL_ALIAS]: modelInfo },
      stats: { requests: reqs, errors: errs, avg_latency_ms: pyFloat(avgMs), in_flight: this.inFlight },
    };
  }

  metricsText() {
    const ready = this._modelReady || this.mockMode;
    const lines = [
      '# HELP sourcemedic_http_responses_total HTTP responses by route and status.',
      '# TYPE sourcemedic_http_responses_total counter',
    ];
    const rows = [...this.responses].map(([k, count]) => [...JSON.parse(k), count]);
    rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]));
    for (const [route, status, count] of rows) lines.push(`sourcemedic_http_responses_total{route="${route}",status="${status}"} ${count}`);
    lines.push(
      '# HELP sourcemedic_request_duration_seconds_sum Total time spent serving counted requests.',
      '# TYPE sourcemedic_request_duration_seconds_sum counter',
      `sourcemedic_request_duration_seconds_sum ${(this.stats.total_latency_ms / 1000).toFixed(6)}`,
      '# HELP sourcemedic_requests_in_flight Requests currently being served.',
      '# TYPE sourcemedic_requests_in_flight gauge',
      `sourcemedic_requests_in_flight ${this.inFlight}`,
      '# HELP sourcemedic_model_ready 1 when the most recent recovery inference succeeded.',
      '# TYPE sourcemedic_model_ready gauge',
      `sourcemedic_model_ready ${ready ? 1 : 0}`,
      '# HELP sourcemedic_runtime_isolation_available 1 when the Bubblewrap self-check passed.',
      '# TYPE sourcemedic_runtime_isolation_available gauge',
      `sourcemedic_runtime_isolation_available ${truthy(this.isolation.available) ? 1 : 0}`,
      '# HELP sourcemedic_draining 1 while the service is shutting down.',
      '# TYPE sourcemedic_draining gauge',
      `sourcemedic_draining ${this.draining ? 1 : 0}`,
    );
    return `${lines.join('\n')}\n`;
  }

  /** A hosted index: `lookup {fingerprints, namespaces?}` reads the namespaces (default `public`);
   * `publish {entries, namespace}` appends to a writable namespace; `files {keys, namespaces?}`. */
  async handleIndex(route, body) {
    if (!isDict(body)) throw new BadRequestError('body must be a JSON object');
    const root = this.indexDir;
    const rpc = getRpcPool();
    const fileOf = (ns) => {
      if (typeof ns !== 'string' || !INDEX_NAMESPACE_RE.test(ns) || ns.startsWith('.')) {
        throw new BadRequestError('namespace must match [A-Za-z0-9_.-]{1,64}');
      }
      const gz = path.join(root, `${ns}.jsonl.gz`);
      return fs.existsSync(gz) ? gz : path.join(root, `${ns}.jsonl`);
    };
    const namespacesOf = () => {
      const namespaces = Object.hasOwn(body, 'namespaces') ? body.namespaces : ['public'];
      if (!Array.isArray(namespaces) || !namespaces.length || namespaces.length > 16) {
        throw new BadRequestError('namespaces must be a nonempty array of at most 16');
      }
      return namespaces;
    };
    if (route === '/v1/index/files') {
      const keys = body.keys;
      if (!Array.isArray(keys) || keys.length > 256 || !keys.every((k) => typeof k === 'string' && pyLen(k) < 512)) {
        throw new BadRequestError('keys must be an array of at most 256 file keys');
      }
      const files = namespacesOf().map(fileOf).filter((f) => fs.existsSync(f));
      const out = await rpc.call('index-files', { files, keys });
      return { ok: true, files: truthy(out.files) ? out.files : {} };
    }
    if (route === '/v1/index/lookup') {
      const fps = body.fingerprints;
      if (!Array.isArray(fps)) throw new BadRequestError('fingerprints must be an array');
      const files = namespacesOf().map(fileOf).filter((f) => fs.existsSync(f));
      const out = await rpc.call('index-lookup', { files, fingerprints: fps });
      return { ok: true, results: truthy(out.results) ? out.results : fps.map(() => []) };
    }
    const ns = Object.hasOwn(body, 'namespace') ? body.namespace : null;
    if (isReadOnlyNamespace(this.indexReadOnly, ns)) throw new PermissionDenied(`namespace_read_only:${ns}`);
    const entries = body.entries;
    if (!Array.isArray(entries)) throw new BadRequestError('entries must be an array');
    const target = fileOf(ns);
    fs.mkdirSync(root, { recursive: true });
    const out = await rpc.call('index-publish', { file: target, entries });
    return { ok: truthy(out.ok), added: Math.trunc(Number(out.added || 0)) };
  }

  /** `POST /v1/map/verify {request, response}`: a contributed map, checked statically by the Node
   * side (the same `verify-contribution` method the Python server calls). `{ok: false, error}` is a
   * malformed body (HTTP 400). */
  async handleVerify(body) {
    return getRpcPool().call('verify-contribution', body);
  }

  async handleMap(body) {
    // `{assets: [...]}` maps an app's scripts together; otherwise one asset.
    if (isDict(body) && Object.hasOwn(body, 'assets')) return this.mapService.mapApp(body);
    return this.mapService.mapAsset(body);
  }

  async handleSkeleton(body) {
    return this.mapService.skeletonAsset(body);
  }
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

// --- HTTP --------------------------------------------------------------------------------------

// Python's `http.HTTPStatus` phrases for the statuses this server sends.
const REASONS = {
  200: 'OK', 204: 'No Content', 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found',
  413: 'Content Too Large', 422: 'Unprocessable Content', 500: 'Internal Server Error', 501: 'Not Implemented',
  503: 'Service Unavailable',
};
const SERVER_HEADER = 'SourceMedic ';

// `BaseHTTPRequestHandler.send_error`'s page (Python 3.15).
function pythonErrorPage(code, message, explain) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<!DOCTYPE HTML>
<html lang="en">
    <head>
        <meta charset="utf-8">
        <style type="text/css">
            :root {
                color-scheme: light dark;
            }
        </style>
        <title>Error response</title>
    </head>
    <body>
        <h1>Error response</h1>
        <p>Error code: ${code}</p>
        <p>Message: ${esc(message)}.</p>
        <p>Error code explanation: ${code} - ${esc(explain)}.</p>
    </body>
</html>
`;
}

const pyErrorName = (error) => (error?.name && error.name !== 'Error' ? error.name : 'RuntimeError');
const errorText = (error) => {
  const msg = error?.message ?? String(error);
  return msg ? `${pyErrorName(error)}: ${msg}` : pyErrorName(error);
};

/** Request handling shared by real requests and requests Node's parser refused (`clientError`). */
function makeHandler(runtime, { accessLog, extraCors, limits }) {
  const allowedCorsOrigin = (headers) => {
    const origin = pyStrip(headers.origin || '');
    if (!origin) return null;
    if (extraCors.has(origin) || ALLOWED_CORS_ORIGIN_RE.test(origin)) return origin;
    return null;
  };

  return async function handle(exchange) {
    const { method, headers, out } = exchange;
    const supplied = pyStrip(headers['x-request-id'] || '');
    const requestId = REQUEST_ID_RE.test(supplied) ? supplied : crypto.randomUUID().replace(/-/g, '');
    const t0 = performance.now();
    let errorCode = null;

    const log = (status, route) => {
      if (!accessLog) return;
      const entry = {
        ts: pyFloat(pyRound(Date.now() / 1000, 3)), level: status < 500 ? 'info' : 'error', request_id: requestId, method, route, status,
        latency_ms: pyFloat(pyRound(performance.now() - t0, 1)),
      };
      if (errorCode) entry.error = pySlice(String(errorCode), 0, 200);
      process.stderr.write(`${pyJsonDumps(entry)}\n`);
    };

    const send = (status, raw, contentType, route, { closeConn = false, count = true } = {}) => {
      if (runtime.draining) closeConn = true;
      const hdrs = [
        ['Server', SERVER_HEADER],
        ['Content-Type', contentType],
        ['Content-Length', String(raw.length)],
        ['X-Request-ID', requestId],
        ['Cache-Control', 'no-store'],
      ];
      if (closeConn) hdrs.push(['Connection', 'close']);
      const allowed = allowedCorsOrigin(headers);
      if (allowed) {
        // Never emit `Access-Control-Allow-Origin: *` on loopback or sensitive inference endpoints.
        hdrs.push(
          ['Access-Control-Allow-Origin', allowed],
          ['Vary', 'Origin'],
          ['Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Sliverback-Key, X-Request-ID'],
          ['Access-Control-Allow-Methods', 'GET, POST, OPTIONS'],
          ['Access-Control-Expose-Headers', 'X-Request-ID'],
        );
      }
      // Count before writing: a client that reads /metrics right after this response sees it.
      if (count) runtime.recordMetric(performance.now() - t0, status >= 400, { route, status });
      if (out.disconnected()) {
        errorCode = 'client_disconnected';
        log(499, route);
        return;
      }
      out.write(status, REASONS[status] || '', hdrs, raw, closeConn);
      log(status, route);
    };

    const sendJson = (status, payload, route, opts = {}) => {
      if (payload.ok === false && typeof payload.error === 'string') errorCode = payload.error.split(':', 1)[0];
      send(status, Buffer.from(pyJsonDumps(payload, { ensureAscii: false }), 'utf8'), 'application/json; charset=utf-8', route, opts);
    };

    const payloadTooLarge = (exc, route) => {
      const details = typeof exc.details === 'function' ? exc.details() : {};
      sendJson(413, { ok: false, error: `payload_too_large: ${exc.message}`, ...details }, route, { closeConn: true });
    };

    const readJsonBody = async () => {
      if (exchange.contentLengthError) throw exchange.contentLengthError;
      const rawLen = headers['content-length'];
      // Without a length, an HTTP/1.1 body cannot be delimited on a persistent connection.
      if (rawLen === undefined) throw new BadRequestError('content_length_required');
      const length = parsePyInt(rawLen);
      if (length === null) throw new BadRequestError('invalid_content_length');
      if (length < 0) throw new BadRequestError('negative_content_length');
      if (length > limits.maxBodyBytes) {
        await exchange.drainBody();
        throw new PayloadTooLargeError(
          `Request body of ${length} bytes exceeds the server limit of ${limits.maxBodyBytes} bytes`,
          { limit: limits.maxBodyBytes, actual: length, remedy: BODY_TOO_LARGE_REMEDY },
        );
      }
      const raw = length > 0 ? await exchange.readBody() : Buffer.from('{}');
      const text = pyUtf8Decode(raw);
      const obj = pyJsonLoads(text || '{}');
      if (!isDict(obj)) throw new BadRequestError('JSON body must be an object');
      return obj;
    };

    let target = exchange.url;
    // gh-87389: `//path` is read as `/path`.
    if (target.startsWith('//')) target = `/${target.replace(/^\/+/, '')}`;
    const pathOnly = target.split('?', 1)[0];

    if (method === 'OPTIONS') {
      const allowed = allowedCorsOrigin(headers);
      if (headers.origin && !allowed) {
        sendJson(403, { ok: false, error: 'cors_origin_forbidden' }, 'options', { closeConn: true });
        return;
      }
      send(204, Buffer.alloc(0), 'text/plain', 'options', { count: false });
      return;
    }

    if (method === 'GET') {
      const [authed, authErr] = runtime.isRequestAuthorized(headers);
      if (pathOnly === '/v1/health') {
        sendJson(200, runtime.healthPayload({ authenticated: authed }), '/v1/health');
      } else if (pathOnly === '/metrics') {
        if (runtime.inboundApiKey && !authed) {
          sendJson(401, { ok: false, error: authErr }, '/metrics');
          return;
        }
        send(200, Buffer.from(runtime.metricsText(), 'utf8'), 'text/plain; version=0.0.4; charset=utf-8', '/metrics', { count: false });
      } else {
        sendJson(404, { ok: false, error: 'not_found' }, 'other');
      }
      return;
    }

    if (method !== 'POST') {
      // `BaseHTTPRequestHandler`: no `do_<METHOD>`.
      const message = `Unsupported method (${pyRepr(method)})`;
      const body = Buffer.from(pythonErrorPage(501, message, 'Server does not support this operation'), 'utf8');
      out.write(501, message, [
        ['Server', SERVER_HEADER], ['Connection', 'close'], ['Content-Type', 'text/html;charset=utf-8'], ['Content-Length', String(body.length)],
      ], method === 'HEAD' ? Buffer.alloc(0) : body, true);
      return;
    }

    const [authed, authErr] = runtime.isRequestAuthorized(headers);
    if (!authed) {
      sendJson(401, { ok: false, error: authErr }, 'other', { closeConn: true });
      return;
    }
    if (!runtime.inboundApiKey && headers.origin && !allowedCorsOrigin(headers)) {
      // Open on loopback: without this, any site the user visits could spend their model quota or
      // publish to a hosted index (a `text/plain` POST needs no preflight).
      sendJson(403, { ok: false, error: 'cors_origin_forbidden' }, 'other', { closeConn: true });
      return;
    }
    if (['/v1/index/lookup', '/v1/index/publish', '/v1/index/files'].includes(pathOnly) && runtime.indexDir) {
      const route = pathOnly;
      let result;
      try {
        const body = await readJsonBody();
        result = await runtime.handleIndex(route, body);
      } catch (exc) {
        if (exc instanceof PayloadTooLargeError) payloadTooLarge(exc, route);
        else if (exc instanceof BadRequestError || ['ValueError', 'JSONDecodeError', 'UnicodeDecodeError'].includes(exc?.name)) {
          sendJson(400, { ok: false, error: exc.message }, route);
        } else if (exc instanceof PermissionDenied) sendJson(403, { ok: false, error: exc.message }, route);
        else {
          // Python lets anything else escape the handler: the connection drops without a response.
          process.stderr.write(`${exc?.stack || exc}\n`);
          out.abort();
        }
        return;
      }
      sendJson(200, result, route);
      return;
    }
    if (pathOnly !== '/v1/map' && pathOnly !== '/v1/map/verify' && pathOnly !== '/v1/skeleton') {
      sendJson(404, { ok: false, error: 'not_found' }, 'other', { closeConn: true });
      return;
    }
    const route = pathOnly;
    const verify = route === '/v1/map/verify';
    const isSkeleton = route === '/v1/skeleton';
    if (runtime.draining) {
      sendJson(503, { ok: false, error: 'server_draining' }, route, { closeConn: true });
      return;
    }
    const hostedRequest = headers['x-vitamin-production-inference'] === '1';
    if (!verify && hostedRequest && (runtime.mockMode || !runtime.inboundApiKey)) {
      sendJson(503, { ok: false, error: 'hosted_inference_unavailable' }, route, { closeConn: true });
      return;
    }
    let body;
    try {
      body = await readJsonBody();
    } catch (exc) {
      if (exc instanceof PayloadTooLargeError) payloadTooLarge(exc, route);
      else if (exc instanceof BadRequestError) sendJson(400, { ok: false, error: exc.message }, route, { closeConn: true });
      else sendJson(400, { ok: false, error: `invalid_json: ${exc?.message ?? exc}` }, route);
      return;
    }

    if (!(await runtime.requestSemaphore.acquire(2000))) {
      sendJson(503, { ok: false, error: 'server_busy' }, route, { closeConn: true });
      return;
    }
    runtime.inFlight += 1;
    if (verify) {
      // Static checks only: no model call, nothing counted as inference.
      try {
        const result = await runtime.handleVerify(body);
        sendJson(result.ok === false ? 400 : 200, result, route);
      } catch (exc) {
        if (exc instanceof PayloadTooLargeError) payloadTooLarge(exc, route);
        else sendJson(500, { ok: false, error: errorText(exc) }, route);
      } finally {
        runtime.inFlight -= 1;
        runtime.requestSemaphore.release();
      }
      return;
    }
    if (isSkeleton) {
      try {
        const result = await runtime.handleSkeleton(body);
        sendJson(result.ok === false ? 422 : 200, result, route);
      } catch (exc) {
        if (exc instanceof PayloadTooLargeError) payloadTooLarge(exc, route);
        else if (exc instanceof BadRequestError) sendJson(400, { ok: false, error: exc.message }, route);
        else sendJson(500, { ok: false, error: errorText(exc) }, route);
      } finally {
        runtime.inFlight -= 1;
        runtime.requestSemaphore.release();
      }
      return;
    }
    try {
      const result = await runtime.handleMap(body);
      // An app request succeeds when any of its assets was mapped; each result says which.
      const succeeded = result.ok !== false || (result.results || []).some((r) => truthy(r?.ok));
      if (!runtime.mockMode) runtime.recordInference(succeeded);
      sendJson(succeeded ? 200 : 422, result, route);
    } catch (exc) {
      if (exc instanceof PayloadTooLargeError) payloadTooLarge(exc, route);
      else if (exc instanceof BadRequestError) sendJson(400, { ok: false, error: exc.message }, route);
      else {
        runtime.recordInference(false);
        sendJson(500, { ok: false, error: errorText(exc) }, route);
      }
    } finally {
      runtime.inFlight -= 1;
      runtime.requestSemaphore.release();
    }
  };
}

/** Header values as Python's `headers.get(name)` sees them: the first of repeated headers. */
function firstHeaders(req) {
  const out = Object.create(null);
  const distinct = req.headersDistinct || {};
  for (const [k, v] of Object.entries(distinct)) out[k] = Array.isArray(v) ? v[0] : v;
  return out;
}

/** The raw request Node's parser refused (an invalid `Content-Length`), as far as it can be read. */
function parseRawRequest(raw) {
  const text = raw.toString('latin1');
  const headEnd = text.indexOf('\r\n\r\n');
  const head = headEnd >= 0 ? text.slice(0, headEnd) : text;
  const lines = head.split('\r\n');
  const [method = '', url = '/'] = (lines[0] || '').split(' ');
  const headers = Object.create(null);
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    if (!(name in headers)) headers[name] = line.slice(colon + 1).trim();
  }
  return { method, url, headers };
}

/**
 * Start the SourceMedic HTTP server. Options are `serve.py`'s flags in camelCase (`host`, `port`,
 * `backend`, `baseUrl`, `apiKey`, `inboundApiKey`, `model`, `mockMode`, `effort`, `maxTokens`,
 * `clusterMode`, `libraryIndex`, `recoveryCache`, `serveIndex`, ...) and/or `argv` (the same flags as
 * strings), plus `env` (default `process.env`), `isolation` (skip the self-check with this result),
 * `accessLog` (default from SOURCEMEDIC_ACCESS_LOG), `limits` (overrides of `serverLimits()`), and
 * `printStartup` (write the startup JSON line to stdout).
 * Resolves to `{url, host, port, runtime, server, close()}`; `close()` drains in-flight requests.
 */
export async function startServer(options = {}) {
  const env = options.env || process.env;
  const limits = { ...serverLimits(env), ...(options.limits || {}) };
  const args = argsFromOptions(options, env);
  const runtime = await ModelServerRuntime.create(args, { env, limits });
  if (options.isolation) {
    runtime.isolation = { ...options.isolation };
  } else if (!args.skip_isolation_check) {
    runtime.isolation = checkRuntimeIsolation();
    if (!runtime.isolation.available) {
      process.stderr.write(`${pyJsonDumps({
        level: 'warning', event: 'runtime_isolation_unavailable', error: runtime.isolation.error ?? null,
        effect: 'verify_parity requests will be rejected',
      })}\n`);
      if (args.require_isolation) {
        await runtime.close();
        const error = new Error('runtime isolation unavailable');
        error.exitCode = 2;
        error.silent = true;
        throw error;
      }
    }
  }

  const accessLog = options.accessLog ?? !['0', 'false', 'no', 'off'].includes(envValue(env, 'ACCESS_LOG', null, '1').toLowerCase());
  const extraCors = new Set(envValue(env, 'CORS_ORIGINS', 'CORS_ORIGINS').split(',').map((o) => pyStrip(o)).filter(Boolean));
  const handle = makeHandler(runtime, { accessLog, extraCors, limits });
  const socketTimeoutMs = Math.max(0, limits.requestSocketTimeoutS * 1000);

  // Python's sockets time out after REQUEST_TIMEOUT_S without progress while a request is read or
  // a keep-alive connection idles, never while a request is being mapped.
  const server = http.createServer({
    requestTimeout: 0,
    headersTimeout: socketTimeoutMs || 60000,
    keepAliveTimeout: socketTimeoutMs || 5000,
  }, (req, res) => {
    const socket = req.socket;
    const idleTimer = (onIdle) => {
      if (!socketTimeoutMs) return { touch() {}, stop() {} };
      let timer = setTimeout(onIdle, socketTimeoutMs);
      return {
        touch() { clearTimeout(timer); timer = setTimeout(onIdle, socketTimeoutMs); },
        stop() { clearTimeout(timer); },
      };
    };
    const exchange = {
      method: req.method,
      url: req.url || '/',
      headers: firstHeaders(req),
      contentLengthError: null,
      readBody: () => new Promise((resolve, reject) => {
        const chunks = [];
        const idle = idleTimer(() => {
          socket.destroy();
          reject(Object.assign(new Error('timed out'), { name: 'TimeoutError' }));
        });
        req.on('data', (c) => { chunks.push(c); idle.touch(); });
        req.on('end', () => { idle.stop(); resolve(Buffer.concat(chunks)); });
        req.on('error', (e) => { idle.stop(); reject(e); });
        req.on('close', () => { idle.stop(); if (!req.complete) reject(Object.assign(new Error('timed out'), { name: 'TimeoutError' })); });
      }),
      drainBody: () => new Promise((resolve) => {
        // Read and discard a refused body, so the client gets the 413 instead of a reset connection.
        const idle = idleTimer(() => { socket.destroy(); resolve(); });
        req.on('data', () => idle.touch());
        req.on('end', () => { idle.stop(); resolve(); });
        req.on('error', () => { idle.stop(); resolve(); });
        req.on('close', () => { idle.stop(); resolve(); });
      }),
      out: {
        disconnected: () => socket.destroyed,
        write: (status, reason, hdrs, raw, closeConn) => {
          res.writeHead(status, reason, hdrs.flat());
          res.end(raw);
          if (closeConn) res.once('finish', () => socket.end());
        },
        abort: () => socket.destroy(),
      },
    };
    handle(exchange).catch((error) => {
      process.stderr.write(`${error?.stack || error}\n`);
      socket.destroy();
    });
  });
  // Node's parser refuses a `Content-Length` Python reads with `int()`: answer as Python does.
  server.on('clientError', (err, socket) => {
    if (!socket.writable) return socket.destroy();
    const raw = parseRawRequest(err.rawPacket || Buffer.alloc(0));
    const complete = (err.rawPacket || Buffer.alloc(0)).includes('\r\n\r\n');
    const clError = err.code === 'HPE_INVALID_CONTENT_LENGTH' || err.code === 'HPE_UNEXPECTED_CONTENT_LENGTH';
    // A header value Python accepts but llhttp refuses (a control character): a request without a
    // body is answered as Python answers it; the connection then closes.
    const bodyless = complete && raw.method && raw.headers['content-length'] === undefined && raw.headers['transfer-encoding'] === undefined;
    if (clError || (err.code === 'HPE_INVALID_HEADER_TOKEN' && bodyless)) {
      const cl = raw.headers['content-length'];
      const parsed = cl === undefined ? null : parsePyInt(cl);
      const exchange = {
        method: raw.method,
        url: raw.url,
        headers: raw.headers,
        contentLengthError: clError ? new BadRequestError(parsed !== null && parsed < 0 ? 'negative_content_length' : 'invalid_content_length') : null,
        readBody: async () => Buffer.alloc(0),
        drainBody: async () => {},
        out: {
          disconnected: () => socket.destroyed,
          write: (status, reason, hdrs, body) => {
            const date = new Date().toUTCString();
            const head = [`HTTP/1.1 ${status} ${reason}`, ...hdrs.map(([k, v]) => (k === 'Server' ? `${k}: ${v}\r\nDate: ${date}` : `${k}: ${v}`))];
            socket.end(Buffer.concat([Buffer.from(`${head.join('\r\n')}\r\n\r\n`, 'latin1'), raw.method === 'HEAD' ? Buffer.alloc(0) : body]));
          },
          abort: () => socket.destroy(),
        },
      };
      handle(exchange).catch(() => socket.destroy());
      return;
    }
    const message = err.code === 'HPE_HEADER_OVERFLOW' ? 'Request Header Fields Too Large' : 'Bad request syntax';
    const status = err.code === 'HPE_HEADER_OVERFLOW' ? 431 : 400;
    const body = Buffer.from(pythonErrorPage(status, message, status === 431 ? 'The server refused this request because the request header fields are too large' : 'Bad request syntax or unsupported method'), 'utf8');
    socket.end(Buffer.concat([
      Buffer.from(`HTTP/1.1 ${status} ${message}\r\nServer: ${SERVER_HEADER}\r\nDate: ${new Date().toUTCString()}\r\nConnection: close\r\nContent-Type: text/html;charset=utf-8\r\nContent-Length: ${body.length}\r\n\r\n`, 'latin1'),
      body,
    ]));
  });

  // Python binds IPv4 (`localhost` is 127.0.0.1, an empty host every interface). No name lookup of
  // the bound address is made.
  const rawHost = String(args.host ?? '127.0.0.1');
  const listenHost = rawHost === 'localhost' ? '127.0.0.1' : rawHost === '' ? '0.0.0.0' : rawHost;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(args.port, listenHost, () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (error) {
    await runtime.close();
    throw error;
  }
  const address = server.address();
  const boundHost = address.address;
  const boundPort = address.port;
  const urlHost = boundHost.includes(':') ? `[${boundHost}]` : boundHost;
  const url = `http://${urlHost}:${boundPort}`;

  let closing = null;
  const close = () => {
    closing ??= (async () => {
      runtime.draining = true;
      // Stop accepting, then let in-flight requests finish before the inference client closes.
      server.close();
      server.closeIdleConnections();
      const deadline = performance.now() + limits.drainTimeoutS * 1000;
      while (runtime.inFlight > 0 && performance.now() < deadline) await new Promise((r) => { setTimeout(r, 100); });
      if (runtime.inFlight) process.stderr.write(`${pyJsonDumps({ level: 'warning', event: 'drain_timeout', in_flight: runtime.inFlight })}\n`);
      server.closeAllConnections();
      await runtime.close();
    })();
    return closing;
  };

  if (options.printStartup) {
    process.stdout.write(`${pyJsonDumps({
      ok: true, service: SERVICE_NAME, url, host: boundHost, port: boundPort, backend: runtime.backend,
      mock_mode: runtime.mockMode, model: runtime.baseModel, runtime_isolation: runtime.isolation.available ?? null,
    })}\n`);
  }
  return { url, host: boundHost, port: boundPort, runtime, server, close };
}

/** `serve.py`'s `main`: run until SIGINT / SIGTERM, then drain. Returns the exit status. */
export async function main(argv = process.argv.slice(2), { env = process.env, prog = 'serve.mjs' } = {}) {
  let started;
  try {
    parseArgs(argv, { env, prog });
    started = await startServer({ argv, env, printStartup: true });
  } catch (error) {
    if (error instanceof ArgumentError) {
      if (error.help) process.stdout.write(error.help);
      else process.stderr.write(`${error.usage}\n${prog}: error: ${error.message}\n`);
      return error.exitCode;
    }
    if (error instanceof TinkerUnsupportedError) {
      process.stderr.write(`${prog}: error: ${error.message}\n`);
      return 2;
    }
    if (!error?.silent) process.stderr.write(`${error?.exitCode ? error.message : (error?.stack || error)}\n`);
    return error?.exitCode ?? 1;
  }
  await new Promise((resolve) => {
    let stopping = false;
    const shutdown = () => {
      if (stopping) return;
      stopping = true;
      started.close().then(resolve, resolve);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });
  return 0;
}

const isMain = (() => {
  // Bundled into another program (one file for every module), this module is never the script.
  if (!process.argv[1] || path.basename(process.argv[1]) !== 'server.mjs') return false;
  if (typeof import.meta.url !== 'string' || !import.meta.url.startsWith('file:')) return false;
  try {
    return fileURLToPath(import.meta.url) === fs.realpathSync(path.resolve(process.argv[1]));
  } catch {
    return false;
  }
})();

// No top-level await: the module stays bundleable as CommonJS (Node's single-executable apps).
if (isMain) main(process.argv.slice(2), { prog: 'server.mjs' }).then((code) => process.exit(code));
