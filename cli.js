#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path, { basename } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { createGunzip } from 'node:zlib';
import { createClient, SourceMedicError } from './index.js';
import { collectFromDirectory, collectFromUrl, loadPriorOutput, mapAssets, writeMapOutput } from './app.js';

const DEFAULT_INDEX_PATH = process.env.SOURCEMEDIC_LIBRARY_INDEX || path.join(homedir(), '.cache', 'sourcemedic', 'library-index.jsonl.gz');

const help = `Usage:
  sourcemedic health
  sourcemedic map <build-dir|url|file.js> -o <out-dir> [options]
  sourcemedic index status [-o <index.jsonl.gz>]
  sourcemedic index build [--default] [--quick] [--fresh] [-o <index.jsonl.gz>] [--package <dir>] [--install <pkg>] [--node-modules <dir>]

map writes, for every script of the app: the script with a sourceMappingURL comment, its .map
(generated file: the shipped script), the recovered readable sources under sources/,
Chrome/Firefox DevTools Local Overrides under devtools-overrides/ (for URLs or when --devtools-overrides
is set), and sourcemedic-report.json. For live URLs, headless Chrome/Chromium is used automatically when
installed to capture dynamically loaded chunks, rendered DOM, API JSON schemas, and a viewport screenshot.

Options for map:
  -o, --output <dir>                 Output directory (required)
      --mode <mode>                  auto (default), native, recovered or normalized
      --cluster-mode <mode>          auto (default), rewrite or rename_manifest
      --verify-parity                Require isolated runtime parity during structural recovery
      --probes <file>                JSON array of {target, args, resultArgs?} function probes
      --harness <file>               JavaScript parity harness
      --screenshot <file>            Viewport screenshot (PNG/JPEG/WebP) for multimodal UI grounding
      --html <file>                  Page HTML file for DOM/event trigger grounding
      --prior <dir>                  Output of an earlier map run: unchanged code keeps its recovery and names
      --no-browser                   Use static HTTP fetch instead of headless Chrome/Chromium for URLs
      --no-inline-scripts            Skip mapping executable inline <script> blocks in HTML
      --devtools-overrides <origin>  Emit devtools-overrides/<host>/<path> for a build dir (automatic for URLs)
      --no-devtools-overrides        Do not emit devtools-overrides/ even for URLs
      --concurrency <n>              Scripts mapped in parallel (default 2)
      --max-assets <n>               Stop collecting after n scripts (default: all of them)
  -q, --quiet                        Do not print progress or errors

Options for index:
  -o, --output <file>                Index path (default ~/.cache/sourcemedic/library-index.jsonl.gz)
      --default                      Index the default ~150 popular packages (used if no --package/--install/--node-modules given)
      --quick                        Build 10 variants per entry point instead of 22
      --fresh                        Rebuild shards from scratch instead of resuming
      --package <dir>                Index a local package directory (repeatable)
      --install <name@ver>           Install and index an npm package (repeatable)
      --node-modules <dir>           Index all packages in a node_modules directory (repeatable)
      --heap-mb <n>                  Per-package worker heap cap in MiB (default 1536)
      --min-free-mb <n>              Minimum free system memory before starting next package

Environment: SOURCEMEDIC_URL (default http://127.0.0.1:47822), SOURCEMEDIC_API_KEY,
SOURCEMEDIC_TIMEOUT_MS (default 120000), SOURCEMEDIC_BROWSER, SOURCEMEDIC_LIBRARY_INDEX.

Exit codes: 0 ok, 1 usage or input error, 2 rejected (HTTP 422), 3 service or transport error.`;

const options = {
  output: { type: 'string', short: 'o' },
  mode: { type: 'string' },
  'cluster-mode': { type: 'string' },
  'verify-parity': { type: 'boolean' },
  probes: { type: 'string' },
  harness: { type: 'string' },
  screenshot: { type: 'string' },
  html: { type: 'string' },
  'no-browser': { type: 'boolean' },
  'no-inline-scripts': { type: 'boolean' },
  'devtools-overrides': { type: 'string' },
  'no-devtools-overrides': { type: 'boolean' },
  concurrency: { type: 'string' },
  'max-assets': { type: 'string' },
  prior: { type: 'string' },
  // index subcommand options
  default: { type: 'boolean' },
  quick: { type: 'boolean' },
  fresh: { type: 'boolean' },
  package: { type: 'string', multiple: true },
  install: { type: 'string', multiple: true },
  'node-modules': { type: 'string', multiple: true },
  'heap-mb': { type: 'string' },
  'min-free-mb': { type: 'string' },
  quiet: { type: 'boolean', short: 'q' },
  help: { type: 'boolean', short: 'h' },
};

class UsageError extends Error {}

