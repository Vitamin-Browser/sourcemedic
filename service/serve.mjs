#!/usr/bin/env node
// SourceMedic HTTP service on Node (no Python needed): `node serve.mjs [serve.py's flags]`.
// Tinker needs the Python server (`python3 serve.py --backend tinker`).
import { main } from './scripts/server.mjs';

process.exit(await main(process.argv.slice(2), { prog: 'serve.mjs' }));
