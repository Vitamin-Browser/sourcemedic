// Node port of SourceMedic's non-Tinker model clients (`guided_inference.py`):
//   - `openai_compat`: any OpenAI-compatible `/v1/chat/completions` server (vLLM, SGLang, llama.cpp,
//     Ollama, Gemini's OpenAI endpoint, OpenAI, Vitamin's local model proxy), with strict `json_schema`
//     response formats, `logprobs`, staged removal of optional fields a server refuses, and retries;
//   - `pi`: `@earendil-works/pi-ai` providers through `pi_inference_worker.mjs`, called in-process.
// Tinker (and the cookbook-rendered chat it serves) stays in the Python service.
//
// The requests sent and the samples returned match Python's (tests/test_prompt_parity.mjs replays
// requests recorded from Python). JS-side names are camelCase; JSON sent over HTTP and the keys of
// returned samples are exactly Python's.

import fs from 'node:fs';
import path from 'node:path';
import { parseClusterJson as parseManifestJson } from './cluster_prompt.mjs';
import {
  attachToFirstUser, extractSymbolAlternatives, extractSymbolConfidencesFromPieces, extractSymbolLogprobs, modelContextWindow,
} from './guided_schema.mjs';
import {
  cpSlice, isDict, pyFloat, pyFloatOf, pyGet, pyInt, pyJsonDumps, pyJsonLoads, pyLen, pyList, pyMax2, pyMin2, pyOr, pyRepr, pyStr,
  pyStrip, pyTruthy,
} from './py_compat.mjs';
import { SERVICE_DIR, imageDataUrl } from './screenshot_image.mjs';

/** The backends this module serves (`tinker` needs the Python service). */
export const BACKENDS = Object.freeze(['openai_compat', 'pi']);

export const DEFAULT_HF_MODEL = 'Vitamin-Browser/athelas-26b';
export const DEFAULT_RELEASE_MANIFEST = path.join(SERVICE_DIR, 'config/release_manifest.json');

/** `model_release.resolve_hf_model`: an explicit model, else the release manifest's Hugging Face repo. */
export function resolveHfModel(model = '', { releaseManifest = null } = {}) {
  const explicit = pyStrip(pyStr(pyTruthy(model) ? model : ''));
  if (explicit && explicit.toLowerCase() !== 'auto') return explicit;
  let manifest = {};
  try {
    const data = pyJsonLoads(fs.readFileSync(releaseManifest || DEFAULT_RELEASE_MANIFEST, 'utf8'));
    manifest = isDict(data) ? data : {};
  } catch {
    manifest = {};
  }
  const hf = isDict(pyGet(manifest, 'huggingface')) ? manifest.huggingface : {};
  return pyStrip(pyStr(pyOr(pyGet(hf, 'repo'), ''))) || DEFAULT_HF_MODEL;
}

/** The prompt alone fills the model's context window (worded like OpenAI's error, which agents detect). */
export class ContextWindowExceededError extends Error {
  constructor(promptTokens, contextWindow) {
    const p = pyInt(promptTokens);
    const w = pyInt(contextWindow);
    super(`This model's maximum context length is ${w} tokens. However, your messages `
      + `resulted in ${p} tokens. Please reduce the length of the messages.`);
    this.name = 'ContextWindowExceededError';
    this.code = 'context_length_exceeded';
    this.promptTokens = p;
    this.contextWindow = w;
  }
}

/** A model call that ran out of time (Python raises `TimeoutError`, which `StructuralRestorer` catches). */
export class ModelTimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TimeoutError';
  }
}

const realSleep = (seconds) => new Promise((resolve) => { setTimeout(resolve, Math.max(0, seconds * 1000)); });

/** What `StructuralRestorer`, `MapService` and Vitamin's model server call. */
export class ModelClient {
  constructor() {
    this.backend = '';
    // Whether the server constrains answers to the JSON schema (the restorer then sends the schema).
    this.guidedDecoding = false;
    this.model = '';
    this.contextWindow = null;
  }

  async close() {}

  async sampleManifest() { // eslint-disable-line class-methods-use-this
    throw new Error('not implemented');
  }

