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
};
const MAP_ORIGINS = new Set(['native', 'recovered', 'normalized']);

// 429 and 503 are refused before inference starts (rate limit, busy or draining service), so a retry
// cannot repeat an inference charge. Other failures are never retried automatically.
const RETRYABLE = new Set([429, 503]);
const wait = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});

export function createClient({ baseUrl = 'http://127.0.0.1:47822', apiKey, timeoutMs = 120000,
  retries = 2, fetch: send = globalThis.fetch } = {}) {
  const base = new URL(baseUrl);
  if (!['https:', 'http:'].includes(base.protocol) || base.search || base.hash || base.username || base.password)
    throw new TypeError('Expected an HTTP(S) base URL without credentials, query or fragment');
  if (!Number.isInteger(retries) || retries < 0) throw new TypeError('retries must be a nonnegative integer');

  async function request(path, body, signal) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const headers = apiKey ? { Authorization: 'Bearer ' + apiKey } : {};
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
      throw new SourceMedicError(response.status === 422 ? 'rejected' : 'http',
        typeof result?.error === 'string' ? result.error : 'HTTP ' + response.status, response.status, undefined,
        response.headers?.get('x-request-id') ?? undefined);
    }
  }

  return {
    async health({ signal } = {}) {
      const result = await request('/v1/health', undefined, signal);
      if (result?.ok !== true || !object(result.models?.['athelas-26b']))
        throw new SourceMedicError('invalid_response', 'Missing Athelas health information');
      return result;
    },
    async map(input, { signal } = {}) {
      if (!object(input) || typeof input.code !== 'string' || !input.code.trim())
        throw new TypeError('Supply a nonempty code string');
      const body = {};
      for (const [key, value] of Object.entries(input)) {
        if (!Object.hasOwn(mapFields, key)) throw new TypeError('Unknown map option: ' + key);
        if (value !== undefined) body[mapFields[key]] = value;
      }
      const result = await request('/v1/map', body, signal);
      if (result?.schema_version !== 'sourcemedic.map.v1' || result.ok !== true || !MAP_ORIGINS.has(result.origin) ||
          !object(result.source_map) || result.source_map.version !== 3)
        throw new SourceMedicError('invalid_response', 'Incomplete SourceMedic map result');
      return result;
    },
  };
}
