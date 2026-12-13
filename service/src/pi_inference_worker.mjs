#!/usr/bin/env node
/**
 * Persistent NDJSON-over-stdio inference worker for SourceMedic `--backend pi`.
 *
 * Uses `@earendil-works/pi-ai` and Vitamin's shared `pi-accounts` credential directory
 * (default `~/.sliverback/pi-accounts` with `proper-lockfile` locking so OAuth token
 * refreshes are safe alongside a running Vitamin daemon).
 *
 * Protocol (one JSON object per line on stdin -> one JSON object per line on stdout):
 *   -> { id, method: "info" }
 *   <- { id, ok: true, result: { provider, model, model_name, context_window, input, has_account } }
 *   -> { id, method: "complete", params: { messages, temperature?, max_tokens?, effort?, timeout_ms? } }
 *   <- { id, ok: true, result: { text, model, provider, prompt_tokens, completion_tokens, stop_reason } }
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import lockfile from 'proper-lockfile';
import { createModels, getSupportedThinkingLevels } from '@earendil-works/pi-ai/models';
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { registerLazyOAuthFlows } from '@earendil-works/pi-ai/lazy-oauth';

registerLazyOAuthFlows();

const ENDPOINT_PROVIDERS = new Set(['sliverback', 'ollama', 'openai_compat']);
const PREFERRED_ACCOUNT_ORDER = [
  'anthropic', 'openai', 'github-copilot', 'xai', 'kimi-coding', 'google',
  'openai-codex', 'meta', 'zai', 'opencode-go', 'qwen-token-plan-individual',
  'qwen-token-plan', 'xiaomi-token-plan-ams', 'openrouter', 'deepseek', 'mistral', 'groq',
];
// Fast, low-cost defaults matching Vitamin's provider_guide.mjs LIGHT_MODEL table.
const LIGHT_DEFAULTS = {
  anthropic: 'claude-haiku-5-5',
  openai: 'gpt-6-luna',
  'openai-codex': 'gpt-6-luna',
  'github-copilot': 'claude-haiku-5.5',
  google: 'gemini-flash-lite-latest',
  xai: 'grok-4.3',
  meta: 'muse-ember-1.1',
  'kimi-coding': 'kimi-for-coding',
  zai: 'glm-5.3-flash',
  'opencode-go': 'deepseek-v4.1-flash',
  'qwen-token-plan': 'qwen3.8-flash',
  'qwen-token-plan-individual': 'qwen3.8-flash',
  'xiaomi-token-plan-ams': 'mimo-v2.6-flash',
  openrouter: 'deepseek/deepseek-v4.1-flash',
  deepseek: 'deepseek-flash',
  mistral: 'mistral-small-latest',
  groq: 'openai/gpt-oss-20b',
};
const ANTHROPIC_ALIASES = {
  haiku: 'claude-haiku-5-5',
  sonnet: 'claude-sonnet-5-5',
  opus: 'claude-opus-5-5',
};
const ZERO_USAGE = {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error?.code !== 'ENOENT') throw error; return undefined; }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${crypto.randomUUID()}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function defaultHomeDir() {
  return String(process.env.SLIVERBACK_HOME || '').trim() || path.join(os.homedir(), '.sliverback');
}

function resolveAccountsDir(explicitDir) {
  const fromArg = String(explicitDir || '').trim();
  if (fromArg) return path.resolve(fromArg);
  const fromEnv = String(process.env.SOURCEMEDIC_PI_ACCOUNTS_DIR || process.env.VITAMIN_PI_ACCOUNTS_DIR || '').trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(defaultHomeDir(), 'pi-accounts');
}

function resolveCloudConfigPath(accountsDir) {
  if (path.basename(accountsDir) === 'pi-accounts') {
    return path.join(path.dirname(accountsDir), 'cloud.json');
  }
  return path.join(defaultHomeDir(), 'cloud.json');
}

function createCredentialStore(dir, ids) {
  function file(id) {
    if (!ids.has(id)) throw Error(`Unknown Pi provider: ${id}`);
    return path.join(dir, `${id}.json`);
  }
  async function mutate(id, fn) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const target = file(id);
    const release = await lockfile.lock(target, { realpath: false, retries: { retries: 30, minTimeout: 30, maxTimeout: 500 } });
    try { return await fn(target); } finally { await release(); }
  }
  return {
    read: async (id) => (ids.has(id) ? readJson(file(id)) : undefined),
    list: async () => [...ids].flatMap((id) => {
      const credential = readJson(file(id));
      return credential ? [{ providerId: id, type: credential.type }] : [];
    }),
    modify: (id, fn, options) => mutate(id, async (target) => {
      options?.signal?.throwIfAborted();
      const old = readJson(target);
      const next = await fn(old);
      options?.signal?.throwIfAborted();
      if (next !== undefined) {
        next.vitaminAccountId ||= old?.vitaminAccountId || crypto.randomUUID();
        writeJsonAtomic(target, next);
      }
      return next ?? old;
    }),
    delete: (id) => mutate(id, (target) => fs.rmSync(target, { force: true })),
  };
}

function parseDataImageUrl(url) {
  const m = String(url || '').match(/^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i);
  if (!m) return null;
  return { type: 'image', mimeType: m[1].toLowerCase(), data: m[2] };
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (typeof part === 'string' ? part : part?.type === 'text' ? String(part.text || '') : ''))
    .filter(Boolean)
    .join('\n');
}

export function openaiMessagesToPiContext(rawMessages, model) {
  const acceptsImages = Array.isArray(model?.input) && model.input.includes('image');
  const systemParts = [];
  const messages = [];
  const now = Date.now();
  for (const msg of Array.isArray(rawMessages) ? rawMessages : []) {
    if (!msg || typeof msg !== 'object') continue;
    const role = String(msg.role || '');
    if (role === 'system' || role === 'developer') {
      const text = extractText(msg.content);
      if (text) systemParts.push(text);
      continue;
    }
    if (role === 'assistant') {
      const text = extractText(msg.content);
      messages.push({
        role: 'assistant',
        content: text ? [{ type: 'text', text }] : [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: ZERO_USAGE,
        stopReason: 'stop',
        timestamp: now,
      });
      continue;
    }
    if (typeof msg.content === 'string') {
      messages.push({ role: 'user', content: msg.content, timestamp: now });
      continue;
    }
    if (Array.isArray(msg.content)) {
      const parts = [];
      for (const part of msg.content) {
        if (typeof part === 'string') {
          if (part) parts.push({ type: 'text', text: part });
        } else if (part?.type === 'text') {
          if (part.text) parts.push({ type: 'text', text: String(part.text) });
        } else if (part?.type === 'image_url' && acceptsImages) {
          const img = parseDataImageUrl(part.image_url?.url || part.image_url);
          if (img) parts.push(img);
        } else if (part?.type === 'image' && part.data && part.mimeType && acceptsImages) {
          parts.push({ type: 'image', data: String(part.data), mimeType: String(part.mimeType) });
        }
      }
      if (!parts.some((p) => p.type === 'image')) {
        messages.push({ role: 'user', content: parts.map((p) => p.text).join('\n'), timestamp: now });
      } else {
        messages.push({ role: 'user', content: parts, timestamp: now });
      }
    }
  }
  return {
    systemPrompt: systemParts.length ? systemParts.join('\n\n') : undefined,
    messages,
  };
}

function effortToThinkingLevel(effort, model) {
  const eff = Number(effort || 0);
  if (!Number.isFinite(eff) || eff <= 0) return undefined;
  const supported = getSupportedThinkingLevels(model).filter((lvl) => lvl !== 'off');
  if (!supported.length) return undefined;
  const want = eff <= 0.35 ? 'low' : eff <= 0.7 ? 'medium' : 'high';
  if (supported.includes(want)) return want;
  return want === 'low' ? supported[0] : supported[supported.length - 1];
}

function pickDefaultLightModel(providerId, models) {
  const chatModels = models.filter((m) => !m.type || m.type === 'chat');
  if (!chatModels.length) return undefined;
  const preferred = LIGHT_DEFAULTS[providerId];
  if (preferred) {
    const found = chatModels.find((m) => m.id === preferred);
    if (found) return found;
  }
  const usable = chatModels.filter((m) => !m.contextWindow || m.contextWindow >= 128_000);
  const priced = usable
    .filter((m) => Number.isFinite(m.cost?.input) && m.cost.input > 0)
    .sort((a, b) => (a.cost.input + (a.cost.output || 0) / 4) - (b.cost.input + (b.cost.output || 0) / 4));
  return priced[0] || usable[0] || chatModels[0];
}

function resolveModelForProvider(models, providerId, requestedModel) {
  const providerModels = models.getModels(providerId);
  if (!providerModels.length) return undefined;
  const raw = String(requestedModel || '').trim();
  if (!raw || raw.toLowerCase() === 'auto') {
    return pickDefaultLightModel(providerId, providerModels);
  }
  const exact = models.getModel(providerId, raw);
  if (exact) return exact;
  if (providerId === 'anthropic') {
    const alias = ANTHROPIC_ALIASES[raw.toLowerCase()];
    if (alias) {
      const aliased = models.getModel(providerId, alias);
      if (aliased) return aliased;
    }
    const family = raw.toLowerCase();
    if (['haiku', 'sonnet', 'opus'].includes(family)) {
      const matching = providerModels.filter((m) => m.id.includes(`claude-${family}-`));
      if (matching.length) return matching[matching.length - 1];
    }
  }
  return undefined;
}

export async function createPiWorkerRuntime(config = {}) {
  const accountsDir = resolveAccountsDir(config.pi_accounts_dir || config.piAccountsDir);
  const cloudPath = resolveCloudConfigPath(accountsDir);
  const providers = builtinProviders();
  const byId = new Map(providers.map((p) => [p.id, p]));
  const credentials = createCredentialStore(accountsDir, new Set(byId.keys()));
  const noAmbientAuth = process.env.SOURCEMEDIC_PI_NO_AMBIENT_AUTH === '1'
    ? { env: async () => undefined, fileExists: async () => false }
    : undefined;
  const models = createModels({ credentials, ...(noAmbientAuth ? { authContext: noAmbientAuth } : {}) });
  for (const p of providers) models.setProvider(p);

  const storedAccounts = new Set((await credentials.list()).map((a) => a.providerId));
  const cloud = readJson(cloudPath) || {};
  const cloudProvider = typeof cloud.provider === 'string' && !ENDPOINT_PROVIDERS.has(cloud.provider) && byId.has(cloud.provider)
    ? cloud.provider : '';

  let providerId = String(config.provider || '').trim();
  let modelId = String(config.model || '').trim();
  const explicitApiKey = String(config.api_key || config.apiKey || '').trim();
  const baseUrlOverride = String(config.base_url || config.baseUrl || '').trim();

  // Support `provider/model` notation when the prefix is a known Pi provider.
  if (!providerId && modelId.includes('/')) {
    const slash = modelId.indexOf('/');
    const maybeProvider = modelId.slice(0, slash);
    if (byId.has(maybeProvider)) {
      providerId = maybeProvider;
      modelId = modelId.slice(slash + 1);
    }
  }

  // Auto-resolve provider from Vitamin's cloud.json, requested model ID, or stored pi-accounts.
  if (!providerId) {
    if (modelId && modelId.toLowerCase() !== 'auto') {
      if (cloudProvider && resolveModelForProvider(models, cloudProvider, modelId)) {
        providerId = cloudProvider;
      } else {
        for (const id of [...storedAccounts]) {
          if (resolveModelForProvider(models, id, modelId)) {
            providerId = id;
            break;
          }
        }
      }
      if (!providerId) {
        for (const id of PREFERRED_ACCOUNT_ORDER) {
          if (byId.has(id) && resolveModelForProvider(models, id, modelId)) {
            providerId = id;
            break;
          }
        }
      }
      if (!providerId) {
        for (const p of providers) {
          if (resolveModelForProvider(models, p.id, modelId)) {
            providerId = p.id;
            break;
          }
        }
      }
    }
  }
  if (!providerId) {
    if (cloudProvider && (storedAccounts.has(cloudProvider) || explicitApiKey)) {
      providerId = cloudProvider;
    } else {
      providerId = PREFERRED_ACCOUNT_ORDER.find((id) => storedAccounts.has(id))
        || [...storedAccounts][0]
        || cloudProvider
        || '';
    }
  }
  if (!providerId) {
    throw Error(
      `No Pi provider configured. Sign in to a provider in Vitamin Settings → Your AI (stored in ${accountsDir}), `
      + 'or pass --provider <id> (e.g. --provider anthropic --model claude-haiku-5-5).'
    );
  }
  if (!byId.has(providerId)) {
    throw Error(`Unknown Pi provider ${JSON.stringify(providerId)}.`);
  }

  // If model wasn't specified, prefer Vitamin's lightModel (or main model) when using Vitamin's active provider.
  if (!modelId || modelId.toLowerCase() === 'auto') {
    if (providerId === cloudProvider) {
      modelId = String(cloud.lightModel || cloud.model || '').trim();
    }
  }

  let model = resolveModelForProvider(models, providerId, modelId);
  if (!model) {
    throw Error(`Model ${JSON.stringify(modelId || 'auto')} is not available for Pi provider ${JSON.stringify(providerId)}.`);
  }
  if (baseUrlOverride) {
    model = { ...model, baseUrl: baseUrlOverride.replace(/\/+$/, '') };
  }

  const hasAccount = storedAccounts.has(providerId) || Boolean(explicitApiKey);

  return {
    info() {
      return {
        provider: providerId,
        model: model.id,
        model_name: model.name || model.id,
        context_window: Number(model.contextWindow || 0),
        input: Array.isArray(model.input) ? model.input : ['text'],
        has_account: hasAccount,
        accounts_dir: accountsDir,
      };
    },
    async complete(params = {}) {
      const timeoutMs = Math.max(1000, Number(params.timeout_ms || 240_000));
      const signal = AbortSignal.timeout(timeoutMs);
      const context = openaiMessagesToPiContext(params.messages, model);
      const reasoning = effortToThinkingLevel(params.effort, model);
      const options = {
        signal,
        ...(explicitApiKey ? { apiKey: explicitApiKey } : {}),
        ...(Number.isFinite(params.max_tokens) && params.max_tokens > 0 ? { maxTokens: Math.floor(params.max_tokens) } : {}),
        ...(Number.isFinite(params.temperature) ? { temperature: Number(params.temperature) } : {}),
        ...(reasoning ? { reasoning } : {}),
      };
      const message = await models.completeSimple(model, context, options);
      if (message.stopReason === 'error') {
        throw Error(message.errorMessage || `Pi provider ${providerId} declined the request.`);
      }
      const text = (message.content || [])
        .filter((part) => part?.type === 'text')
        .map((part) => part.text || '')
        .join('');
      const usage = message.usage || ZERO_USAGE;
      const promptTokens = Number(usage.input || 0) + Number(usage.cacheRead || 0) + Number(usage.cacheWrite || 0);
      const completionTokens = Number(usage.output || 0);
      return {
        text,
        model: model.id,
        provider: providerId,
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        stop_reason: message.stopReason || 'stop',
      };
    },
  };
}

async function runCli() {
  const args = process.argv.slice(2);
  const cfg = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--provider') cfg.provider = args[++i] || '';
    else if (a === '--model') cfg.model = args[++i] || '';
    else if (a === '--api-key') cfg.api_key = args[++i] || '';
    else if (a === '--base-url') cfg.base_url = args[++i] || '';
    else if (a === '--pi-accounts-dir') cfg.pi_accounts_dir = args[++i] || '';
  }

  let runtime;
  try {
    runtime = await createPiWorkerRuntime(cfg);
  } catch (error) {
    process.stderr.write(`${error?.message || error}\n`);
    process.exit(1);
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch (error) {
      process.stdout.write(`${JSON.stringify({ id: null, ok: false, error: `invalid_json: ${error.message}` })}\n`);
      continue;
    }
    const id = req?.id ?? null;
    try {
      let result;
      if (req.method === 'info') result = runtime.info();
      else if (req.method === 'complete') result = await runtime.complete(req.params || {});
      else throw Error(`unknown_method:${req.method}`);
      process.stdout.write(`${JSON.stringify({ id, ok: true, result })}\n`);
    } catch (error) {
      process.stdout.write(`${JSON.stringify({ id, ok: false, error: String(error?.message || error) })}\n`);
    }
  }
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  runCli().catch((error) => {
    process.stderr.write(`${error?.stack || error}\n`);
    process.exit(1);
  });
}