function positiveInteger(value, name) {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new UsageError(`${name} must be a positive integer`);
  return n;
}

async function indexStatusCommand(flags) {
  const indexPath = path.resolve(flags.output || DEFAULT_INDEX_PATH);
  let info;
  try {
    info = await stat(indexPath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { text: JSON.stringify({ path: indexPath, exists: false, bytes: 0, entries: 0, packages: 0 }) };
    }
    throw err;
  }
  const stream = indexPath.endsWith('.gz')
    ? createReadStream(indexPath).pipe(createGunzip())
    : createReadStream(indexPath, 'utf8');
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  let entries = 0;
  const pkgs = new Map();
  for await (const line of rl) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      if (rec?.type === 'file') continue;
      entries++;
      const pkg = rec?.package || rec?.pkg || null;
      if (pkg) pkgs.set(pkg, (pkgs.get(pkg) || 0) + 1);
    } catch { /* skip malformed line */ }
  }
  const topPackages = [...pkgs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([name, count]) => ({ name, entries: count }));
  return {
    text: JSON.stringify({
      path: indexPath,
      exists: true,
      bytes: info.size,
      entries,
      packages: pkgs.size,
      top_packages: topPackages,
    }, null, 2),
  };
}

async function indexBuildCommand(flags) {
  const builderScript = path.join(import.meta.dirname, 'service', 'scripts', 'build_library_index.mjs');
  try {
    await stat(builderScript);
  } catch {
    throw new UsageError('`sourcemedic index build` requires a SourceMedic repository checkout containing service/scripts/build_library_index.mjs');
  }
  const args = [builderScript];
  if (flags.output) args.push('-o', flags.output);
  const hasExplicitSource = Boolean(flags.package?.length || flags.install?.length || flags['node-modules']?.length);
  if (flags.default || !hasExplicitSource) args.push('--default');
  if (flags.quick) args.push('--quick');
  if (flags.fresh) args.push('--fresh');
  for (const p of flags.package || []) args.push('--package', p);
  for (const p of flags.install || []) args.push('--install', p);
  for (const p of flags['node-modules'] || []) args.push('--node-modules', p);
  if (flags['heap-mb']) args.push('--heap-mb', String(positiveInteger(flags['heap-mb'], '--heap-mb')));
  if (flags['min-free-mb']) args.push('--min-free-mb', String(positiveInteger(flags['min-free-mb'], '--min-free-mb')));

  const { code, stdout } = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', flags.quiet ? 'ignore' : 'inherit'] });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk.toString('utf8'); });
    child.once('error', reject);
    child.once('close', (exitCode) => resolve({ code: exitCode ?? 1, stdout: out }));
  });
  if (code !== 0) {
    process.exitCode = code === 64 ? 1 : 3;
    throw new Error(`Library index build failed (exit code ${code})`);
  }
  return { text: stdout.trim() || JSON.stringify({ ok: true }) };
}

