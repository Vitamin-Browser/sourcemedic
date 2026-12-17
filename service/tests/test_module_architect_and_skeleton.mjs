import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ARCHITECT_SCHEMA_VERSION,
  ARCHITECT_RESPONSE_SCHEMA,
  SUBSYSTEM_ARCHITECT_RESPONSE_SCHEMA,
  applyArchitectPlan,
  applyPriorModulePlan,
  clusterModulesIntoSubsystems,
  deriveBundleStem,
  sanitizeModulePath,
  rebalanceModuleGroups,
  buildArchitectMessages,
  runModuleArchitect,
} from '../src/module_architect.mjs';
import { dispatch } from '../src/ast_rpc_daemon.mjs';
import { MapService } from '../src/map_service.mjs';

test('deriveBundleStem and sanitizeModulePath produce clean .js paths without traversal', () => {
  assert.equal(deriveBundleStem('dist/s/player/1ba5f3ca/base.js'), 'player-base');
  assert.equal(deriveBundleStem('dist/assets/feed-grid.a1b2c3d4.js'), 'feed-grid');

  const used = new Set();
  const p1 = sanitizeModulePath('webpack:///../player/Controls.ts', { ext: '.js', usedPaths: used });
  const p2 = sanitizeModulePath('src/player/Controls.ts', { ext: '.js', usedPaths: used });
  assert.equal(p1, 'src/player/Controls.js');
  assert.equal(p2, 'src/player/Controls-2.js');

  const lib = sanitizeModulePath('node_modules/react/index.js', { ext: '.js', usedPaths: used });
  assert.equal(lib, 'src/vendor/react/index.js');
});

test('rebalanceModuleGroups splits oversized modules and merges tiny 1-function shards', () => {
  const units = new Map();
  const unitIds = [];
  for (let i = 0; i < 30; i++) {
    const id = `u_${i}`;
    unitIds.push(id);
    units.set(id, { id, name: `fn_${i}`, code: 'x'.repeat(1200), strings: [`topic_${i % 3}`] });
  }
  const tinyId = 'u_tiny';
  units.set(tinyId, { id: tinyId, name: 'tiny', code: 'function tiny(){return 1;}', strings: [] });
  const engine = { units, exports: new Map() };

  const balanced = rebalanceModuleGroups([
    { id: 'mod_0', path: 'src/big.js', unitIds, exports: [], strings: [], latentTypes: [] },
    { id: 'mod_1', path: 'src/tiny.js', unitIds: [tinyId], exports: [], strings: [], latentTypes: [] },
  ], engine, { maxUnitsPerModule: 12, maxCharsPerModule: 15000, minUnitsToKeep: 2, minCharsToKeep: 1400 });

  assert.ok(balanced.length >= 3, `expected big module to split into >= 3 chunks, got ${balanced.length}`);
  assert.ok(balanced.every((m) => m.unitIds.length <= 12), 'no module exceeds maxUnitsPerModule');
  const allUnits = balanced.flatMap((m) => m.unitIds);
  assert.ok(allUnits.includes(tinyId), 'tiny shard was merged rather than dropped');
});

test('runModuleArchitect renames, merges, and splits modules via mocked client', async () => {
  assert.equal(ARCHITECT_SCHEMA_VERSION, 'sourcemedic.architect.v1');
  assert.ok(ARCHITECT_RESPONSE_SCHEMA.properties.rename);

  const mods = [
    { id: 'mod_0', path: 'src/part-1.js', unitIds: ['u1', 'u2'], exports: ['playVideo'], strings: ['video-player', 'captions'], latentTypes: [], domTriggers: ['click on Play'] },
    { id: 'mod_1', path: 'src/part-2.js', unitIds: ['u3'], exports: [], strings: ['captions'], latentTypes: [], domTriggers: [] },
    { id: 'mod_2', path: 'src/part-3.js', unitIds: ['u4', 'u5'], exports: ['fetchFeed'], strings: ['innertube', 'recommendations'], latentTypes: [], domTriggers: [] },
  ];
  const msgs = buildArchitectMessages(mods, { filename: 'dist/base.js', pageUrl: 'https://www.youtube.com/' });
  assert.equal(msgs.length, 2);
  assert.match(msgs[1].content, /video-player/);

  const mockClient = {
    async generate() {
      return {
        text: JSON.stringify({
          rename: {
            mod_0: { path: 'src/player/playback-controls.js', summary: 'Controls video playback and captions.' },
            mod_2: { path: 'src/feed/recommendations-api.js', summary: 'Fetches homepage recommendations from Innertube.' },
          },
          merge: [['mod_0', 'mod_1']],
          split: [],
        }),
      };
    },
  };

  const out = await runModuleArchitect(mockClient, mods, { filename: 'dist/base.js' });
  assert.equal(out.applied, true);
  assert.equal(out.modules.length, 2);
  assert.equal(out.modules[0].path, 'src/player/playback-controls.js');
  assert.deepEqual(out.modules[0].unitIds, ['u1', 'u2', 'u3']);
  assert.equal(out.modules[1].path, 'src/feed/recommendations-api.js');
});