  /** Structured JSON samples: `sampleManifest` with each answer also under `parsed`. */
  async sampleJson({
    messages, jsonSchema = null, imagePath = null, temperature = 0.0, maxTokens = 4096, numSamples = 1, topLogprobs = 0,
  } = {}) {
    const samples = await this.sampleManifest({
      messages, jsonSchema, imagePath, temperature, maxTokens, numSamples, topLogprobs,
    });
    for (const s of samples) s.parsed = pyOr(pyGet(s, 'manifest'), {});
    return samples;
  }
}

// Optional request fields an OpenAI-compatible server may refuse with HTTP 400: the group the error
// names is dropped, else the next in this order (each retry keeps the earlier removals). The strict
// `json_schema` format is kept longest; the last stage asks for plain JSON instead.
export const OPTIONAL_FIELD_STAGES = Object.freeze([
  ['chat_template_kwargs'],
  ['reasoning_effort'],
  ['logprobs', 'top_logprobs'],
  ['response_format'],
]);

class HttpError extends Error {
  constructor(code, message) {
    super(message);
    this.httpCode = code;
  }
}

class NetworkError extends Error {}

const TEXT = new TextDecoder('utf-8');
const STRICT_TEXT = new TextDecoder('utf-8', { fatal: true });

/**
 * One HTTP exchange with urllib's socket-timeout semantics: `timeoutS` bounds connecting, waiting for
 * the response head and every wait for more of the body, not the whole exchange.
 */
async function exchange(url, { method, headers, body, timeoutS }) {
  const ac = new AbortController();
  let timer = null;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => ac.abort(new NetworkError('timed out')), Math.max(1, timeoutS * 1000));
  };
  arm();
  try {
    let target = url;
    let req = { method, headers, body };
    // urllib follows 301/302/303 for a POST as a GET without the body (and its content headers) and any
    // redirect for a GET; a POST redirected with 307/308 is an HTTP error.
    for (let hops = 0; ; hops++) {
      let res;
      try {
        res = await fetch(target, { ...req, redirect: 'manual', signal: ac.signal });
      } catch (error) {
        throw new NetworkError(ac.signal.aborted ? 'timed out' : String(error?.cause?.message || error?.message || error));
      }
      arm();
      const location = res.headers.get('location');
      const redirectable = req.method === 'POST' ? [301, 302, 303].includes(res.status) : [301, 302, 303, 307, 308].includes(res.status);
      if (location && redirectable && hops < 10) {
        await res.body?.cancel();
        target = new URL(location, target).href;
        const h = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !['content-type', 'content-length'].includes(k.toLowerCase())));
        req = { method: 'GET', headers: h };
        continue;
      }
      const chunks = [];
      try {
        if (res.body) {
          for await (const part of res.body) {
            chunks.push(part);
            arm();
          }
        }
      } catch (error) {
        throw new NetworkError(ac.signal.aborted ? 'timed out' : String(error?.cause?.message || error?.message || error));
      }
      return { status: res.status, statusText: res.statusText, headers: res.headers, bytes: Buffer.concat(chunks) };
    }
  } finally {
    clearTimeout(timer);
  }
}

/** Sampling from any OpenAI-compatible `/v1/chat/completions` server. */
export class OpenAICompatClient extends ModelClient {
  /** Build a client; an empty or `auto` model is discovered from `/v1/models` (or the release default). */
  static async create(options = {}) {
    const client = new OpenAICompatClient(options);
    if (!client.model) {
      client.model = (await client._discoverServedModel()) || resolveHfModel();
      client.contextWindow = modelContextWindow(client.model);
    }
    return client;
  }

