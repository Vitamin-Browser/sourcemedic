#!/usr/bin/env node
import { readFile, stat, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';
import { createClient, SourceMedicError } from './index.js';
import { collectFromDirectory, collectFromUrl, mapAssets, writeMapOutput } from './app.js';

const help = `Usage:
  sourcemedic health
  sourcemedic map <build-dir|url|file.js> -o <out-dir> [options]
  sourcemedic heal <file|-> [options]

map writes, for every script of the app: the script with a sourceMappingURL comment, its .map
(generated file: the shipped script), the map's sources under sources/, and sourcemedic-report.json.
A shipped map that checks out is kept; otherwise the script is healed; if healing is unavailable or
rejected, the map points at deobfuscated, formatted code with the shipped names.

Options for map:
  -o, --output <dir>    Output directory (required)
      --mode <mode>     auto (default), native, recovered or normalized
      --no-csp          Skip the CSP refinement stages when healing
      --concurrency <n> Scripts mapped in parallel (default 2)
      --max-assets <n>  Stop collecting after n scripts (default 200 for URLs, 500 for directories)

Options for heal:
  -o, --output <file>   Write the result to a file instead of stdout
      --code            Print only the transformed code instead of the JSON result
      --manifest-only   Ask for names only; the response carries no code
      --html            Treat the input as HTML (default for .html and .htm files)
      --filename <name> Filename sent as naming context (default: the input path)
      --verify-parity   Require isolated runtime parity; supply --probes or --harness
      --probes <file>   JSON array of {target, args, resultArgs?} function probes
      --harness <file>  JavaScript parity harness
  -q, --quiet           Do not print errors

Environment: SOURCEMEDIC_URL (default http://127.0.0.1:47822), SOURCEMEDIC_API_KEY,
SOURCEMEDIC_TIMEOUT_MS (default 120000).

Exit codes: 0 verified, 1 usage or input error, 2 rejected by verification (HTTP 422),
3 service, transport or response error.`;

const options = {
  output: { type: 'string', short: 'o' }, code: { type: 'boolean' }, 'manifest-only': { type: 'boolean' },
  html: { type: 'boolean' }, filename: { type: 'string' }, 'verify-parity': { type: 'boolean' },
  probes: { type: 'string' }, harness: { type: 'string' }, quiet: { type: 'boolean', short: 'q' },
  help: { type: 'boolean', short: 'h' }, mode: { type: 'string' }, 'no-csp': { type: 'boolean' },
  concurrency: { type: 'string' }, 'max-assets': { type: 'string' },
};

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
  const maxAssets = positiveInteger(flags['max-assets'], '--max-assets');
  const concurrency = positiveInteger(flags.concurrency, '--concurrency') ?? 2;
  let collected;
  if (/^https?:\/\//i.test(target)) collected = await collectFromUrl(target, { maxAssets });
  else if ((await stat(target)).isDirectory()) collected = await collectFromDirectory(target, { maxAssets });
  else collected = { assets: [{ path: basename(target), code: await readFile(target, 'utf8') }], skipped: [] };
  if (!collected.assets.length) throw new UsageError(`No scripts found at ${target}`);
  const options = {};
  if (flags.mode) options.mode = flags.mode;
  if (flags['no-csp']) options.useCsp = false;
  const quiet = flags.quiet;
  const results = await mapAssets(client, collected.assets, { concurrency, options, onResult: (asset, result) => {
    if (!quiet) console.error(result.ok ? `${asset.path}: ${result.origin}, coverage ${result.report?.coverage ?? '?'}`
      : `${asset.path}: failed (${result.error})`);
  } });
  const report = await writeMapOutput(flags.output, collected.assets, results, {
    target, skipped: collected.skipped, ...(collected.inline_scripts ? { inline_scripts_not_mapped: collected.inline_scripts } : {}) });
  if (report.summary.failed) process.exitCode = 2;
  return { text: JSON.stringify(report.summary) };
}

class UsageError extends Error {}

async function readInput(file) {
  if (file !== '-') return readFile(file, 'utf8');
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError(error.message + '\n\n' + help);
  }
  const { values: flags, positionals: [command, file, ...extra] } = parsed;
  if (flags.help || command === 'help') return { text: help };
  const timeoutMs = process.env.SOURCEMEDIC_TIMEOUT_MS ? Number(process.env.SOURCEMEDIC_TIMEOUT_MS) : undefined;
  if (timeoutMs !== undefined && !(timeoutMs > 0)) throw new UsageError('SOURCEMEDIC_TIMEOUT_MS must be a positive number');
  const client = createClient({ baseUrl: process.env.SOURCEMEDIC_URL || undefined,
    apiKey: process.env.SOURCEMEDIC_API_KEY || undefined, timeoutMs });

  if (command === 'health' && !file) return { text: JSON.stringify(await client.health()) };
  if (command === 'map' && file && !extra.length) return mapCommand(client, file, flags);
  if (command !== 'heal' || !file || extra.length) throw new UsageError(help);
  if (flags.code && flags['manifest-only']) throw new UsageError('--code and --manifest-only cannot be combined');
  if ((flags.probes || flags.harness) && !flags['verify-parity'])
    throw new UsageError('--probes and --harness require --verify-parity');

  const source = await readInput(file);
  const asHtml = flags.html ?? /\.html?$/i.test(file);
  const input = asHtml ? { html: source } : { code: source };
  const filename = flags.filename ?? (file === '-' ? undefined : file);
  if (filename) input.filename = filename;
  if (flags['manifest-only']) input.manifestOnly = true;
  if (flags['verify-parity']) input.verifyParity = true;
  if (flags.probes) {
    try { input.functionProbes = JSON.parse(await readFile(flags.probes, 'utf8')); }
    catch (error) { throw new UsageError(`Cannot read probes from ${flags.probes}: ${error.message}`); }
  }
  if (flags.harness) input.parityHarness = await readFile(flags.harness, 'utf8');

  const result = await client.heal(input);
  return { text: flags.code ? result.code : JSON.stringify(result), output: flags.output };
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
