#!/usr/bin/env node
/**
 * deobfuscate.mjs — Standalone deobfuscator & formatter producing clean multi-line work.js + work.js.map.
 * Uses off-the-shelf `webcrack` + `@babel/parser` + `@babel/generator` + `@jridgewell/remapping`.
 * Usage:
 *   node tools/deobfuscate.mjs <shipped.js> --out work.js [--out-map work.js.map]
 */
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { parseArgs } from 'node:util';

const resolveDep = (pkg) => {
  try { return createRequire(new URL(process.cwd() + '/package.json', 'file:///'))(pkg); } catch {
    return createRequire(import.meta.url)(pkg);
  }
};

const { parse } = resolveDep('@babel/parser');
const generateMod = resolveDep('@babel/generator');
const generate = generateMod.default || generateMod;
const { GenMapping, addMapping, setSourceContent, toEncodedMap } = resolveDep('@jridgewell/gen-mapping');

let webcrackFn = null;
try { ({ webcrack: webcrackFn } = resolveDep('webcrack')); } catch {}

const PARSE_OPTS = {
  sourceType: 'unambiguous',
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  errorRecovery: false,
  plugins: ['jsx', 'typescript', 'classProperties', 'classPrivateProperties', 'classPrivateMethods', 'decorators-legacy'],
};

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: 'string', default: 'work.js' },
    'out-map': { type: 'string', default: '' },
  },
});

const inputPath = positionals[0];
if (!inputPath) {
  console.error('Usage: node tools/deobfuscate.mjs <shipped.js> --out work.js [--out-map work.js.map]');
  process.exit(1);
}

const shipped = await fs.readFile(inputPath, 'utf8');
const shippedName = path.basename(inputPath);
const outMapPath = flags['out-map'] || `${flags.out}.map`;

let deobfCode = shipped;
let deobfuscated = false;

const looksObf = /_0x[0-9a-f]{4,}|\\x[0-9a-f]{2}(?:\\x[0-9a-f]{2}){4,}|\\u00[0-9a-f]{2}(?:\\u00[0-9a-f]{2}){4,}|\.split\(['"]\|['"]\)\s*;\s*(?:while|for)\s*\(/i.test(shipped)
  || /while\s*\(\s*(?:!!\s*\[\s*\]|true|1)\s*\)\s*\{[\s\S]{0,400}\bparseInt\([\s\S]{0,400}(?:push|shift)/.test(shipped);

if (webcrackFn && looksObf) {
  try {
    const wc = await webcrackFn(shipped, { jsx: false, unpack: false, deobfuscate: true, unminify: true, mangle: false });
    if (wc?.code && wc.code.trim().length >= Math.min(40, shipped.length * 0.1)) {
      parse(wc.code, PARSE_OPTS);
      deobfCode = wc.code;
      deobfuscated = true;
    }
  } catch { /* fall back to clean formatting */ }
}

// Always format cleanly into multi-line AST-verified JavaScript with decoded escapes
const ast = parse(deobfCode, PARSE_OPTS);
const gen = generate(ast, {
  compact: false,
  comments: true,
  jsescOption: { minimal: true },
  sourceMaps: true,
  sourceFileName: shippedName,
}, deobfCode);

const formatted = gen.code;

// Build token-aligned intermediate Source Map v3 from formatted work.js -> shipped.js
function extractTokens(code) {
  const p = parse(code, { ...PARSE_OPTS, tokens: true });
  return (p.tokens || [])
    .filter((t) => t.loc && t.type?.label !== 'eof')
    .map((t) => ({
      label: t.type.label,
      value: t.value !== undefined ? String(t.value) : t.type.label,
      isIdent: t.type.label === 'name' || t.type.label === 'jsxName',
      line: t.loc.start.line,
      col: t.loc.start.column,
    }));
}

function alignTokensGreedy(recToks, shpToks) {
  // Exact-kind / literal anchored alignment supporting deleted obfuscator scaffolding
  const pairs = [];
  if (!deobfuscated && gen.map && Array.isArray(gen.map.mappings)) {
    return null;
  }
  const anchors = [];
  const buckets = new Map();
  for (let j = 0; j < shpToks.length; j++) {
    const t = shpToks[j];
    const key = t.isIdent ? `ID:${t.value}` : `${t.label}:${t.value}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(j);
  }
  // Anchor unique & ordered string/identifier tokens using monotonic DP/greedy match
  let lastJ = -1;
  for (let i = 0; i < recToks.length; i++) {
    const t = recToks[i];
    const key = t.isIdent ? `ID:${t.value}` : `${t.label}:${t.value}`;
    const list = buckets.get(key);
    if (!list) continue;
    // Find first occurrence > lastJ within reasonable window
    for (const j of list) {
      if (j > lastJ) {
        pairs.push([i, j]);
        lastJ = j;
        break;
      }
    }
  }
  return pairs;
}

const gm = new GenMapping({ file: path.basename(flags.out) });
setSourceContent(gm, shippedName, shipped);

if (!deobfuscated) {
  // Clean reformat of shipped -> direct Babel generator source map + token fallback check
  const mapOut = { ...gen.map, file: path.basename(flags.out), sources: [shippedName], sourcesContent: [shipped] };
  await fs.writeFile(flags.out, formatted, 'utf8');
  await fs.writeFile(outMapPath, JSON.stringify(mapOut), 'utf8');
  console.log(JSON.stringify({ ok: true, deobfuscated: false, inputBytes: shipped.length, workBytes: formatted.length, lines: formatted.split('\n').length, work: flags.out, workMap: outMapPath }));
} else {
  const rToks = extractTokens(formatted);
  const sToks = extractTokens(shipped);
  const pairs = alignTokensGreedy(rToks, sToks) || [];
  for (const [ri, si] of pairs) {
    const rt = rToks[ri];
    const st = sToks[si];
    addMapping(gm, {
      generated: { line: rt.line, column: rt.col },
      source: shippedName,
      original: { line: st.line, column: st.col },
      name: st.isIdent ? st.value : undefined,
    });
  }
  const mapOut = toEncodedMap(gm);
  await fs.writeFile(flags.out, formatted, 'utf8');
  await fs.writeFile(outMapPath, JSON.stringify(mapOut), 'utf8');
  console.log(JSON.stringify({ ok: true, deobfuscated: true, inputBytes: shipped.length, workBytes: formatted.length, mappedTokens: pairs.length, lines: formatted.split('\n').length, work: flags.out, workMap: outMapPath }));
}
