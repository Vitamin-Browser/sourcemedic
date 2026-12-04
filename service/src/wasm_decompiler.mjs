#!/usr/bin/env node
/**
 * WebAssembly (.wasm) Decompiler, Symbol Extractor, Manifest Applier & Lift Parity Verifier
 * (Web-Deminify v10).
 *
 * Uses WABT (`wasm-decompile` + `wasm2wat`) + Node's native `WebAssembly` runtime:
 *   1. `decompileWasmBuffer(wasmBuf)` ->
 *        - Runs `wasm-decompile` to produce readable C-like pseudocode
 *        - Runs `wasm2wat` to extract exports, imports, data-segment UTF-8 strings, globals,
 *          and stripped function/param/struct-offset inventories
 *   2. `applyWasmManifest(decompiledCode, manifest)` ->
 *        - Deterministically renames stripped functions (`f_a`), globals (`g_a`), and params/locals
 *          on the decompiled C-like pseudocode while preserving syntax & structure
 *   3. `verifyWasmLiftParity(wasmBuf, liftedJsCode, testVectors)` ->
 *        - Instantiates the REAL `.wasm` binary via `WebAssembly.instantiate`
 *        - Executes the model's lifted editable JS module on identical test vectors
 *        - Verifies numerical/behavioral output parity across exported functions!
 */

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { runIsolated, isIsolatedWorker } from './isolated_execution.mjs';

function decodeWatStringEscapes(raw) {
  const bytes = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '\\' && i + 1 < raw.length) {
      const h = raw.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(h)) {
        bytes.push(parseInt(h, 16));
        i += 2;
        continue;
      }
      const esc = raw[i + 1];
      if (esc === 'n') bytes.push(10);
      else if (esc === 'r') bytes.push(13);
      else if (esc === 't') bytes.push(9);
      else if (esc === '\\') bytes.push(92);
      else if (esc === '"') bytes.push(34);
      else bytes.push(esc.charCodeAt(0));
      i++;
    } else {
      bytes.push(raw.charCodeAt(i));
    }
  }
  return Buffer.from(bytes);
}

function extractReadableStringsFromBuffer(buf, maxStrings = 30) {
  const out = [];
  const seen = new Set();
  // Try UTF-8 ASCII runs (>= 4 printable chars)
  const ascii = buf.toString('latin1');
  for (const m of ascii.matchAll(/[\x20-\x7e]{4,80}/g)) {
    const s = m[0].trim();
    if (s.length >= 4 && !seen.has(s) && !/^[\s\d.,:;+\-*/=()[\]{}]+$/.test(s)) {
      seen.add(s);
      out.push(s);
      if (out.length >= maxStrings) break;
    }
  }
  // Also try AssemblyScript UTF-16LE strings (`H\0e\0l\0l\0o\0`)!
  if (out.length < maxStrings) {
    let cur = '';
    for (let i = 0; i + 1 < buf.length; i += 2) {
      const lo = buf[i];
      const hi = buf[i + 1];
      if (hi === 0 && lo >= 0x20 && lo <= 0x7e) {
        cur += String.fromCharCode(lo);
      } else {
        if (cur.length >= 4 && !seen.has(cur) && /[A-Za-z]{2}/.test(cur)) {
          seen.add(cur);
          out.push(cur);
          if (out.length >= maxStrings) break;
        }
        cur = '';
      }
    }
    if (cur.length >= 4 && !seen.has(cur) && out.length < maxStrings && /[A-Za-z]{2}/.test(cur)) {
      out.push(cur);
    }
  }
  return out;
}

/**
 * Strip custom `name` section from a `.wasm` buffer cleanly (so compiled test/training binaries
 * have ZERO embedded debug symbol names, just like real stripped production WASM!).
 */