  constructor({
    model = '', baseUrl = '', apiKey = '', effort = 0.0, maxRetries = null, timeoutS = 240.0,
  } = {}) {
    super();
    this.backend = 'openai_compat';
    this.guidedDecoding = true;
    // Retries on 429/5xx and network errors, with backoff. A pass-through (whose own caller
    // retries) sets 0 so overload reaches the caller at once.
    this.maxRetries = pyInt(maxRetries === null || maxRetries === undefined ? (process.env.SOURCEMEDIC_HTTP_RETRIES ?? '5') : maxRetries);
    this.baseUrl = pyStrip(pyStr(pyOr(baseUrl, 'http://127.0.0.1:8000'))).replace(/\/+$/, '');
    this.apiKey = pyStrip(pyStr(pyOr(apiKey, '')));
    this.effort = pyFloatOf(pyOr(effort, 0.0));
    this.timeoutS = pyFloatOf(timeoutS);
    const rawModel = pyStrip(pyStr(pyOr(model, '')));
    this.model = !rawModel || rawModel.toLowerCase() === 'auto' ? '' : rawModel;
    this.contextWindow = modelContextWindow(this.model);
  }

  /** Waits between retries (seconds); tests replace it. */
  async _sleep(seconds) { await realSleep(seconds); }

  /** Backoff jitter, `random.uniform(a, b)`; tests replace it. */
  _uniform(a, b) { return a + (b - a) * Math.random(); } // eslint-disable-line class-methods-use-this

  /** `{baseUrl}/v1/{path}`, or `{baseUrl}/{path}` when the base already names the API root. */
  apiUrl(p) {
    if (this.baseUrl.endsWith('/v1') || this.baseUrl.endsWith('/openai')) return `${this.baseUrl}/${p}`;
    return `${this.baseUrl}/v1/${p}`;
  }

  /** The served model from `/v1/models` (an `athelas` one when listed), so `model` can be omitted. */
  async _discoverServedModel() {
    const headers = { Accept: 'application/json' };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    try {
      const res = await exchange(this.apiUrl('models'), { method: 'GET', headers, timeoutS: 3 });
      if (res.status < 200 || res.status >= 300) return '';
      const data = pyJsonLoads(STRICT_TEXT.decode(res.bytes));
      const items = isDict(data) ? pyGet(data, 'data') : null;
      const ids = [];
      for (const it of pyTruthy(items) ? items : []) {
        if (isDict(it) && pyTruthy(pyGet(it, 'id'))) ids.push(pyStrip(pyStr(pyOr(pyGet(it, 'id'), ''))));
      }
      return ids.find((mid) => mid.toLowerCase().includes('athelas')) ?? (ids.length ? ids[0] : '');
    } catch {
      return '';
    }
  }

