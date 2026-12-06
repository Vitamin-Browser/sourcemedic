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
  } else if (operation === 'unit-differential') {
    const { runUnitDifferential } = await import('./unit_differential.mjs');
    result = await runUnitDifferential(p.origCode, p.candCode, p.options);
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
  } else throw new Error('unknown_operation');
  reply({ ok: true, result });
} catch (error) {
  reply({ ok: false, error: String(error.message || error).slice(0, 500) });
}
