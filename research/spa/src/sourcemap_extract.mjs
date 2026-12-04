#!/usr/bin/env node
/**
 * Framework-Agnostic Source-Map (.js.map / .css.map) VLQ Extractor.
 *
 * Given ANY real production build output file (`dist/assets/index-abc123.js`) + its
 * `.map` file (`dist/assets/index-abc123.js.map`), decodes the standard Source Map v3
 * VLQ `mappings` to:
 *   1. Automatically separate app source code (`src/...`, `app/...`, `components/...`)
 *      from third-party vendor code (`node_modules/...`) with ZERO manual shims!
 *   2. Slice the exact minified byte ranges belonging to app source files (`src/`),
 *      grouped into clean ~2-16 KB chunks.
 *   3. Pair each minified production slice with its 100% exact ground-truth original
 *      source code from `sourcesContent` (TSX, JSX, Vue, Svelte, Solid, Angular, TS, SCSS, CSS)!
 *
 * Usage:
 *   node src/sourcemap_extract.mjs --bundle path/to/bundle.js --map path/to/bundle.js.map
 * Outputs JSON to stdout.
 */

import fs from 'node:fs';
import path from 'node:path';

import { fileURLToPath, pathToFileURL } from 'node:url';
import { AnyMap, decodedMappings } from '@jridgewell/trace-mapping';

function isVendorSource(srcPath) {
  const s = String(srcPath || '').replace(/\\/g, '/').toLowerCase();
  if (!s) return true;
  if (s.includes('node_modules/') || s.includes('webpack/') || s.includes('\0') || s.startsWith('vite/') || s.includes('commonjshelpers') || s.includes('preload-helper')) {
    return true;
  }
  return false;
}

