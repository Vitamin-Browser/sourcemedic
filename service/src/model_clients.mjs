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

import path from 'node:path';
import { parseClusterJson as parseManifestJson } from './cluster_prompt.mjs';
import { attachToFirstUser } from './guided_schema.mjs';
import {
  isDict, pyFloatOf, pyGet, pyInt, pyLen, pyMax2, pyOr, pyRepr, pyStr, pyStrip,
} from './py_compat.mjs';
import { SERVICE_DIR, imageDataUrl } from './screenshot_image.mjs';
import {
  ContextWindowExceededError,
  DEFAULT_HF_MODEL,
  DEFAULT_RELEASE_MANIFEST,
  ModelClient,
  ModelTimeoutError,
  OPTIONAL_FIELD_STAGES,
  OpenAICompatClient,
  resolveHfModel,
} from './openai_compat_client.mjs';

export {
  ContextWindowExceededError,
  DEFAULT_HF_MODEL,
  DEFAULT_RELEASE_MANIFEST,
  ModelClient,
  ModelTimeoutError,
  OPTIONAL_FIELD_STAGES,
  OpenAICompatClient,
  resolveHfModel,
};

/** The backends this module serves (`tinker` needs the Python service). */
export const BACKENDS = Object.freeze(['openai_compat', 'pi']);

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
