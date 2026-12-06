#!/usr/bin/env node
// Run from the repository root: node examples/map.mjs app.min.js [previous.min.js previous.min.js.map]
// Writes app.min.js.map and prints where the readable code came from. With a previous build and
// the map SourceMedic returned for it, unchanged code keeps its recovery and names.
import { readFile, writeFile } from 'node:fs/promises';

const [filename, priorCode, priorMap] = process.argv.slice(2);
if (!filename) {
  process.stderr.write('Usage: node examples/map.mjs INPUT.js [PREVIOUS.js PREVIOUS.js.map]\n');
  process.exitCode = 1;
} else {
  try {
    const baseUrl = process.env.SOURCEMEDIC_URL || 'http://127.0.0.1:47822';
    const apiKey = process.env.SOURCEMEDIC_API_KEY;
    const body = { code: await readFile(filename, 'utf8'), filename };
    if (priorCode && priorMap) {
      body.prior = { code: await readFile(priorCode, 'utf8'), source_map: JSON.parse(await readFile(priorMap, 'utf8')) };
    }
    const response = await fetch(`${baseUrl.replace(/\/$/, '')}/v1/map`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(600_000),
    });
    const result = await response.json();
    if (!response.ok || result.ok !== true || result.source_map?.version !== 3) {
      throw new Error(`HTTP ${response.status}: ${result.error || 'no map'}`);
    }
    await writeFile(`${filename}.map`, JSON.stringify(result.source_map));
    process.stdout.write(`${filename}.map: origin ${result.origin}, coverage ${result.report?.coverage}, ` +
      `units ${JSON.stringify(result.verification?.units || {})}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