  async _httpPostJson(url, payload) {
    const headers = { 'Content-Type': 'application/json' };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    const body = Buffer.from(pyJsonDumps(payload), 'utf8');
    const maxRetries = Math.max(0, this.maxRetries);
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      let res;
      try {
        res = await exchange(url, { method: 'POST', headers, body, timeoutS: this.timeoutS });
      } catch (error) {
        if (!(error instanceof NetworkError)) throw error;
        if (attempt < maxRetries) {
          await this._sleep(Math.min(20.0, (2.0 ** attempt) * 1.2 + this._uniform(0.2, 0.8)));
          continue;
        }
        throw new Error(`Network error from ${url}: ${error.message}`);
      }
      if (res.status >= 200 && res.status < 300) return pyJsonLoads(STRICT_TEXT.decode(res.bytes));
      const detail = cpSlice(TEXT.decode(res.bytes), 0, 500);
      if ([429, 502, 503, 504].includes(res.status) && attempt < maxRetries) {
        const retryAfter = res.headers.get('retry-after');
        const backoff = () => Math.min(30.0, (2.0 ** attempt) * 1.5 + this._uniform(0.2, 1.0));
        let delay;
        try {
          delay = retryAfter ? pyFloatOf(retryAfter) : backoff();
        } catch {
          delay = backoff();
        }
        await this._sleep(pyMin2(30.0, pyMax2(0.5, delay)));
        continue;
      }
      throw new HttpError(res.status, `HTTP ${res.status} from ${url}: ${detail || res.statusText}`);
    }
    throw new Error(`No response from ${url}`);
  }

  _reasoningEffort() {
    if (this.effort <= 0) return null;
    if (this.effort <= 0.35) return 'low';
    if (this.effort <= 0.7) return 'medium';
    return 'high';
  }

  /** POST the chat request; on HTTP 400 drop the next optional field group and try again. */
  async _postWithFallbacks(payload) {
    const url = this.apiUrl('chat/completions');
    let attempt = { ...payload };
    let stages = OPTIONAL_FIELD_STAGES.map((st) => [...st]);
    for (;;) {
      try {
        return await this._httpPostJson(url, attempt);
      } catch (error) {
        const msg = String(error?.message ?? error);
        if (!msg.includes('HTTP 400')) throw error;
        stages = stages.filter((st) => st.some((k) => Object.hasOwn(attempt, k)));
        if (!stages.length) throw error;
        // Drop the field the server names (vLLM, OpenAI and Gemini do), else the next in order.
        const named = stages.find((st) => st.some((k) => new RegExp(`(?<![\\p{L}\\p{N}_])${k}(?![\\p{L}\\p{N}_])`, 'u').test(msg))) ?? stages[0];
        stages = stages.filter((st) => st !== named);
        attempt = Object.fromEntries(Object.entries(attempt).filter(([k]) => !named.includes(k)));
        if (named.length === 1 && named[0] === 'response_format' && Object.hasOwn(payload, 'response_format')) {
          attempt.response_format = { type: 'json_object' };
        }
      }
    }
  }

  /** `numSamples` JSON answers with per-symbol confidences from the token logprobs. */
  async sampleManifest({
    messages, jsonSchema = null, imagePath = null, temperature = 0.0, maxTokens = 2048, numSamples = 1, topLogprobs = 0,
  } = {}) {
    const url = imageDataUrl(imagePath);
    if (url) messages = attachToFirstUser(messages, [{ type: 'image_url', image_url: { url } }]);
    const payload = {
      model: this.model,
      messages,
      temperature: typeof temperature === 'number' ? pyFloat(temperature) : temperature,
      max_tokens: maxTokens,
      logprobs: true,
      // vLLM, SGLang and llama.cpp switch the chat template's thinking with this.
      chat_template_kwargs: { enable_thinking: this.effort > 0 },
    };
    if (pyTruthy(topLogprobs) && pyInt(topLogprobs) > 0) payload.top_logprobs = Math.min(20, pyInt(topLogprobs));
    const rEff = this._reasoningEffort();
    if (rEff) payload.reasoning_effort = rEff;
    if (pyTruthy(jsonSchema)) {
      payload.response_format = {
        type: 'json_schema',
        json_schema: { name: 'rename_manifest', strict: true, schema: jsonSchema },
      };
    }
    const want = Math.max(1, pyInt(numSamples));
    const out = [];
    // Servers that ignore `n` (llama.cpp, Ollama, Gemini) answer once: ask again for the rest.
    while (out.length < want) {
      const request = want - out.length > 1 ? { ...payload, n: want - out.length } : payload;
      const data = await this._postWithFallbacks(request);
      const usage = pyOr(pyGet(data, 'usage'), {});
      const promptTokens = pyInt(pyOr(pyGet(usage, 'prompt_tokens'), 0));
      const completionTotal = pyInt(pyOr(pyGet(usage, 'completion_tokens'), 0));
      const choices = pyList(pyOr(pyGet(data, 'choices'), [])).filter(isDict).slice(0, want - out.length);
      if (!choices.length) throw new Error(`No choices in the response from ${this.apiUrl('chat/completions')}`);
      choices.forEach((ch, idx) => {
        const msg = pyOr(pyGet(ch, 'message'), {});
        const lpItems = pyOr(pyGet(pyOr(pyGet(ch, 'logprobs'), {}), 'content'), []);
        const pieces = lpItems.map((it) => pyStr(pyGet(it, 'token', '')));
        const lps = lpItems.map((it) => pyFloatOf(pyGet(it, 'logprob', -0.3)));
        const txt = pyOr(pyGet(msg, 'content'), pyGet(msg, 'reasoning_content'), '');
        const [obj, ok] = parseManifestJson(txt);
        const tokens = pyOr(
          choices.length === 1 && completionTotal > 0 ? completionTotal : 0,
          pieces.length,
          Math.max(1, Math.floor(pyLen(txt) / 4)),
        );
        out.push({
          manifest: obj,
          json_ok: ok,
          confidences: extractSymbolConfidencesFromPieces(pieces, lps),
          name_logprobs: extractSymbolLogprobs(pieces, lpItems.map((it) => pyGet(it, 'logprob'))),
          symbol_alternatives: pyTruthy(topLogprobs) ? extractSymbolAlternatives(lpItems) : {},
          prompt_tokens: idx === 0 ? promptTokens : 0,
          tokens,
          raw: txt,
        });
      });
    }
    return out;
  }
}

