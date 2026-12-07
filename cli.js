#!/usr/bin/env node
import { readFile, stat, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';
import { createClient, SourceMedicError } from './index.js';
import { collectFromDirectory, collectFromUrl, loadPriorOutput, mapAssets, writeMapOutput } from './app.js';

const help = `Usage:
  sourcemedic health
  sourcemedic map <build-dir|url|file.js> -o <out-dir> [options]

map writes, for every script of the app: the script with a sourceMappingURL comment, its .map
(generated file: the shipped script), the recovered readable sources under sources/, and
sourcemedic-report.json. A valid shipped map is kept; otherwise whole-bundle structural
restoration recovers readable modules and a validated Source Map v3; if recovery is unavailable,
a deterministic Layer-1 lifted fallback map is emitted.

Options for map:
  -o, --output <dir>       Output directory (required)
      --mode <mode>        auto (default), native, recovered or normalized
      --verify-parity      Require isolated runtime parity during structural recovery
      --probes <file>      JSON array of {target, args, resultArgs?} function probes
      --harness <file>     JavaScript parity harness
      --screenshot <file>  Viewport screenshot (PNG/JPEG/WebP) for multimodal UI grounding
      --html <file>        Page HTML file for DOM/event trigger grounding
      --prior <dir>        Output of an earlier map run: unchanged code keeps its recovery and names
      --concurrency <n>    Scripts mapped in parallel (default 2)
      --max-assets <n>     Stop collecting after n scripts (default 200 for URLs, 500 for directories)
  -q, --quiet              Do not print progress or errors

Environment: SOURCEMEDIC_URL (default http://127.0.0.1:47822), SOURCEMEDIC_API_KEY,
SOURCEMEDIC_TIMEOUT_MS (default 120000).

Exit codes: 0 ok, 1 usage or input error, 2 rejected (HTTP 422), 3 service or transport error.`;

const options = {
  output: { type: 'string', short: 'o' },
  mode: { type: 'string' },
  'verify-parity': { type: 'boolean' },
  probes: { type: 'string' },
  harness: { type: 'string' },
  screenshot: { type: 'string' },
  html: { type: 'string' },
  concurrency: { type: 'string' },
  'max-assets': { type: 'string' },
  prior: { type: 'string' },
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

async function mapCommand(client, target, flags) {
  if (!flags.output) throw new UsageError('map requires -o <out-dir>');
  if (flags.mode && !['auto', 'native', 'recovered', 'normalized'].includes(flags.mode))
    throw new UsageError('--mode must be auto, native, recovered or normalized');
  if ((flags.probes || flags.harness) && !flags['verify-parity'])
    throw new UsageError('--probes and --harness require --verify-parity');

  const maxAssets = positiveInteger(flags['max-assets'], '--max-assets');
  const concurrency = positiveInteger(flags.concurrency, '--concurrency') ?? 2;
  let collected;
  if (/^https?:\/\//i.test(target)) collected = await collectFromUrl(target, { maxAssets });
  else if ((await stat(target)).isDirectory()) collected = await collectFromDirectory(target, { maxAssets });
  else collected = { assets: [{ path: basename(target), code: await readFile(target, 'utf8') }], skipped: [] };
  if (!collected.assets.length) throw new UsageError(`No scripts found at ${target}`);

  const mapOptions = {};
  if (flags.mode) mapOptions.mode = flags.mode;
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
  const report = await writeMapOutput(flags.output, collected.assets, results, {
    target,
    skipped: collected.skipped,
    ...(collected.inline_scripts ? { inline_scripts_not_mapped: collected.inline_scripts } : {}),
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
