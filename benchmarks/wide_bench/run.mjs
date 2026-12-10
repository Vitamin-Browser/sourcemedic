#!/usr/bin/env node
/**
 * Wide Bench Runner & Multi-Harness Evaluator
 *
 * Compares:
 *   - sourcemedic            (Whole-bundle structural restoration + verifier/repair loop)
 *   - pi                     (Upgraded Pi Coding Agent + ./tools/ AST/deobf/sourcemap/verify CLI toolkit)
 *   - opencode               (Upgraded OpenCode + isolated sandbox + ./tools/ AST/deobf/sourcemap/verify CLI toolkit)
 *   - sourcemedic-normalized (Deterministic Layer-1 lifted baseline, 0 LLM tokens)
 *
 * Across 20 diverse webapps and 14 compiler/obfuscation profiles (272 full matrix cases, 42-case stratified wide slice).
 */
import { spawn } from 'node:child_process';
import { appendFile, copyFile, cp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { buildOracle, gradeMap } from './grade.mjs';
import { checkChromeParity, launchParityBrowser } from './chrome_parity.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO = resolve(HERE, '../..');
const DEFAULT_CORPUS = resolve(REPO, '.local/wide-bench-corpus');
const TOOLS_SRC = resolve(HERE, 'agent_tools');
const TOOLS_BIN = '/tmp/harness-eval-tools/node_modules/.bin';
const SERVICE_NODE_MODULES = resolve(REPO, 'service/node_modules');

function buildUpgradedAgentPrompt(filename) {
  return [
    `Reverse-engineer the shipped browser JavaScript file \`${filename}\` (HTML context in \`index.html\`) and emit a **byte-accurate, validated Source Map v3** at \`${filename}.map\`.`,
    ``,
    `You have a dedicated reverse-engineering CLI toolkit installed in \`./tools/\` (see \`tools/TOOLS.md\`). Use this exact fast workflow instead of dumping minified code raw or writing VLQ encoders by hand:`,
    ``,
    `1. **Deobfuscate & format into \`work.js\`:**`,
    `   \`node tools/deobfuscate.mjs ${filename} --out work.js --out-map work.js.map\``,
    `   (Automatically runs \`webcrack\` on string arrays / RC4 / CFF / self-defending obfuscation and formats cleanly. NEVER modify \`${filename}\` itself.)`,
    ``,
    `2. **Inspect structure & HTML/DOM clues without flooding context:**`,
    `   \`node tools/inspect-bundle.mjs work.js --html index.html\``,
    `   Then inspect functions incrementally using \`--fn fn1,fn2\` or \`--chunk 1/3\` as needed.`,
    ``,
    `3. **Recover semantic names cleanly via \`renames.json\` + \`tools/emit-map.mjs\`:**`,
    `   Create \`renames.json\` restoring meaningful domain names (functions, parameters, locals, and safe minified/webpack internal property keys like \`o.A\` or 1-char fields on internal objects — keeping DOM/builtin/wire keys intact):`,
    `   \`\`\`json`,
    `   {`,
    `     "virtualPath": "src/${filename}",`,
    `     "globalBindings": { "minifiedName": "meaningfulDomainName" },`,
    `     "scopedRenames": { "oldFn": { "restoredName": "clearFnName", "params": { "a": "paramName" }, "locals": { "b": "localName" } } },`,
    `     "properties": { "A": "exportedHelperName" }`,
    `   }`,
    `   \`\`\``,
    `   Then build the Source Map v3 cleanly:`,
    `   \`node tools/emit-map.mjs --shipped ${filename} --work work.js --renames renames.json --out-map ${filename}.map\``,
    ``,
    `4. **Verify before finishing (fix any errors reported!):**`,
    `   \`node tools/verify-map.mjs ${filename} ${filename}.map\``,
    `   Confirm \`ok: true\`, \`mismatchCount: 0\`, \`parseErrors: []\`, and \`runtimeLoadOk: true\` before giving your final summary.`,
  ].join('\n');
}

function runSubprocess(cmd, args, { cwd, env, timeoutMs }) {
  return new Promise((resolvePromise) => {
    const t0 = Date.now();
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (d) => { if (stdout.length < 256000) stdout += d.toString(); });
    child.stderr.on('data', (d) => { if (stderr.length < 64000) stderr += d.toString(); });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 3000);
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolvePromise({ code: timedOut ? 124 : (code ?? 1), timedOut, wall_ms: Date.now() - t0, stdout, stderr });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolvePromise({ code: 1, timedOut: false, wall_ms: Date.now() - t0, stdout, stderr: err.message });
    });
  });
}