test('structural-skeleton RPC and MapService.skeletonAsset return clean multi-module skeleton immediately', async () => {
  const sampleBundle = `
    (function() {
      function a(x) { console.log("player-seek", "captions-track"); return b(x + 1); }
      function b(y) { console.log("player-volume", "captions-track"); return y * 2; }
      function c(z) { console.log("feed-card", "recommendations-grid"); return d(z); }
      function d(w) { console.log("feed-card", "recommendations-sort"); return w.filter(Boolean); }
      window.Player = { seek: a, volume: b };
      window.Feed = { render: c, filter: d };
    })();
  `;
  const skel = await dispatch('structural-skeleton', { code: sampleBundle, filename: 'dist/youtube/base.js' });
  assert.equal(skel.ok, true);
  assert.ok(Array.isArray(skel.modules) && skel.modules.length >= 1);
  for (const m of skel.modules) {
    assert.ok(m.path.startsWith('src/'), `module path starts with src/: ${m.path}`);
    assert.ok(m.path.endsWith('.js'), `module path keeps .js extension: ${m.path}`);
    assert.equal(m.status, 'skeleton');
    assert.ok(m.code.includes('[sourcemedic: skeleton'));
    assert.ok(Array.isArray(m.slots) && m.slots.length > 0);
  }

  const svc = new MapService({ mockMode: true });
  const httpSkel = await svc.skeletonAsset({ code: sampleBundle, filename: 'dist/youtube/base.js' });
  assert.equal(httpSkel.ok, true);
  assert.ok(httpSkel.modules.length >= 1);

  // Locking Phase-1 module_plan into Phase-2 mapAsset keeps the exact locked filenames (0% drift)
  // even if the cluster model proposes a different module_path, and accepts priority_module_id.
  const lockedPlan = httpSkel.modules.map((m, idx) => ({
    id: m.id,
    path: `src/locked/custom-slot-${idx}.js`,
    summary: `Locked module ${idx}`,
    unitIds: m.unitIds || [],
  }));
  const mockClusterClient = {
    async generate() {
      throw new Error('runModuleArchitect should NOT be called when locked module_plan is supplied');
    },
    async sampleJson() {
      return [{
        parsed: {
          module_path: 'src/drifted/should-be-ignored.js',
          summary: 'Attempted drift',
          units: {},
          bindings: {},
          prop_renames: {},
        },
        raw_text: '{}',
      }];
    },
  };
  const recoveringSvc = new MapService({ getClient: async () => mockClusterClient, mockMode: false });
  const mapped = await recoveringSvc.mapAsset({
    code: sampleBundle,
    filename: 'dist/youtube/base.js',
    cluster_mode: 'rename_manifest',
    module_plan: lockedPlan,
    priority_module_id: lockedPlan[0].id,
  });
  assert.equal(mapped.ok, true);
  assert.equal(mapped.origin, 'recovered');
  assert.ok(Array.isArray(mapped.modules) && mapped.modules.length >= 1, 'recovered response includes split modules');
  const mappedPaths = mapped.modules.map((m) => m.virtualPath || m.path);
  for (const entry of lockedPlan) {
    assert.ok(mappedPaths.includes(entry.path), `locked path ${entry.path} preserved in Phase 2 (got ${mappedPaths.join(', ')})`);
  }
  assert.ok(!mappedPaths.includes('src/drifted/should-be-ignored.js'), 'cluster module_path did not drift locked path');

  // Carrying forward prior_module_plan across upstream deploys preserves filenames with 0 LLM tokens!
  const carried = applyPriorModulePlan(
    [{ id: 'mod_new_0', path: 'src/generic-0.js', unitIds: ['u_x'], exports: ['seek', 'volume'], strings: ['player-seek', 'captions-track'], clues: { endpoints: ['/api/player'] } }],
    [{ id: 'mod_old_0', path: 'src/player/controls.js', summary: 'Video controls', exports: ['seek', 'volume'], strings: ['player-seek'], clues: { endpoints: ['/api/player'] } }],
  );
  assert.equal(carried.matchedCount, 1);
  assert.equal(carried.unmatchedCount, 0);
  assert.equal(carried.modules[0].path, 'src/player/controls.js');

  const priorSkelPlan = httpSkel.modules.map((m, idx) => ({
    id: m.id,
    path: `src/deploy-stable/mod-${idx}.js`,
    summary: `Deploy stable ${idx}`,
    unitIds: m.unitIds || [],
    exports: m.exports || [],
    strings: m.strings || [],
    clues: m.clues || {},
  }));
  const noLlmClient = {
    async generate() {
      throw new Error('runModuleArchitect should NOT be called when 100% of modules carry forward from prior_module_plan');
    },
  };
  const carrySvc = new MapService({ getClient: async () => noLlmClient, mockMode: false });
  const carriedSkel = await carrySvc.skeletonAsset({
    code: sampleBundle,
    filename: 'dist/youtube/base.v2.js',
    prior_module_plan: priorSkelPlan,
  });
  assert.equal(carriedSkel.ok, true);
  assert.equal(carriedSkel.carried_forward, priorSkelPlan.length);
  assert.equal(carriedSkel.architect_applied, false);
  for (const entry of priorSkelPlan) {
    assert.ok(carriedSkel.modules.some((m) => m.path === entry.path), `carried path ${entry.path} kept across deploy`);
  }
});

