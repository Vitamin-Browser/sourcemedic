// Tests for webpack runtime `tested`-tier guard and `SOURCEMEDIC_HARD_CLUSTER_SAMPLES` in Node.
import assert from 'node:assert/strict';
import {
  StructuralRestorer,
  clusterSampleCount,
  isHardOrObfuscatedCluster,
  isWebpackRuntimeOrExportGetter,
} from '../src/structural_restorer.mjs';

const WEBPACK_GUARD_CASES = [
  ['wp_require_d', '__webpack_require__.d(exports, { foo: () => bar });', true],
  ['wp_require_r', 'function r(e) { __webpack_require__.r(e); }', true],
  ['wp_require_o', 'const has = (o, k) => __webpack_require__.o(o, k);', true],
  ['wp_modules', 'function load(id) { return __webpack_modules__[id](); }', true],
  ['wp_chunk', '(self.webpackChunkapp = self.webpackChunkapp || []).push([[1], {}]);', true],
  ['esmodule_double', 'function mark(t) { Object.defineProperty(t, "__esModule", { value: true }); }', true],
  ['esmodule_single', "function mark(t) { Object.defineProperty(t, '__esModule', { value: !0 }); }", true],
  ['exports_define', "function def(n) { Object.defineProperty(exports, 'x', { value: n }); }", true],
  ['mod_exports_define', "function def(m, n) { Object.defineProperty(m.exports, 'x', { value: n }); }", true],
  [
    'minified_wp5_d',
    'e.d = (t, n) => { for (var o in n) e.o(n, o) && !e.o(t, o) && Object.defineProperty(t, o, { enumerable: !0, get: n[o] }); };',
    true,
  ],
  [
    'minified_wp5_d_get_first',
    "e.d = (t, n) => { Object.defineProperty(t, 'a', { get: n.a, enumerable: true }); };",
    true,
  ],
  [
    'minified_wp5_r',
    "e.r = (t) => { typeof Symbol !== 'undefined' && Symbol.toStringTag && Object.defineProperty(t, Symbol.toStringTag, { value: 'Module' }); };",
    true,
  ],
  [
    'minified_wp5_require',
    'function e(o) { const r = n[o]; if (void 0 !== r) return r.exports; const u = n[o] = { exports: {} }; return t[o](u, u.exports, e), u.exports; }',
    true,
  ],
  ['plain_math', 'function a(b, c) { return Math.round(b * c * 100) / 100; }', false],
  ['plain_define_prop', "function freezeId(o, v) { Object.defineProperty(o, 'id', { value: v, writable: false }); }", false],
  ['plain_dom', "function onClick(e) { e.preventDefault(); return document.querySelector('#ok'); }", false],
];

for (const [name, code, expected] of WEBPACK_GUARD_CASES) {
  assert.equal(isWebpackRuntimeOrExportGetter(code), expected, `webpack guard mismatch on ${name}`);
}

const makeRecordingRpc = (reply) => {
  const calls = [];
  return {
    calls,
    async call(method, params) {
      calls.push([method, params]);
      return { ...reply };
    },
  };
};

// 1. Mocked RPC: allow_tested forced false and any `tested` response downgraded cleanly on webpack units
{
  const origWp = 'function __webpack_require__(id) { return cache[id]; }';
  const candWp = 'function __webpack_require__(moduleId) { return cache[moduleId] || null; }';
  const rpc = makeRecordingRpc({
    ok: true,
    tier: 'tested',
    proof: 'differential',
    code: candWp,
    verified_code: 'function __webpack_require__(moduleId) { return cache[moduleId]; }',
    own_renames: {},
    local_renames: { id: 'moduleId' },
    callee_proposals: {},
    prop_proposals: {},
    rejected_names: {},
    issues: [],
    tested: [{ name: '__webpack_require__', runs: 10 }],
  });
  const restorer = new StructuralRestorer({ sampleJson: async () => [] }, { rpcPool: rpc, allowTested: true });
  const res = await restorer._assess({ unit_id: 'wp.js::__webpack_require__@0' }, origWp, { code: candWp });
  assert.equal(rpc.calls.length, 1);
  assert.equal(rpc.calls[0][0], 'structural-verify-unit');
  assert.equal(rpc.calls[0][1].allow_tested, false);
  assert.equal(res.tier, 'names_only');
  assert.equal(res.proof, null);
  assert.equal('tested' in res, false);
  assert.equal(res.code, 'function __webpack_require__(moduleId) { return cache[moduleId]; }');

  // Normal unit still forwards allow_tested=true and keeps tested tier.
  const origOk = 'function a(b) { return b + 1; }';
  const candOk = 'function inc(n) { return 1 + n; }';
  const rpcOk = makeRecordingRpc({
    ok: true,
    tier: 'tested',
    proof: 'differential',
    code: candOk,
    verified_code: origOk,
    own_renames: { a: 'inc' },
    local_renames: { b: 'n' },
    callee_proposals: {},
    prop_proposals: {},
    rejected_names: {},
    issues: [],
  });
  const restorerOk = new StructuralRestorer({ sampleJson: async () => [] }, { rpcPool: rpcOk, allowTested: true });
  const resOk = await restorerOk._assess({ unit_id: 'app.js::a@0' }, origOk, { code: candOk });
  assert.equal(rpcOk.calls[0][1].allow_tested, true);
  assert.equal(resOk.tier, 'tested');
}

