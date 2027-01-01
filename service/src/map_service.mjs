/** SourceMedic `POST /v1/map`: whole-bundle structural restoration -> validated Source Map v3 (the
 * Node port of `map_service.py`).
 *
 * One request maps one shipped JavaScript asset (with optional page HTML/URL and live screenshot).
 * The response's `source_map` is a Source Map v3 whose generated file is the shipped asset, byte for
 * byte, and whose `sources` (with `sourcesContent`) are the recovered, readable source files:
 *
 * - `native`: the asset shipped with a valid source map passing `check-native-map`; returned unchanged.
 * - `recovered`: whole-bundle top-down cluster-joint structural restoration (`StructuralRestorer`).
 * - `normalized`: deterministic Layer-1 lifted & formatted map with zero LLM tokens (`mode ==
 *   "normalized"`, `--mock-mode`, or an `auto` fallback when recovery fails).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runIsolated } from '#isolated-execution';
import { scanElements } from './html_scan.mjs';
import { getRpcPool } from './local_rpc.mjs';
import { DEFAULT_MAX_IMAGE_PIXELS, DecompressionBombError, checkDecompressionBomb, probeImage, reduceFactors, reduceRgb, thumbnailSize } from './image_header.mjs';
import { decodePngRgb, encodePngRgb, resizeBicubicRgb } from './screenshot_image.mjs';
import { StructuralRestorer } from './structural_restorer.mjs';
import { applyPriorModulePlan, deriveBundleStem, rebuildSkeletonModule, reindexAndRemapModuleGraph, runModuleArchitect } from './module_architect.mjs';
import {
  has, isDict, own, or, pyFloat, pyFloatOf, pyInt, pyJsonLoads, pyRound, pySorted, pyStr, pyStrip, truthy,
} from './py_semantics.mjs';

export const MAP_SCHEMA_VERSION = 'sourcemedic.map.v1';
export const MODEL_ALIAS = 'athelas-26b';
export const MAP_MODES = ['auto', 'native', 'recovered', 'normalized'];

export const ALLOWED_MAP_FIELDS = new Set([
  'code', 'filename', 'mode', 'sourcemap', 'native_min_coverage', 'page', 'screenshot_data_url', 'verify_parity',
  'parity_harness', 'function_probes', 'max_cluster_units', 'max_revisits', 'max_repairs', 'allow_tested',
  'cluster_mode', 'prior', 'index', 'module_plan', 'priority_module_id',
]);
export const INDEX_NAMESPACE_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/;

/** On a case-insensitive file system `Public` is the file of `public`. */
export const isReadOnlyNamespace = (readOnly, ns) => isStr(ns) && [...readOnly].some((r) => String(r).toLowerCase() === ns.toLowerCase());

/** Pillow's `Image.MAX_IMAGE_PIXELS` as screenshot decoding uses it (tests lower it). */
export const imageLimits = { MAX_IMAGE_PIXELS: DEFAULT_MAX_IMAGE_PIXELS };

const now = () => performance.now();
const isStr = (v) => typeof v === 'string';
// Python's `type(v) is int` for a JSON number (a JS number cannot say int from float: an integral
// value counts as an int, so `1.0` sent as JSON passes where Python would refuse it).
const isPyInt = (v) => typeof v === 'number' && Number.isInteger(v);
const isNumber = (v) => typeof v === 'number';

/** Raised when a request is too large to handle safely (HTTP 413). Carries the limit, the size seen
 * and the remedy, which the HTTP server puts in the response beside the message. */
export class PayloadTooLargeError extends Error {
  constructor(message, { limit = null, actual = null, remedy = null, unit = 'bytes' } = {}) {
    super(message);
    this.name = 'PayloadTooLargeError';
    this.limit = limit;
    this.actual = actual;
    this.remedy = remedy;
    this.unit = unit;
  }

  details() {
    const out = {};
    if (this.limit !== null && this.limit !== undefined) out[`limit_${this.unit}`] = this.limit;
    if (this.actual !== null && this.actual !== undefined) out[`actual_${this.unit}`] = this.actual;
    if (this.remedy) out.remedy = this.remedy;
    return out;
  }
}

/** Raised when an HTTP request violates API input safety constraints (HTTP 400). */
export class BadRequestError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BadRequestError';
  }
}

/** Run one no-op job through the Bubblewrap boundary used for runtime parity checks. In-process:
 * `runIsolated` itself starts the sandboxed worker. */