export function stripWasmNameSection(wasmBuf) {
  const buf = Buffer.isBuffer(wasmBuf) ? wasmBuf : Buffer.from(wasmBuf);
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x0061736d) return buf;
  const parts = [buf.subarray(0, 8)];
  let pos = 8;
  const readVarUint = () => {
    let res = 0;
    let shift = 0;
    while (pos < buf.length) {
      const b = buf[pos++];
      res |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
    }
    return res;
  };
  while (pos < buf.length) {
    const secStart = pos;
    const secId = buf[pos++];
    const secLen = readVarUint();
    const secEnd = pos + secLen;
    if (secEnd > buf.length) break;
    if (secId === 0) {
      // Custom section — inspect name length & drop `name` / `sourceMappingURL` / `debug*`
      const savePos = pos;
      const nameLen = readVarUint();
      const secName = buf.subarray(pos, pos + nameLen).toString('utf8');
      pos = savePos;
      if (secName === 'name' || secName.startsWith('sourceMappingURL') || secName.startsWith('.debug')) {
        pos = secEnd;
        continue;
      }
    }
    parts.push(buf.subarray(secStart, secEnd));
    pos = secEnd;
  }
  return Buffer.concat(parts);
}

/**
 * Infer linear-memory C/Rust/AssemblyScript heap struct layouts from `wasm-decompile` pointer loads/stores!
 * Detects both `base[4]:float` and `(base + 8)[0]:int` patterns and groups them into typed field layouts.
 */
export function extractWasmMemoryStructs(decompiledCode = '') {
  const byBase = new Map(); // baseVar -> Map<offset, Set<type>>
  const record = (base, off, typ) => {
    if (!base || Number.isNaN(off) || off > 4096) return;
    let om = byBase.get(base);
    if (!om) { om = new Map(); byBase.set(base, om); }
    let ts = om.get(off);
    if (!ts) { ts = new Set(); om.set(off, ts); }
    ts.add(typ);
  };
  const s = String(decompiledCode || '');
  // Pattern 1: `a[4]:float` or `a[0]:int`
  for (const m of s.matchAll(/\b([a-zA-Z_][a-zA-Z0-9_]*)\[(\d+)\]:([a-z0-9_]+)/g)) {
    record(m[1], parseInt(m[2], 10), m[3]);
  }
  // Pattern 2: `(a + 12)[0]:double` or `a[0]:int` with explicit byte offset
  for (const m of s.matchAll(/\(([a-zA-Z_][a-zA-Z0-9_]*)\s*\+\s*(\d+)\)\[(\d+)\]:([a-z0-9_]+)/g)) {
    record(m[1], parseInt(m[2], 10) + parseInt(m[3], 10), m[4]);
  }
  const typeSize = { byte: 1, ubyte: 1, short: 2, ushort: 2, int: 4, uint: 4, float: 4, long: 8, double: 8 };
  const structs = [];
  let seq = 0;
  for (const [base, om] of byBase.entries()) {
    if (om.size < 2) continue;
    const fields = [...om.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([offset, types]) => ({ offset, types: [...types] }));
    const last = fields[fields.length - 1];
    const sz = last.offset + Math.max(...last.types.map((t) => typeSize[t] || 4));
    structs.push({ id: `struct_${seq++}`, base_var: base, size_bytes: sz, fields: fields.slice(0, 24) });
  }
  return structs.slice(0, 24);
}

/**
 * Decompile a `.wasm` binary using `wasm-decompile` + `wasm2wat` and extract its full symbol inventory.
 */
