// Tests for webpack runtime `tested`-tier guard and `SOURCEMEDIC_HARD_CLUSTER_SAMPLES` in Node.
import assert from 'node:assert/strict';
import {
  StructuralRestorer,
  clusterSampleCount,
  isHardOrObfuscatedCluster,
  isWebpackRuntimeOrExportGetter,
  prepareRequest,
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

  // Auto mode keeps regular functions in rewrite mode on Pass 1 (even if long/many bindings) and routes
  // __top_* / whole-class / elided units directly to rename_manifest; Pass-2 repair falls back to rename_manifest.
  {
    const rAuto = new StructuralRestorer({ sampleJson: async () => [] }, { clusterMode: 'auto' });
    assert.equal(rAuto._effectiveClusterMode(SIMPLE_PACK), 'rewrite');
    assert.equal(
      rAuto._effectiveClusterMode({
        units: [{
          unit_id: 'app.js::big@0',
          code: `function big(a) { const s = "${'x'.repeat(2800)}"; return a + s.length; }`,
          identifiers: { own: 'big', ordered_bindings: [{ id: 'a' }] },
        }],
      }),
      'rewrite',
    );
    assert.equal(
      rAuto._effectiveClusterMode({
        units: [{
          unit_id: 'app.js::__top_0@0',
          code: 'const a = 1;',
          identifiers: { own: '__top_0', ordered_bindings: [{ id: 'a' }] },
        }],
      }),
      'rename_manifest',
    );
  }

  // Giant unit (>30 bindings) stays in rewrite on Pass 1, falls back to rename_manifest on Pass 2 with all
  // bindings + scaled maxTokens + strictly additive keep_prev, and runs targeted giant gap-fill on Pass 3!
  const letters = 'abcdef';
  const names = Array.from({ length: 56 }, (_, i) => `${letters[Math.floor(i / 10)]}${i % 10}`);
  const body = names.map((nm, i) => `const ${nm} = x + ${i};`).join('\n  ');
  const giantCode = `function g(x) {\n  ${body}\n  return ${names.join(' + ')};\n}\nconsole.log(g(1));\n`;
  const pass1Names = names.map((nm, i) => (i < 30 ? `item${i}` : nm));
  const pass1Body = pass1Names.map((nm, i) => `const ${nm} = baseVal + ${i};`).join('\n  ');
  const pass1Code = `function sumSeries(baseVal) {\n  ${pass1Body}\n  return ${pass1Names.join(' + ')};\n}`;
  const prompts = [];
  const maxTokensSeen = [];
  const giantClient = {
    guidedDecoding: false,
    async sampleJson(opts) {
      prompts.push(opts.messages[opts.messages.length - 1].content);
      maxTokensSeen.push(opts.maxTokens);
      const idx = prompts.length;
      if (idx === 1) {
        return [{ parsed: { units: { g: { restored_name: 'sumSeries', code: pass1Code } } }, tokens: 200, prompt_tokens: 200 }];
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

  // Upgrade 2.3: Inline prop_proposals checked against taken_props AND distinct families sharing a mangled key
  // do not suppress missing_props for one another.
  {
    const propGuardCode = [
      'function a(x) { const o = { k: x }; return o.k + 1; }',
      'function b(y) { const p = { k: y, status: 1 }; return p.k * 2 + p.status; }',
      'console.log(a(1), b(2));',
    ].join('\n');
    const propPrompts = [];
    const propClient = {
      guidedDecoding: false,
      async sampleJson(opts) {
        const text = opts.messages[opts.messages.length - 1].content;
        propPrompts.push(text);
        if (propPrompts.length === 1) {
          // Pass 1 (rewrite): rename `a`'s `.k` inline to colliding `"status"`, leave `b`'s `.k` unrenamed!
          return [{
            parsed: {
              units: {
                a: { restored_name: 'incItem', code: 'function incItem(val) { const rec = { status: val }; return rec.status + 1; }' },
                b: { restored_name: 'dblItem', code: 'function dblItem(val) { const rec = { k: val, status: 1 }; return rec.k * 2 + rec.status; }' },
              },
            },
            tokens: 100,
            prompt_tokens: 100,
          }];
        }
        return [{
          parsed: {
            units: {
              a: { restored_name: 'incItem', renames: { x: 'val', o: 'rec' } },
              b: { restored_name: 'dblItem', renames: { y: 'val', p: 'rec' } },
            },
            property_names: { f0: 'itemScore', f1: 'factorValue' },
          },
          tokens: 100,
          prompt_tokens: 100,
        }];
      },
    };
    const rProps = new StructuralRestorer(propClient, { maxRepairs: 1, maxRevisits: 1 });
    await rProps.recoverAsset(propGuardCode, { filename: 'props_guard.js' });
    assert.ok(propPrompts.length >= 2, 'expected repair round for colliding inline prop + distinct missing family');
    const repairPrompt = propPrompts[1];
    assert.ok(repairPrompt.includes('### Colliding Property Names (MUST avoid)'), `expected colliding inline prop feedback: ${repairPrompt}`);
    assert.ok(repairPrompt.includes('proposed `status` collides'), `expected inline status collision cited: ${repairPrompt}`);
    assert.ok(repairPrompt.includes('### Missing Safe Property Names'), `expected distinct missing family feedback: ${repairPrompt}`);
  }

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

  // Harness-6:
  // 1) Decomposed class/object container owner bindings (`var l = new class { ... }(); export { l as addonDevManager }`
  //    and `var J = { methods: ... }`) get renamed cleanly via pinned export anchor / callee_hints.
  const pad = '/* ' + 'x'.repeat(1500) + ' */';
  const decomposedExportCode = [
    'var l = new class {',
    `  start(a) { ${pad} return a + 1; }`,
    `  stop(b) { ${pad} return b + 2; }`,
    '}();',
    'export { l as addonDevManager };',
  ].join('\n');
  const prepDecomp = await dispatch('structural-prepare', { code: decomposedExportCode, filename: 'addons.js' });
  assert.ok((prepDecomp.decomposed_owners || []).some((o) => o.name === 'l'), 'expected decomposed_owners to include l');
  const noopClient = {
    guidedDecoding: false,
    async sampleJson() {
      return [{ parsed: { units: {} }, tokens: 10, prompt_tokens: 10 }];
    },
  };
  const rDecomp = new StructuralRestorer(noopClient, { maxRepairs: 0, maxRevisits: 1 });
  const resDecomp = await rDecomp.restoreAsset(decomposedExportCode, { filename: 'addons.js' });
  assert.equal(resDecomp.ok, true);
  assert.ok(resDecomp.code.includes('addonDevManager = new class'), `expected decomposed exported owner l renamed to addonDevManager: ${resDecomp.code.slice(0, 200)}`);

  // 2) Single missed minified binding out of 2 (50% >= 25%) triggers repair (e.g. `for (const e of ...)`)!
  const loopUnitCode = 'function helper() { return 1; }\nfor (const e of new Set(interviews.map(t => t.topic))) topic.add(new Option(e, e));';
  let loopCalls = 0;
  const loopClient = {
    guidedDecoding: false,
    async sampleJson(opts) {
      const txt = opts.messages[opts.messages.length - 1].content;
      if (!txt.includes('__top_0')) {
        return [{ parsed: { units: { helper: { restored_name: 'helper', code: 'function helper() { return 1; }' } } }, tokens: 20, prompt_tokens: 20 }];
      }
      loopCalls += 1;
      if (loopCalls === 1) {
        return [{ parsed: { units: { __top_0: { restored_name: 'populateTopics', renames: { t: 'interview' } } } }, tokens: 40, prompt_tokens: 40 }];
      }
      return [{ parsed: { units: { __top_0: { restored_name: 'populateTopics', renames: { e: 'subject', t: 'interview' } } } }, tokens: 40, prompt_tokens: 40 }];
    },
  };
  const rLoop = new StructuralRestorer(loopClient, { maxRepairs: 1, maxRevisits: 1 });
  const resLoop = await rLoop.restoreAsset(loopUnitCode, { filename: 'archive.js' });
  assert.equal(resLoop.ok, true);
  assert.ok(loopCalls >= 2, `expected repair call for 1/2 missed minified loop binding, got ${loopCalls}`);
  assert.ok(resLoop.code.includes('const subject of'), `expected loop var e renamed to subject: ${resLoop.code}`);

  // Harness-8:
  // 1) Zero-arg/zero-local unit (`function k() { return 42; }`) populates `u.identifiers`
  //    and triggers repair when `k` is left unrenamed on Pass 1.
  const zeroArgCode = 'function k() { return 42; }\nconsole.log(k());';
  let zeroCalls = 0;
  const zeroClient = {
    guidedDecoding: false,
    async sampleJson() {
      zeroCalls += 1;
      if (zeroCalls === 1) {
        return [{ parsed: { units: { k: { restored_name: 'k', code: 'function k() { return 42; }' } } }, tokens: 20, prompt_tokens: 20 }];
      }
      return [{ parsed: { units: { k: { restored_name: 'getAnswer', renames: {} } } }, tokens: 20, prompt_tokens: 20 }];
    },
  };
  const rZero = new StructuralRestorer(zeroClient, { maxRepairs: 1, maxRevisits: 1 });
  const resZero = await rZero.restoreAsset(zeroArgCode, { filename: 'zero.js' });
  assert.equal(resZero.ok, true);
  assert.equal(zeroCalls, 2, `expected repair call for zero-arg/zero-local unrenamed fn k, got ${zeroCalls}`);
  assert.ok(resZero.code.includes('function getAnswer()'), `expected k renamed to getAnswer: ${resZero.code}`);

  // 2) Small-miss repair on `proven` unit: 1/8 missed minified binding (<25% and <4) triggers
  //    targeted manifest repair when `maxRepairs >= 1`, and respects `maxRepairs === 0`.
  const eightVarCode = [
    'function f(a, b, c, d) {',
    '  const e = a + b;',
    '  const g = c + d;',
    '  const h = e * g;',
    '  return h + a;',
    '}',
    'console.log(f(1, 2, 3, 4));',
  ].join('\n');
  let smallMissCalls = 0;
  const smallMissClient = {
    guidedDecoding: false,
    async sampleJson() {
      smallMissCalls += 1;
      if (smallMissCalls === 1) {
        return [{
          parsed: {
            units: {
              f: {
                restored_name: 'computeScore',
                code: [
                  'function computeScore(alpha, beta, gamma, delta) {',
                  '  const leftSum = alpha + beta;',
                  '  const rightSum = gamma + delta;',
                  '  const h = leftSum * rightSum;',
                  '  return h + alpha;',
                  '}',
                ].join('\n'),
              },
            },
          },
          tokens: 60,
          prompt_tokens: 60,
        }];
      }
      return [{
        parsed: {
          units: {
            f: {
              restored_name: 'computeScore',
              renames: { a: 'alpha', b: 'beta', c: 'gamma', d: 'delta', e: 'leftSum', g: 'rightSum', h: 'product' },
            },
          },
        },
        tokens: 60,
        prompt_tokens: 60,
      }];
    },
  };
  const rSmallMiss = new StructuralRestorer(smallMissClient, { maxRepairs: 1, maxRevisits: 1 });
  const resSmallMiss = await rSmallMiss.restoreAsset(eightVarCode, { filename: 'score.js' });
  assert.equal(resSmallMiss.ok, true);
  assert.equal(smallMissCalls, 2, `expected repair call for 1/8 missed minified binding, got ${smallMissCalls}`);
  assert.ok(resSmallMiss.code.includes('const product = leftSum * rightSum'), `expected h renamed to product: ${resSmallMiss.code}`);

  // Respects maxRepairs: 0 cap.
  let noRepairCalls = 0;
  const noRepairClient = {
    guidedDecoding: false,
    async sampleJson() {
      noRepairCalls += 1;
      return [{
        parsed: {
          units: {
            f: {
              restored_name: 'computeScore',
              code: 'function computeScore(alpha, beta, gamma, delta) { const leftSum = alpha + beta; const rightSum = gamma + delta; const h = leftSum * rightSum; return h + alpha; }',
            },
          },
        },
        tokens: 60,
        prompt_tokens: 60,
      }];
    },
  };
  const rNoRep = new StructuralRestorer(noRepairClient, { maxRepairs: 0, maxRevisits: 1 });
  await rNoRep.restoreAsset(eightVarCode, { filename: 'score.js' });
  assert.equal(noRepairCalls, 1, `expected maxRepairs=0 to skip repair, got ${noRepairCalls} calls`);
}

// Harness-9:
// 1) external_callees_to_name cap raised from 24 -> 40 + rank-2 Vue component alias (`_ -> ClipboardIcon`)
// 2) Pass-2 `_refineConsumerFromProviders` preserves Pass-1 rename coverage (never drops bindings on sparse Pass-2)
//    + `esmSyncRenames` rank 3 overrides Wave-1 consumer guesses
// 3) Reverse-direction `consumer_to_provider` context note flows from entry chunk into shared chunk.
{
  // (1) Cap 40 + rank-2 Vue component alias
  const twoCharLoc = (idx) => String.fromCharCode(97 + Math.floor(idx / 26)) + String.fromCharCode(97 + (idx % 26));
  const impSpecs = Array.from({ length: 30 }, (_, idx) => `e${idx} as ${twoCharLoc(idx)}`).join(', ');
  const bodyCalls = Array.from({ length: 30 }, (_, idx) => `${twoCharLoc(idx)}(x)`).join(' + ');
  const capCode = [
    `import { ${impSpecs}, g as _ } from "./index-Ab12Cd34.js";`,
    'var D = { components: { ClipboardIcon: _ }, methods: { run(x) { return ' + bodyCalls + '; } } };',
    'export default D;',
  ].join('\n');
  let sawExtCount = 0;
  const capClient = {
    guidedDecoding: false,
    async sampleJson({ messages }) {
      const u = messages?.[1]?.content || '';
      const m = u.match(/## Unresolved External Callees[^\n]*\n(\[[\s\S]*?\])\n\n/);
      // Check pack via direct recoverAsset return below as well
      if (m) sawExtCount += 1;
      return [{ parsed: { units: {}, callee_hints: {}, property_names: {}, type_names: {} }, tokens: 20, prompt_tokens: 20 }];
    },
  };
  const rCap = new StructuralRestorer(capClient, { maxRepairs: 0, maxRevisits: 1 });
  const capCtx = await rCap.recoverAsset(capCode, { filename: 'Widget-Ab12Cd34.js' });
  assert.equal(capCtx.ok, true);
  const extLists = Object.values(capCtx.packs_by_cid).map((pk) => (pk.external_callees_to_name || []).length);
  assert.ok(Math.max(0, ...extLists) > 24, `expected >24 external_callees_to_name with cap 40, got ${JSON.stringify(extLists)}`);
  const clipRename = capCtx.symbol_renames_map['imp|_'];
  assert.equal(clipRename?.to, 'ClipboardIcon', 'expected rank-2 ClipboardIcon alias for `_`');
  assert.equal(clipRename?.rank, 2, 'expected rank 2 for exact component alias');

  // (2) + (3) Multi-chunk ESM Pass-2 ratchet/merge, rank-3 esmSyncRenames, and consumer->provider context hints
  const esmMain = [
    'import { a as l, b as d } from "./chunk-FX123456.js";',
    'function i(r, t = 2.5) {',
    '  return r.map(e => {',
    '    let c = l(e.bookAmount, e.currencyCode);',
    '    let n = l(e.bankAmount, e.currencyCode);',
    '    let s = Number((n - c).toFixed(2));',
    '    let a = Math.abs(s) <= t;',
    '    return { ...e, bookUsd: c, bankUsd: n, varianceUsd: s, matched: a };',
    '  });',
    '}',
    'console.log(d(i([{ bookAmount: 10, bankAmount: 11, currencyCode: "EUR" }])[0].varianceUsd));',
  ].join('\n');
  const esmChunk = [
    'var r = { USD: 1, EUR: 1.085 };',
    'function o(t, e) { let n = r[String(e || "USD").toUpperCase()] || 1; return Number((Number(t || 0) * n).toFixed(2)); }',
    'function s(t) { return "$" + Math.abs(t).toFixed(2); }',
    'export { o as a, s as b };',
  ].join('\n');
  let providerSawConsumerCtx = false;
  let pass2Ran = false;
  const esmClient = {
    guidedDecoding: false,
    async sampleJson({ messages }) {
      const user = messages?.[1]?.content || '';
      if (user.includes('### Unit `chunk-FX123456.js::')) {
        if (user.includes('consumer_to_provider') && user.includes('reconcileEntries')) {
          providerSawConsumerCtx = true;
        }
        return [{
          parsed: {
            units: {
              o: { restored_name: 'convertToUsd', renames: { t: 'amount', e: 'currencyCode', n: 'fxRate' } },
              s: { restored_name: 'formatUsd', renames: { t: 'amountUsd' } },
              __top_0: { renames: { r: 'exchangeRates' } },
            },
            property_names: {}, callee_hints: {}, type_names: {},
          },
          tokens: 50, prompt_tokens: 50,
        }];
      }
      if (user.includes('provider_to_consumer')) {
        pass2Ran = true;
        // Sparse Pass-2 response: only improves function name, omits all 7 local/param renames!
        return [{
          parsed: {
            units: {
              i: { restored_name: 'reconcileLedgerEntries', renames: {} },
            },
            property_names: {}, callee_hints: {}, type_names: {},
          },
          tokens: 40, prompt_tokens: 40,
        }];
      }
      return [{
        parsed: {
          units: {
            i: {
              restored_name: 'reconcileEntries',
              renames: { r: 'entries', t: 'toleranceUsd', e: 'entry', c: 'bookUsd', n: 'bankUsd', s: 'varianceUsd', a: 'withinTolerance' },
            },
          },
          callee_hints: { l: 'wrongGuessA', d: 'wrongGuessB' },
          property_names: {}, type_names: {},
        },
        tokens: 60, prompt_tokens: 60,
      }];
    },
  };
  const rEsm = new StructuralRestorer(esmClient, { maxRepairs: 0, maxRevisits: 1, clusterMode: 'rename_manifest' });
  const esmRes = await rEsm.restoreApp([
    { filename: 'main.js', code: esmMain },
    { filename: 'chunk-FX123456.js', code: esmChunk },
  ]);
  assert.equal(esmRes[0].ok, true);
  assert.equal(esmRes[1].ok, true);
  assert.equal(providerSawConsumerCtx, true, 'expected provider chunk to receive consumer_to_provider context from main.js');
  assert.equal(pass2Ran, true, 'expected Pass-2 refinement to run on main.js');
  assert.ok(esmRes[0].code.includes('function reconcileLedgerEntries('), `expected Pass-2 improved name: ${esmRes[0].code}`);
  for (const kept of ['entries', 'toleranceUsd', 'entry', 'bookUsd', 'bankUsd', 'varianceUsd', 'withinTolerance']) {
    assert.ok(esmRes[0].code.includes(kept), `expected Pass-1 local ${kept} preserved across sparse Pass-2: ${esmRes[0].code}`);
  }
  assert.ok(esmRes[0].code.includes('convertToUsd') && esmRes[0].code.includes('formatUsd'), `expected rank-3 provider sync names to win: ${esmRes[0].code}`);
}

// Review Fix: Family-ID `property_names` (rank 5, exact key_occs) outranks coarse unit-level inline `prop_proposals` (rank 4)
{
  const disjointPropCode = `
    function computeSummary(a, b) {
      const user = { t: a + "!" };
      const event = { t: b + 100 };
      console.log(user.t, event.t);
    }
    computeSummary("Alice", 5);
  `;
  let seenFamilyCount = 0;
  const famRankClient = {
    guidedDecoding: false,
    async sampleJson({ messages }) {
      const user = messages.find((m) => m.role === 'user')?.content || '';
      const uid = (/### Unit `([^`]+)`/.exec(user) || [])[1];
      const fams = [...user.matchAll(/"family":"(f\d+)","key":"t"[^}]*"sample":"((?:\\.|[^"\\])*)"/g)];
      seenFamilyCount = fams.length;
      const propNames = {};
      for (const [, fid, sample] of fams) {
        propNames[fid] = sample.includes('!') ? 'displayName' : 'timestamp';
      }
      return [{
        parsed: {
          module_path: 'src/summary.js',
          module_summary: 'Summary.',
          units: {
            [uid]: {
              restored_name: 'computeSummary',
              summary: 'Prints user and event.',
              // Rewrite mode inline rename uses `displayName` for both user.t and event.t (coarse inline prop_proposals rank 4)
              // while `property_names` cleanly distinguishes BOTH families `f0` -> displayName and `f1` -> timestamp.
              code: 'function computeSummary(label, offset) {\n  const user = { displayName: label + "!" };\n  const event = { displayName: offset + 100 };\n  console.log(user.displayName, event.displayName);\n}',
            },
          },
          property_names: propNames,
          callee_hints: {},
          type_names: {},
        },
        tokens: 50,
        prompt_tokens: 50,
      }];
    },
  };
  const rFam = new StructuralRestorer(famRankClient, { maxRepairs: 0, maxRevisits: 1, clusterMode: 'rewrite' });
  const famRes = await rFam.restoreAsset(disjointPropCode, { filename: 'summary.js' });
  assert.equal(famRes.ok, true);
  assert.equal(seenFamilyCount, 2, 'expected two disjoint property families for user.t and event.t');
  assert.ok(famRes.code.includes('displayName') && famRes.code.includes('timestamp'), `expected family property_names (rank 5) to distinguish both families over inline rank-4 prop_proposals: ${famRes.code}`);
}

// Harness-13:
// 1) Cohesive small-bundle clustering defaults (`maxClusterUnits = 8`, `maxClusterChars = 3500`)
//    so 5-8 tiny cohesive units stay in 1 cluster instead of shattering.
{
  const req = prepareRequest('function a(x){return x+1;}');
  assert.equal(req.max_cluster_units, 8);
  assert.equal(req.max_cluster_chars, 3500);
  const rDef = new StructuralRestorer({ sampleJson: async () => [] });
  assert.equal(rDef.maxClusterUnits, 8);
  assert.equal(rDef.maxClusterChars, 3500);

  const tinySixCode = [
    'function a(x) { return b(x) + 1; }',
    'function b(x) { return c(x) + 2; }',
    'function c(x) { return d(x) + 3; }',
    'function d(x) { return e(x) + 4; }',
    'function e(x) { return f(x) + 5; }',
    'function f(x) { return x * 2; }',
    'console.log(a(1));',
  ].join('\n');
  const tinyClient = {
    guidedDecoding: false,
    async sampleJson() {
      return [{ parsed: { units: {} }, tokens: 10, prompt_tokens: 10 }];
    },
  };
  const rTiny = new StructuralRestorer(tinyClient, { maxRepairs: 0, maxRevisits: 1 });
  const tinyCtx = await rTiny.recoverAsset(tinySixCode, { filename: 'tiny6.js' });
  const fnClusters = tinyCtx.clusters.filter((c) => !String(c.id).startsWith('cluster_top_'));
  assert.equal(fnClusters.length, 1, `expected 6 tiny cohesive functions in 1 cluster, got ${fnClusters.length}`);
  assert.equal(fnClusters[0].unitIds.length, 6);
}

// 2) Anchor-first Wave 1 (`clusters.length <= 4`): top-priority anchor runs alone on Wave 1 so
//    its verified names, callee_hints, and knownPropNames propagate to Wave 2 clusters;
//    and cross-cluster `top_down_refine` refines weak units when `knownPropNames` populated across clusters.
{
  const makePadBody = (pfx) => Array.from({ length: 45 }, (_, i) => `const ${pfx}${i} = "${pfx}_segment_${i}_0123456789";`).join(' ')
    + ` console.log(${Array.from({ length: 45 }, (_, i) => `${pfx}${i}`).join(', ')});`;
  const waveCode = [
    `function a(x) { ${makePadBody('wp')} const o = { k: "PIER-A4" }; document.getElementById("dock").textContent = o.k; return b(o, x); }`,
    `function b(r, y) { ${makePadBody('wq')} return r.k + ":" + y; }`,
    'document.getElementById("btn").addEventListener("click", () => a(1));',
  ].join('\n');
  let activeInFlight = 0;
  let maxWave1Concurrency = 0;
  let callNum = 0;
  let wave2SawAnchorName = false;
  let wave2SawDecodedProp = false;
  const waveClient = {
    guidedDecoding: false,
    async sampleJson({ messages }) {
      callNum += 1;
      activeInFlight += 1;
      if (callNum === 1) maxWave1Concurrency = Math.max(maxWave1Concurrency, activeInFlight);
      await new Promise((r) => setTimeout(r, 15));
      const user = messages.find((m) => m.role === 'user')?.content || '';
      const hasA = user.includes('### Unit `wave.js::a@');
      const hasB = user.includes('### Unit `wave.js::b@');
      if (hasB && !hasA) {
        if (user.includes('renderDockStatus') || user.includes('formatDockLabel')) wave2SawAnchorName = true;
        if (user.includes('pierCode')) wave2SawDecodedProp = true;
      }
      const fid = (/"family":"(f\d+)"/.exec(user) || [])[1] || 'f0';
      activeInFlight -= 1;
      if (hasA) {
        return [{
          parsed: {
            units: {
              a: { restored_name: 'renderDockStatus', renames: { x: 'slotIndex', o: 'dockRecord' } },
            },
            property_names: { [fid]: 'pierCode' },
            callee_hints: { b: { name: 'formatDockLabel', role: 'formatter' } },
            type_names: {},
          },
          tokens: 40,
          prompt_tokens: 40,
        }];
      }
      return [{
        parsed: {
          units: {
            b: { restored_name: 'formatDockLabel', renames: { r: 'dockRecord', y: 'slotIndex' } },
          },
          property_names: { [fid]: 'pierCode' },
          callee_hints: {},
          type_names: {},
        },
        tokens: 40,
        prompt_tokens: 40,
      }];
    },
  };
  const rWave = new StructuralRestorer(waveClient, {
    maxClusterUnits: 1,
    maxClusterChars: 2000,
    maxRepairs: 0,
    maxRevisits: 1,
    clusterMode: 'rename_manifest',
  });
  const waveCtx = await rWave.recoverAsset(waveCode, { filename: 'wave.js' });
  assert.ok(waveCtx.clusters.length >= 2 && waveCtx.clusters.length <= 4, `expected 2..4 clusters, got ${waveCtx.clusters.length}`);
  assert.equal(maxWave1Concurrency, 1, 'expected Wave 1 to run anchor cluster alone (waveWidth=1) when clusters.length <= 4');
  assert.equal(wave2SawAnchorName, true, 'expected Wave 2 cluster to receive Wave 1 anchor name / callee_hints');
  assert.equal(wave2SawDecodedProp, true, 'expected Wave 2 cluster to receive Wave 1 knownPropNames');

  // Cross-cluster `top_down_refine`: when an early cluster ran BEFORE another cluster decoded a
  // single property in `knownPropNames` (not >=3 props!), weak unit still gets refined with decoded props.
  const tdCode = [
    `function a(x) { ${makePadBody('ta')} return b(x) + ":" + x.k; }`,
    `function b(r) { ${makePadBody('tb')} const rec = { k: "BERTH-9" }; document.getElementById("out").textContent = rec.k; return r ? r.k : rec.k; }`,
    'document.getElementById("go").addEventListener("click", () => a({ k: "BERTH-9" }));',
  ].join('\n');
  let tdRefineSeen = false;
  const tdClient = {
    guidedDecoding: false,
    async sampleJson({ messages }) {
      const user = messages.find((m) => m.role === 'user')?.content || '';
      const hasA = user.includes('### Unit `td.js::a@');
      if (hasA && user.includes('top_down_refine') && user.includes('berthCode')) {
        tdRefineSeen = true;
        return [{
          parsed: {
            units: { a: { restored_name: 'loadBerthRecord', renames: { x: 'berthEntry' } } },
            property_names: {},
            callee_hints: {},
            type_names: {},
          },
          tokens: 40,
          prompt_tokens: 40,
        }];
      }
      if (hasA) {
        // Early Wave 1: weak generic name `helper` before Wave 2 decodes `f0 -> berthCode`.
        return [{
          parsed: {
            units: { a: { restored_name: 'helper', renames: { x: 'arg' } } },
            property_names: {},
            callee_hints: {},
            type_names: {},
          },
          tokens: 40,
          prompt_tokens: 40,
        }];
      }
      const tdFid = (/"family":"(f\d+)"/.exec(user) || [])[1] || 'f0';
      return [{
        parsed: {
          units: { b: { restored_name: 'renderBerthCode', renames: { r: 'entry', rec: 'berth' } } },
          property_names: { [tdFid]: 'berthCode' },
          callee_hints: {},
          type_names: {},
        },
        tokens: 40,
        prompt_tokens: 40,
      }];
    },
  };
  const rTd = new StructuralRestorer(tdClient, {
    maxClusterUnits: 1,
    maxClusterChars: 2000,
    maxRepairs: 0,
    maxRevisits: 1,
    clusterMode: 'rename_manifest',
  });
  const tdRes = await rTd.restoreAsset(tdCode, { filename: 'td.js' });
  assert.equal(tdRes.ok, true);
  assert.equal(tdRefineSeen, true, 'expected cross-cluster top_down_refine to re-run early weak cluster once knownPropNames populated');
  assert.ok(tdRes.code.includes('function loadBerthRecord('), `expected refined unit name in output: ${tdRes.code.slice(0, 300)}`);
}

// 3) Property repair: intra-cluster duplicate target property names & still-minified (<=2-char)
//    proposed property names trigger repair and accept fixed names on Pass 2.
{
  const dupPropCode = [
    'function a(x, y) {',
    '  const inv = { p: x + "USD", q: y + 10 };',
    '  return inv.p + ":" + inv.q;',
    '}',
    'console.log(a("100", 5));',
  ].join('\n');
  const seenPrompts = [];
  const dupClient = {
    guidedDecoding: false,
    async sampleJson({ messages }) {
      const firstUser = messages.find((m) => m.role === 'user')?.content || '';
      const lastUser = messages[messages.length - 1]?.content || '';
      seenPrompts.push(lastUser);
      const fids = [...firstUser.matchAll(/"family":"(f\d+)","key":"([pq])"/g)];
      const fidP = (fids.find((m) => m[2] === 'p') || [])[1] || 'f0';
      const fidQ = (fids.find((m) => m[2] === 'q') || [])[1] || 'f1';
      if (seenPrompts.length === 1) {
        // Propose duplicate target name `invoiceField` for BOTH families!
        return [{
          parsed: {
            units: {
              a: { restored_name: 'formatInvoice', renames: { x: 'currencyText', y: 'baseFee', inv: 'invoice' } },
            },
            property_names: { [fidP]: 'invoiceField', [fidQ]: 'invoiceField' },
            callee_hints: {},
            type_names: {},
          },
          tokens: 50,
          prompt_tokens: 50,
        }];
      }
      return [{
        parsed: {
          units: {
            a: { restored_name: 'formatInvoice', renames: { x: 'currencyText', y: 'baseFee', inv: 'invoice' } },
          },
          property_names: { [fidP]: 'currencyLabel', [fidQ]: 'totalAmount' },
          callee_hints: {},
          type_names: {},
        },
        tokens: 50,
        prompt_tokens: 50,
      }];
    },
  };
  const rDup = new StructuralRestorer(dupClient, { maxRepairs: 1, maxRevisits: 1, clusterMode: 'rename_manifest' });
  const dupRes = await rDup.restoreAsset(dupPropCode, { filename: 'dup_props.js' });
  assert.equal(dupRes.ok, true);
  assert.equal(seenPrompts.length, 2, 'expected repair round for intra-cluster duplicate property_names');
  assert.ok(seenPrompts[1].includes('duplicates property family'), `expected duplicate family feedback: ${seenPrompts[1]}`);
  assert.ok(dupRes.code.includes('currencyLabel') && dupRes.code.includes('totalAmount'), `expected distinct repaired property names in output: ${dupRes.code}`);

  // Still-minified (<=2-char) proposed property name (`iv`) triggers repair and gets replaced.
  const shortPrompts = [];
  const shortClient = {
    guidedDecoding: false,
    async sampleJson({ messages }) {
      const firstUser = messages.find((m) => m.role === 'user')?.content || '';
      const lastUser = messages[messages.length - 1]?.content || '';
      shortPrompts.push(lastUser);
      const fids = [...firstUser.matchAll(/"family":"(f\d+)","key":"([pq])"/g)];
      const fidP = (fids.find((m) => m[2] === 'p') || [])[1] || 'f0';
      const fidQ = (fids.find((m) => m[2] === 'q') || [])[1] || 'f1';
      if (shortPrompts.length === 1) {
        return [{
          parsed: {
            units: {
              a: { restored_name: 'formatInvoice', renames: { x: 'currencyText', y: 'baseFee', inv: 'invoice' } },
            },
            property_names: { [fidP]: 'iv', [fidQ]: 'totalAmount' },
            callee_hints: {},
            type_names: {},
          },
          tokens: 50,
          prompt_tokens: 50,
        }];
      }
      return [{
        parsed: {
          units: {
            a: { restored_name: 'formatInvoice', renames: { x: 'currencyText', y: 'baseFee', inv: 'invoice' } },
          },
          property_names: { [fidP]: 'currencyLabel', [fidQ]: 'totalAmount' },
          callee_hints: {},
          type_names: {},
        },
        tokens: 50,
        prompt_tokens: 50,
      }];
    },
  };
  const rShort = new StructuralRestorer(shortClient, { maxRepairs: 1, maxRevisits: 1, clusterMode: 'rename_manifest' });
  const shortRes = await rShort.restoreAsset(dupPropCode, { filename: 'short_props.js' });
  assert.equal(shortRes.ok, true);
  assert.equal(shortPrompts.length, 2, 'expected repair round for <=2-char proposed property name');
  assert.ok(shortPrompts[1].includes('### Still-Minified Property Names'), `expected still-minified feedback: ${shortPrompts[1]}`);
  assert.ok(shortRes.code.includes('currencyLabel') && shortRes.code.includes('totalAmount'), `expected expanded property name in output: ${shortRes.code}`);
}

// 4) Cross-cluster property tie-breaking: grounded (object-literal + DOM) cluster beats
//    ungrounded cluster with MORE bare read sites.
{
  const makePadGround = (pfx) => Array.from({ length: 45 }, (_, i) => `const ${pfx}${i} = "${pfx}_segment_${i}_0123456789";`).join(' ')
    + ` console.log(${Array.from({ length: 45 }, (_, i) => `${pfx}${i}`).join(', ')});`;
  const groundCode = [
    `function a() { ${makePadGround('ga')} const rec = { k: "PIER-A4" }; document.getElementById("pier").textContent = rec.k; return b(rec); }`,
    `function b(r) { ${makePadGround('gb')} return r.k + "|" + r.k + "|" + r.k + "|" + r.k + "|" + r.k; }`,
    'console.log(a());',
  ].join('\n');
  const groundClient = {
    guidedDecoding: false,
    async sampleJson({ messages }) {
      const user = messages.find((m) => m.role === 'user')?.content || '';
      const gFid = (/"family":"(f\d+)"/.exec(user) || [])[1] || 'f0';
      if (user.includes('### Unit `ground.js::a@')) {
        return [{
          parsed: {
            units: { a: { restored_name: 'showPierAssignment', renames: { rec: 'berth' } } },
            property_names: { [gFid]: 'pierCode' },
            callee_hints: {},
            type_names: {},
          },
          tokens: 40,
          prompt_tokens: 40,
        }];
      }
      // Cluster `b` has 5 bare read sites vs cluster `a`'s 2 sites, yet `b` is ungrounded!
      return [{
        parsed: {
          units: { b: { restored_name: 'repeatValue', renames: { r: 'entry' } } },
          property_names: { [gFid]: 'bareReadGuess' },
          callee_hints: {},
          type_names: {},
        },
        tokens: 40,
        prompt_tokens: 40,
      }];
    },
  };
  const rGround = new StructuralRestorer(groundClient, {
    maxClusterUnits: 1,
    maxClusterChars: 2000,
    maxRepairs: 0,
    maxRevisits: 1,
    clusterMode: 'rename_manifest',
  });
  const groundRes = await rGround.restoreAsset(groundCode, { filename: 'ground.js' });
  assert.equal(groundRes.ok, true);
  assert.ok(groundRes.code.includes('pierCode'), `expected grounded literal+DOM cluster name pierCode to beat 5-site bare reader: ${groundRes.code}`);
  assert.ok(!groundRes.code.includes('bareReadGuess'), `ungrounded bare reader must not overwrite grounded pierCode: ${groundRes.code}`);
}

// 5) Repair-loop hygiene: keeping idiomatic loop/coord bindings causes zero Pass-2 repair calls,
//    while leaving a real minified binding (`e`) unrenamed still triggers Pass-2 repair.
{
  const idiomaticCode = 'function a(e, x, y) { let total = 0; for (let i = 0; i < e.length; i++) { total += e[i] + x + y; } return total; }\nconsole.log(a([1, 2], 3, 4));\n';
  let keepCalls = 0;
  const rKeep = new StructuralRestorer({
    guidedDecoding: false,
    async sampleJson() {
      keepCalls += 1;
      return [{ parsed: { units: { a: { restored_name: 'sumOffset', renames: { e: 'values', x: 'x', y: 'y', i: 'i' } } } }, tokens: 20, prompt_tokens: 20 }];
    },
  }, { maxRepairs: 1, maxRevisits: 1, clusterMode: 'rename_manifest' });
  const keepRes = await rKeep.restoreAsset(idiomaticCode, { filename: 'idiomatic.js' });
  assert.equal(keepRes.ok, true);
  assert.equal(keepCalls, 1, 'idiomatic x/y/i must not trigger Pass-2 repair');
  assert.equal(keepRes.stats.repair_calls, 0);

  let missCalls = 0;
  const rMiss = new StructuralRestorer({
    guidedDecoding: false,
    async sampleJson() {
      missCalls += 1;
      if (missCalls === 1) {
        return [{ parsed: { units: { a: { restored_name: 'sumOffset', renames: { x: 'x', y: 'y', i: 'i' } } } }, tokens: 20, prompt_tokens: 20 }];
      }
      return [{ parsed: { units: { a: { restored_name: 'sumOffset', renames: { e: 'values', x: 'x', y: 'y', i: 'i' } } } }, tokens: 20, prompt_tokens: 20 }];
    },
  }, { maxRepairs: 1, maxRevisits: 1, clusterMode: 'rename_manifest' });
  const missRes = await rMiss.restoreAsset(idiomaticCode, { filename: 'miss_e.js' });
  assert.equal(missRes.ok, true);
  assert.equal(missCalls, 2, 'omitted real minified binding `e` must still trigger Pass-2 repair');
  assert.equal(missRes.stats.repair_calls, 1);
  assert.ok(missRes.code.includes('values'));

  // MapService honors SOURCEMEDIC_CLUSTER_MODE when clusterMode is unset
  const { MapService } = await import('../src/map_service.mjs');
  const prevEnv = process.env.SOURCEMEDIC_CLUSTER_MODE;
  try {
    process.env.SOURCEMEDIC_CLUSTER_MODE = 'rename_manifest';
    assert.equal(new MapService({ getClient: () => null }).clusterMode, 'rename_manifest');
    assert.equal(new MapService({ getClient: () => null, clusterMode: 'rewrite' }).clusterMode, 'rewrite');
  } finally {
    if (prevEnv === undefined) delete process.env.SOURCEMEDIC_CLUSTER_MODE;
    else process.env.SOURCEMEDIC_CLUSTER_MODE = prevEnv;
  }
}

console.log('PASS test_structural_restorer_guards.mjs');