export function checkRuntimeIsolation() {
  const t0 = now();
  try {
    const result = runIsolated('unit-differential', {
      origCode: 'function f(x){return x+1}', candCode: 'function f(x){return x+1}', options: { functions: ['f'], numRuns: 1, timeoutMs: 200 },
    }, { timeoutMs: 10000 });
    if (!result || result.ok !== true) throw new Error('unexpected isolated worker reply');
  } catch (error) {
    return { available: false, error: `${error?.name || 'Error'}: ${error?.message ?? error}`.slice(0, 300) };
  }
  return { available: true, node: typeof process !== 'undefined' ? process.version : 'worker', checked_ms: pyFloat(pyRound(now() - t0, 1)) };
}

/** `base64.b64decode(s, validate=False)`: characters outside the alphabet are skipped, padding must
 * complete the last quantum; null where Python raises `binascii.Error`. */
export function pyB64Decode(s) {
  const data = [];
  let quad = 0;
  let pads = 0;
  let padded = false;
  for (const ch of s) {
    if (ch === '=') {
      if (quad >= 2 && quad + ++pads >= 4) { padded = true; break; }
      continue;
    }
    if (!/[A-Za-z0-9+/]/.test(ch)) continue;
    pads = 0;
    data.push(ch);
    quad = (quad + 1) % 4;
  }
  if (!padded && quad !== 0) return null;
  return Buffer.from(data.join(''), 'base64');
}

function tempPath(ext) {
  return path.join(os.tmpdir(), `sourcemedic-shot-${crypto.randomBytes(6).toString('hex')}${ext}`);
}

/** The screenshot PNG as Pillow's `thumbnail((640, 400))` + `convert("RGB")` leaves it: integer
 * `reduce` when the image is over twice the target size, then bicubic, re-encoded as RGB PNG. */
function pngThumbnail(bytes) {
  let image = decodePngRgb(bytes);
  const size = thumbnailSize(image.width, image.height, 640, 400);
  if (size) {
    const [fx, fy] = reduceFactors(image.width, image.height, size[0], size[1]);
    if (fx > 1 || fy > 1) image = reduceRgb(image, fx, fy);
    image = resizeBicubicRgb(image, size[0], size[1]);
  }
  return encodePngRgb(image.width, image.height, image.rgb);
}

/** Decode `data:image/...;base64,...` into a temporary image file: a PNG reduced to <= 640x400 (as
 * Python writes it), or a JPEG / WebP / GIF as sent (not decoded here; its size is checked). */
export function decodeScreenshotDataUrl(dataUrl, { maxImagePixels = imageLimits.MAX_IMAGE_PIXELS } = {}) {
  const raw = pyStrip(String(dataUrl || ''));
  if (!raw.startsWith('data:image/')) return null;
  const commaIdx = raw.indexOf(',');
  if (commaIdx < 0) return null;
  const header = raw.slice(0, commaIdx).toLowerCase();
  if (!header.includes(';base64')) return null;
  const bytes = pyB64Decode(raw.slice(commaIdx + 1));
  if (!bytes) return null;
  const info = probeImage(bytes);
  if (!info) return null;
  try {
    checkDecompressionBomb(info, maxImagePixels);
  } catch (error) {
    if (!(error instanceof DecompressionBombError)) throw error;
    // Pillow's own guard against images that would exhaust memory when decoded; the only bound.
    throw new PayloadTooLargeError(`screenshot_data_url is too large to decode: ${error.message}`, {
      limit: 2 * pyInt(maxImagePixels || 0) || null,
      unit: 'pixels',
      remedy: 'Send a viewport screenshot; it is reduced to 640x400 anyway.',
    });
  }
  let out;
  try {
    out = info.format === 'png' ? pngThumbnail(bytes) : bytes;
  } catch {
    return null;
  }
  if (typeof fs?.writeFileSync === 'function') {
    const file = tempPath(info.format === 'png' ? '.png' : info.ext);
    try {
      fs.writeFileSync(file, out, { mode: 0o600, flag: 'wx' });
      return file;
    } catch {
      try { fs.unlinkSync(file); } catch { /* none */ }
    }
  }
  const mime = info.format === 'png' ? 'image/png' : (info.mime || 'image/png');
  return `data:${mime};base64,${Buffer.from(out).toString('base64')}`;
}

/** Reject raw `screenshot_path` over HTTP and decode `screenshot_data_url` (any size the body limit allows). */
export function decodeHttpScreenshot(body) {
  if (truthy(own(body, 'screenshot_path'))) {
    throw new BadRequestError('screenshot_path_forbidden: pass screenshot_data_url instead of local filesystem paths');
  }
  const rawUrl = own(body, 'screenshot_data_url');
  if (!truthy(rawUrl)) return null;
  const tmpPath = decodeScreenshotDataUrl(pyStr(rawUrl));
  if (tmpPath === null) throw new BadRequestError('invalid_screenshot_data_url');
  return tmpPath;
}