// 2. Real RPC: proven still passes on webpack export-getter unit, non-proven never gets `tested`
{
  const origWp = "function d(e, t) { Object.defineProperty(e, '__esModule', { value: !0 }); return t; }";
  const provenCand = "function markEsModule(exportsObj, value) { Object.defineProperty(exportsObj, '__esModule', { value: !0 }); return value; }";
  const nonProvenCand = "function markEsModule(exportsObj, value) { Object.defineProperty(exportsObj, '__esModule', { value: true }); return value || undefined; }";
  const restorer = new StructuralRestorer({ sampleJson: async () => [] }, { allowTested: true });
  const resProven = await restorer._assess({ unit_id: 'wp.js::d@0' }, origWp, { code: provenCand });
  assert.equal(resProven.tier, 'proven');
  const resNonProven = await restorer._assess({ unit_id: 'wp.js::d@0' }, origWp, { code: nonProvenCand });
  assert.notEqual(resNonProven.tier, 'tested');
  assert.ok(['names_only', 'original', 'proven'].includes(resNonProven.tier));
}

// 3. Hard-cluster sample count selection & end-to-end SOURCEMEDIC_HARD_CLUSTER_SAMPLES wiring
const SIMPLE_PACK = {
  units: [{
    unit_id: 'app.js::a@0',
    emitted_name: 'a',
    code: 'function a(b) { return b + 1; }',
    identifiers: { own: 'a', ordered_bindings: [{ id: 'b' }] },
  }],
  renamable_properties: [],
};
const HEX_OBF_PACK = {
  units: [{
    unit_id: 'app.js::_0x1a2b@0',
    emitted_name: '_0x1a2b',
    code: 'function _0x1a2b(_0x3c4d) { return _0x3c4d + 1; }',
    identifiers: { own: '_0x1a2b', ordered_bindings: [{ id: '_0x3c4d' }] },
  }],
};
const CFF_PACK = {
  units: [{
    unit_id: 'app.js::f@0',
    emitted_name: 'f',
    code: "function f(x) { const s = '0|2|1'.split('|'); let i = 0; while (true) { switch (s[i++]) { case '0': break; } break; } }",
    identifiers: { own: 'f', ordered_bindings: [{ id: 'x' }] },
  }],
};
const HIGH_DENSITY_PACK = {
  units: [{
    unit_id: 'app.js::a@0',
    emitted_name: 'a',
    code: 'function a(b, c, d) { const e = b + c; const f = e * d; const g = f - 1; return g; }',
    identifiers: {
      own: 'a',
      ordered_bindings: [{ id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'e' }, { id: 'f' }, { id: 'g' }],
    },
  }],
};
const JSCONFUSER_PACK = {
  units: [{
    unit_id: 'app.js::aB3cD9@0',
    emitted_name: 'aB3cD9',
    code: 'function aB3cD9(xY7zQ2) { return xY7zQ2 + 1; }',
    identifiers: { own: 'aB3cD9', ordered_bindings: [{ id: 'xY7zQ2' }] },
  }],
};

