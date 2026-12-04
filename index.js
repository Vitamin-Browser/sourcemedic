export class SourceMedicError extends Error {
  constructor(code, message, status, cause) {
    super(message, { cause });
    this.name = 'SourceMedicError';
    this.code = code;
    this.status = status;
  }
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fields = {
  code: 'code', html: 'html', filename: 'filename', manifestOnly: 'manifest_only',
  verifyParity: 'verify_parity', parityHarness: 'parity_harness', functionProbes: 'function_probes',
  pinnedSymbols: 'pinned_v1_symbols', pinnedVirtualPath: 'pinned_virtual_path',
  maxSegments: 'max_segments', maxSubSlices: 'max_sub_slices',
};

export function createClient({ baseUrl = 'http://127.0.0.1:47822', apiKey, timeoutMs = 120000,
  fetch: send = globalThis.fetch } = {}) {
  const base = new URL(baseUrl);
  if (!['https:', 'http:'].includes(base.protocol) || base.search || base.hash || base.username || base.password)
    throw new TypeError('Expected an HTTP(S) base URL without credentials, query or fragment');
  async function request(path, body, signal) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const headers = apiKey ? { Authorization: 'Bearer ' + apiKey } : {};
    if (body) headers['Content-Type'] = 'application/json';
    let response, result;
    try {
      response = await send(base.href.replace(/\/$/, '') + path, {
        method: body ? 'POST' : 'GET', headers, redirect: 'error',
        body: body && JSON.stringify(body), signal: combined,
      });
      result = await response.json();
    } catch (cause) {
      if (combined.aborted) throw combined.reason;
      throw new SourceMedicError(response ? 'invalid_response' : 'transport', cause.message, response?.status, cause);
    }
    if (!response.ok) throw new SourceMedicError(response.status === 422 ? 'rejected' : 'http',
      typeof result?.error === 'string' ? result.error : 'HTTP ' + response.status, response.status);
    return result;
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
  };
}