function unlinkQuietly(file) {
  if (!file || String(file).startsWith('data:')) return;
  try { fs.unlinkSync(file); } catch { /* gone */ }
}

/** `src/<asset stem>.js` for the normalized fallback's single source. */
export function virtualPathFor(filename) {
  const parts = String(or(filename, 'app.js')).replace(/\\/g, '/').split('/');
  let stem = parts[parts.length - 1] || 'app.js';
  stem = stem.replace(/[^A-Za-z0-9_.-]+/g, '_');
  if (!['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx'].some((ext) => stem.endsWith(ext))) stem += '.js';
  return `src/${stem}`;
}

/** `PurePosixPath(filename).name`. */
function posixName(filename) {
  const parts = String(filename).split('/').filter((p) => p && p !== '.');
  return parts.length ? parts[parts.length - 1] : '';
}

export function validateMapRequest(body) {
  if (!isDict(body)) throw new BadRequestError('body must be a JSON object');
  if (has(body, 'screenshot_path')) {
    throw new BadRequestError('screenshot_path_forbidden: pass screenshot_data_url instead of local filesystem paths');
  }
  const unknown = Object.keys(body).filter((k) => !ALLOWED_MAP_FIELDS.has(k));
  if (unknown.length) throw new BadRequestError(`unknown map option: ${pySorted(unknown).join(', ')}`);
  if (!isStr(own(body, 'code')) || !pyStrip(body.code)) throw new BadRequestError('code must be a nonempty string');
  for (const field of ['filename', 'parity_harness', 'screenshot_data_url', 'cluster_mode']) {
    if (has(body, field) && !isStr(body[field])) throw new BadRequestError(`${field}_must_be_string`);
  }
  if (has(body, 'cluster_mode') && !['rewrite', 'rename_manifest', 'auto'].includes(body.cluster_mode)) {
    throw new BadRequestError('cluster_mode must be one of rewrite, rename_manifest, auto');
  }
  for (const field of ['verify_parity', 'allow_tested']) {
    if (has(body, field) && typeof body[field] !== 'boolean') throw new BadRequestError(`${field}_must_be_boolean`);
  }
  if (has(body, 'max_repairs') && (!isPyInt(body.max_repairs) || !(body.max_repairs >= 0 && body.max_repairs <= 3))) {
    throw new BadRequestError('max_repairs_must_be_integer_0_to_3');
  }
  for (const field of ['max_cluster_units', 'max_revisits']) {
    if (has(body, field) && (!isPyInt(body[field]) || body[field] < 1)) throw new BadRequestError(`${field}_must_be_positive_integer`);
  }
  if (has(body, 'native_min_coverage')) {
    const v = body.native_min_coverage;
    if (!isNumber(v) || !(v >= 0.0 && v <= 1.0)) throw new BadRequestError('native_min_coverage_must_be_number_0_to_1');
  }
  const mode = has(body, 'mode') ? body.mode : 'auto';
  if (!MAP_MODES.includes(mode)) throw new BadRequestError(`mode must be one of ${MAP_MODES.join(', ')}`);
  const native = has(body, 'sourcemap') ? body.sourcemap : null;
  if (native !== null && !isStr(native) && !isDict(native)) throw new BadRequestError('sourcemap must be a Source Map v3 object or its JSON text');
  if (mode === 'native' && native === null) throw new BadRequestError('mode native requires sourcemap');
  if (has(body, 'prior')) {
    const prior = body.prior;
    if (!isDict(prior) || Object.keys(prior).some((k) => k !== 'code' && k !== 'source_map')) {
      throw new BadRequestError('prior must be an object with code and source_map');
    }
    if (!isStr(own(prior, 'code')) || !pyStrip(prior.code)) throw new BadRequestError('prior_code_must_be_nonempty_string');
    if (!isDict(own(prior, 'source_map')) && !isStr(own(prior, 'source_map'))) throw new BadRequestError('prior_source_map_must_be_source_map_v3');
  }
  if (has(body, 'index')) {
    const index = body.index;
    if (!isDict(index) || Object.keys(index).some((k) => k !== 'namespaces' && k !== 'publish')) {
      throw new BadRequestError('index must be an object with namespaces and publish');
    }
    const spaces = has(index, 'namespaces') ? index.namespaces : [];
    if (!Array.isArray(spaces) || spaces.length > 16 || !spaces.every((n) => isStr(n) && INDEX_NAMESPACE_RE.test(n))) {
      throw new BadRequestError('index_namespaces_must_be_up_to_16_names');
    }
    if (has(index, 'publish') && !(isStr(index.publish) && INDEX_NAMESPACE_RE.test(index.publish))) {
      throw new BadRequestError('index_publish_must_be_a_namespace');
    }
  }
  if (has(body, 'page')) {
    const page = body.page;
    if (!isDict(page)) throw new BadRequestError('page_must_be_object');
    for (const k of Object.keys(page)) {
      if (!['html', 'url', 'ref_dom'].includes(k)) throw new BadRequestError(`unknown_page_field:${k}`);
      if (k === 'ref_dom') {
        if (!isDict(page[k])) throw new BadRequestError('page_ref_dom_must_be_object');
      } else if (!isStr(page[k])) {
        throw new BadRequestError(`page_${k}_must_be_string`);
      }
    }
  }
  if (has(body, 'priority_module_id') && body.priority_module_id !== null && !isStr(body.priority_module_id)) {
    throw new BadRequestError('priority_module_id_must_be_string');
  }
  if (has(body, 'module_plan') && body.module_plan !== null && !Array.isArray(body.module_plan) && !isDict(body.module_plan)) {
    throw new BadRequestError('module_plan_must_be_array_or_object');
  }
  if (has(body, 'function_probes')) {
    const probes = body.function_probes;
    if (!Array.isArray(probes) || !probes.every((p) => isDict(p) && isStr(own(p, 'target')) && Array.isArray(own(p, 'args'))
        && Array.isArray(has(p, 'resultArgs') ? p.resultArgs : []))) {
      throw new BadRequestError('function_probes_must_be_array_of_target_args_objects');
    }
  }
}

