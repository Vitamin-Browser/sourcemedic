#!/usr/bin/env node
/**
 * Fast batched TypeScript annotation stripper + clean-JS/JSX validator.
 *
 * Strips TypeScript annotations via `esbuild.transformSync(..., { loader: 'tsx', jsx: 'preserve', target: 'esnext' })`
 * (with `ts` and expression-wrap fallbacks for generic arrows / function expressions) and verifies that the
 * resulting code parses cleanly with Babel's JS/JSX parser WITHOUT the `typescript` plugin (`tsOnly === 0`).
 *
 * Modes:
 *   - `--daemon`: persistent line-delimited JSON-RPC over stdin/stdout:
 *       in:  {"id": 1, "codes": ["function f(x: number): string { return String(x); }"]}
 *       out: {"id": 1, "results": [{"ok": true, "code": "...", "loader": "tsx", "stripped": true}]}
 *   - default / `--batch`: reads a single JSON array of strings from stdin, writes JSON array to stdout.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const require = createRequire(path.join(REPO_ROOT, 'service', 'package.json'));

const esbuild = require('esbuild');
const { parse: babelParse } = require('@babel/parser');

const JS_ONLY_PLUGINS = [
  'jsx',
  'classProperties',
  'classPrivateProperties',
  'classPrivateMethods',
  'topLevelAwait',
  'decorators-legacy',
];

const TS_PLUGINS = ['typescript', ...JS_ONLY_PLUGINS];

function parsesWith(code, plugins) {
  if (typeof code !== 'string' || !code.trim()) return false;
  try {
    babelParse(code, {
      sourceType: 'unambiguous',
      allowReturnOutsideFunction: true,
      errorRecovery: false,
      plugins,
    });
    return true;
  } catch {
    return false;
  }
}

export function isCleanJs(code) {
  return parsesWith(code, JS_ONLY_PLUGINS);
}

export function isTsOnly(code) {
  return !parsesWith(code, JS_ONLY_PLUGINS) && parsesWith(code, TS_PLUGINS);
}

export function stripTypeScript(rawCode) {
  if (typeof rawCode !== 'string' || !rawCode.trim()) {
    return { ok: false, code: '', loader: null, stripped: false, reason: 'empty' };
  }

  const wasCleanJs = isCleanJs(rawCode);

  // 1. Primary path: esbuild with tsx + jsx:'preserve' + target:'esnext', then ts fallback
  for (const loader of ['tsx', 'ts']) {
    try {
      const res = esbuild.transformSync(rawCode, {
        loader,
        jsx: 'preserve',
        target: 'esnext',
      });
      const out = res.code.trimEnd();
      if (out && isCleanJs(out)) {
        return { ok: true, code: out, loader, stripped: out !== rawCode.trimEnd() };
      }
    } catch {
      // Try next loader / fallback
    }
  }

  // 2. Expression fallback (e.g. anonymous function expression `function(x: number) { ... }`)
  for (const loader of ['tsx', 'ts']) {
    try {
      const res = esbuild.transformSync(`(${rawCode})`, {
        loader,
        jsx: 'preserve',
        target: 'esnext',
      });
      let out = res.code.trim();
      if (out.endsWith(';')) out = out.slice(0, -1).trim();
      if (out.startsWith('(') && out.endsWith(')')) {
        // Keep parentheses if unwrapping breaks statement parsing (e.g. anonymous `function() {}`)
        const unwrapped = out.slice(1, -1).trim();
        if (unwrapped && isCleanJs(unwrapped)) {
          return { ok: true, code: unwrapped, loader: `${loader}:expr`, stripped: true };
        }
      }
      if (out && isCleanJs(out)) {
        return { ok: true, code: out, loader: `${loader}:expr_paren`, stripped: true };
      }
    } catch {
      // Try next
    }
  }

  // 3. If rawCode was already valid clean JS (e.g., sloppy `with` statement that esbuild rejects in strict TS mode)
  if (wasCleanJs) {
    return { ok: true, code: rawCode.trimEnd(), loader: 'passthrough_js', stripped: false };
  }

  return { ok: false, code: rawCode, loader: null, stripped: false, reason: 'transform_or_parse_failed' };
}

function runBatch() {
  const raw = fs.readFileSync(0, 'utf8');
  const codes = JSON.parse(raw || '[]');
  const results = codes.map((c) => stripTypeScript(c));
  process.stdout.write(JSON.stringify(results) + '\n');
}

function runDaemon() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch (err) {
      process.stdout.write(JSON.stringify({ id: null, ok: false, error: String(err) }) + '\n');
      return;
    }
    try {
      const codes = Array.isArray(req.codes) ? req.codes : [];
      const results = codes.map((c) => stripTypeScript(c));
      process.stdout.write(JSON.stringify({ id: req.id ?? null, ok: true, results }) + '\n');
    } catch (err) {
      process.stdout.write(JSON.stringify({ id: req.id ?? null, ok: false, error: String(err) }) + '\n');
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--daemon')) {
    runDaemon();
  } else {
    runBatch();
  }
}
