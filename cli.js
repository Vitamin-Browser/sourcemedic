#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { createClient, SourceMedicError } from './index.js';

const help = `Usage:
  sourcemedic health
  sourcemedic heal <file|-> [options]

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
  help: { type: 'boolean', short: 'h' },
};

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
