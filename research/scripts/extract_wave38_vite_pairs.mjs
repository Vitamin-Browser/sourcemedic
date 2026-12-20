#!/usr/bin/env node
/**
 * Extract ground-truth unit `pairs.jsonl` from real Vite/Rollup SPA bundles + sourcemaps
 * (`.js` + `.js.map`) supporting TypeScript/TSX, JS/JSX, Vue SFCs (`.vue`), and Svelte (`.svelte`).
 *
 * Usage:
 *   node research/scripts/extract_wave38_vite_pairs.mjs --corpus-dir .local/sourcemedic-wave38-vite-spa/_staged
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const esbuild = require('../../service/node_modules/esbuild');
const { parse: babelParse } = require('../../service/node_modules/@babel/parser');
const { VISITOR_KEYS } = require('../../service/node_modules/@babel/types');
const { TraceMap, decodedMappings } = require('../../service/node_modules/@jridgewell/trace-mapping');

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const corpusArgIdx = process.argv.indexOf('--corpus-dir');
const ROOT_DIR = corpusArgIdx >= 0 && process.argv[corpusArgIdx + 1]
  ? path.resolve(REPO_ROOT, process.argv[corpusArgIdx + 1])
  : path.join(REPO_ROOT, '.local/sourcemedic-wave38-vite-spa/_staged');

const PURE_JS_PARSE_OPTS = {
  sourceType: 'unambiguous',
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  errorRecovery: false,
  plugins: [
    'jsx', 'classProperties', 'classPrivateProperties', 'classPrivateMethods',
    'topLevelAwait', 'decorators-legacy', 'importAttributes',
  ],
};

function stripTsToJs(code) {
  try {
    const out = esbuild.transformSync(String(code || ''), {
      loader: 'tsx',
      jsx: 'preserve',
      target: 'esnext',
    }).code.trim();
    if (out) {
      babelParse(out, PURE_JS_PARSE_OPTS);
      return out;
    }
  } catch {}
  // Fallback: compile JSX if raw JSX causes parse edge cases
  try {
    const out = esbuild.transformSync(String(code || ''), {
      loader: 'tsx',
      jsx: 'transform',
      target: 'esnext',
    }).code.trim();
    if (out) {
      babelParse(out, PURE_JS_PARSE_OPTS);
      return out;
    }
  } catch {}
  return null;
}

/**
 * For `.vue` or `.svelte` SFC files, extract `<script>` blocks while preserving
 * exact 1-based line offsets so sourcemap line numbers align with AST nodes.
 */
function extractSfcScriptsPreservingLines(txt) {
  const re = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  const blocks = [];
  let m;
  while ((m = re.exec(txt)) !== null) {
    const fullMatch = m[0];
    const openEnd = fullMatch.indexOf('>') + 1;
    const contentStart = m.index + openEnd;
    const content = m[1];
    if (!content || content.trim().length < 20) continue;
    const prefix = txt.slice(0, contentStart);
    const newlinesBefore = (prefix.match(/\n/g) || []).length;
    blocks.push('\n'.repeat(newlinesBefore) + content);
  }
  return blocks;
}

function walkAst(node, fn) {
  if (!node || typeof node !== 'object') return;
  fn(node);
  for (const k of (VISITOR_KEYS[node.type] || [])) {
    const val = node[k];
    if (Array.isArray(val)) for (const c of val) walkAst(c, fn);
    else if (val && typeof val === 'object') walkAst(val, fn);
  }
}

function keyNameOf(key) {
  if (!key) return null;
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'StringLiteral') return key.value;
  if (key.type === 'NumericLiteral') return String(key.value);
  return null;
}