async function mapCommand(client, target, flags) {
  if (!flags.output) throw new UsageError('map requires -o <out-dir>');
  if (flags.mode && !['auto', 'native', 'recovered', 'normalized'].includes(flags.mode))
    throw new UsageError('--mode must be auto, native, recovered or normalized');
  if (flags['cluster-mode'] && !['auto', 'rewrite', 'rename_manifest'].includes(flags['cluster-mode']))
    throw new UsageError('--cluster-mode must be auto, rewrite or rename_manifest');
  if ((flags.probes || flags.harness) && !flags['verify-parity'])
    throw new UsageError('--probes and --harness require --verify-parity');
  if (flags['devtools-overrides'] && !/^https?:\/\//i.test(flags['devtools-overrides']))
    throw new UsageError('--devtools-overrides must be an http(s):// origin (e.g. https://app.example.com)');

  const maxAssets = positiveInteger(flags['max-assets'], '--max-assets');
  const concurrency = positiveInteger(flags.concurrency, '--concurrency') ?? 2;
  const includeInline = !flags['no-inline-scripts'];
  let collected;
  if (/^https?:\/\//i.test(target)) {
    collected = await collectFromUrl(target, {
      maxAssets,
      includeInline,
      browser: flags['no-browser'] ? false : 'auto',
    });
  } else if ((await stat(target)).isDirectory()) {
    collected = await collectFromDirectory(target, { maxAssets, includeInline });
  } else {
    collected = { assets: [{ path: basename(target), code: await readFile(target, 'utf8') }], skipped: [] };
  }
  if (!collected.assets.length) throw new UsageError(`No scripts found at ${target}`);
  const skippedBy = {};
  for (const s of collected.skipped || []) skippedBy[s.reason] = (skippedBy[s.reason] || 0) + 1;
  for (const [reason, count] of Object.entries(skippedBy)) console.error(`warning: ${count} script(s) not collected (${reason}); see "skipped" in sourcemedic-report.json`);

  const mapOptions = {};
  if (flags.mode) mapOptions.mode = flags.mode;
  if (flags['cluster-mode']) mapOptions.clusterMode = flags['cluster-mode'];
  if (flags['verify-parity']) mapOptions.verifyParity = true;
  if (flags.probes) {
    try { mapOptions.functionProbes = JSON.parse(await readFile(flags.probes, 'utf8')); }
    catch (error) { throw new UsageError(`Cannot read probes from ${flags.probes}: ${error.message}`); }
  }
  if (flags.harness) mapOptions.parityHarness = await readFile(flags.harness, 'utf8');
  if (flags.screenshot) {
    const ext = flags.screenshot.toLowerCase().split('.').pop();
    const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : 'image/png';
    const raw = await readFile(flags.screenshot);
    mapOptions.screenshotDataUrl = `data:${mime};base64,${raw.toString('base64')}`;
  } else if (collected.screenshotDataUrl) {
    mapOptions.screenshotDataUrl = collected.screenshotDataUrl;
  }
  let page = collected.page;
  if (flags.html) {
    const html = await readFile(flags.html, 'utf8');
    page = { ...(page || {}), html };
  }

  let prior;
  if (flags.prior) {
    try { prior = await loadPriorOutput(flags.prior); }
    catch (error) { throw new UsageError(`Cannot read an earlier map run from ${flags.prior}: ${error.message}`); }
  }
  const quiet = flags.quiet;
  const results = await mapAssets(client, collected.assets, {
    concurrency,
    prior,
    options: mapOptions,
    page,
    onResult: (asset, result) => {
      if (!quiet) console.error(result.ok ? `${asset.path}: ${result.origin}, coverage ${result.report?.coverage ?? '?'}`
        : `${asset.path}: failed (${result.error})`);
    },
  });
  if (results.wholePage === false && results.fallbackReason) {
    console.error(`warning: not mapped as one page (${results.fallbackReason}): ${results.fallbackDetail}`);
  }
  const devtoolsOverrides = flags['no-devtools-overrides']
    ? false
    : (flags['devtools-overrides'] || undefined);
  const report = await writeMapOutput(flags.output, collected.assets, results, {
    target,
    ...(collected.capture ? { capture: collected.capture } : {}),
    whole_page: results.wholePage,
    ...(results.fallbackReason ? { whole_page_fallback: { reason: results.fallbackReason, detail: results.fallbackDetail } } : {}),
    skipped: collected.skipped,
    ...(collected.inline_scripts ? { inline_scripts_not_mapped: collected.inline_scripts } : {}),
    ...(devtoolsOverrides !== undefined ? { devtoolsOverrides } : {}),
  });
  if (report.summary.failed) process.exitCode = 2;
  return { text: JSON.stringify(report.summary) };
}

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError(error.message + '\n\n' + help);
  }
  const { values: flags, positionals: [command, target, ...extra] } = parsed;
  if (flags.help || command === 'help') return { text: help };

  if (command === 'index' && !extra.length) {
    if (target === 'status') return indexStatusCommand(flags);
    if (target === 'build') return indexBuildCommand(flags);
    throw new UsageError('Usage: sourcemedic index <status|build> [options]\n\n' + help);
  }

  const timeoutMs = process.env.SOURCEMEDIC_TIMEOUT_MS ? Number(process.env.SOURCEMEDIC_TIMEOUT_MS) : undefined;
  if (timeoutMs !== undefined && !(timeoutMs > 0)) throw new UsageError('SOURCEMEDIC_TIMEOUT_MS must be a positive number');
  const client = createClient({
    baseUrl: process.env.SOURCEMEDIC_URL || undefined,
    apiKey: process.env.SOURCEMEDIC_API_KEY || undefined,
    timeoutMs,
  });

  if (command === 'health' && !target) return { text: JSON.stringify(await client.health()) };
  if (command === 'map' && target && !extra.length) return mapCommand(client, target, flags);
  throw new UsageError(help);
}

try {
  const { text, output } = await main(process.argv.slice(2));
  if (output) await writeFile(output, text);
  else process.stdout.write(text.endsWith('\n') ? text : text + '\n');
} catch (error) {
  const quiet = process.argv.includes('-q') || process.argv.includes('--quiet');
  if (!quiet) console.error(error instanceof SourceMedicError && error.requestId
    ? `${error.message} (request ${error.requestId})` : error.message);
  process.exitCode = error instanceof SourceMedicError ? (error.code === 'rejected' ? 2 : 3)
    : error instanceof UsageError || error instanceof TypeError || error?.code === 'ENOENT' ? 1 : 3;
}