let piWorkerModule = null;
const loadPiWorker = async () => {
  piWorkerModule ??= await import('./pi_inference_worker.mjs');
  return piWorkerModule;
};

/** JSON-roundtrip, as the NDJSON boundary of Python's worker process does. */
const viaJson = (v) => JSON.parse(JSON.stringify(v));

/**
 * Sampling through `@earendil-works/pi-ai` with `pi_inference_worker.mjs`'s runtime, in-process.
 * Reuses Vitamin's shared `pi-accounts` credentials (Claude Pro/Max, ChatGPT, Copilot, API keys, ...).
 * Calls run one at a time, as they do through Python's single worker process.
 */
export class PiClient extends ModelClient {
  static async create(options = {}) {
    const client = new PiClient(options);
    const info = await client._rpc('info', {}, { timeoutS: 30.0 });
    client.provider = pyStr(pyOr(pyGet(info, 'provider'), client._config.provider || '', ''));
    client.model = pyStr(pyOr(pyGet(info, 'model'), client._config.model || '', ''));
    client.contextWindow = pyInt(pyOr(pyGet(info, 'context_window'), 0));
    return client;
  }

  /** `createRuntime(config)` replaces the worker's `createPiWorkerRuntime` (tests). */
  constructor({
    provider = '', model = '', apiKey = '', baseUrl = '', piAccountsDir = '', effort = 0.0, timeoutS = 240.0, createRuntime = null,
  } = {}) {
    super();
    this.backend = 'pi';
    this.guidedDecoding = false;
    this.effort = pyFloatOf(pyOr(effort, 0.0));
    this.timeoutS = pyMax2(5.0, pyFloatOf(timeoutS));
    this.provider = '';
    this._runtime = null;
    this._queue = Promise.resolve();
    this._createRuntime = createRuntime;
    // The worker process runs in the service directory: relative account directories resolve there.
    const inService = (p) => (p && !path.isAbsolute(p) ? path.resolve(SERVICE_DIR, p) : p);
    const envDir = pyStrip(process.env.SOURCEMEDIC_PI_ACCOUNTS_DIR || process.env.VITAMIN_PI_ACCOUNTS_DIR || '');
    const config = {};
    const put = (key, value) => {
      const v = pyStrip(pyStr(pyOr(value, '')));
      if (v) config[key] = v;
    };
    put('provider', provider);
    put('model', model);
    put('api_key', apiKey);
    put('base_url', baseUrl);
    put('pi_accounts_dir', inService(pyStrip(pyStr(pyOr(piAccountsDir, '')))) || inService(envDir));
    this._config = config;
  }

  async _ensureRuntime(method) {
    if (!this._runtime) {
      const create = this._createRuntime || (await loadPiWorker()).createPiWorkerRuntime;
      this._runtime = Promise.resolve(create({ ...this._config }));
      this._runtime.catch(() => {});
    }
    try {
      return await this._runtime;
    } catch (error) {
      this._runtime = null; // the worker exited; the next call starts it again
      throw new Error(`Pi inference ${pyRepr(method)} failed: ${String(error?.message || error)}`);
    }
  }

