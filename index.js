export class SourceMedicError extends Error {
  constructor(code, message, status, cause, requestId) {
    super(message, { cause });
    this.name = 'SourceMedicError';
    this.code = code;
    this.status = status;
    if (requestId) this.requestId = requestId;
  }
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

const mapFields = {
  code: 'code',
  filename: 'filename',
  sourcemap: 'sourcemap',
  mode: 'mode',
  clusterMode: 'cluster_mode',
  nativeMinCoverage: 'native_min_coverage',
  page: 'page',
  screenshotDataUrl: 'screenshot_data_url',
  verifyParity: 'verify_parity',
  parityHarness: 'parity_harness',
  functionProbes: 'function_probes',
  maxClusterUnits: 'max_cluster_units',
  maxRevisits: 'max_revisits',
  maxRepairs: 'max_repairs',
  allowTested: 'allow_tested',
  prior: 'prior',
  index: 'index',
  modulePlan: 'module_plan',
  priorityModuleId: 'priority_module_id',
};
const skeletonFields = {
  code: 'code',
  filename: 'filename',
  page: 'page',
  architect: 'architect',
  rebalance: 'rebalance',
  maxUnitsPerModule: 'max_units_per_module',
  max_units_per_module: 'max_units_per_module',
  maxCharsPerModule: 'max_chars_per_module',
  max_chars_per_module: 'max_chars_per_module',
  priorModulePlan: 'prior_module_plan',
  prior_module_plan: 'prior_module_plan',
};
const skeletonAssetFields = {
  code: 'code',
  filename: 'filename',
  priorModulePlan: 'prior_module_plan',
  prior_module_plan: 'prior_module_plan',
};
const toSkeletonBody = (input) => {
  const body = {};
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    if (key === 'assets') {
      if (!Array.isArray(value) || !value.length) throw new TypeError('Supply a nonempty assets array');
      body.assets = value.map((a) => {
        if (!object(a) || typeof a.code !== 'string' || !a.code.trim()) throw new TypeError('Each skeleton asset requires a nonempty code string');
        const out = {};
        for (const [ak, av] of Object.entries(a)) {
          if (av === undefined) continue;
          const mapped = Object.hasOwn(skeletonAssetFields, ak) ? skeletonAssetFields[ak] : ak;
          out[mapped] = av;
        }
        return out;
      });
      continue;
    }
    const mapped = Object.hasOwn(skeletonFields, key) ? skeletonFields[key] : key;
    body[mapped] = value;
  }
  return body;
};
const MAP_ORIGINS = new Set(['native', 'recovered', 'normalized']);
// Options of one asset in an app request; the rest are shared by all of them.
const ASSET_FIELDS = new Set(['code', 'filename', 'sourcemap', 'prior', 'modulePlan', 'priorityModuleId', 'verifyParity', 'parityHarness', 'functionProbes']);
// A usable result by its shape; `schema_version` is informational and never gates a result.
const mapResultOk = (result) => result?.ok === true &&
  MAP_ORIGINS.has(result.origin) && object(result.source_map) && result.source_map.version === 3;
const toBody = (input, allowed) => {
  const body = {};
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(mapFields, key) || !allowed(key)) throw new TypeError('Unknown map option: ' + key);
    if (value !== undefined) body[mapFields[key]] = value;
  }
  return body;
};

// 429 and 503 are refused before inference starts (rate limit, busy or draining service), so a retry
// cannot repeat an inference charge. Other failures are never retried automatically.
const RETRYABLE = new Set([429, 503]);
const wait = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});