async function fetchProxyStats(proxyUrl, tag) {
  if (!proxyUrl) return { calls: 0, prompt_tokens: 0, completion_tokens: 0, errors: 0 };
  try {
    const r = await fetch(`${proxyUrl}/stats`);
    const all = await r.json();
    return all[tag] || { calls: 0, prompt_tokens: 0, completion_tokens: 0, errors: 0 };
  } catch {
    return { calls: 0, prompt_tokens: 0, completion_tokens: 0, errors: 0 };
  }
}

function parsePiJsonUsage(stdout) {
  let calls = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  for (const line of stdout.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const ev = JSON.parse(line);
      if (ev.type === 'message_end' && ev.message?.role === 'assistant') {
        calls++;
        const u = ev.message.usage || {};
        promptTokens += Number(u.input || 0) + Number(u.cacheRead || 0);
        completionTokens += Number(u.output || 0);
      }
    } catch {}
  }
  return { calls, prompt_tokens: promptTokens, completion_tokens: completionTokens };
}

function parseOpenCodeJsonUsage(stdout) {
  let calls = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  for (const line of stdout.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const ev = JSON.parse(line);
      if (ev.type === 'step_finish') {
        calls++;
        const t = ev.part?.tokens || {};
        promptTokens += Number(t.input || 0) + Number(t.cache?.read || 0);
        completionTokens += Number(t.output || 0) + Number(t.reasoning || 0);
      }
    } catch {}
  }
  return { calls, prompt_tokens: promptTokens, completion_tokens: completionTokens };
}

