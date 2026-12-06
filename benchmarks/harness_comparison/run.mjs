#!/usr/bin/env node
/**
 * Apples-to-apples agentic harness comparison on the frozen v0 web-app benchmark:
 *   - SourceMedic (base Inkling-2-Mini via Tinker)
 *   - pi          (base Inkling-2-Mini via Tinker OpenAI proxy)
 *   - opencode    (base Inkling-2-Mini via Tinker OpenAI proxy)
 *   - SourceMedic Layer-1 deterministic (`normalized`, 0 LLM tokens)
 *
 * Every harness receives the exact same shipped JS file + page HTML (`index.html`),
 * and is graded identically by `grade.mjs` against the exact shipped bytes and private oracle.
 */
import { spawn } from 'node:child_process';
import { appendFile, cp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { buildOracle, gradeMap } from './grade.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO = resolve(HERE, '../..');
const CORPUS = resolve(REPO, '.local/benchmark-corpus-v0-r2');
const TOOLS_BIN = '/tmp/harness-eval-tools/node_modules/.bin';
const SERVICE_NODE_MODULES = resolve(REPO, 'service/node_modules');

const PILOT_FAMILIES = new Set(['oral-history', 'pottery', 'knitting', 'volunteer']);

function buildAgentPrompt(filename) {
  return [
    `You are reverse-engineering a shipped production JavaScript file (\`${filename}\`) from a web application whose HTML is in \`index.html\`.`,
    ``,
    `Your task:`,
    `1. Read \`${filename}\` and \`index.html\` (use \`index.html\` for UI/DOM context: element IDs, labels, forms, buttons, and domain terminology).`,
    `2. Recover clean, readable, well-named JavaScript source code that preserves the exact runtime behavior of \`${filename}\`:`,
    `   - Deobfuscate (if obfuscated), format cleanly, and lift minified constructs where helpful.`,
    `   - Rename minified/obfuscated functions, parameters, and local variables to clear, descriptive domain names.`,
    `   - Keep all strings, numbers, DOM selectors, APIs, and exported/global behavior intact.`,
    `3. Write a **valid, byte-accurate Source Map v3** JSON file to \`${filename}.map\` with:`,
    `   - \`"version": 3\``,
    `   - \`"file": "${filename}"\` (pointing to the exact shipped \`${filename}\` bytes — do NOT modify \`${filename}\`!)`,
    `   - \`"sources"\`: array of recovered source file path(s), e.g. \`["src/${filename}"]\``,
    `   - \`"sourcesContent"\`: array of the full, syntactically valid recovered JavaScript source string(s)`,
    `   - \`"names"\` and \`"mappings"\`: VLQ mappings aligning the exact line/column token positions in shipped \`${filename}\` (generated) to the corresponding tokens in \`sourcesContent\` (original), so browser DevTools maps stack traces, breakpoints, and renamed identifiers cleanly back to your readable code.`,
    ``,
    `Environment & verification tips:`,
    `- Node.js is available, and \`./node_modules\` already has \`@babel/parser\`, \`@babel/traverse\`, \`@babel/generator\`, \`@jridgewell/gen-mapping\`, \`@jridgewell/trace-mapping\`, \`esbuild\`, and \`terser\`.`,
    `- Writing a small Node.js script to apply AST renames/deobfuscation and emit \`${filename}.map\` with \`@jridgewell/gen-mapping\` (or Babel/token alignment) is strongly recommended over hand-writing VLQ strings.`,
    `- Before finishing, verify that:`,
    `  (a) \`${filename}\` is byte-for-byte unchanged,`,
    `  (b) \`${filename}.map\` parses as valid Source Map v3 with \`@jridgewell/trace-mapping\`,`,
    `  (c) every string in \`sourcesContent\` parses with \`@babel/parser\`, and`,
    `  (d) generated positions in \`${filename}\` map accurately to matching tokens/identifiers in \`sourcesContent\`.`,
  ].join('\n');
}

function runSubprocess(cmd, args, { cwd, env, timeoutMs }) {
  return new Promise((resolvePromise) => {
    const t0 = Date.now();
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (d) => { if (stdout.length < 64000) stdout += d.toString(); });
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
  try {
    const r = await fetch(`${proxyUrl}/stats`);
    const all = await r.json();
    return all[tag] || { calls: 0, prompt_tokens: 0, completion_tokens: 0, errors: 0 };
  } catch {
    return { calls: 0, prompt_tokens: 0, completion_tokens: 0, errors: 0 };
  }
}

async function runSourceMedic({ smUrl, item, mode = 'recovered', timeoutMs = 300000 }) {
  const t0 = Date.now();
  try {
    const resp = await fetch(`${smUrl}/v1/map`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: item.shippedCode,
        filename: item.asset,
        page: { html: item.html },
        mode,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const wall_ms = Date.now() - t0;
    const data = await resp.json();
    const outputMap = resp.ok && data?.ok ? data.source_map : null;
    const grade = gradeMap({ shippedCode: item.shippedCode, oracle: item.oracle, outputMap });
    return {
      harness: mode === 'normalized' ? 'sourcemedic-normalized' : 'sourcemedic',
      case_id: item.caseId,
      family: item.family,
      profile: item.profile,
      asset: item.asset,
      bytes: item.shippedCode.length,
      wall_ms,
      exit_code: resp.ok ? 0 : resp.status,
      timed_out: false,
      error: resp.ok ? null : (data?.error || `http_${resp.status}`),
      origin: data?.origin || null,
      model_calls: data?.stats?.model_calls ?? 0,
      repair_calls: data?.stats?.repair_calls ?? 0,
      prompt_tokens: null,
      completion_tokens: data?.stats?.tokens ?? 0,
      total_tokens: data?.stats?.tokens ?? 0,
      verification: data?.verification || null,
      dom_triggers: data?.stats?.dom_triggers ?? 0,
      deobfuscated: Boolean(data?.stats?.deobfuscated ?? data?.deobfuscated),
      grade,
    };
  } catch (err) {
    const grade = gradeMap({ shippedCode: item.shippedCode, oracle: item.oracle, outputMap: null });
    return {
      harness: mode === 'normalized' ? 'sourcemedic-normalized' : 'sourcemedic',
      case_id: item.caseId,
      family: item.family,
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
      prompt_tokens: null,
      completion_tokens: 0,
      total_tokens: 0,
      verification: null,
      dom_triggers: 0,
      deobfuscated: false,
      grade,
    };
  }
}

async function prepareAgentWorkdir(workRoot, tag, item) {
  const workDir = join(workRoot, tag);
  await rm(workDir, { recursive: true, force: true });
  await mkdir(workDir, { recursive: true });
  await writeFile(join(workDir, item.asset), item.shippedCode, 'utf8');
  await writeFile(join(workDir, 'index.html'), item.html, 'utf8');
  await symlink(SERVICE_NODE_MODULES, join(workDir, 'node_modules'));
  return workDir;
}

async function readProducedMap(workDir, asset) {
  const candidates = [
    join(workDir, `${asset}.map`),
    join(workDir, `${basename(asset, '.js')}.map`),
    join(workDir, 'sourcemap.json'),
    join(workDir, 'source-map.json'),
  ];
  for (const p of candidates) {
    if (!existsSync(p)) continue;
    try {
      return JSON.parse(await readFile(p, 'utf8'));
    } catch { /* keep trying */ }
  }
  return null;
}

async function runPi({ proxyUrl, workRoot, item, timeoutMs = 240000 }) {
  const tag = `pi__${item.caseId}__${item.asset.replace(/[^\w.-]/g, '_')}`;
  const workDir = await prepareAgentWorkdir(workRoot, tag, item);
  const agentDir = join(workRoot, `${tag}_agent`);
  await rm(agentDir, { recursive: true, force: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({
    providers: {
      tinker: {
        baseUrl: `${proxyUrl}/v1`,
        api: 'openai-completions',
        apiKey: tag,
        compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
        models: [{
          id: 'inkling-2-mini',
          name: 'Inkling-2-Mini (Tinker)',
          reasoning: true,
          input: ['text'],
          contextWindow: 65536,
          maxTokens: 20480,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        }],
      },
    },
  }, null, 2));

  const before = await fetchProxyStats(proxyUrl, tag);
  const prompt = buildAgentPrompt(item.asset);
  const res = await runSubprocess(
    join(TOOLS_BIN, 'pi'),
    [
      '-p', '--no-session', '--no-extensions', '--no-skills', '--no-context-files',
      '--provider', 'tinker', '--model', 'inkling-2-mini',
      prompt,
    ],
    {
      cwd: workDir,
      env: { ...process.env, PWD: workDir, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1' },
      timeoutMs,
    },
  );
  const after = await fetchProxyStats(proxyUrl, tag);
  const outputMap = await readProducedMap(workDir, item.asset);
  const grade = gradeMap({ shippedCode: item.shippedCode, oracle: item.oracle, outputMap });

  return {
    harness: 'pi',
    case_id: item.caseId,
    family: item.family,
    profile: item.profile,
    asset: item.asset,
    bytes: item.shippedCode.length,
    wall_ms: res.wall_ms,
    exit_code: res.code,
    timed_out: res.timedOut,
    error: res.timedOut ? 'timeout' : (res.code !== 0 ? (res.stderr.trim().slice(-200) || `exit_${res.code}`) : null),
    model_calls: after.calls - before.calls,
    prompt_tokens: after.prompt_tokens - before.prompt_tokens,
    completion_tokens: after.completion_tokens - before.completion_tokens,
    total_tokens: (after.prompt_tokens - before.prompt_tokens) + (after.completion_tokens - before.completion_tokens),
    grade,
  };
}

async function runOpenCode({ proxyUrl, workRoot, item, timeoutMs = 240000 }) {
  const tag = `opencode__${item.caseId}__${item.asset.replace(/[^\w.-]/g, '_')}`;
  const workDir = await prepareAgentWorkdir(workRoot, tag, item);
  await writeFile(join(workDir, 'opencode.json'), JSON.stringify({
    $schema: 'https://opencode.ai/config.json',
    provider: {
      tinker: {
        npm: '@ai-sdk/openai-compatible',
        name: 'Tinker Local',
        options: { baseURL: `${proxyUrl}/v1`, apiKey: tag },
        models: {
          'inkling-2-mini': {
            name: 'Inkling-2-Mini',
            limit: { context: 65536, output: 20480 },
          },
        },
      },
    },
  }, null, 2));

  const before = await fetchProxyStats(proxyUrl, tag);
  const prompt = buildAgentPrompt(item.asset);
  const xdgData = join(workDir, '.xdg-data');
  const xdgState = join(workDir, '.xdg-state');
  await mkdir(xdgData, { recursive: true });
  await mkdir(xdgState, { recursive: true });
  const res = await runSubprocess(
    join(TOOLS_BIN, 'opencode'),
    ['run', '--dir', workDir, '--pure', '--auto', '-m', 'tinker/inkling-2-mini', prompt],
    {
      cwd: workDir,
      env: { ...process.env, PWD: workDir, XDG_DATA_HOME: xdgData, XDG_STATE_HOME: xdgState },
      timeoutMs,
    },
  );
  const after = await fetchProxyStats(proxyUrl, tag);
  const outputMap = await readProducedMap(workDir, item.asset);
  const grade = gradeMap({ shippedCode: item.shippedCode, oracle: item.oracle, outputMap });

  return {
    harness: 'opencode',
    case_id: item.caseId,
    family: item.family,
    profile: item.profile,
    asset: item.asset,
    bytes: item.shippedCode.length,
    wall_ms: res.wall_ms,
    exit_code: res.code,
    timed_out: res.timedOut,
    error: res.timedOut ? 'timeout' : (res.code !== 0 ? (res.stderr.trim().slice(-200) || `exit_${res.code}`) : null),
    model_calls: after.calls - before.calls,
    prompt_tokens: after.prompt_tokens - before.prompt_tokens,
    completion_tokens: after.completion_tokens - before.completion_tokens,
    total_tokens: (after.prompt_tokens - before.prompt_tokens) + (after.completion_tokens - before.completion_tokens),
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

function summarize(rows) {
  const byGroup = (list) => {
    if (!list.length) return null;
    const n = list.length;
    const avg = (fn) => list.reduce((s, r) => s + fn(r), 0) / n;
    const sum = (fn) => list.reduce((s, r) => s + fn(r), 0);
    const totalGrounded = sum((r) => r.grade.grounded);
    const totalMappedGrounded = sum((r) => r.grade.mapped_grounded);
    const totalRenamed = sum((r) => r.grade.renamed);
    const totalExact = sum((r) => r.grade.exact);
    // Weighted (micro) F1 across all grounded bindings, plus macro average across assets
    const microF1 = totalGrounded ? sum((r) => r.grade.subtoken_f1 * r.grade.grounded) / totalGrounded : 0;
    const microVerifiedF1 = totalGrounded ? sum((r) => r.grade.verified_subtoken_f1 * r.grade.grounded) / totalGrounded : 0;
    return {
      assets: n,
      produced_map_rate: avg((r) => (r.grade.produced_map ? 1 : 0)),
      strict_valid_rate: avg((r) => (r.grade.strict_valid ? 1 : 0)),
      structural_valid_rate: avg((r) => (r.grade.structural_valid ? 1 : 0)),
      sources_parseable_rate: avg((r) => (r.grade.sources_parseable ? 1 : 0)),
      mean_token_coverage: avg((r) => r.grade.token_coverage),
      mean_identifier_coverage: avg((r) => r.grade.identifier_coverage),
      grounded_bindings: totalGrounded,
      mapped_grounded_rate: totalGrounded ? totalMappedGrounded / totalGrounded : 0,
      rename_coverage: totalGrounded ? totalRenamed / totalGrounded : 0,
      exact_match: totalGrounded ? totalExact / totalGrounded : 0,
      micro_subtoken_f1: microF1,
      micro_verified_subtoken_f1: microVerifiedF1,
      macro_subtoken_f1: avg((r) => r.grade.subtoken_f1),
      macro_verified_subtoken_f1: avg((r) => r.grade.verified_subtoken_f1),
      mean_wall_s: avg((r) => r.wall_ms / 1000),
      mean_model_calls: avg((r) => r.model_calls || 0),
      mean_total_tokens: avg((r) => r.total_tokens || 0),
      timeouts: sum((r) => (r.timed_out ? 1 : 0)),
    };
  };

  const harnesses = [...new Set(rows.map((r) => r.harness))];
  const out = {};
  for (const h of harnesses) {
    const hRows = rows.filter((r) => r.harness === h);
    const profiles = {};
    for (const p of ['minified', 'compiled', 'obfuscated']) {
      const pRows = hRows.filter((r) => r.profile === p);
      if (pRows.length) profiles[p] = byGroup(pRows);
    }
    out[h] = { overall: byGroup(hRows), by_profile: profiles };
  }
  return out;
}

const { values: flags } = parseArgs({
  options: {
    out: { type: 'string', default: '/tmp/harness-comparison-run' },
    'sm-url': { type: 'string', default: 'http://127.0.0.1:47823' },
    'proxy-url': { type: 'string', default: 'http://127.0.0.1:47999' },
    harnesses: { type: 'string', default: 'sourcemedic,pi,opencode' },
    slice: { type: 'string', default: 'pilot' }, // 'pilot' (4 apps x 3 profiles = 12 primary), 'primary' (8 apps x 3 = 24), 'all' (33)
    concurrency: { type: 'string', default: '3' },
    'timeout-s': { type: 'string', default: '240' },
    'normalized-all': { type: 'boolean', default: false },
  },
});

const outDir = resolve(flags.out);
const workRoot = join(outDir, 'work');
const jsonlPath = join(outDir, 'results.jsonl');
await mkdir(outDir, { recursive: true });

// Load corpus manifest & build ground-truth oracles
const manifest = JSON.parse(await readFile(join(CORPUS, 'manifest.json'), 'utf8'));
const allItems = [];
for (const c of manifest.cases) {
  const html = await readFile(join(CORPUS, 'inputs', c.id, 'index.html'), 'utf8');
  const assetList = c.assets;
  for (let idx = 0; idx < assetList.length; idx++) {
    const asset = assetList[idx];
    const shippedCode = await readFile(join(CORPUS, 'inputs', c.id, asset), 'utf8');
    const originalCode = await readFile(join(CORPUS, 'grader', c.family, 'original', asset), 'utf8');
    const buildMap = JSON.parse(await readFile(join(CORPUS, 'grader', c.family, c.profile, `${asset}.map`), 'utf8'));
    const oracle = buildOracle(shippedCode, originalCode, buildMap);
    allItems.push({ caseId: c.id, family: c.family, profile: c.profile, asset, isPrimary: idx === 0, shippedCode, html, oracle });
  }
}

// Optionally run Layer-1 normalized baseline across ALL 33 assets (takes ~15s)
if (flags['normalized-all']) {
  console.error(`Running SourceMedic deterministic normalized baseline on all ${allItems.length} assets...`);
  const normRows = await runPool(allItems, 4, (item) => runSourceMedic({ smUrl: flags['sm-url'], item, mode: 'normalized', timeoutMs: 60000 }));
  const normSummary = summarize(normRows);
  await writeFile(join(outDir, 'normalized-all-33.json'), JSON.stringify({ summary: normSummary, rows: normRows }, null, 2) + '\n');
  console.error('Normalized-33 summary:', JSON.stringify(normSummary['sourcemedic-normalized'], null, 2));
}

// Select slice for LLM harness comparison
let items;
if (flags.slice === 'all') items = allItems;
else if (flags.slice === 'primary') items = allItems.filter((x) => x.isPrimary);
else items = allItems.filter((x) => x.isPrimary && PILOT_FAMILIES.has(x.family));

const harnesses = flags.harnesses.split(',').map((s) => s.trim()).filter(Boolean);
const concurrency = Math.max(1, Number(flags.concurrency) || 3);
const timeoutMs = Math.max(30, Number(flags['timeout-s']) || 240) * 1000;

// Load existing completed keys for resume support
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

console.error(`Selected ${items.length} assets x ${harnesses.length} harnesses (${jobs.length} remaining jobs, ${completed.size} cached). Concurrency=${concurrency}.`);

await runPool(jobs, concurrency, async ({ harness, item, key }) => {
  let row;
  if (harness === 'sourcemedic') {
    row = await runSourceMedic({ smUrl: flags['sm-url'], item, mode: 'recovered', timeoutMs: Math.max(timeoutMs, 300000) });
  } else if (harness === 'sourcemedic-normalized') {
    row = await runSourceMedic({ smUrl: flags['sm-url'], item, mode: 'normalized', timeoutMs: 60000 });
  } else if (harness === 'pi') {
    row = await runPi({ proxyUrl: flags['proxy-url'], workRoot, item, timeoutMs });
  } else if (harness === 'opencode') {
    row = await runOpenCode({ proxyUrl: flags['proxy-url'], workRoot, item, timeoutMs });
  } else {
    throw new Error(`Unknown harness: ${harness}`);
  }
  completed.set(key, row);
  await appendFile(jsonlPath, JSON.stringify(row) + '\n');
  const g = row.grade;
  console.error(
    `[${harness.padEnd(11)}] ${item.caseId}/${item.asset} | ${(row.wall_ms / 1000).toFixed(1)}s | ` +
    `map=${g.produced_map ? (g.strict_valid ? 'STRICT_OK' : (g.structural_valid ? 'STRUCT_OK' : 'INVALID')) : 'NONE'} | ` +
    `tokCov=${(g.token_coverage * 100).toFixed(1)}% idCov=${(g.identifier_coverage * 100).toFixed(1)}% | ` +
    `ren=${(g.rename_coverage * 100).toFixed(1)}% F1=${(g.subtoken_f1 * 100).toFixed(1)}% vF1=${(g.verified_subtoken_f1 * 100).toFixed(1)}% | ` +
    `calls=${row.model_calls} tok=${row.total_tokens}${row.error ? ` err=${row.error.slice(0, 60)}` : ''}`,
  );
  return row;
});

const allRows = [...completed.values()].filter(
  (r) => harnesses.includes(r.harness) && items.some((it) => it.caseId === r.case_id && it.asset === r.asset),
);
const summary = summarize(allRows);
await writeFile(join(outDir, 'summary.json'), JSON.stringify({ slice: flags.slice, assets: items.length, harnesses, summary, rows: allRows }, null, 2) + '\n');
console.log(JSON.stringify(summary, null, 2));