assert.equal(isHardOrObfuscatedCluster(SIMPLE_PACK, { deobfuscated: false }), false);
assert.equal(clusterSampleCount(SIMPLE_PACK, { deobfuscated: false, consensusN: 1, hardClusterSamples: 1 }), 1);
assert.equal(clusterSampleCount(HEX_OBF_PACK, { deobfuscated: true, consensusN: 1, hardClusterSamples: 1 }), 1);
assert.equal(clusterSampleCount(SIMPLE_PACK, { deobfuscated: false, consensusN: 1, hardClusterSamples: 3 }), 1);
assert.equal(clusterSampleCount(SIMPLE_PACK, { deobfuscated: true, consensusN: 1, hardClusterSamples: 3 }), 3);
assert.equal(clusterSampleCount(HEX_OBF_PACK, { deobfuscated: false, consensusN: 1, hardClusterSamples: 3 }), 3);
assert.equal(clusterSampleCount(CFF_PACK, { deobfuscated: false, consensusN: 1, hardClusterSamples: 3 }), 3);
assert.equal(clusterSampleCount(HIGH_DENSITY_PACK, { deobfuscated: false, consensusN: 1, hardClusterSamples: 3 }), 3);
assert.equal(clusterSampleCount(JSCONFUSER_PACK, { deobfuscated: false, consensusN: 1, hardClusterSamples: 3 }), 3);
assert.equal(clusterSampleCount(SIMPLE_PACK, { deobfuscated: false, consensusN: 4, hardClusterSamples: 2 }), 4);

// End-to-end recoverAsset with SOURCEMEDIC_HARD_CLUSTER_SAMPLES=3
{
  const prevHard = process.env.SOURCEMEDIC_HARD_CLUSTER_SAMPLES;
  const prevCons = process.env.SOURCEMEDIC_CONSENSUS_N;
  process.env.SOURCEMEDIC_HARD_CLUSTER_SAMPLES = '3';
  process.env.SOURCEMEDIC_CONSENSUS_N = '1';
  try {
    const simpleCalls = [];
    const simpleClient = {
      guidedDecoding: false,
      async sampleJson(opts) {
        simpleCalls.push(opts.numSamples);
        return [{ parsed: { units: { a: { code: 'function addOne(val) { return val + 1; }' } } }, tokens: 10, prompt_tokens: 10 }];
      },
    };
    const rSimple = new StructuralRestorer(simpleClient, { maxRepairs: 0, maxRevisits: 1 });
    await rSimple.recoverAsset('function a(b) { return b + 1; }\nconsole.log(a(2));\n', { filename: 'simple.js' });
    assert.deepEqual(simpleCalls, [1]);

    const hardCalls = [];
    const hardClient = {
      guidedDecoding: false,
      async sampleJson(opts) {
        hardCalls.push(opts.numSamples);
        if (opts.temperature === 0.0) {
          return [{ parsed: { units: { _0x1a2b: { code: 'function bad( {' } } }, tokens: 10, prompt_tokens: 10 }];
        }
        return Array.from({ length: opts.numSamples }, () => ({
          parsed: { units: { _0x1a2b: { code: 'function addOne(val) { return val + 1; }' } } },
          tokens: 10,
          prompt_tokens: 10,
        }));
      },
    };
    const rHard = new StructuralRestorer(hardClient, { maxRepairs: 0, maxRevisits: 1 });
    const ctxHard = await rHard.recoverAsset('function _0x1a2b(_0x3c4d) { return _0x3c4d + 1; }\nconsole.log(_0x1a2b(2));\n', { filename: 'hard.js' });
    assert.deepEqual([...hardCalls].sort((a, b) => a - b), [1, 2]);
    assert.equal(ctxHard.stats.units_proven, 1);
  } finally {
    if (prevHard === undefined) delete process.env.SOURCEMEDIC_HARD_CLUSTER_SAMPLES;
    else process.env.SOURCEMEDIC_HARD_CLUSTER_SAMPLES = prevHard;
    if (prevCons === undefined) delete process.env.SOURCEMEDIC_CONSENSUS_N;
    else process.env.SOURCEMEDIC_CONSENSUS_N = prevCons;
  }
}