function collectNamedFunctions(code) {
  let ast;
  try {
    ast = babelParse(code, {
      sourceType: 'unambiguous',
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
      errorRecovery: true,
      plugins: [
        'jsx', 'typescript', 'classProperties', 'classPrivateProperties',
        'classPrivateMethods', 'topLevelAwait', 'decorators-legacy', 'importAttributes',
      ],
    });
  } catch {
    return [];
  }
  const out = [];
  const pushRec = (name, node, extra = null) => {
    if (!name || node.start == null || node.end == null) return;
    out.push({
      name,
      start: node.start,
      end: node.end,
      line: node.loc?.start?.line || 1,
      startCol: node.loc?.start?.column || 0,
      endLine: node.loc?.end?.line || 1,
      endCol: node.loc?.end?.column || 0,
      code: code.slice(node.start, node.end),
      ...(extra || {}),
    });
  };
  walkAst(ast.program, (node) => {
    if (node.type === 'FunctionDeclaration' && node.id?.name) {
      pushRec(node.id.name, node, { unitKind: 'function' });
    } else if (node.type === 'ClassDeclaration' && node.id?.name) {
      pushRec(node.id.name, node, { unitKind: 'class' });
    } else if (node.type === 'ClassMethod') {
      const mName = keyNameOf(node.key);
      if (mName && (node.end - node.start) >= 30) {
        pushRec(mName, node, {
          unitKind: 'class_method',
          code: `class __SM_Class__ extends __SM_Base__ {\n${code.slice(node.start, node.end)}\n}`,
        });
      }
    } else if (node.type === 'ObjectMethod') {
      const mName = keyNameOf(node.key);
      if (mName && (node.end - node.start) >= 30) {
        pushRec(mName, node, {
          unitKind: 'object_method',
          code: `({\n${code.slice(node.start, node.end)}\n})`,
        });
      }
    } else if (node.type === 'VariableDeclaration') {
      for (const d of node.declarations || []) {
        if (d.id?.type === 'Identifier' && d.init && (
          d.init.type === 'FunctionExpression'
          || d.init.type === 'ArrowFunctionExpression'
          || d.init.type === 'ClassExpression'
          || (d.init.type === 'NewExpression' && d.init.callee?.type === 'ClassExpression')
        )) {
          const spanNode = node.declarations.length === 1 ? node : d;
          pushRec(d.id.name, spanNode, {
            unitKind: d.init.type === 'ClassExpression' || d.init.type === 'NewExpression' ? 'class' : 'function',
          });
        }
      }
    }
  });
  return out;
}