test('runModuleArchitect works with real ModelClient sampleJson interface and skeleton rebuilds code/slots after merge and split', async () => {
  const twoGroupBundle = `
    (function() {
      function p1(x) { console.log("player-seek", "captions-track"); return p2(x + 1); }
      function p2(y) { console.log("player-volume", "captions-track"); return y * 2; }
      function f1(z) { console.log("feed-card", "recommendations-grid"); return f2(z); }
      function f2(w) { console.log("feed-card", "recommendations-sort"); return w.filter(Boolean); }
      window.Player = { seek: p1, volume: p2 };
      window.Feed = { render: f1, filter: f2 };
    })();
  `;
  // Force 2 initial modules by using a tiny max_units_per_module, then have sampleJson split/rename.
  const baseSkel = await dispatch('structural-skeleton', {
    code: twoGroupBundle,
    filename: 'dist/youtube/base.js',
    max_units_per_module: 2,
    max_chars_per_module: 400,
  });
  assert.ok(baseSkel.modules.length >= 2, `expected >= 2 initial modules, got ${baseSkel.modules.length}`);
  const firstMod = baseSkel.modules[0];
  const secondMod = baseSkel.modules[1];
  let sampleJsonCalls = 0;
  const sampleJsonClient = {
    async sampleJson({ messages, jsonSchema }) {
      sampleJsonCalls += 1;
      assert.ok(jsonSchema?.properties?.rename, 'Architect must pass ARCHITECT_RESPONSE_SCHEMA to sampleJson');
      assert.match(messages[0].content, /SourceMedic Architect/);
      return [{
        parsed: {
          rename: {
            [firstMod.id]: { path: 'src/player/playback.js', summary: 'Combined playback and feed helper.' },
          },
          merge: [[firstMod.id, secondMod.id]],
          split: [],
        },
        raw: '{}',
      }];
    },
  };
  const svc = new MapService({ getClient: async () => sampleJsonClient, mockMode: false });
  const mergedSkel = await svc.skeletonAsset({
    code: twoGroupBundle,
    filename: 'dist/youtube/base.js',
    max_units_per_module: 2,
    max_chars_per_module: 400,
  });
  assert.equal(sampleJsonCalls, 1, 'runModuleArchitect must invoke ModelClient.sampleJson');
  assert.equal(mergedSkel.architect_applied, true);
  const mergedMod = mergedSkel.modules.find((m) => m.path === 'src/player/playback.js');
  assert.ok(mergedMod, 'renamed merged module present');
  const expectedMergedUids = [...firstMod.unitIds, ...secondMod.unitIds];
  assert.equal(mergedMod.slots.length, expectedMergedUids.length, 'merged module slots include both merged modules');
  for (const uid of expectedMergedUids) {
    const uName = baseSkel.modules.flatMap((m) => m.slots).find((s) => s.unitId === uid)?.name;
    if (uName) assert.ok(mergedMod.code.includes(uName), `rebuilt skeleton code contains merged unit ${uName}`);
  }
  assert.ok(mergedMod.code.includes('Combined playback and feed helper.'), 'rebuilt skeleton header includes updated summary');

  // Single-module locked plan must preserve locked path, summary, and slots in Phase-2 recovery!
  const singleBundle = 'function a(x) { return x + 1; }\nconsole.log(a(2));';
  const singleSkel = await dispatch('structural-skeleton', { code: singleBundle, filename: 'dist/solo.js' });
  assert.equal(singleSkel.modules.length, 1);
  const singleLocked = [{
    id: singleSkel.modules[0].id,
    path: 'src/solo/locked-math.js',
    summary: 'Locked single-module math helper.',
    unitIds: singleSkel.modules[0].unitIds,
  }];
  const singleClient = {
    async sampleJson() {
      return [{
        parsed: {
          module_path: 'src/drifted/wrong.js',
          module_summary: 'Drifted',
          units: {},
          type_names: {},
          callee_hints: {},
        },
        raw: '{}',
      }];
    },
  };
  const singleSvc = new MapService({ getClient: async () => singleClient, mockMode: false });
  const singleMapped = await singleSvc.mapAsset({
    code: singleBundle,
    filename: 'dist/solo.js',
    cluster_mode: 'rename_manifest',
    module_plan: singleLocked,
  });
  assert.equal(singleMapped.ok, true);
  assert.equal(singleMapped.modules[0].virtualPath, 'src/solo/locked-math.js');
  assert.equal(singleMapped.modules[0].summary, 'Locked single-module math helper.');
  assert.ok(Array.isArray(singleMapped.modules[0].slots) && singleMapped.modules[0].slots.length > 0);
});

