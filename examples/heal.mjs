#!/usr/bin/env node
// Run from the repository root: node examples/heal.mjs bundle.min.js
import { readFile } from 'node:fs/promises';

const filename = process.argv[2];
if (!filename) {
  process.stderr.write('Usage: node examples/heal.mjs INPUT.js\n');
  process.exitCode = 1;
} else {
  try {
    const baseUrl = process.env.SOURCEMEDIC_URL || 'http://127.0.0.1:47822';
    const apiKey = process.env.SOURCEMEDIC_API_KEY;
    const response = await fetch(`${baseUrl.replace(/\/$/, '')}/v1/heal`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({ code: await readFile(filename, 'utf8'), filename }),
      signal: AbortSignal.timeout(120_000),
    });
    const result = await response.json();
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${result.error || 'request failed'}`);
    }
    if (result.schema_version !== 'sourcemedic.heal.v1' || result.ok !== true ||
        result.status !== 'verified' || result.complete !== true ||
        result.verification?.static_rename_checks !== 'passed' ||
        typeof result.code !== 'string') {
      throw new Error(`No complete verified output (status=${result.status || 'unknown'})`);
    }
    // Keep manifests, provenance, source maps, and verification together with the code.
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`SourceMedic: ${error.message}\n`);
    process.exitCode = 1;
  }
}