export function decompileWasmBuffer(wasmBuf, { filename = 'module.wasm', stripNames = false } = {}) {
  const rawBuf = Buffer.isBuffer(wasmBuf) ? wasmBuf : Buffer.from(wasmBuf);
  const buf = stripNames ? stripWasmNameSection(rawBuf) : rawBuf;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wdm-wasm-'));
  const wasmPath = path.join(tmpDir, 'mod.wasm');
  try {
    fs.writeFileSync(wasmPath, buf);
    const decompiled = execFileSync('wasm-decompile', [wasmPath], { encoding: 'utf8', maxBuffer: 25 * 1024 * 1024 });
    let wat = '';
    try {
      wat = execFileSync('wasm2wat', ['--no-check', wasmPath], { encoding: 'utf8', maxBuffer: 25 * 1024 * 1024 });
    } catch {}

    // Extract imports, exports, and data-segment strings from WAT + binary
    const imports = [];
    const exports = [];
    const dataStrings = [];
    const seenStr = new Set();
    for (const m of wat.matchAll(/\(import\s+"([^"]+)"\s+"([^"]+)"\s+\((\w+)/g)) {
      imports.push({ module: m[1], name: m[2], kind: m[3] });
    }
    for (const m of wat.matchAll(/\(export\s+"([^"]+)"\s+\((\w+)\s+([^\s)]+)\)/g)) {
      exports.push({ name: m[1], kind: m[2], ref: m[3] });
    }
    for (const m of wat.matchAll(/\(data\b[^"]*"((?:[^"\\]|\\.)*)"/g)) {
      const decoded = decodeWatStringEscapes(m[1]);
      for (const s of extractReadableStringsFromBuffer(decoded, 20)) {
        if (!seenStr.has(s) && dataStrings.length < 30) {
          seenStr.add(s);
          dataStrings.push(s);
        }
      }
    }

    // Parse stripped functions, globals, and parameters from `wasm-decompile` output!
    const functions = [];
    const globals = [];
    for (const gm of decompiled.matchAll(/^(?:export\s+)?global\s+([A-Za-z0-9_$]+)\s*:\s*([^=\n;]+)/gm)) {
      const gname = gm[1];
      if (/^g_[a-z0-9]+$/i.test(gname) || gname.length <= 3) {
        globals.push({ name: gname, type: gm[2].trim() });
      }
    }

    const fnRe = /^((?:export\s+)?function\s+([A-Za-z0-9_$]+)\s*\(([^)]*)\)(?:\s*:\s*([A-Za-z0-9_$,\s()]+))?\s*\{)/gm;
    let fm;
    while ((fm = fnRe.exec(decompiled)) !== null) {
      const isExported = fm[1].trim().startsWith('export');
      const name = fm[2];
      const rawParams = fm[3].trim();
      const retType = (fm[4] || 'void').trim();
      const params = rawParams
        ? rawParams.split(',').map((p) => {
            const [pn, pt] = p.split(':').map((s) => s.trim());
            return { name: pn, type: pt || 'int' };
          }).filter((p) => p.name)
        : [];
      // Grab function body up to matching brace (bounded to 4000 chars)
      let depth = 1;
      let idx = fm.index + fm[0].length;
      const maxEnd = Math.min(decompiled.length, idx + 6000);
      while (idx < maxEnd && depth > 0) {
        if (decompiled[idx] === '{') depth++;
        else if (decompiled[idx] === '}') depth--;
        idx++;
      }
      const body = decompiled.slice(fm.index + fm[0].length, Math.max(fm.index + fm[0].length, idx - 1));
      const calls = [...new Set([...body.matchAll(/\b([A-Za-z_][A-Za-z0-9_$]*)\s*\(/g)].map((x) => x[1]))]
        .filter((c) => !['if', 'loop', 'block', 'br_table', 'select', 'memory_fill', 'memory_copy'].includes(c))
        .slice(0, 12);
      const memOffsets = [...new Set([...body.matchAll(/\b[a-zA-Z_][a-zA-Z0-9_]*\[(\d+)\]:(\w+)/g)].map((x) => `${x[1]}:${x[2]}`))].slice(0, 10);
      functions.push({
        name,
        exported: isExported,
        params,
        returns: retType,
        calls,
        mem_offsets: memOffsets,
        snippet: body.replace(/\s+/g, ' ').trim().slice(0, 180),
      });
    }

    const memoryStructs = extractWasmMemoryStructs(decompiled);

    return {
      ok: true,
      filename,
      wasm_bytes: buf.length,
      decompiled_code: decompiled,
      imports: imports.slice(0, 40),
      exports: exports.slice(0, 60),
      data_strings: dataStrings,
      globals: globals.slice(0, 30),
      functions: functions.slice(0, 80),
      memory_structs: memoryStructs,
    };
  } catch (err) {
    return {
      ok: false,
      filename,
      error: String(err?.message || err).slice(0, 200),
      decompiled_code: '',
      imports: [],
      exports: [],
      data_strings: [],
      globals: [],
      functions: [],
    };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

/**
 * Deterministically apply a WASM rename manifest onto `wasm-decompile` C-like pseudocode.
 */
export function applyWasmManifest(decompiledCode, manifest = {}) {
  let out = String(decompiledCode || '');
  const fnMap = manifest.functions || manifest.bindings || {};
  const globMap = manifest.globals || {};
  const applied = { functions: {}, globals: {}, params: {} };

  const validId = /^[A-Za-z_][A-Za-z0-9_]*$/;
  const used = new Set();
  const safeReplaceId = (code, from, to) => {
    const re = new RegExp(`(?<![A-Za-z0-9_$])${from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_$])`, 'g');
    return code.replace(re, to);
  };

  for (const [orig, cand] of Object.entries(fnMap)) {
    const clean = String(cand || '').trim();
    if (!clean || clean === orig || !validId.test(clean) || used.has(clean)) continue;
    used.add(clean);
    out = safeReplaceId(out, orig, clean);
    applied.functions[orig] = clean;
  }
  for (const [orig, cand] of Object.entries(globMap)) {
    const clean = String(cand || '').trim();
    if (!clean || clean === orig || !validId.test(clean) || used.has(clean)) continue;
    used.add(clean);
    out = safeReplaceId(out, orig, clean);
    applied.globals[orig] = clean;
  }

  return { ok: true, code: out, applied };
}

/**
 * Execute REAL `.wasm` binary via `WebAssembly.instantiate` vs model-lifted editable JS code
 * on identical deterministic test vectors to verify true execution equivalence!
 */
function wasmMayWriteState(bytes) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wdm-wasm-parity-'));
  try {
    const file = path.join(tempDir, 'module.wasm');
    fs.writeFileSync(file, bytes);
    const wat = execFileSync('wasm2wat', [file], { encoding: 'utf8', timeout: 5000, maxBuffer: 25 * 1024 * 1024 });
    return /\b(?:global\.set|memory\.(?:grow|fill|copy|init)|table\.(?:set|grow|fill|copy|init)|[ifv]\d+\.(?:atomic\.)?store[\w.]*)\b/.test(wat);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function inspectWasmState(exports) {
  const state = {};
  for (const [name, value] of Object.entries(exports)) {
    if (Object.prototype.toString.call(value) === '[object WebAssembly.Memory]') {
      state[name] = { kind: 'memory', hash: createHash('sha256').update(new Uint8Array(value.buffer)).digest('hex') };
    } else if (Object.prototype.toString.call(value) === '[object WebAssembly.Global]') {
      state[name] = { kind: 'global', value: String(value.value) };
    } else if (Object.prototype.toString.call(value) === '[object WebAssembly.Table]') {
      state[name] = { kind: 'table', value: value.length };
    }
  }
  return state;
}

export async function verifyWasmLiftParity(wasmBuf, liftedJsCode, testSpecs = []) {
  if (!isIsolatedWorker()) {
    try { return runIsolated('wasm', { wasmBase64: Buffer.from(wasmBuf).toString('base64'), code: liftedJsCode, specs: testSpecs }); }
    catch (error) { return { ok: false, passed: 0, total: testSpecs.length, parity_rate: 0, excluded: true, error: error.message }; }
  }
  const buf = Buffer.isBuffer(wasmBuf) ? wasmBuf : Buffer.from(wasmBuf);
  const mismatches = [];
  let passed = 0;
  let stateObservations = 0;
  try {
    const mayWriteState = wasmMayWriteState(buf);
    const wasmCtx = vm.createContext({}, { codeGeneration: { strings: false, wasm: true } });
    const wasmExports = vm.runInContext(`new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(${JSON.stringify([...buf])})), {
      env: { abort() { throw new Error('wasm_abort'); }, seed() { return 42; } }
    }).exports`, wasmCtx, { timeout: 500 });
    const ctx = vm.createContext({}, { codeGeneration: { strings: false, wasm: true } });
    vm.runInContext('globalThis.module = { exports: {} }; globalThis.exports = module.exports;', ctx);
    const sandbox = ctx;
    wasmCtx.wasmExports = wasmExports;
    const exportNames = Object.keys(wasmExports).filter((name) => typeof wasmExports[name] === 'function');
    if (!exportNames.length || exportNames.some((name) => !testSpecs.some((spec) => spec.exportName === name))) {
      return { ok: false, passed: 0, total: testSpecs.length, parity_rate: 0, error: 'all_function_exports_require_test_vectors' };
    }

    const cleanJs = String(liftedJsCode || '')
      .replace(/\bexport\s+default\s+/g, 'globalThis.__default = ')
      .replace(/\bexport\s+(?=(?:async\s+)?(?:function|class|const|let|var)\b)/g, '')
      .replace(/\bexport\s*\{[^}]*\}\s*;?/g, '');
    vm.runInContext(cleanJs, ctx, { timeout: 500 });

    let wroteState = false;
    for (const spec of testSpecs) {
      const { exportName, jsName = exportName, args = [], observeState = false } = spec;
      const before = inspectWasmState(wasmExports);
      if (typeof wasmExports[exportName] !== 'function' || !/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(jsName)) {
        mismatches.push({ exportName, jsName, reason: 'missing_export' });
        continue;
      }
      const wVal = vm.runInContext(`wasmExports[${JSON.stringify(exportName)}](...${JSON.stringify(args)})`, wasmCtx, { timeout: 500 });
      const jsExpr = `typeof ${jsName} === "function" ? ${jsName} : module.exports[${JSON.stringify(jsName)}] || exports[${JSON.stringify(jsName)}]`;
      const jVal = vm.runInContext(`(${jsExpr})(...${JSON.stringify(args)})`, ctx, { timeout: 500 });
      const eq = Object.is(wVal, jVal) ||
        (typeof wVal === 'number' && typeof jVal === 'number' && Math.abs(wVal - jVal) <= 1e-4);
      const after = inspectWasmState(wasmExports);
      if (Object.entries(after).some(([name, value]) => JSON.stringify(value) !== JSON.stringify(before[name]))) {
        wroteState = true;
        const liftedState = inspectWasmState({
          ...sandbox,
          ...sandbox.exports,
          ...sandbox.module.exports,
          ...Object.fromEntries(Object.keys(after).filter((name) => /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name))
            .map((name) => [name, vm.runInContext(`typeof ${name} === "undefined" ? undefined : ${name}`, ctx, { timeout: 500 })])
            .filter(([, value]) => value !== undefined)),
        });
        if (Object.entries(after).some(([name, value]) =>
          JSON.stringify(value) !== JSON.stringify(before[name]) && JSON.stringify(value) !== JSON.stringify(liftedState[name]))) {
          mismatches.push({ exportName, jsName, reason: 'exported_state_mismatch' });
          continue;
        }
      }
      if (!eq) {
        mismatches.push({ exportName, jsName, args, wasm: wVal, js: jVal });
        continue;
      }
      if (observeState && passed > 0) stateObservations++;
      passed++;
    }
    const total = testSpecs.length;
    const stateCovered = !mayWriteState || wroteState || stateObservations > 0;
    if (!stateCovered) mismatches.push({ reason: 'state_observation_required' });
    return {
      ok: total > 0 && passed === total && stateCovered,
      passed,
      total,
      parity_rate: total && stateCovered ? passed / total : 0,
      state_observations: stateObservations,
      mismatches: mismatches.slice(0, 10),
    };
  } catch (err) {
    return { ok: false, passed, total: testSpecs.length, parity_rate: 0, error: String(err?.message || err).slice(0, 180) };
  }
}

if (process.argv[1] && process.argv[1].endsWith('wasm_decompiler.mjs')) {
  const args = process.argv.slice(2);
  let wasmFile = '';
  let strip = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--wasm') wasmFile = args[++i];
    else if (args[i] === '--strip') strip = true;
  }
  if (!wasmFile) {
    console.error('Usage: node src/wasm_decompiler.mjs --wasm <file.wasm> [--strip]');
    process.exit(2);
  }
  const res = decompileWasmBuffer(fs.readFileSync(wasmFile), { filename: path.basename(wasmFile), stripNames: strip });
  process.stdout.write(JSON.stringify(res, null, 2));
}