// Truncated JSON salvage, giant-unit manifest routing + gap-fill, import idiom hints, and same-owner clustering
{
  const { parseClusterJson } = await import('../src/cluster_prompt.mjs');
  const { dispatch } = await import('../src/ast_rpc_daemon.mjs');

  const trunc = '{"module_path":"src/app.js","units":{"u1":{"restored_name":"computeTotal","renames":{"a":"items","b":"tax"}},"u2":{"restored_name":"formatRow","renames":{"x":"row","y":"trunc';
  const [obj, ok] = parseClusterJson(trunc);
  assert.equal(ok, true);
  assert.equal(obj.units.u1.restored_name, 'computeTotal');
  assert.equal(obj.units.u2.renames.x, 'row');
  assert.equal('y' in obj.units.u2.renames, false);
  const [badObj, badOk] = parseClusterJson('{"a": 1');
  assert.equal(badOk, false);
  assert.deepEqual(badObj, {});

  // Giant unit (>48 bindings) stays in rewrite Pass-1, exposes all >48 bindings in Pass-2 repair
  // with scaled maxTokens + strictly additive keep_prev, and runs targeted giant gap-fill pass!
  const letters = 'abcdef';
  const names = Array.from({ length: 56 }, (_, i) => `${letters[Math.floor(i / 10)]}${i % 10}`);
  const body = names.map((nm, i) => `const ${nm} = x + ${i};`).join('\n  ');
  const giantCode = `function g(x) {\n  ${body}\n  return ${names.join(' + ')};\n}\nconsole.log(g(1));\n`;
  const prompts = [];
  const maxTokensSeen = [];
  const giantClient = {
    guidedDecoding: false,
    async sampleJson(opts) {
      prompts.push(opts.messages[opts.messages.length - 1].content);
      maxTokensSeen.push(opts.maxTokens);
      const idx = prompts.length;
      if (idx === 1) {
        const p1Body = names.map((nm, i) => (i < 30 ? `const item${i} = baseVal + ${i};` : `const ${nm} = baseVal + ${i};`)).join('\n  ');
        const p1Ret = names.map((nm, i) => (i < 30 ? `item${i}` : nm)).join(' + ');
        const p1Code = `function sumSeries(baseVal) {\n  ${p1Body}\n  return ${p1Ret};\n}`;
        return [{ parsed: { units: { g: { restored_name: 'sumSeries', code: p1Code } } }, tokens: 200, prompt_tokens: 200 }];
      }
      const ren = {};
      if (idx === 2) {
        ren[names[0]] = 'worseOverwrite';
        for (let i = 30; i < 50; i++) ren[names[i]] = `item${i}`;
        return [{ parsed: { units: { g: { restored_name: 'genericFn', renames: ren } } }, tokens: 200, prompt_tokens: 200 }];
      }
      for (let i = 50; i < 56; i++) ren[names[i]] = `item${i}`;
      return [{ parsed: { units: { g: { restored_name: 'sumSeries', renames: ren } } }, tokens: 200, prompt_tokens: 200 }];
    },
  };
  const rGiant = new StructuralRestorer(giantClient, { maxRepairs: 1, maxRevisits: 1 });
  const ctxGiant = await rGiant.recoverAsset(giantCode, { filename: 'giant.js' });
  assert.equal(prompts.length, 3);
  assert.ok(!prompts[0].includes('Bindings to rename (in execution order):'));
  assert.ok(prompts[1].includes('Bindings to rename (in execution order):'));
  assert.ok(prompts[1].includes(`- \`${names[55]}\``));
  assert.ok(maxTokensSeen[1] > 3584);
  assert.ok(!prompts[2].includes(`- \`${names[0]}\``));
  assert.ok(prompts[2].includes(`- \`${names[55]}\``));
  const [[uid0, res0]] = Object.entries(ctxGiant.unit_results);
  const giantOut = res0.code;
  assert.ok(giantOut.includes('item55') && giantOut.includes('item0'));
  assert.equal(ctxGiant.unit_known[uid0].restored_name, 'sumSeries');
  assert.ok(!giantOut.includes('worseOverwrite'));

  // Same-owner object/Vue methods cluster together instead of fragmenting into singletons
  const vueObjCode = `
    const D = {
      data() { return { a: 1 }; },
      computed_a() { return this.a + 1; },
      computed_b() { return this.a + 2; },
      computed_c() { return this.a + 3; },
      methods_run(x) { return x + this.a; },
      methods_stop(y) { return y - this.a; },
    };
    export default D;
  `;
  const prepVue = await dispatch('structural-prepare', { code: vueObjCode, filename: 'comp.js', max_cluster_units: 4, max_cluster_chars: 3500 });
  assert.ok(Object.keys(prepVue.cluster_packs).length <= 2, `expected <=2 clusters for same-owner methods, got ${Object.keys(prepVue.cluster_packs).length}`);
}

console.log('PASS test_structural_restorer_guards.mjs');