async function runSourceMedic({ smUrl, item, mode = 'recovered', clusterMode = '', timeoutMs = 300000, browser = null }) {
  const t0 = Date.now();
  try {
    const isMultiAsset = Array.isArray(item.multiAssets) && item.multiAssets.length > 1;
    const payload = isMultiAsset
      ? {
          assets: item.multiAssets.map((a) => ({ code: a.shippedCode, filename: a.asset })),
          page: { html: item.html },
          ...(item.screenshotDataUrl ? { screenshot_data_url: item.screenshotDataUrl } : {}),
          ...(clusterMode ? { cluster_mode: clusterMode } : {}),
          mode,
        }
      : {
          code: item.shippedCode,
          filename: item.asset,
          page: { html: item.html },
          ...(item.screenshotDataUrl ? { screenshot_data_url: item.screenshotDataUrl } : {}),
          ...(clusterMode ? { cluster_mode: clusterMode } : {}),
          mode,
        };
    const resp = await fetch(`${smUrl}/v1/map`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const wall_ms = Date.now() - t0;
    const data = await resp.json();
    let outputMap = null;
    let recoveredMapsByAsset = null;
    let matchedResult = data;
    if (resp.ok && data) {
      const appList = Array.isArray(data.results) ? data.results : (Array.isArray(data.assets) ? data.assets : null);
      if (isMultiAsset && appList) {
        recoveredMapsByAsset = {};
        for (const a of appList) {
          if (a?.filename && a?.source_map) recoveredMapsByAsset[a.filename] = a.source_map;
        }
        matchedResult = appList.find((a) => a?.filename === item.asset) || appList[0] || data;
        outputMap = recoveredMapsByAsset[item.asset] || matchedResult?.source_map || null;
      } else if (data.ok) {
        outputMap = data.source_map || null;
      }
    }
    const grade = gradeMap({ shippedCode: item.shippedCode, oracle: item.oracle, outputMap });
    let chromeParity = null;
    if (browser && outputMap && item.chromeTestable !== false) {
      chromeParity = await checkChromeParity(
        isMultiAsset && recoveredMapsByAsset
          ? {
              browser,
              html: item.html,
              shippedAssets: Object.fromEntries(item.multiAssets.map((a) => [a.asset, a.shippedCode])),
              recoveredMaps: recoveredMapsByAsset,
            }
          : {
              browser,
              html: item.html,
              assetName: item.asset,
              shippedCode: item.shippedCode,
              outputMap,
            },
      );
    }
    const stats = matchedResult?.stats || data?.stats || {};
    const promptToks = stats.prompt_tokens ?? data?.stats?.prompt_tokens ?? 0;
    const compToks = stats.tokens ?? data?.stats?.tokens ?? 0;
    return {
      harness: mode === 'normalized' ? 'sourcemedic-normalized' : 'sourcemedic',
      case_id: item.caseId,
      family: item.family,
      split: item.split,
      framework: item.framework || null,
      profile: item.profile,
      asset: item.asset,
      bytes: item.shippedCode.length,
      wall_ms,
      exit_code: resp.ok ? 0 : resp.status,
      timed_out: false,
      error: (resp.ok && outputMap) ? null : (matchedResult?.error || data?.error || `http_${resp.status}`),
      origin: matchedResult?.origin || data?.origin || null,
      model_calls: stats.model_calls ?? data?.stats?.model_calls ?? 0,
      repair_calls: stats.repair_calls ?? data?.stats?.repair_calls ?? 0,
      prompt_tokens: promptToks,
      completion_tokens: compToks,
      total_tokens: promptToks + compToks,
      verification: matchedResult?.verification || data?.verification || null,
      properties_renamed: stats.properties_renamed ?? 0,
      dom_triggers: stats.dom_triggers ?? 0,
      deobfuscated: Boolean(stats.deobfuscated ?? data?.deobfuscated),
      chrome_parity: chromeParity,
      grade,
    };
  } catch (err) {
    const grade = gradeMap({ shippedCode: item.shippedCode, oracle: item.oracle, outputMap: null });
    return {
      harness: mode === 'normalized' ? 'sourcemedic-normalized' : 'sourcemedic',
      case_id: item.caseId,
      family: item.family,
      split: item.split,
      framework: item.framework || null,
      profile: item.profile,
      asset: item.asset,
      bytes: item.shippedCode.length,
      wall_ms: Date.now() - t0,
      exit_code: 1,
      timed_out: /timeout|abort/i.test(err.message),
      error: err.message,
      origin: null,
      model_calls: 0,
      repair_calls: 0,
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
      verification: null,
      properties_renamed: 0,
      dom_triggers: 0,
      deobfuscated: false,
      chrome_parity: null,
      grade,
    };
  }
}

async function prepareUpgradedWorkdir(workRoot, tag, item) {
  const workDir = join(workRoot, tag);
  await rm(workDir, { recursive: true, force: true });
  await mkdir(workDir, { recursive: true });
  await writeFile(join(workDir, item.asset), item.shippedCode, 'utf8');
  await writeFile(join(workDir, 'index.html'), item.html, 'utf8');
  await cp(TOOLS_SRC, join(workDir, 'tools'), { recursive: true });
  await symlink(SERVICE_NODE_MODULES, join(workDir, 'node_modules'));
  // Place AGENTS.md concisely in workDir referencing tools/TOOLS.md
  await copyFile(join(TOOLS_SRC, 'TOOLS.md'), join(workDir, 'AGENTS.md'));
  return workDir;
}

async function readProducedMap(workDir, asset) {
  for (const p of [
    join(workDir, `${asset}.map`),
    join(workDir, `${basename(asset, '.js')}.map`),
    join(workDir, 'sourcemap.json'),
    join(workDir, 'source-map.json'),
  ]) {
    if (!existsSync(p)) continue;
    try { return JSON.parse(await readFile(p, 'utf8')); } catch {}
  }
  return null;
}

async function runPi({ modelProvider, modelId, proxyUrl, workRoot, item, timeoutMs = 300000 }) {
  const tag = `pi__${item.caseId}__${item.asset.replace(/[^\w.-]/g, '_')}`;
  const workDir = await prepareUpgradedWorkdir(workRoot, tag, item);
  const agentDir = join(workRoot, `${tag}_agent`);
  await rm(agentDir, { recursive: true, force: true });
  await mkdir(agentDir, { recursive: true });

  const env = { ...process.env, PWD: workDir, PI_CODING_AGENT_DIR: agentDir };
  let providerArg = modelProvider;
  let modelArg = modelId;

  if (modelProvider === 'tinker') {
    env.PI_OFFLINE = '1';
    await writeFile(join(agentDir, 'models.json'), JSON.stringify({
      providers: {
        tinker: {
          baseUrl: `${proxyUrl}/v1`,
          api: 'openai-completions',
          apiKey: tag,
          compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
          models: [{
            id: modelId || 'inkling-2-mini',
            name: 'Inkling-2-Mini (Tinker)',
            reasoning: true,
            input: ['text'],
            contextWindow: 65536,
            maxTokens: 8192,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          }],
        },
      },
    }, null, 2));
  } else if (modelProvider === 'google') {
    const geminiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';
    if (!geminiKey) throw new Error('GEMINI_API_KEY is required for google provider');
    env.GEMINI_API_KEY = geminiKey;
    await writeFile(join(agentDir, 'models.json'), JSON.stringify({
      providers: {
        google: {
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          api: 'google-generative-ai',
          apiKey: geminiKey,
          models: [{
            id: modelId || 'gemini-4-hydrogen',
            name: modelId || 'gemini-4-hydrogen',
            reasoning: true,
            input: ['text', 'image'],
            contextWindow: 1048576,
            maxTokens: 32768,
            cost: { input: 1.5, output: 7.5, cacheRead: 0, cacheWrite: 0 },
          }],
        },
      },
    }, null, 2));
  }

  const before = modelProvider === 'tinker' ? await fetchProxyStats(proxyUrl, tag) : null;
  const prompt = buildUpgradedAgentPrompt(item.asset);
  const res = await runSubprocess(
    join(TOOLS_BIN, 'pi'),
    [
      '-p', '--mode', 'json', '--no-session', '--no-extensions', '--no-skills',
      '--provider', providerArg, '--model', modelArg,
      prompt,
    ],
    { cwd: workDir, env, timeoutMs },
  );
  const after = modelProvider === 'tinker' ? await fetchProxyStats(proxyUrl, tag) : null;
  const jsonUsage = parsePiJsonUsage(res.stdout);
  const outputMap = await readProducedMap(workDir, item.asset);
  const grade = gradeMap({ shippedCode: item.shippedCode, oracle: item.oracle, outputMap });

  const calls = after ? (after.calls - before.calls) : jsonUsage.calls;
  const pToks = after ? (after.prompt_tokens - before.prompt_tokens) : jsonUsage.prompt_tokens;
  const cToks = after ? (after.completion_tokens - before.completion_tokens) : jsonUsage.completion_tokens;

  return {
    harness: 'pi',
    case_id: item.caseId,
    family: item.family,
    split: item.split,
    profile: item.profile,
    asset: item.asset,
    bytes: item.shippedCode.length,
    wall_ms: res.wall_ms,
    exit_code: res.code,
    timed_out: res.timedOut,
    error: res.timedOut ? 'timeout' : (res.code !== 0 ? (res.stderr.trim().slice(-200) || `exit_${res.code}`) : null),
    model_calls: calls,
    prompt_tokens: pToks,
    completion_tokens: cToks,
    total_tokens: pToks + cToks,
    grade,
  };
}

async function runOpenCode({ modelProvider, modelId, proxyUrl, workRoot, item, timeoutMs = 300000 }) {
  const tag = `opencode__${item.caseId}__${item.asset.replace(/[^\w.-]/g, '_')}`;
  const workDir = await prepareUpgradedWorkdir(workRoot, tag, item);
  const xdgConfig = join(workDir, '.xdg-config');
  const xdgData = join(workDir, '.xdg-data');
  const xdgState = join(workDir, '.xdg-state');
  await mkdir(xdgConfig, { recursive: true });
  await mkdir(xdgData, { recursive: true });
  await mkdir(xdgState, { recursive: true });

  let ocConfig;
  let fullModel;
  if (modelProvider === 'tinker') {
    fullModel = `tinker/${modelId || 'inkling-2-mini'}`;
    ocConfig = {
      $schema: 'https://opencode.ai/config.json',
      provider: {
        tinker: {
          npm: '@ai-sdk/openai-compatible',
          name: 'Tinker Local',
          options: { baseURL: `${proxyUrl}/v1`, apiKey: tag },
          models: {
            [modelId || 'inkling-2-mini']: {
              name: modelId || 'inkling-2-mini',
              limit: { context: 65536, output: 8192 },
            },
          },
        },
      },
    };
  } else if (modelProvider === 'google') {
    const geminiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';
    if (!geminiKey) throw new Error('GEMINI_API_KEY is required for google provider');
    fullModel = `google/${modelId || 'gemini-4-hydrogen'}`;
    ocConfig = {
      $schema: 'https://opencode.ai/config.json',
      provider: {
        google: {
          npm: '@ai-sdk/openai-compatible',
          name: 'Google Gemini API',
          options: { baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai', apiKey: geminiKey },
          models: {
            [modelId || 'gemini-4-hydrogen']: {
              name: modelId || 'gemini-4-hydrogen',
              limit: { context: 1048576, output: 32768 },
            },
          },
        },
      },
    };
  }
  await writeFile(join(workDir, 'opencode.json'), JSON.stringify(ocConfig, null, 2));

  const before = modelProvider === 'tinker' ? await fetchProxyStats(proxyUrl, tag) : null;
  const prompt = buildUpgradedAgentPrompt(item.asset);
  const res = await runSubprocess(
    join(TOOLS_BIN, 'opencode'),
    ['run', '--dir', workDir, '--pure', '--auto', '--format', 'json', '--title', item.caseId, '-m', fullModel, prompt],
    {
      cwd: workDir,
      // Isolate HOME + XDG dirs so opencode does not load personal ~/.claude/skills bloat into every prompt
      env: { ...process.env, PWD: workDir, HOME: workDir, XDG_CONFIG_HOME: xdgConfig, XDG_DATA_HOME: xdgData, XDG_STATE_HOME: xdgState },
      timeoutMs,
    },
  );
  const after = modelProvider === 'tinker' ? await fetchProxyStats(proxyUrl, tag) : null;
  const jsonUsage = parseOpenCodeJsonUsage(res.stdout);
  const outputMap = await readProducedMap(workDir, item.asset);
  const grade = gradeMap({ shippedCode: item.shippedCode, oracle: item.oracle, outputMap });

  const calls = after ? (after.calls - before.calls) : jsonUsage.calls;
  const pToks = after ? (after.prompt_tokens - before.prompt_tokens) : jsonUsage.prompt_tokens;
  const cToks = after ? (after.completion_tokens - before.completion_tokens) : jsonUsage.completion_tokens;

  return {
    harness: 'opencode',
    case_id: item.caseId,
    family: item.family,
    split: item.split,
    profile: item.profile,
    asset: item.asset,
    bytes: item.shippedCode.length,
    wall_ms: res.wall_ms,
    exit_code: res.code,
    timed_out: res.timedOut,
    error: res.timedOut ? 'timeout' : (res.code !== 0 ? (res.stderr.trim().slice(-200) || `exit_${res.code}`) : null),
    model_calls: calls,
    prompt_tokens: pToks,
    completion_tokens: cToks,
    total_tokens: pToks + cToks,
    grade,
  };
}

async function runPool(tasks, concurrency, fn) {
  const results = new Array(tasks.length);
  let next = 0;
  async function worker() {
    while (next < tasks.length) {
      const i = next++;
      results[i] = await fn(tasks[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
  return results;
}

function summarize(rows, profileList) {
  const byGroup = (list) => {
    if (!list.length) return null;
    const n = list.length;
    const avg = (fn) => list.reduce((s, r) => s + fn(r), 0) / n;
    const sum = (fn) => list.reduce((s, r) => s + fn(r), 0);
    const totalGrounded = sum((r) => r.grade.grounded);
    const totalMapped = sum((r) => r.grade.mapped_grounded);
    const totalRenamed = sum((r) => r.grade.renamed);
    const totalExact = sum((r) => r.grade.exact);
    const totalProps = sum((r) => r.grade.grounded_props || 0);
    const totalPropsRenamed = sum((r) => r.grade.renamed_props || 0);
    const totalUniqProps = sum((r) => r.grade.unique_prop_families || 0);
    const microF1 = totalGrounded ? sum((r) => r.grade.subtoken_f1 * r.grade.grounded) / totalGrounded : 0;
    const microVerifiedF1 = totalGrounded ? sum((r) => r.grade.verified_subtoken_f1 * r.grade.grounded) / totalGrounded : 0;
    const microVerifiedSoftF1 = totalGrounded
      ? sum((r) => (r.grade.verified_soft_subtoken_f1 ?? r.grade.verified_subtoken_f1) * r.grade.grounded) / totalGrounded
      : 0;
    const microPropF1 = totalProps ? sum((r) => (r.grade.prop_subtoken_f1 || 0) * (r.grade.grounded_props || 0)) / totalProps : 0;
    const microSoftPropF1 = totalProps
      ? sum((r) => (r.grade.verified_soft_prop_subtoken_f1 ?? r.grade.prop_subtoken_f1 ?? 0) * (r.grade.grounded_props || 0)) / totalProps
      : 0;
    const microUniqPropF1 = totalUniqProps
      ? sum((r) => (r.grade.unique_prop_subtoken_f1 || 0) * (r.grade.unique_prop_families || 0)) / totalUniqProps
      : 0;
    const chromeTested = list.filter((r) => r.chrome_parity && typeof r.chrome_parity.ok === 'boolean');
    return {
      assets: n,
      produced_map_rate: avg((r) => (r.grade.produced_map ? 1 : 0)),
      strict_valid_rate: avg((r) => (r.grade.strict_valid ? 1 : 0)),
      structural_valid_rate: avg((r) => (r.grade.structural_valid ? 1 : 0)),
      sources_parseable_rate: avg((r) => (r.grade.sources_parseable ? 1 : 0)),
      runtime_load_ok_rate: avg((r) => (r.grade.runtime_load_ok ? 1 : 0)),
      runtime_load_parity_rate: avg((r) => ((r.grade.runtime_load_parity ?? r.grade.runtime_load_ok) ? 1 : 0)),
      chrome_parity_tested: chromeTested.length,
      chrome_parity_rate: chromeTested.length ? chromeTested.filter((r) => r.chrome_parity.ok).length / chromeTested.length : null,
      mean_token_coverage: avg((r) => r.grade.token_coverage),
      mean_identifier_coverage: avg((r) => r.grade.identifier_coverage),
      grounded_bindings: totalGrounded,
      mapped_grounded_rate: totalGrounded ? totalMapped / totalGrounded : 0,
      rename_coverage: totalGrounded ? totalRenamed / totalGrounded : 0,
      exact_match: totalGrounded ? totalExact / totalGrounded : 0,
      micro_subtoken_f1: microF1,
      micro_verified_subtoken_f1: microVerifiedF1,
      micro_verified_soft_subtoken_f1: microVerifiedSoftF1,
      vf1_given_renamed: totalRenamed ? (microVerifiedF1 * totalGrounded) / totalRenamed : 0,
      grounded_props: totalProps,
      prop_rename_coverage: totalProps ? totalPropsRenamed / totalProps : 0,
      micro_prop_subtoken_f1: microPropF1,
      micro_soft_prop_subtoken_f1: microSoftPropF1,
      prop_f1_given_renamed: totalPropsRenamed ? (microPropF1 * totalProps) / totalPropsRenamed : 0,
      unique_prop_families: totalUniqProps,
      micro_unique_prop_subtoken_f1: microUniqPropF1,
      collision_count: sum((r) => r.grade.collision_count || 0),
      mean_wall_s: avg((r) => r.wall_ms / 1000),
      mean_model_calls: avg((r) => r.model_calls || 0),
      mean_prompt_tokens: avg((r) => r.prompt_tokens || 0),
      mean_completion_tokens: avg((r) => r.completion_tokens || 0),
      mean_total_tokens: avg((r) => r.total_tokens || 0),
      timeouts: sum((r) => (r.timed_out ? 1 : 0)),
      zero_token_assets: sum((r) => ((r.completion_tokens || 0) === 0 && r.harness !== 'sourcemedic-normalized' ? 1 : 0)),
      repair_calls: sum((r) => r.repair_calls || 0),
      rename_check_passed: sum((r) => ((r.verification || {}).rename_check === 'passed' ? 1 : 0)),
      units_by_tier: list.reduce((acc, r) => {
        for (const [k, v] of Object.entries((r.verification || {}).units || {})) acc[k] = (acc[k] || 0) + v;
        return acc;
      }, {}),
    };
  };

  const harnesses = [...new Set(rows.map((r) => r.harness))];
  const out = {};
  for (const h of harnesses) {
    const hRows = rows.filter((r) => r.harness === h);
    const profiles = {};
    for (const p of profileList) {
      const pRows = hRows.filter((r) => r.profile === p);
      if (pRows.length) profiles[p] = byGroup(pRows);
    }
    const splits = {};
    for (const s of [...new Set(hRows.map((r) => r.split))]) {
      const sRows = hRows.filter((r) => r.split === s);
      if (sRows.length) splits[s] = byGroup(sRows);
    }
    const frameworks = {};
    for (const fw of [...new Set(hRows.map((r) => r.framework).filter(Boolean))]) {
      const fRows = hRows.filter((r) => r.framework === fw);
      if (fRows.length) frameworks[fw] = byGroup(fRows);
    }
    out[h] = {
      overall: byGroup(hRows),
      by_profile: profiles,
      by_split: splits,
      ...(Object.keys(frameworks).length ? { by_framework: frameworks } : {}),
    };
  }
  return out;
}

const { values: flags } = parseArgs({
  options: {
    corpus: { type: 'string', default: DEFAULT_CORPUS },
    out: { type: 'string', default: '/tmp/wide-bench-run' },
    'sm-url': { type: 'string', default: 'http://127.0.0.1:47823' },
    'proxy-url': { type: 'string', default: 'http://127.0.0.1:47999' },
    provider: { type: 'string', default: 'tinker' },
    model: { type: 'string', default: 'inkling-2-mini' },
    harnesses: { type: 'string', default: 'sourcemedic,pi,opencode' },
    slice: { type: 'string', default: 'wide' }, // 'all' (272), 'wide' (42), 'smoke' (14)
    cases: { type: 'string', default: '' },
    concurrency: { type: 'string', default: '3' },
    'timeout-s': { type: 'string', default: '300' },
    'cluster-mode': { type: 'string', default: '' },
    'chrome-parity': { type: 'boolean', default: false },
  },
});

const CORPUS = resolve(flags.corpus);
const outDir = resolve(flags.out);
const workRoot = join(outDir, 'work');
const jsonlPath = join(outDir, 'results.jsonl');
await mkdir(outDir, { recursive: true });

const manifest = JSON.parse(await readFile(join(CORPUS, 'manifest.json'), 'utf8'));
const explicitCases = flags.cases ? new Set(flags.cases.split(',').map((s) => s.trim()).filter(Boolean)) : null;
const sliceSet = explicitCases
  ? explicitCases
  : flags.slice === 'wide'
    ? new Set(manifest.slices.wideIds)
    : flags.slice === 'smoke'
      ? new Set(manifest.slices.smokeIds)
      : null;

const selectedCases = sliceSet ? manifest.cases.filter((c) => sliceSet.has(c.id)) : manifest.cases;
const items = [];
for (const c of selectedCases) {
  const htmlPath = join(CORPUS, 'inputs', c.id, 'index.html');
  const html = existsSync(htmlPath) ? await readFile(htmlPath, 'utf8') : '';
  const shotPath = join(CORPUS, 'inputs', c.id, 'screenshot.png');
  const screenshotDataUrl = existsSync(shotPath)
    ? `data:image/png;base64,${(await readFile(shotPath)).toString('base64')}`
    : null;
  const loadedAssets = [];
  for (const asset of c.assets) {
    const shippedCode = await readFile(join(CORPUS, 'inputs', c.id, asset), 'utf8');
    const oraclePath = join(CORPUS, 'grader', c.family, c.profile, `${asset}.oracle.json`);
    const oracle = JSON.parse(await readFile(oraclePath, 'utf8'));
    loadedAssets.push({ asset, shippedCode, oracle });
  }
  const multiAssets = loadedAssets.length > 1 ? loadedAssets : null;
  for (const la of loadedAssets) {
    items.push({
      caseId: c.id,
      family: c.family,
      split: c.split,
      framework: c.framework || null,
      profile: c.profile,
      asset: la.asset,
      shippedCode: la.shippedCode,
      multiAssets,
      chromeTestable: c.chromeTestable !== false && Boolean(html.trim()),
      html,
      screenshotDataUrl,
      oracle: la.oracle,
    });
  }
}

const harnesses = flags.harnesses.split(',').map((s) => s.trim()).filter(Boolean);
const concurrency = Math.max(1, Number(flags.concurrency) || 3);
const timeoutMs = Math.max(30, Number(flags['timeout-s']) || 300) * 1000;

const completed = new Map();
if (existsSync(jsonlPath)) {
  for (const line of (await readFile(jsonlPath, 'utf8')).split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      completed.set(`${row.harness}|${row.case_id}|${row.asset}`, row);
    } catch {}
  }
}

const jobs = [];
for (const item of items) {
  for (const h of harnesses) {
    const key = `${h}|${item.caseId}|${item.asset}`;
    if (!completed.has(key)) jobs.push({ harness: h, item, key });
  }
}

console.error(`Wide Bench: ${items.length} cases (slice=${flags.slice}, corpus=${CORPUS}), harnesses=[${harnesses.join(',')}], provider=${flags.provider}/${flags.model}, chromeParity=${flags['chrome-parity']}, remaining=${jobs.length}, cached=${completed.size}, conc=${concurrency}`);

const parityBrowser = flags['chrome-parity'] ? await launchParityBrowser() : null;
try {
await runPool(jobs, concurrency, async ({ harness, item, key }) => {
  let row;
  if (harness === 'sourcemedic') {
    row = await runSourceMedic({ smUrl: flags['sm-url'], item, mode: 'recovered', clusterMode: flags['cluster-mode'], timeoutMs: Math.max(timeoutMs, 360000), browser: parityBrowser });
  } else if (harness === 'sourcemedic-normalized') {
    row = await runSourceMedic({ smUrl: flags['sm-url'], item, mode: 'normalized', timeoutMs: 60000, browser: parityBrowser });
  } else if (harness === 'pi') {
    row = await runPi({ modelProvider: flags.provider, modelId: flags.model, proxyUrl: flags['proxy-url'], workRoot, item, timeoutMs });
  } else if (harness === 'opencode') {
    row = await runOpenCode({ modelProvider: flags.provider, modelId: flags.model, proxyUrl: flags['proxy-url'], workRoot, item, timeoutMs });
  } else {
    throw new Error(`Unknown harness: ${harness}`);
  }
  completed.set(key, row);
  await appendFile(jsonlPath, JSON.stringify(row) + '\n');
  const g = row.grade;
  const cp = row.chrome_parity ? ` chrome=${row.chrome_parity.ok ? 'OK' : 'FAIL'}` : '';
  console.error(
    `[${harness.padEnd(20)}] ${item.caseId.padEnd(48)} | ${(row.wall_ms / 1000).toFixed(1)}s | ` +
    `${g.produced_map ? (g.strict_valid ? 'STRICT_OK' : 'INVALID  ') : 'NO_MAP   '} | ` +
    `tok=${(g.token_coverage * 100).toFixed(1)}% id=${(g.identifier_coverage * 100).toFixed(1)}% | ` +
    `ren=${(g.rename_coverage * 100).toFixed(1)}% vF1=${(g.verified_subtoken_f1 * 100).toFixed(1)}% sF1=${((g.verified_soft_subtoken_f1 ?? g.verified_subtoken_f1) * 100).toFixed(1)}% ` +
    `${g.grounded_props ? `propF1=${(g.prop_subtoken_f1 * 100).toFixed(1)}% uPropF1=${((g.unique_prop_subtoken_f1 ?? 0) * 100).toFixed(1)}%` : ''}${cp} | ` +
    `calls=${row.model_calls} pTok=${row.prompt_tokens} cTok=${row.completion_tokens}${row.error ? ` err=${row.error.slice(0, 60)}` : ''}`,
  );
  return row;
});
} finally {
  if (parityBrowser) await parityBrowser.close().catch(() => {});
}

const allRows = [...completed.values()].filter(
  (r) => harnesses.includes(r.harness) && items.some((it) => it.caseId === r.case_id && it.asset === r.asset),
);
const summary = summarize(allRows, manifest.profiles);
await writeFile(join(outDir, 'summary.json'), JSON.stringify({
  slice: flags.slice,
  provider: flags.provider,
  model: flags.model,
  assets: items.length,
  harnesses,
  summary,
}, null, 2) + '\n');
// Per-case rows name corpus cases (some private): kept apart, so summary.json is safe to publish.
await writeFile(join(outDir, 'rows.jsonl'), allRows.map((r) => JSON.stringify(r)).join('\n') + '\n');
console.log(JSON.stringify(summary, null, 2));