function extractAppSlices(bundleCode, mapObj, mapPath = '') {
  let map;
  let mappings;
  try {
    map = AnyMap(mapObj, mapPath ? pathToFileURL(path.resolve(mapPath)).href : undefined);
    mappings = decodedMappings(map);
  } catch {
    return { ok: false, reason: 'invalid_sourcemap', slices: [] };
  }
  const sources = map.sources;
  if (!sources.length || !Array.isArray(mappings) || !mappings.some((segments) => segments.length)) {
    return { ok: false, reason: 'missing_sourcemap_fields', slices: [] };
  }
  let sourceDirectory = mapPath ? path.dirname(path.resolve(mapPath)) : '';
  for (let directory = sourceDirectory; directory && directory !== path.dirname(directory); directory = path.dirname(directory)) {
    if (fs.existsSync(path.join(directory, 'package.json')) || fs.existsSync(path.join(directory, '.git'))) {
      sourceDirectory = directory;
      break;
    }
  }
  const sourceRoot = sourceDirectory ? fs.realpathSync(sourceDirectory) : '';
  const sourcesContent = sources.map((source, i) => {
    const embedded = map.sourcesContent?.[i];
    if (typeof embedded === 'string') return embedded;
    if (!sourceRoot || isVendorSource(source)) return null;
    try {
      const file = fs.realpathSync(fileURLToPath(map.resolvedSources[i]));
      if (file.startsWith(sourceRoot + path.sep) && fs.statSync(file).isFile()) return fs.readFileSync(file, 'utf8');
    } catch {}
    return null;
  });

  const lineStarts = [0];
  for (let i = 0; i < bundleCode.length; i++) {
    if (bundleCode.charCodeAt(i) === 10) lineStarts.push(i + 1);
  }

  const appSpans = new Map();
  for (const [line, segments] of mappings.entries()) {
    if (line >= lineStarts.length) break;
    const start = lineStarts[line];
    const end = lineStarts[line + 1] ?? bundleCode.length + 1;
    for (const [column, index] of segments) {
      const srcPath = sources[index];
      const offset = start + column;
      if (index === undefined || offset < start || offset >= end || isVendorSource(srcPath) ||
          isVendorSource(map.resolvedSources[index]) || !sourcesContent[index]) continue;
      const span = appSpans.get(index);
      if (span) {
        span.minOff = Math.min(span.minOff, offset);
        span.maxOff = Math.max(span.maxOff, offset);
        span.count++;
      } else {
        appSpans.set(index, { srcIdx: index, srcPath, minOff: offset, maxOff: offset, count: 1 });
      }
    }
  }

  // Sort app source spans by bundle byte offset and group overlapping/adjacent spans into clean slices
  const ordered = [...appSpans.values()]
    .filter((s) => s.count >= 3 && s.maxOff > s.minOff)
    .sort((a, b) => a.minOff - b.minOff);

  if (!ordered.length) {
    return { ok: false, reason: 'no_app_spans', slices: [] };
  }

  // Merge overlapping or nearby spans (within 250 bytes) up to 24KB minified slice
  const groups = [];
  for (const sp of ordered) {
    const prev = groups[groups.length - 1];
    if (prev && sp.minOff <= prev.maxOff + 250 && (Math.max(prev.maxOff, sp.maxOff) - prev.minOff) <= 24000) {
      prev.maxOff = Math.max(prev.maxOff, sp.maxOff);
      prev.items.push(sp);
    } else {
      groups.push({ minOff: sp.minOff, maxOff: sp.maxOff, items: [sp] });
    }
  }

  const slices = [];
  for (const g of groups) {
    // Snap start back slightly (<= 24 chars) to statement boundary for clean syntactic slices
    let start = g.minOff;
    const minSnap = Math.max(0, g.minOff - 24);
    for (let k = g.minOff - 1; k >= minSnap; k--) {
      const c = bundleCode[k];
      if (c === ';' || c === '\n' || c === '}') {
        start = k + 1;
        break;
      }
    }
    // Expand end slightly to next semicolon/newline/closing brace for clean boundary
    let end = Math.min(bundleCode.length, g.maxOff + 120);
    for (let k = g.maxOff; k < end; k++) {
      const c = bundleCode[k];
      if (c === ';' || c === '\n' || c === '}') {
        end = k + 1;
        break;
      }
    }
    const minSlice = bundleCode.slice(start, end).trim();
    if (minSlice.length < 180 || minSlice.length > 30000) continue;

    // Collect exact original source files contributing to this minified slice
    const files = [];
    let origTotal = 0;
    const seenPath = new Set();
    for (const it of g.items) {
      const cleanName = String(it.srcPath).replace(/^(?:\.\.\/)+/, '').replace(/^\/+/, '');
      if (seenPath.has(cleanName)) continue;
      seenPath.add(cleanName);
      const origCode = String(sourcesContent[it.srcIdx] || '').trim();
      if (!origCode || origCode.length > 28000) continue;
      files.push({ path: cleanName, content: origCode });
      origTotal += origCode.length;
    }
    if (!files.length || origTotal < 250 || origTotal > 44000) continue;

    slices.push({
      min_offset: g.minOff,
      min_length: minSlice.length,
      minified_code: minSlice,
      files,
      orig_chars: origTotal,
      app_source_count: files.length,
    });
  }

  return {
    ok: slices.length > 0,
    total_sources: sources.length,
    app_sources: appSpans.size,
    vendor_sources: sources.length - appSpans.size,
    slices,
  };
}

function main() {
  const args = process.argv.slice(2);
  let bundlePath = null;
  let mapPath = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--bundle') bundlePath = args[++i];
    else if (args[i] === '--map') mapPath = args[++i];
  }
  if (!bundlePath || !mapPath) {
    console.error('Usage: node sourcemap_extract.mjs --bundle file.js --map file.js.map');
    process.exit(2);
  }
  const bundleCode = fs.readFileSync(bundlePath, 'utf8');
  const mapObj = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
  const res = extractAppSlices(bundleCode, mapObj, mapPath);
  process.stdout.write(JSON.stringify(res));
}

main();
