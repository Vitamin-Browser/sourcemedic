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
const fields = {
  code: 'code', html: 'html', filename: 'filename', manifestOnly: 'manifest_only',
  verifyParity: 'verify_parity', parityHarness: 'parity_harness', functionProbes: 'function_probes',
  pinnedSymbols: 'pinned_v1_symbols', pinnedVirtualPath: 'pinned_virtual_path',
  maxSegments: 'max_segments', maxSubSlices: 'max_sub_slices',
};

const mapFields = {
  code: 'code', filename: 'filename', sourcemap: 'sourcemap', mode: 'mode', nativeMinCoverage: 'native_min_coverage',
  useCsp: 'use_csp', maxSegments: 'max_segments', maxSubSlices: 'max_sub_slices', pinnedSymbols: 'pinned_v1_symbols',
  pinnedVirtualPath: 'pinned_virtual_path', verifyParity: 'verify_parity', parityHarness: 'parity_harness',
  functionProbes: 'function_probes',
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
    async heal(input, { signal } = {}) {
      if (!object(input) || ('code' in input) === ('html' in input) ||
          typeof (input.code ?? input.html) !== 'string' || !(input.code ?? input.html).trim())
        throw new TypeError('Supply exactly one nonempty code or html string');
      const body = {};
      for (const [key, value] of Object.entries(input)) {
        if (!Object.hasOwn(fields, key)) throw new TypeError('Unknown heal option: ' + key);
        body[fields[key]] = value;
      }
      const result = await request('/v1/heal', body, signal);
      if (result?.status === 'mock') throw new SourceMedicError('mock', 'Mock inference returned an unverified result');
      if (result?.schema_version !== 'sourcemedic.heal.v1' || result.ok !== true ||
          result.complete !== true || result.status !== 'verified' || result.verification?.static_rename_checks !== 'passed' ||
          (input.verifyParity && result.verification.runtime_parity !== 'passed') ||
          (!input.manifestOnly && typeof result.code !== 'string') ||
          !(result.unbundled === true
            ? Array.isArray(result.modules) && object(result.manifests_by_module)
            : object(result.manifest)))
        throw new SourceMedicError('invalid_response', 'Incomplete or unverified SourceMedic result');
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