export function createClient({ baseUrl = 'http://127.0.0.1:47822', apiKey, headers: defaultHeaders, timeoutMs = 120000,
  retries = 2, fetch: send = globalThis.fetch } = {}) {
  const base = new URL(baseUrl);
  if (!['https:', 'http:'].includes(base.protocol) || base.search || base.hash || base.username || base.password)
    throw new TypeError('Expected an HTTP(S) base URL without credentials, query or fragment');
  if (!Number.isInteger(retries) || retries < 0) throw new TypeError('retries must be a nonnegative integer');

  async function request(path, body, signal, extraHeaders) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const headers = { ...(defaultHeaders && object(defaultHeaders) ? defaultHeaders : {}), ...(extraHeaders && object(extraHeaders) ? extraHeaders : {}) };
    if (apiKey && !Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')) {
      headers.Authorization = 'Bearer ' + apiKey;
    }
    if (body) headers['Content-Type'] = 'application/json';
    for (let attempt = 0; ; attempt++) {
      let response, result;
      try {
        response = await send(base.href.replace(/\/$/, '') + path, {
          method: body ? 'POST' : 'GET', headers, redirect: 'error',
          body: body && JSON.stringify(body), signal: combined,
        });
        result = await response.json();
      } catch (cause) {
        if (combined.aborted) throw combined.reason;
        throw new SourceMedicError(response ? 'invalid_response' : 'transport', cause.message, response?.status, cause,
          response?.headers?.get('x-request-id') ?? undefined);
      }
      if (response.ok) return result;
      if (RETRYABLE.has(response.status) && attempt < retries) {
        const after = Number(response.headers?.get('retry-after'));
        const delay = Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 30000)
          : Math.min(500 * 2 ** attempt, 8000) * (0.5 + Math.random() / 2);
        await wait(delay, combined);
        continue;
      }
      // A gateway puts what went wrong (e.g. a limit, the size and the remedy) beside its error code.
      const said = typeof result?.error === 'string' ? result.error : 'HTTP ' + response.status;
      const more = [result?.message, result?.remedy].filter((v) => typeof v === 'string' && v && !said.includes(v)).join('. ');
      throw new SourceMedicError(response.status === 422 ? 'rejected' : 'http', more ? `${said}: ${more}` : said,
        response.status, undefined, response.headers?.get('x-request-id') ?? undefined);
    }
  }

  return {
    async health({ signal, headers } = {}) {
      const result = await request('/v1/health', undefined, signal, headers);
      if (result?.ok !== true || !object(result.models?.['athelas-26b']))
        throw new SourceMedicError('invalid_response', 'Missing Athelas health information');
      return result;
    },
    async map(input, { signal, headers } = {}) {
      if (!object(input) || typeof input.code !== 'string' || !input.code.trim())
        throw new TypeError('Supply a nonempty code string');
      const result = await request('/v1/map', toBody(input, () => true), signal, headers);
      if (!mapResultOk(result)) throw new SourceMedicError('invalid_response', 'Incomplete SourceMedic map result');
      return result;
    },
    /**
     * Map an app's scripts together (`{assets: [{code, filename, ...}], page, mode, ...}`): keys and
     * exports are renamed in every file that touches them. One result per asset, in order; a
     * failed asset's result has `ok: false` and its `error`.
     */
    async mapApp({ assets, ...shared } = {}, { signal, headers } = {}) {
      if (!Array.isArray(assets) || !assets.length || !assets.every((a) => object(a) && typeof a.code === 'string' && a.code.trim()))
        throw new TypeError('Supply a nonempty array of assets with code');
      const body = { ...toBody(shared, (k) => !ASSET_FIELDS.has(k)), assets: assets.map((a) => toBody(a, (k) => ASSET_FIELDS.has(k))) };
      const result = await request('/v1/map', body, signal, headers);
      if (!Array.isArray(result?.results) || result.results.length !== assets.length ||
          !result.results.every((r) => mapResultOk(r) || (object(r) && r.ok === false)))
        throw new SourceMedicError('invalid_response', 'Incomplete SourceMedic app map result');
      return result.results;
    },
    /**
     * Fast Phase-1 structural skeleton (`POST /v1/skeleton`): lifts, partitions, size-balances, and
     * names modules so callers can inspect/materialize the target `src/` tree immediately while full
     * semantic restoration runs concurrently.
     */
    async skeleton(input, { signal, headers } = {}) {
      if (!object(input) || (!input.code && !Array.isArray(input.assets))) {
        throw new TypeError('Supply a code string or nonempty assets array');
      }
      const result = await request('/v1/skeleton', toSkeletonBody(input), signal, headers);
      if (!result || result.ok === false) throw new SourceMedicError('invalid_response', result?.error || 'Skeleton failed');
      return result;
    },
  };
}

/**
 * Extract sanitized recovered source files and primary source text from a SourceMedic `MapResult`.
 * Strips URI prefixes (`webpack:///`, `file:///`, etc.) and any path traversal segments.
 */
export function extractSources(result, fallbackPath = 'index.js') {
  if (!result || result.ok === false || !object(result.source_map)) return null;
  const sm = result.source_map;
  const rawSources = Array.isArray(sm.sources) ? sm.sources : [];
  const rawContents = Array.isArray(sm.sourcesContent) ? sm.sourcesContent : [];
  const nonEmpty = rawContents.filter((c) => typeof c === 'string' && c.trim().length > 0);
  if (!nonEmpty.length) return null;

  const sanitize = (raw) => String(raw || '')
    .replace(/^[a-z][a-z0-9+.-]*:\/\/\/?/i, '')
    .replace(/\\/g, '/')
    .split('/')
    .map((part) => part.replace(/[\x00-\x1f<>:"|?*]/g, '_'))
    .filter((part) => part && part !== '.' && part !== '..')
    .join('/');

  const files = Object.create(null);
  const sources = [];
  for (let i = 0; i < rawContents.length; i++) {
    const content = rawContents[i];
    if (typeof content !== 'string' || !content.trim()) continue;
    const rawName = rawSources[i] || (i === 0 ? fallbackPath : `source_${i}.js`);
    let clean = sanitize(rawName) || sanitize(fallbackPath) || `source_${i}.js`;
    // `../lib/a.js` and `lib/a.js` are two sources with one sanitized name.
    for (let n = 2, base = clean; clean in files && files[clean] !== content; n++) clean = base.replace(/(\.[^./]*)?$/, (ext) => `-${n}${ext}`);
    sources.push(clean);
    files[clean] = content;
  }
  return {
    primaryCode: nonEmpty.join('\n\n'),
    files,
    sources,
    virtualPath: sources[0] || sanitize(fallbackPath) || 'index.js',
    sourceMap: sm,
    origin: result.origin || 'recovered',
    provenance: `sourcemedic-${result.provenance?.model || 'athelas-26b'}`,
  };
}