export const APP_ASSET_FIELDS = new Set(['code', 'filename', 'sourcemap', 'prior', 'module_plan', 'priority_module_id', 'verify_parity', 'parity_harness', 'function_probes']);
const NON_JS_TYPE_RE = /\btype\s*=\s*["']?(?!(?:module|text\/javascript|application\/javascript)\b)[^"'\s>]+/i;

/** The page's inline JavaScript (no `src`, no data or template types), in document order. */
export function inlineScripts(html) {
  const out = [];
  let i = 0;
  for (const { attrs, body } of scanElements(String(html || ''), 'script')) {
    const index = i++;
    if (/\bsrc\s*=/i.test(attrs) || NON_JS_TYPE_RE.test(attrs) || !pyStrip(body)) continue;
    out.push({ code: body, filename: `inline-script-${index}.js` });
  }
  return out;
}

/** Validate an app request; return each asset's request (shared options merged in). */
export function validateAppRequest(body) {
  if (!isDict(body)) throw new BadRequestError('body must be a JSON object');
  const assets = own(body, 'assets');
  if (!Array.isArray(assets) || !assets.length) throw new BadRequestError('assets must be a nonempty array');
  const shared = {};
  for (const [k, v] of Object.entries(body)) if (k !== 'assets') shared[k] = v;
  const clash = Object.keys(shared).filter((k) => APP_ASSET_FIELDS.has(k));
  if (clash.length) throw new BadRequestError(`per-asset options belong in assets: ${pySorted(clash).join(', ')}`);
  const out = [];
  const names = new Set();
  for (const a of assets) {
    if (!isDict(a)) throw new BadRequestError('each asset must be an object');
    const unknown = Object.keys(a).filter((k) => !APP_ASSET_FIELDS.has(k));
    if (unknown.length) throw new BadRequestError(`unknown asset option: ${pySorted(unknown).join(', ')}`);
    const req = { ...shared, ...a };
    validateMapRequest(req);
    const name = pyStr(or(own(req, 'filename'), 'app.js'));
    if (names.has(name)) throw new BadRequestError(`duplicate_asset_filename:${name}`);
    names.add(name);
    out.push(req);
  }
  return out;
}

const latency = (t0) => pyFloat(pyRound(now() - t0, 2));

/** Whole-bundle structural restoration & Source Map v3 service (`POST /v1/map`). */
export class MapService {
  constructor({
    getClient, mockMode = false, maxTokens = 4096, provenance = null, isolation = null, indexes = null, indexDir = '',
    indexReadOnly = null, clusterMode = null, rpc = null, resolveIndexes = null,
  } = {}) {
    this.getClient = getClient;
    this.mockMode = Boolean(mockMode);
    this.maxTokens = pyInt(maxTokens);
    this._clusterMode = clusterMode ? String(clusterMode).trim().toLowerCase() : null;
    this.provenance = { ...(provenance || {}) };
    this.isolation = { ...(isolation || { available: null, error: 'not_checked' }) };
    // Resolvers of known units (library indexes, recovery caches): see `StructuralRestorer`.
    this.indexes = [...(indexes || [])];
    // A hosted index (`--serve-index`): requests may name its namespaces to read and one to publish to.
    this.indexDir = String(indexDir || '');
    this.indexReadOnly = new Set(indexReadOnly || ['public']);
    this.rpc = rpc;
    // Optional custom resolver factory `(indexSpec, body) => resolver[]` (e.g. Cloudflare D1 unit index).
    this.resolveIndexes = typeof resolveIndexes === 'function' ? resolveIndexes : null;
  }

  get clusterMode() {
    const raw = String(this._clusterMode || process.env.SOURCEMEDIC_CLUSTER_MODE || 'auto').trim().toLowerCase();
    return ['auto', 'rewrite', 'rename_manifest'].includes(raw) ? raw : 'auto';
  }

  set clusterMode(value) {
    this._clusterMode = value ? String(value).trim().toLowerCase() : null;
  }

  _rpc(rpc) {
    return rpc || this.rpc || getRpcPool();
  }

  /** The configured resolvers, plus the hosted namespaces the request names. */
  indexesFor(body) {
    const index = or(own(body, 'index'), {});
    if (this.resolveIndexes && truthy(index)) {
      const custom = this.resolveIndexes(index, body);
      if (Array.isArray(custom)) return [...this.indexes, ...custom];
    }
    // Without a hosted index there are no namespaces to read: the request maps as usual.
    if (!truthy(index) || !this.indexDir) return this.indexes;
    const root = this.indexDir;
    const fileOf = (ns) => {
      const gz = path.join(root, `${ns}.jsonl.gz`);
      return fs.existsSync(gz) ? gz : path.join(root, `${ns}.jsonl`);
    };
    const out = [...this.indexes];
    for (const ns of or(own(index, 'namespaces'), [])) {
      if (fs.existsSync(fileOf(ns)) && ns !== (own(index, 'publish') ?? null)) out.push({ kind: 'file', path: fileOf(ns), publish: false });
    }
    if (truthy(own(index, 'publish'))) {
      const ns = index.publish;
      if (isReadOnlyNamespace(this.indexReadOnly, ns)) throw new BadRequestError(`namespace_read_only:${ns}`);
      fs.mkdirSync(root, { recursive: true });
      out.push({ kind: 'file', path: fileOf(ns), publish: true, origin: 'cache' });
    }
    return out;
  }

  _restorer(client, rpc, body) {
    return new StructuralRestorer(client, {
      rpcPool: rpc,
      maxTokens: this.maxTokens,
      maxClusterUnits: pyInt(has(body, 'max_cluster_units') ? body.max_cluster_units : 8),
      maxRevisits: pyInt(has(body, 'max_revisits') ? body.max_revisits : 2),
      maxRepairs: pyInt(has(body, 'max_repairs') ? body.max_repairs : 1),
      allowTested: truthy(has(body, 'allow_tested') ? body.allow_tested : true),
      indexes: this.indexesFor(body),
      clusterMode: pyStr(or(own(body, 'cluster_mode'), this.clusterMode)),
    });
  }

  /** Map every script of one app together: `{assets: [...], page?, mode?, ...}`. Each asset's map is
   * decided as `mapAsset` decides it, except that recovery sees the whole app. Returns
   * `{results: [...]}`, one `sourcemedic.map.v1` result per asset, in order. */
  async mapApp(body, rpc = null) {
    const t0 = now();
    const requests = validateAppRequest(body);
    rpc = this._rpc(rpc);
    const mode = has(body, 'mode') ? body.mode : 'auto';
    const results = new Array(requests.length).fill(null);
    const recover = [];
    const mappedCodes = new Set(requests.map((r) => pyStrip(pyStr(or(own(r, 'code'), '')))));
    const readOnly = inlineScripts(pyStr(or(own(or(own(body, 'page'), {}), 'html'), '')))
      .filter((s) => !mappedCodes.has(pyStrip(pyStr(or(own(s, 'code'), '')))));
    const nativeAttempts = new Map();
    for (let i = 0; i < requests.length; i++) {
      const req = requests[i];
      // Without recovery (or with only a native map to try) an asset is mapped on its own; its
      // script is still read by the others' analysis.
      if (mode === 'native' || mode === 'normalized' || this.mockMode
          || (truthy(own(req, 'verify_parity')) && this.isolation.available === false)) {
        results[i] = await this.mapAsset({ ...req, mode }, rpc);
        readOnly.push({ code: req.code, filename: own(req, 'filename') ?? null });
        continue;
      }
      if ((own(req, 'sourcemap') ?? null) !== null) {
        const res = await this.mapAsset({ ...req, mode: 'native' }, rpc);
        if (truthy(res.ok)) {
          results[i] = res;
          readOnly.push({ code: req.code, filename: own(req, 'filename') ?? null });
          continue;
        }
        nativeAttempts.set(i, or(res.attempts, []));
      }
      recover.push(i);
    }
    if (recover.length) {
      const shotPath = decodeHttpScreenshot(body);
      let restored;
      try {
        const restorer = this._restorer(await this.getClient(), rpc, body);
        restored = await restorer.restoreApp(
          recover.map((i) => ({
            code: requests[i].code,
            filename: pyStr(or(own(requests[i], 'filename'), 'app.js')),
            prior: own(requests[i], 'prior') ?? null,
            module_plan: own(requests[i], 'module_plan') ?? null,
            priority_module_id: own(requests[i], 'priority_module_id') ?? null,
            verify_parity: truthy(own(requests[i], 'verify_parity')),
            parity_harness: own(requests[i], 'parity_harness') ?? null,
            function_probes: own(requests[i], 'function_probes') ?? null,
          })),
          { page: own(body, 'page') ?? null, screenshotPath: shotPath, screenshotDataUrl: own(body, 'screenshot_data_url') ?? null, readOnly },
        );
      } finally {
        unlinkQuietly(shotPath);
      }
      for (let k = 0; k < Math.min(recover.length, restored.length); k++) {
        const i = recover[k];
        const res = restored[k];
        const req = requests[i];
        const filename = pyStr(or(own(req, 'filename'), 'app.js'));
        const base = { schema_version: MAP_SCHEMA_VERSION, filename, model: MODEL_ALIAS };
        if (truthy(res.ok) && truthy(res.source_map) && own(or(res.verification, {}), 'source_map') === 'passed') {
          const mods = or(res.modules, []).map((m) => ({
            id: own(m, 'id') ?? null,
            virtualPath: own(m, 'path') ?? null,
            summary: own(m, 'summary') ?? null,
            parentAsset: own(m, 'parentAsset') ?? filename,
            lineCount: own(m, 'lineCount') ?? null,
            charCount: own(m, 'charCount') ?? null,
            ...(isStr(own(m, 'code')) ? { code: m.code } : {}),
            ...(Array.isArray(own(m, 'slots')) ? { slots: m.slots } : {}),
          }));
          results[i] = {
            ...base, ok: true, origin: 'recovered', source_map: res.source_map, report: or(res.source_map_report, {}),
            verification: or(res.verification, {}), stats: or(res.stats, {}), provenance: { ...this.provenance },
            ...(mods.length ? { modules: mods } : {}), attempts: nativeAttempts.get(i) || [],
          };
          continue;
        }
        const attempts = [...(nativeAttempts.get(i) || []), { origin: 'recovered', error: or(res.error, 'recovery_failed') }];
        if (mode === 'recovered') {
          results[i] = { ...base, ok: false, error: attempts[attempts.length - 1].error, attempts };
          continue;
        }
        const fallback = await this.mapAsset({ ...req, mode: 'normalized' }, rpc);
        fallback.attempts = [...attempts, ...or(fallback.attempts, [])];
        results[i] = fallback;
      }
    }
    return { ok: results.every((r) => truthy(r) && truthy(r.ok)), results, latency_ms: latency(t0) };
  }

  /** A `sourcemedic.map.v1` result for one shipped JS asset. */
  async mapAsset(body, rpc = null) {
    const t0 = now();
    validateMapRequest(body);
    rpc = this._rpc(rpc);

    const code = body.code;
    const filename = pyStr(or(own(body, 'filename'), 'app.js'));
    const mode = has(body, 'mode') ? body.mode : 'auto';
    const base = { schema_version: MAP_SCHEMA_VERSION, filename, model: MODEL_ALIAS };
    const attempts = [];
    const finish = (payload) => ({ ...base, ...payload, latency_ms: latency(t0) });

    // 1. Native source map check
    const native = has(body, 'sourcemap') ? body.sourcemap : null;
    if (native !== null && (mode === 'auto' || mode === 'native')) {
      let parsed = null;
      let check;
      if (isStr(native)) {
        try {
          parsed = pyJsonLoads(native);
        } catch (exc) {
          check = { ok: false, error: `invalid_source_map: ${exc.message}` };
        }
      } else {
        parsed = native;
      }
      if (check === undefined && !isDict(parsed)) {
        parsed = null;
        check = { ok: false, error: 'invalid_source_map: not a JSON object' };
      }
      if (parsed !== null) {
        check = await rpc.call('check-native-map', {
          shipped: code, map: parsed, min_coverage: pyFloat(pyFloatOf(has(body, 'native_min_coverage') ? body.native_min_coverage : 0.5)),
        });
      }
      if (truthy(own(check, 'ok'))) return finish({ ok: true, origin: 'native', source_map: parsed, report: check, attempts });
      attempts.push({ origin: 'native', error: own(check, 'error') ?? null, report: check });
      if (mode === 'native') return finish({ ok: false, error: 'native_map_rejected', attempts });
    }

    // 2. Whole-bundle top-down structural restoration (`StructuralRestorer`)
    if (mode === 'auto' || mode === 'recovered') {
      if (truthy(own(body, 'verify_parity')) && this.isolation.available === false && !this.mockMode) {
        const err = `runtime_isolation_unavailable: ${pyStr(or(this.isolation.error, ''))}`;
        attempts.push({ origin: 'recovered', error: err });
        if (mode === 'recovered') return finish({ ok: false, error: err, attempts });
      } else if (this.mockMode) {
        attempts.push({ origin: 'recovered', error: 'mock_mode' });
        if (mode === 'recovered') return finish({ ok: false, error: 'recovery_unavailable_in_mock_mode', attempts });
      } else {
        const shotPath = decodeHttpScreenshot(body);
        let res;
        try {
          const client = await this.getClient();
          const restorer = this._restorer(client, rpc, body);
          res = await restorer.restoreAsset(code, {
            filename,
            page: own(body, 'page') ?? null,
            screenshotPath: shotPath,
            screenshotDataUrl: own(body, 'screenshot_data_url') ?? null,
            verifyParity: truthy(has(body, 'verify_parity') ? body.verify_parity : false),
            parityHarness: pyStr(or(own(body, 'parity_harness'), '')),
            functionProbes: or(own(body, 'function_probes'), []),
            prior: own(body, 'prior') ?? null,
            modulePlan: own(body, 'module_plan') ?? null,
            priorityModuleId: own(body, 'priority_module_id') ?? null,
          });
        } finally {
          unlinkQuietly(shotPath);
        }

        if (truthy(res.ok) && truthy(res.source_map) && own(or(res.verification, {}), 'source_map') === 'passed') {
          const mods = or(res.modules, []).map((m) => ({
            id: own(m, 'id') ?? null,
            virtualPath: own(m, 'path') ?? null,
            summary: own(m, 'summary') ?? null,
            parentAsset: own(m, 'parentAsset') ?? filename,
            lineCount: own(m, 'lineCount') ?? null,
            charCount: own(m, 'charCount') ?? null,
            ...(isStr(own(m, 'code')) ? { code: m.code } : {}),
            ...(Array.isArray(own(m, 'slots')) ? { slots: m.slots } : {}),
          }));
          return finish({
            ok: true,
            origin: 'recovered',
            source_map: res.source_map,
            report: or(res.source_map_report, {}),
            verification: or(res.verification, {}),
            stats: or(res.stats, {}),
            provenance: { ...this.provenance },
            ...(mods.length ? { modules: mods } : {}),
            attempts,
          });
        }
        attempts.push({ origin: 'recovered', error: or(res.error, 'recovery_failed') });
        if (mode === 'recovered') return finish({ ok: false, error: or(res.error, 'recovery_failed'), attempts });
      }
    }

    // 3. Deterministic Layer-1 lifted fallback (`origin: "normalized"`, 0 LLM tokens)
    const fallback = await rpc.call('normalized-map', { code, file: posixName(filename), virtual_path: virtualPathFor(filename) });
    if (truthy(own(fallback, 'ok')) && truthy(own(or(own(fallback, 'report'), {}), 'ok'))) {
      return finish({
        ok: true,
        origin: 'normalized',
        source_map: fallback.map,
        report: or(fallback.report, {}),
        deobfuscated: truthy(own(fallback, 'deobfuscated')),
        lifted_stages: or(own(fallback, 'lifted_stages'), []),
        attempts,
      });
    }
    attempts.push({ origin: 'normalized', error: or(own(fallback, 'error'), own(or(own(fallback, 'report'), {}), 'error')) ?? null });
    return finish({ ok: false, error: 'no_source_map', attempts });
  }

  /**
   * Fast Phase-1 structural skeleton (`POST /v1/skeleton`): lifts, partitions, size-balances, and
   * optionally runs 1 fast Module Architect naming call to return the target `src/` file tree and
   * readable skeleton modules in ~0.2–2s while full semantic healing proceeds concurrently.
   */
  async skeletonAsset(body, rpc = null) {
    const t0 = now();
    if (!isDict(body)) throw new BadRequestError('body must be a JSON object');
    const assets = Array.isArray(body.assets) ? body.assets : [{ code: body.code, filename: body.filename }];
    if (!assets.length || !assets.every((a) => isDict(a) && isStr(own(a, 'code')) && pyStrip(a.code))) {
      throw new BadRequestError('code or assets must be nonempty');
    }
    rpc = this._rpc(rpc);
    const useArchitect = body.architect !== false && !this.mockMode;
    let client = null;
    if (useArchitect) {
      try { client = await this.getClient(); } catch { client = null; }
    }
    const page = isDict(body.page) ? body.page : null;
    const allFilenames = assets.map((a) => pyStr(or(own(a, 'filename'), 'app.js')));
    const siteUsedPaths = new Set();
    const results = [];
    for (let idx = 0; idx < assets.length; idx++) {
      const a = assets[idx];
      const filename = allFilenames[idx];
      const siblingBundles = allFilenames.filter((_, j) => j !== idx);
      const skel = await rpc.call('structural-skeleton', {
        code: a.code,
        filename,
        html: page?.html || '',
        ref_dom: page?.ref_dom || null,
        rebalance: body.rebalance !== false,
        max_units_per_module: body.max_units_per_module,
        max_chars_per_module: body.max_chars_per_module,
      });
      let modules = Array.isArray(skel?.modules) ? skel.modules : [];
      const extMatch = /\.(m?js|cjs|jsx|ts|tsx)$/i.exec(filename);
      const targetExt = extMatch ? `.${extMatch[1].toLowerCase()}` : '.js';
      const priorPlan = Array.isArray(a.prior_module_plan)
        ? a.prior_module_plan
        : (Array.isArray(body.prior_module_plan) && assets.length === 1 ? body.prior_module_plan : null);
      let carriedForward = 0;
      if (priorPlan && priorPlan.length && modules.length) {
        const carried = applyPriorModulePlan(modules, priorPlan, { ext: targetExt, usedPaths: siteUsedPaths });
        modules = carried.modules;
        carriedForward = carried.matchedCount;
      }
      let architectApplied = false;
      const unmatched = modules.filter((m) => !m.library && !m._carriedForward);
      if (client && unmatched.length > 0 && (modules.length > 1 || carriedForward > 0)) {
        const arch = await runModuleArchitect(client, unmatched, {
          filename,
          pageUrl: page?.url || '',
          domSummary: page?.html ? String(page.html).slice(0, 1200) : '',
          bundleStem: deriveBundleStem(filename),
          ext: targetExt,
          siblingBundles,
          usedPaths: siteUsedPaths,
        });
        if (arch.applied && arch.modules.length) {
          const carriedMods = modules.filter((m) => m.library || m._carriedForward);
          // Re-index combined modules sequentially and remap/deduplicate call-graph edges so
          // carried/library IDs never collide with Architect's mod_0..N.
          modules = reindexAndRemapModuleGraph([...carriedMods, ...arch.modules]);
          architectApplied = true;
        }
      }
      if (architectApplied && skel?.unit_snippets) {
        modules = modules.map((m) => rebuildSkeletonModule(m, { filename, unitSnippets: skel.unit_snippets }));
      }
      for (const m of modules) {
        if (m?._carriedForward) delete m._carriedForward;
        if (m?._planMutated) delete m._planMutated;
        if (m?.path) siteUsedPaths.add(m.path);
      }
      results.push({
        ok: Boolean(skel?.ok),
        filename,
        bundle_stem: skel?.bundle_stem || deriveBundleStem(filename),
        architect_applied: architectApplied,
        carried_forward: carriedForward,
        modules,
        stats: {
          ...(skel?.stats || {}),
          module_count: modules.length,
        },
      });
    }
    if (Array.isArray(body.assets)) {
      return { ok: results.every((r) => r.ok), results, latency_ms: latency(t0) };
    }
    return { ...results[0], latency_ms: latency(t0) };
  }
}

/** `map_asset(service, body)`. */
export const mapAsset = (service, body, rpc = null) => service.mapAsset(body, rpc);