function cleanSourcePath(raw, idx) {
  let p = String(raw || `src/file_${idx}.js`).replace(/\\/g, '/');
  // Strip Vite/Rollup virtual prefixes & query strings (e.g. App.vue?vue&type=script...)
  p = p.replace(/\?.*$/, '');
  p = p.replace(/^webpack:\/\/[^/]*\//, '');
  p = p.replace(/^file:\/\//, '');
  p = p.replace(/^(\.\.\/)+/, '');
  p = p.replace(/^\.\//, '');
  p = p.replace(/^\/+/, '');
  return p;
}

function parseSourceTextToFns(txt, rawPath) {
  const fns = [];
  let ast;
  try {
    ast = babelParse(txt, {
      sourceType: 'unambiguous',
      allowReturnOutsideFunction: true,
      errorRecovery: true,
      plugins: [
        'jsx', 'typescript', 'classProperties', 'classPrivateProperties',
        'classPrivateMethods', 'topLevelAwait', 'decorators-legacy', 'importAttributes',
      ],
    });
  } catch {
    return fns;
  }
  walkAst(ast.program, (node) => {
    if (node.type === 'FunctionDeclaration' && node.id?.name && node.start != null && node.end != null) {
      const name = node.id.name;
      if (name.length < 2) return;
      const rawCode = txt.slice(node.start, node.end);
      if (rawCode.length < 25 || rawCode.length > 9000) return;
      const cleanJs = stripTsToJs(rawCode);
      if (!cleanJs) return;
      fns.push({ name, startLine: node.loc?.start?.line, endLine: node.loc?.end?.line, code: cleanJs, path: rawPath, unitKind: 'function' });
    } else if (node.type === 'ClassDeclaration' && node.id?.name && node.start != null && node.end != null) {
      const name = node.id.name;
      if (name.length < 2) return;
      const rawCode = txt.slice(node.start, node.end);
      if (rawCode.length < 40 || rawCode.length > 9000) return;
      const cleanJs = stripTsToJs(rawCode);
      if (!cleanJs) return;
      fns.push({ name, startLine: node.loc?.start?.line, endLine: node.loc?.end?.line, code: cleanJs, path: rawPath, unitKind: 'class' });
    } else if (node.type === 'ClassMethod' && node.start != null && node.end != null) {
      const name = keyNameOf(node.key);
      if (!name || name.length < 2) return;
      const rawCode = txt.slice(node.start, node.end);
      if (rawCode.length < 30 || rawCode.length > 6000) return;
      const wrapped = `class __SM_Class__ extends __SM_Base__ {\n${rawCode}\n}`;
      const cleanJs = stripTsToJs(wrapped);
      if (!cleanJs) return;
      fns.push({ name, startLine: node.loc?.start?.line, endLine: node.loc?.end?.line, code: cleanJs, path: rawPath, unitKind: 'class_method' });
    } else if (node.type === 'ObjectMethod' && node.start != null && node.end != null) {
      const name = keyNameOf(node.key);
      if (!name || name.length < 2) return;
      const rawCode = txt.slice(node.start, node.end);
      if (rawCode.length < 30 || rawCode.length > 6000) return;
      const wrapped = `({\n${rawCode}\n})`;
      const cleanJs = stripTsToJs(wrapped);
      if (!cleanJs) return;
      fns.push({ name, startLine: node.loc?.start?.line, endLine: node.loc?.end?.line, code: cleanJs, path: rawPath, unitKind: 'object_method' });
    } else if (node.type === 'VariableDeclaration') {
      for (const d of node.declarations || []) {
        if (d.id?.type === 'Identifier' && d.init && (d.init.type === 'FunctionExpression' || d.init.type === 'ArrowFunctionExpression')) {
          const name = d.id.name;
          const spanNode = node.declarations.length === 1 ? node : d;
          if (!name || name.length < 2 || spanNode.start == null || spanNode.end == null) continue;
          let rawCode = txt.slice(spanNode.start, spanNode.end);
          if (node.declarations.length > 1) rawCode = `const ${rawCode};`;
          if (rawCode.length < 25 || rawCode.length > 9000) continue;
          const cleanJs = stripTsToJs(rawCode);
          if (!cleanJs) continue;
          fns.push({ name, startLine: spanNode.loc?.start?.line, endLine: spanNode.loc?.end?.line, code: cleanJs, path: rawPath, unitKind: 'function' });
        }
      }
    }
  });
  return fns;
}

function indexSourceFunctions(map) {
  const byFile = new Map();
  const sources = map.sources || [];
  const contents = map.sourcesContent || [];
  for (let i = 0; i < sources.length; i++) {
    const txt = contents[i];
    if (typeof txt !== 'string' || txt.length < 30) continue;
    const rawOrig = String(sources[i] || '');
    if (rawOrig.includes('node_modules') || rawOrig.includes('__sm_barrel__') || rawOrig.includes('\0') || rawOrig.startsWith('vite/')) continue;
    const rawPath = cleanSourcePath(rawOrig, i);
    if (!rawPath || rawPath.includes('node_modules') || rawPath.endsWith('.css') || rawPath.endsWith('.scss') || rawPath.endsWith('.svg') || rawPath.endsWith('.json')) continue;

    let fns = [];
    if (rawPath.endsWith('.vue') || rawPath.endsWith('.svelte') || txt.trimStart().startsWith('<')) {
      const scripts = extractSfcScriptsPreservingLines(txt);
      for (const sc of scripts) {
        fns.push(...parseSourceTextToFns(sc, rawPath));
      }
      // Also try parsing raw txt in case Vite already emitted transformed script content under `.vue` name
      if (!fns.length) {
        fns = parseSourceTextToFns(txt, rawPath);
      }
    } else {
      fns = parseSourceTextToFns(txt, rawPath);
    }
    if (fns.length) byFile.set(i, fns);
  }
  return byFile;
}

function extractPairsFromMap({ code, map, assetName, repo, profile }) {
  const byFile = indexSourceFunctions(map);
  if (!byFile.size) return [];
  const trace = new TraceMap(map);
  const decoded = decodedMappings(trace);
  const compiledFns = collectNamedFunctions(code);
  const pairs = [];
  const seenKey = new Set();

  for (const cf of compiledFns) {
    if (cf.code.length < 18 || cf.code.length > 12000) continue;
    const votes = new Map();
    for (let ln = cf.line - 1; ln < Math.min(decoded.length, cf.endLine); ln++) {
      for (const seg of (decoded[ln] || [])) {
        if (seg.length < 4) continue;
        const col = seg[0];
        if (ln === cf.line - 1 && col < cf.startCol) continue;
        if (ln === cf.endLine - 1 && col > cf.endCol) continue;
        const srcIdx = seg[1];
        const srcLine = seg[2] + 1;
        const fns = byFile.get(srcIdx);
        if (!fns) continue;
        for (const sf of fns) {
          if (srcLine >= sf.startLine && srcLine <= sf.endLine) {
            const k = `${srcIdx}:${sf.name}:${sf.startLine}`;
            votes.set(k, (votes.get(k) || 0) + 1);
            break;
          }
        }
      }
    }
    if (!votes.size) continue;
    const sorted = [...votes.entries()].sort((a, b) => b[1] - a[1]);
    const [bestKey, bestVotes] = sorted[0];
    const totalVotes = sorted.reduce((s, [, v]) => s + v, 0);
    if (bestVotes < 2 || bestVotes / Math.max(1, totalVotes) < 0.55) continue;
    const [srcIdxStr, sfName, sfLineStr] = bestKey.split(':');
    const sf = byFile.get(Number(srcIdxStr))?.find((x) => x.name === sfName && String(x.startLine) === sfLineStr);
    if (!sf) continue;
    const dedup = `${cf.name}@${cf.start}`;
    if (seenKey.has(dedup)) continue;
    seenKey.add(dedup);
    pairs.push({
      split: 'train',
      repo,
      profile,
      is_obfuscated: false,
      source: sf.code,
      authoredPath: sf.path,
      authored_path: sf.path,
      suggestedName: sf.name,
      suggested_name: sf.name,
      unit_kind: cf.unitKind || sf.unitKind || 'function',
      compiled: [{ asset: assetName, name: cf.name, start: cf.start, end: cf.end, code: cf.code }],
    });
  }
  return pairs;
}

const manPath = path.join(ROOT_DIR, 'manifest.json');
if (!fs.existsSync(manPath)) {
  console.error(`Missing manifest: ${manPath}`);
  process.exit(1);
}
const manifest = JSON.parse(fs.readFileSync(manPath, 'utf8'));
const items = [];
let totalPairs = 0;
let totalVariants = 0;
const t0 = Date.now();

for (let i = 0; i < (manifest.packages || []).length; i++) {
  const pkg = manifest.packages[i];
  const pkgDir = path.join(ROOT_DIR, pkg.slug);
  const outVariants = {};
  for (const [prof, vinfo] of Object.entries(pkg.variants || {})) {
    const assetFull = path.join(pkgDir, vinfo.asset);
    const mapFull = path.join(pkgDir, vinfo.map);
    if (!fs.existsSync(assetFull) || !fs.existsSync(mapFull)) continue;
    try {
      const code = fs.readFileSync(assetFull, 'utf8');
      const map = JSON.parse(fs.readFileSync(mapFull, 'utf8'));
      const assetBase = path.basename(assetFull);
      const pairs = extractPairsFromMap({ code, map, assetName: assetBase, repo: pkg.repo, profile: prof });
      if (!pairs.length) continue;
      const vDir = path.dirname(assetFull);
      fs.writeFileSync(path.join(vDir, 'pairs.jsonl'), pairs.map((p) => JSON.stringify(p)).join('\n') + '\n', 'utf8');
      outVariants[prof] = { asset: assetBase, pairs: pairs.length };
      totalPairs += pairs.length;
      totalVariants++;
    } catch {}
  }
  if (Object.keys(outVariants).length) {
    items.push({ slug: pkg.slug, repo: pkg.repo, framework: pkg.framework || 'unknown', variants: outVariants });
  }
  if ((i + 1) % 25 === 0 || i + 1 === manifest.packages.length) {
    console.log(`[extract ${i + 1}/${manifest.packages.length} ${((Date.now() - t0) / 1000).toFixed(1)}s] chunks_with_pairs=${items.length} total_pairs=${totalPairs}`);
  }
}

const outManifest = {
  schema: 'sourcemedic.wave38-vite-pairs.v1',
  items_count: items.length,
  total_variants: totalVariants,
  total_pairs: totalPairs,
  items,
};
fs.writeFileSync(path.join(ROOT_DIR, 'pairs_manifest.json'), JSON.stringify(outManifest, null, 2) + '\n', 'utf8');
console.log('EXTRACT DONE:', JSON.stringify({ items: items.length, totalVariants, totalPairs }, null, 2));