test('chained merges, graph-affinity subsystem clustering, Stage-A schema, and split candidateSubgroups', async () => {
  // 1. Chained merges: [["mod_0", "mod_1"], ["mod_1", "mod_2"]] must fold all 3 into mod_0.
  const chained = applyArchitectPlan(
    [
      { id: 'mod_0', path: 'src/a.js', unitIds: ['u1'], slots: [{ unitId: 'u1' }] },
      { id: 'mod_1', path: 'src/b.js', unitIds: ['u2'], slots: [{ unitId: 'u2' }] },
      { id: 'mod_2', path: 'src/c.js', unitIds: ['u3'], slots: [{ unitId: 'u3' }] },
    ],
    {
      rename: { mod_0: { path: 'src/player/core.js', summary: 'Combined player core.' } },
      merge: [['mod_0', 'mod_1'], ['mod_1', 'mod_2']],
      split: [],
    },
  );
  assert.equal(chained.length, 1);
  assert.deepEqual(chained[0].unitIds, ['u1', 'u2', 'u3']);
  assert.equal(chained[0].slots.length, 3);

  // 2. Call-graph + clue affinity keeps player-ui + player-api + player-state in the same subsystem!
  const megaMods = [];
  for (let i = 0; i < 60; i++) {
    const group = Math.floor(i / 15); // 4 domains x 15 modules each (mixed layers ui/api/state)
    const domain = ['player', 'feed', 'billing', 'settings'][group];
    const layer = ['ui', 'api', 'state'][i % 3];
    const calls = [];
    if (i % 15 > 0) calls.push({ id: `mod_${i - 1}`, weight: 4 });
    megaMods.push({
      id: `mod_${i}`,
      path: `src/part-${i}.js`,
      layer,
      unitIds: [`u_${i}`],
      exports: [`${domain}Action${i}`],
      strings: [`${domain}-feature`, `${domain}-item`],
      clues: {
        endpoints: layer === 'api' ? [`/api/${domain}/list`] : [],
        componentNames: layer === 'ui' ? [`${domain}-panel`] : [],
        storageKeys: layer === 'state' ? [`${domain}:prefs`] : [],
      },
      callsModules: calls,
      calledByModules: [],
    });
  }
  const subs = clusterModulesIntoSubsystems(megaMods, { targetSubsystems: 8, maxPerSubsystem: 20 });
  assert.ok(subs.length >= 4 && subs.length <= 8, `expected 4..8 subsystems, got ${subs.length}`);
  // Player UI (mod_0) and Player API (mod_1) and Player State (mod_2) must co-cluster!
  const subOf = (id) => subs.find((s) => s.modules.some((m) => m.id === id))?.id;
  assert.equal(subOf('mod_0'), subOf('mod_1'), 'call-connected player UI and API should share subsystem');
  assert.equal(subOf('mod_0'), subOf('mod_2'), 'call-connected player UI and state should share subsystem');
  assert.notEqual(subOf('mod_0'), subOf('mod_15'), 'distinct domains should separate');

  // 3. 2-level hierarchical runModuleArchitect (> 48 modules) sends SUBSYSTEM_ARCHITECT_RESPONSE_SCHEMA
  //    and anchors Stage B single-segment filenames under assignedDir.
  let sawStageASchema = false;
  const hierClient = {
    async sampleJson({ messages, jsonSchema }) {
      if (messages[0].content.includes('Stage 1: Subsystem Grouping')) {
        sawStageASchema = Boolean(jsonSchema === SUBSYSTEM_ARCHITECT_RESPONSE_SCHEMA);
        const subIds = [...messages[1].content.matchAll(/"id":\s*"(sub_\d+)"/g)].map((m) => m[1]);
        const subsystems = {};
        for (const sid of subIds) subsystems[sid] = { dir: `src/domain-${sid}`, summary: `Subsystem ${sid}` };
        return [{ parsed: { subsystems }, raw: '{}' }];
      }
      const modIds = [...messages[1].content.matchAll(/"id":\s*"(mod_\d+)"/g)].map((m) => m[1]);
      const rename = {};
      for (const mid of modIds) rename[mid] = { path: `${mid}-panel.js`, summary: `Module ${mid}` };
      return [{ parsed: { rename, merge: [], split: [] }, raw: '{}' }];
    },
  };
  const hierOut = await runModuleArchitect(hierClient, megaMods, { filename: 'dist/mega.js' });
  assert.equal(sawStageASchema, true, 'Stage A must send SUBSYSTEM_ARCHITECT_RESPONSE_SCHEMA');
  assert.equal(hierOut.applied, true);
  assert.equal(hierOut.modules.length, 60);
  assert.ok(hierOut.modules.every((m) => /^src\/domain-sub_\d+\//.test(m.path)), `Stage B single-segment paths must anchor under assigned subsystem dir, got sample: ${hierOut.modules[0].path}`);

  // 4. Expanded sampleUnits (> 6) and candidateSubgroups for larger mixed modules.
  const mixedBundle = `
    (function() {
      function p1(x) { console.log("player-seek", "captions"); return p2(x); }
      function p2(x) { console.log("player-volume", "captions"); return p3(x); }
      function p3(x) { console.log("player-mute", "captions"); return p1(x); }
      function b1(x) { console.log("billing-invoice", "stripe"); return b2(x); }
      function b2(x) { console.log("billing-tax", "stripe"); return b3(x); }
      function b3(x) { console.log("billing-receipt", "stripe"); return b1(x); }
      function s1(x) { console.log("search-query", "autocomplete"); return s2(x); }
      function s2(x) { console.log("search-rank", "autocomplete"); return s1(x); }
      window.App = { p1, b1, s1 };
    })();
  `;
  const skel = await dispatch('structural-skeleton', { code: mixedBundle, filename: 'dist/app.js', resolution: 0.1, rebalance: false });
  assert.equal(skel.ok, true);
  const bigMod = skel.modules.find((m) => m.unitIds.length >= 6);
  assert.ok(bigMod, 'low-resolution un-rebalanced skeleton should produce a >= 6 unit module');
  assert.ok(bigMod.sampleUnits.length >= 6, `expected >= 6 sampleUnits exposed for large module, got ${bigMod.sampleUnits.length}`);
});