  _rpc(method, params, { timeoutS }) {
    const run = async () => {
      let timer = null;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new ModelTimeoutError(`Pi inference ${pyRepr(method)} timed out`)), Math.max(1.0, timeoutS) * 1000);
      });
      const call = (async () => {
        const runtime = await this._ensureRuntime(method);
        let result;
        try {
          if (method === 'info') result = runtime.info();
          else if (method === 'complete') result = await runtime.complete(viaJson(params));
          else throw new Error(`unknown_method:${method}`);
        } catch (error) {
          throw new Error(String(error?.message || error) || 'pi_inference_failed');
        }
        result = viaJson(result ?? null);
        return isDict(result) ? result : {};
      })();
      try {
        return await Promise.race([call, timeout]);
      } catch (error) {
        if (error instanceof ModelTimeoutError) this._runtime = null; // Python stops the worker
        throw error;
      } finally {
        clearTimeout(timer);
      }
    };
    const next = this._queue.then(run, run);
    this._queue = next.catch(() => {});
    return next;
  }

  async close() {
    this._runtime = null;
  }

  async sampleManifest({
    messages, jsonSchema = null, imagePath = null, temperature = 0.0, maxTokens = 2048, numSamples = 1, topLogprobs = 0, // eslint-disable-line no-unused-vars
  } = {}) {
    const url = imageDataUrl(imagePath);
    if (url) messages = attachToFirstUser(messages, [{ type: 'image_url', image_url: { url } }]);
    const want = Math.max(1, pyInt(numSamples));
    const out = [];
    for (let idx = 0; idx < want; idx++) {
      const res = await this._rpc('complete', {
        messages,
        temperature: pyFloatOf(temperature),
        max_tokens: pyInt(maxTokens),
        effort: this.effort,
        timeout_ms: pyInt(this.timeoutS * 1000),
      }, { timeoutS: this.timeoutS + 10.0 });
      const txt = pyStr(pyOr(pyGet(res, 'text'), ''));
      const [obj, ok] = parseManifestJson(txt);
      const promptTokens = pyInt(pyOr(pyGet(res, 'prompt_tokens'), 0));
      const completionTokens = pyInt(pyOr(pyGet(res, 'completion_tokens'), 0)) || Math.max(1, Math.floor(pyLen(txt) / 4));
      out.push({
        manifest: obj,
        json_ok: ok,
        confidences: {},
        name_logprobs: {},
        symbol_alternatives: {},
        prompt_tokens: idx === 0 ? promptTokens : 0,
        tokens: completionTokens,
        raw: txt,
      });
    }
    return out;
  }
}

/**
 * The client for `backend` (`openai_compat` or `pi`); options a backend does not use are ignored
 * (`provider`, `model`, `checkpoint`, `baseUrl`, `apiKey`, `piAccountsDir`, `effort`, `maxRetries`,
 * `timeoutS`, `tinkerTimeoutS`). Called as `makeModelClient({backend, ...})` or
 * `makeModelClient(backend, {...})`. Async: the OpenAI-compatible client may ask the server for its
 * model and the Pi client loads its provider first.
 */
export async function makeModelClient(backendOrOptions, maybeOptions = {}) {
  const options = typeof backendOrOptions === 'string' || backendOrOptions === null || backendOrOptions === undefined
    ? { ...maybeOptions, backend: backendOrOptions }
    : { ...backendOrOptions };
  const { backend, ...rest } = options;
  const name = pyStrip(pyStr(pyOr(backend, ''))).toLowerCase();
  if (name === 'openai_compat') return OpenAICompatClient.create(rest);
  if (name === 'pi') return PiClient.create(rest);
  if (name === 'tinker') {
    throw new Error(
      "The 'tinker' backend needs the Python SourceMedic service (Tinker's SamplingClient and cookbook renderer "
      + "are Python-only): run `python3 scripts/server.py --backend tinker`, or use 'openai_compat' or 'pi' here.",
    );
  }
  throw new Error(
    `Unsupported backend ${pyRepr(backend ?? null)}: use 'openai_compat' (vLLM, SGLang, llama.cpp, Ollama, Gemini, OpenAI `
    + "or any OpenAI-compatible server, with baseUrl), 'pi' (Vitamin's Pi provider accounts, e.g. Claude, "
    + "ChatGPT, Copilot), or 'tinker' (Python service only)",
  );
}
