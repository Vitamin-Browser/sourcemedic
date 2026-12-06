import fs from 'node:fs';
import vm from 'node:vm';
import { isIsolatedWorker } from './isolated_execution.mjs';

if (!isIsolatedWorker()) throw new Error('This worker must be launched by the isolated execution runner');
const { operation, payload: p } = JSON.parse(fs.readFileSync(0, 'utf8'));
const reply = (value) => fs.writeSync(1, JSON.stringify(value));
try {
  let result;
  if (operation === 'runtime') {
    const { executeInParitySandbox } = await import('./runtime_parity_verifier.mjs');
    result = await executeInParitySandbox(p.code, p.options);
  } else if (operation === 'behavioral') {
    const { verifyBehavioralDifferential } = await import('./incremental_correspondence.mjs');
    result = verifyBehavioralDifferential(p.origCode, p.renCode, p.fnPairs, p.options);
  } else if (operation === 'wasm') {
    const { verifyWasmLiftParity } = await import('./wasm_decompiler.mjs');
    result = await verifyWasmLiftParity(Buffer.from(p.wasmBase64, 'base64'), p.code, p.specs);
  } else if (operation === 'webcrack') {
    const { webcrack } = await import('webcrack');
    // Keep webcrack's evaluated decoder code behind the same OS boundary.
    const context = vm.createContext({});
    // Capture the final AST so the output can be generated with a map back to the input. Nodes
    // webcrack keeps from the parse carry their input positions; synthesized nodes stay unmapped.
    let file = null;
    const capture = () => ({ visitor: { Program(path) { file = path.parent; path.stop(); } } });
    const options = { ...p.options, sandbox: async (code) => vm.runInContext(code, context, { timeout: 500 }) };
    if (p.withMap) options.plugins = { ...(p.options?.plugins || {}), afterUnpack: [capture] };
    const cracked = await webcrack(p.code, options);
    result = { code: cracked.code }; // bundle unpacking outside this worker never enables evaluation
    if (p.withMap && file && !p.options?.unpack) {
      const { createRequire } = await import('node:module');
      // webcrack's own Babel 7 generator: its AST is not compatible with the service's Babel 8.
      const require = createRequire(createRequire(import.meta.url).resolve('webcrack'));
      const generatorModule = require('@babel/generator');
      const generate = generatorModule.default ?? generatorModule;
      const generated = generate(file, { jsescOption: { minimal: true }, sourceMaps: true,
        sourceFileName: p.sourceFileName || 'input.js' }, p.code);
      result = { code: generated.code, map: { ...generated.map, sourcesContent: [p.code] } };
    }
  } else if (operation === 'decoder') {
    const sandbox = { atob: (s) => Buffer.from(String(s), 'base64').toString('latin1'),
      btoa: (s) => Buffer.from(String(s), 'latin1').toString('base64'),
      decodeURIComponent, encodeURIComponent, parseInt, parseFloat, String, Number, Array, Object, Math, RegExp, JSON, Uint8Array, Int32Array };
    const ctx = vm.createContext(sandbox);
    vm.runInContext(p.preambleCode, ctx, { timeout: p.timeoutMs });
    const glossary = {};
    for (const [fnName, calls] of p.calls) {
      if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(fnName)) continue;
      for (const { rawCall, argVals } of calls) {
        if (Object.keys(glossary).length >= p.maxCalls) break;
        try {
          const value = vm.runInContext(`${fnName}(${argVals.map((v) => JSON.stringify(v)).join(',')})`, ctx, { timeout: 15 });
          if (typeof value === 'string' && value.length >= 1 && value.length <= 100 && /^[\x20-\x7e]+$/.test(value)) glossary[rawCall] = value;
        } catch { /* An unsupported decoder is not evidence of equivalence. */ }
      }
    }
    result = { glossary, evaluated_count: Object.keys(glossary).length };
  } else throw new Error('unknown_operation');
  reply({ ok: true, result });
} catch (error) {
  reply({ ok: false, error: String(error.message || error).slice(0, 500) });
}
