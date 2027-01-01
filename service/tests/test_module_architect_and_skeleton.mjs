import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ARCHITECT_SCHEMA_VERSION,
  ARCHITECT_RESPONSE_SCHEMA,
  SUBSYSTEM_ARCHITECT_RESPONSE_SCHEMA,
  applyArchitectPlan,
  applyPriorModulePlan,
  attachModuleGraphAndLayers,
  buildArchitectResponseSchema,
  buildUnitAliasTables,
  clusterModulesIntoSubsystems,
  deriveBundleStem,
  extractArchitecturalClues,
  reindexAndRemapModuleGraph,
  salvageTruncatedArchitectJson,
  sanitizeModulePath,
  rebalanceModuleGroups,
  buildArchitectMessages,
  buildSubsystemArchitectMessages,
  runModuleArchitect,
  validateArchitectPlan,
} from '../src/module_architect.mjs';
import { analyzeRenamableProperties } from '../src/structural_rename.mjs';
import { buildClusterMessages } from '../src/cluster_prompt.mjs';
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

test('short unit aliases/subgroup_ids, truncated JSON salvage, TF-IDF clues, affinity-gated rebalance, and Phase-2 neighbor summaries', () => {
  // 1. Short unit aliases (`u0..u3`) and `subgroup_ids` (`sg0`, `sg1`) expand back to exact full unit IDs in applyArchitectPlan.
  const mods = [{
    id: 'mod_0',
    path: 'src/mixed.js',
    unitIds: ['dist/app.js::a@10', 'dist/app.js::b@50', 'dist/app.js::c@90', 'dist/app.js::d@130'],
    sampleUnits: [
      { id: 'dist/app.js::a@10', name: 'a' },
      { id: 'dist/app.js::b@50', name: 'b' },
      { id: 'dist/app.js::c@90', name: 'c' },
      { id: 'dist/app.js::d@130', name: 'd' },
    ],
    candidateSubgroups: [
      { unit_ids: ['dist/app.js::a@10', 'dist/app.js::b@50'], strings: ['player'] },
      { unit_ids: ['dist/app.js::c@90', 'dist/app.js::d@130'], strings: ['billing'] },
    ],
  }];
  const msgs = buildArchitectMessages(mods, { filename: 'dist/app.js' });
  assert.match(msgs[1].content, /"id":"u0"/, 'compact Architect prompt must emit short unit aliases');
  assert.match(msgs[1].content, /"id":"sg0"/, 'compact Architect prompt must emit short subgroup IDs');
  assert.ok(!msgs[1].content.includes('dist/app.js::a@10'), 'long byte-offset ID should be replaced by short alias');
  assert.ok(!msgs[1].content.includes('"endpoints":[]'), 'empty arrays must be omitted from compact prompt');

  const { aliasToId } = buildUnitAliasTables(mods);
  assert.equal(aliasToId.get('u0'), 'dist/app.js::a@10');
  const splitOut = applyArchitectPlan(mods, {
    rename: {},
    merge: [],
    split: [{
      mod_id: 'mod_0',
      groups: [
        { path: 'src/player/controls.js', summary: 'Player controls.', subgroup_ids: ['sg0'] },
        { path: 'src/billing/invoice.js', summary: 'Billing invoice.', unit_ids: ['u2', 'u3'] },
      ],
    }],
  });
  assert.equal(splitOut.length, 2);
  assert.deepEqual(splitOut[0].unitIds, ['dist/app.js::a@10', 'dist/app.js::b@50']);
  assert.deepEqual(splitOut[1].unitIds, ['dist/app.js::c@90', 'dist/app.js::d@130']);

  // 2. Truncated JSON salvage recovers completed rename entries instead of discarding the entire plan.
  const truncated = '{"rename":{"mod_0":{"path":"src/player/controls.js","summary":"Controls playback."},"mod_1":{"path":"src/api/client.js","summary":"HTTP client."},"mod_2":{"path":"src/cut';
  const salvaged = salvageTruncatedArchitectJson(truncated);
  assert.ok(salvaged && Object.keys(salvaged.rename).length === 2);
  assert.equal(salvaged.rename.mod_0.path, 'src/player/controls.js');
  assert.equal(salvaged.rename.mod_1.path, 'src/api/client.js');

  // 3. Boilerplate-filtered apiProps, errorClues, attrClues, and TF-IDF distinctiveTokens.
  const units = new Map([
    ['u_a', { id: 'u_a', name: 'a', code: 'function a(el, v){ el.addEventListener("click",()=>{}); if(!v.cosineSim) throw new Error("invalid cosine vector"); el.setAttribute("aria-expanded","true"); return v.euclideanDist; }', strings: ['shared-app', 'aria-expanded'] }],
    ['u_b', { id: 'u_b', name: 'b', code: 'function b(s){ return s.scrollOffset + s.overscanCount; }', strings: ['shared-app', 'virtual-scroller'] }],
    ['u_c', { id: 'u_c', name: 'c', code: 'function c(x){ return x.invoiceTotal; }', strings: ['shared-app', 'billing'] }],
    ['u_d', { id: 'u_d', name: 'd', code: 'function d(x){ return x.captionTrack; }', strings: ['shared-app', 'subtitles'] }],
  ]);
  const cluesA = extractArchitecturalClues(['u_a'], { units });
  assert.ok(!cluesA.apiProps.includes('addEventListener'), 'DOM boilerplate must be filtered from apiProps');
  assert.ok(cluesA.apiProps.includes('cosineSim') && cluesA.apiProps.includes('euclideanDist'), 'domain props retained');
  assert.ok(cluesA.errorClues.some((e) => e.includes('invalid cosine vector')), 'errorClues captured');
  assert.ok(cluesA.attrClues.includes('aria-expanded'), 'attrClues captured');

  const gMods = attachModuleGraphAndLayers([
    { id: 'mod_0', unitIds: ['u_a'], strings: ['shared-app'], exports: [] },
    { id: 'mod_1', unitIds: ['u_b'], strings: ['shared-app', 'virtual-scroller'], exports: [] },
    { id: 'mod_2', unitIds: ['u_c'], strings: ['shared-app', 'billing'], exports: [] },
    { id: 'mod_3', unitIds: ['u_d'], strings: ['shared-app', 'subtitles'], exports: [] },
  ], { units });
  assert.ok(!(gMods[0].distinctiveTokens || []).includes('shared'), 'app-wide repeated token filtered by IDF');
  assert.ok((gMods[0].distinctiveTokens || []).includes('cosine'), 'module-distinctive token surfaced');

  // 4. Affinity-gated rebalanceModuleGroups does NOT blindly merge unrelated 2 KB modules with 0 affinity.
  const uSep = new Map([
    ['u1', { id: 'u1', name: 'u1', code: 'a'.repeat(2000), strings: ['player'] }],
    ['u2', { id: 'u2', name: 'u2', code: 'b'.repeat(2000), strings: ['billing'] }],
  ]);
  const rebalanced = rebalanceModuleGroups([
    { id: 'mod_0', path: 'src/a.js', layer: 'ui', unitIds: ['u1'], strings: ['player'], exports: ['playVideo'] },
    { id: 'mod_1', path: 'src/b.js', layer: 'api', unitIds: ['u2'], strings: ['billing'], exports: ['chargeCard'] },
  ], { units: uSep, exports: new Map() }, { maxUnitsPerModule: 24, maxCharsPerModule: 22000, minCharsToKeep: 4200 });
  assert.equal(rebalanced.length, 2, 'unrelated 2 KB modules across different layers with 0 affinity must not blindly merge');

  // 5. Phase-2 cluster prompt renders neighbor module paths & summaries cleanly.
  const cMsgs = buildClusterMessages({
    module: {
      path: 'src/player/controls.js',
      exports: ['seek'],
      summary: 'Video playback controls.',
      neighbors: [{ rel: 'calls', path: 'src/api/heartbeat.js', summary: 'Reports playback telemetry.' }],
    },
    units: [],
  });
  assert.match(cMsgs[1].content, /neighbors: \[\{"rel":"calls","path":"src\/api\/heartbeat\.js"/);
});

test('applyArchitectPlan prevents duplicate paths against untouched modules, Stage-A surfaces domain clues, and webpack getter props include target snippets', () => {
  // 1. Untouched module path must not collide with a split child path (reproduces metroline-transit row 17).
  const preMods = [
    { id: 'mod_0', path: 'src/live/mixed.js', unitIds: ['u_a', 'u_b', 'u_c', 'u_d'] },
    { id: 'mod_1', path: 'src/live/crowding-meter.js', unitIds: ['u_e', 'u_f'] },
  ];
  const postMods = applyArchitectPlan(preMods, {
    rename: { mod_0: { path: 'src/live/vehicle-map-pins.js', summary: 'Vehicle map pins.' } },
    merge: [],
    split: [{
      mod_id: 'mod_0',
      groups: [
        { path: 'src/live/vehicle-map-pins.js', summary: 'Vehicle map pins.', unit_ids: ['u0', 'u1'] },
        { path: 'src/live/crowding-meter.js', summary: 'Crowding meter overlay.', unit_ids: ['u2', 'u3'] },
      ],
    }],
  }, { ext: '.js' });
  assert.equal(postMods.length, 3);
  const paths = postMods.map((m) => m.path);
  assert.equal(new Set(paths).size, paths.length, `expected unique paths after split, got ${JSON.stringify(paths)}`);
  assert.ok(paths.includes('src/live/vehicle-map-pins.js'), 'split child inherits mod_0 proposed path without -2 suffix');
  assert.ok(paths.includes('src/live/crowding-meter.js'), 'untouched mod_1 keeps its original path');

  // 2. Stage-A subsystem prompt includes domain clues (distinctive_tokens, api_props, error_clues) and drops boilerplate/_m0.
  const stageAMsgs = buildSubsystemArchitectMessages([{
    id: 'sub_0',
    layer: 'core',
    modules: [{
      id: 'mod_0',
      exports: ['_m0', '_m1', 'YDoc', 'applyUpdate'],
      distinctiveTokens: ['crdt', 'struct-store', 'delete-set'],
      clues: { apiProps: ['structStore', 'deleteSet'], errorClues: ['Invalid Yjs update payload'], attrClues: [] },
      strings: ['undefined', 'development', 'beforeObserverCalls'],
      latentTypes: ['StructStore'],
    }],
  }], { filename: 'dist/yjs.js' });
  assert.ok(!stageAMsgs[0].content.includes('src/captions'), 'Stage-A prompt must not hardcode YouTube domain bias');
  assert.match(stageAMsgs[1].content, /"distinctive_tokens":\["crdt"/);
  assert.match(stageAMsgs[1].content, /"api_props":\["structStore"/);
  assert.match(stageAMsgs[1].content, /"sample_exports":\["YDoc","applyUpdate"\]/);
  assert.ok(!stageAMsgs[1].content.includes('"_m0"'), 'minified _m0 exports must be filtered from Stage-A');
  assert.ok(!stageAMsgs[1].content.includes('"undefined"'), 'boilerplate strings must be filtered from Stage-A');

  // 3. Webpack export getter (`n.d(e, { a: () => c })`) attaches target declaration snippet in analyzeRenamableProperties.
  const wpCode = `(()=>{var t={94(t,e,n){n.d(e,{a:()=>c});function c(x,y){return Number((x*y).toFixed(2))}}};const e={};function n(o){const c=e[o]={exports:{}};t[o](c,c.exports,n);return c.exports}n.d=(t,e)=>{for(var o in e)Object.defineProperty(t,o,{enumerable:!0,get:e[o]})};console.log(n(94).a(10,1.08));})();`;
  const propInfo = analyzeRenamableProperties(wpCode, {});
  const famA = propInfo.families.find((f) => f.key === 'a');
  assert.ok(famA, 'expected mangled webpack export family `a`');
  assert.match(famA.sample, /exports c: function c\(x,y\)/, `expected target snippet in sample, got: ${famA.sample}`);

  // 4. Degenerate 1-group split entries normalize into renames in production applyArchitectPlan.
  const folded = applyArchitectPlan([
    { id: 'mod_0', path: 'src/part-1.js', summary: 'Part 1.', unitIds: ['u0', 'u1'] },
    { id: 'mod_1', path: 'src/part-2.js', summary: 'Part 2.', unitIds: ['u2', 'u3'] },
  ], {
    rename: { mod_0: { path: 'src/toast.js', summary: 'Toast state machine.' } },
    merge: [],
    split: [{ mod_id: 'mod_1', groups: [{ path: 'src/region.js', summary: 'Toast region container.', unit_ids: ['u2', 'u3'] }] }],
  }, { ext: '.js' });
  assert.equal(folded.length, 2);
  assert.equal(folded.find((m) => m.id === 'mod_1')?.path, 'src/region.js');
  assert.equal(folded.find((m) => m.id === 'mod_1')?.summary, 'Toast region container.');
});

test('Vite/Rollup bundle hash stripping, CSS hex/Vue-scope clue filtering, and top-level cluster metadata', async () => {
  // 1. Vite/Rollup mixed-case hashes & build flavor suffixes strip cleanly without touching real words.
  assert.equal(deriveBundleStem('assets/Calendar-CYaapO0u.js'), 'calendar');
  assert.equal(deriveBundleStem('assets/databases-B2J3GE0r.js'), 'databases');
  assert.equal(deriveBundleStem('assets/Notifications-BEjXOQbb.js'), 'notifications');
  assert.equal(deriveBundleStem('dist/immer.cjs.production.js'), 'immer');
  assert.equal(deriveBundleStem('assets/theme-provider.js'), 'theme-provider');

  // 2. CSS hex colors and Vue scoped CSS hashes must not pollute domSelectors or attrClues.
  const fakeEngine = {
    units: new Map([
      ['u0', {
        id: 'u0',
        name: 'palette',
        code: 'const c = ["#ff6363", "#8eb7ff", "#b0b0b0"]; const el = document.querySelector("#dialog-root"); el.setAttribute("data-v-d7c41cfa", ""); el.setAttribute("data-theme", "dark");',
        strings: ['#ff6363', '#8eb7ff', '#b0b0b0', '#dialog-root', 'data-v-d7c41cfa', 'data-theme'],
      }],
    ]),
  };
  const clues = extractArchitecturalClues(['u0'], fakeEngine);
  assert.ok(!clues.domSelectors.includes('#ff6363'), 'CSS hex color must not be classified as DOM selector');
  assert.ok(!clues.domSelectors.includes('#8eb7ff'), 'CSS hex color must not be classified as DOM selector');
  assert.ok(clues.domSelectors.includes('#dialog-root'), 'real DOM ID selector must be preserved');
  assert.ok(!clues.attrClues.includes('data-v-d7c41cfa'), 'Vue scope attribute must not pollute attrClues');
  assert.ok(clues.attrClues.includes('data-theme'), 'real data-* attribute must be preserved');

  // 3. structural-prepare on Vite SPA top-level bundle avoids hex filenames & populates strings_in_unit/exports on cluster_top_*.
  const viteTopCode = [
    'const B = ["#ff6363", "#8eb7ff", "#b0b0b0"];',
    'const T = () => B[Math.floor(Math.random() * B.length)];',
    'const W = "/assets/mysql_logo-CIRT7PW4.png";',
    'const E = "/assets/postgresql_logo-ICELupJd.png";',
    'console.log(W, E, T());',
    'export { B as paletteColors, T as pickColor, W as mysqlLogo };',
  ].join('\n');
  const prep = await dispatch('structural-prepare', { code: viteTopCode, filename: 'databases-B2J3GE0r.js' });
  assert.equal(prep.ok, true);
  assert.ok(prep.modules.every((m) => !/8eb7ff|ff6363|b2j3ge0r/i.test(m.path)), `unexpected hash/hex in module path: ${prep.modules.map((m) => m.path).join(', ')}`);
  const topPacks = (prep.cluster_packs || []).filter((p) => String(p.cluster_id).startsWith('cluster_top_'));
  assert.ok(topPacks.length >= 1, 'expected at least one cluster_top_* pack for top-level statements');
  const allTopStrs = topPacks.flatMap((p) => p.units.flatMap((u) => u.strings_in_unit || []));
  assert.ok(allTopStrs.some((s) => s.includes('mysql_logo')), `expected top-level string clues, got: ${JSON.stringify(allTopStrs)}`);
  const allTopExps = topPacks.flatMap((p) => p.units.flatMap((u) => u.exports || []));
  assert.ok(allTopExps.includes('mysqlLogo'), `expected top-level export clues, got: ${JSON.stringify(allTopExps)}`);
});

test('Harness-9: buildArchitectResponseSchema enforces dynamic ext + minItems: 2, and runModuleArchitect runs 1-shot corrective validation retry', async () => {
  // 1. Dynamic schema enforces `^src/.*\\.<ext>$` and `minItems: 2` on `split.*.groups`.
  const mjsSchema = buildArchitectResponseSchema('.mjs');
  assert.equal(mjsSchema.properties.rename.additionalProperties.properties.path.pattern, '^src/.*\\.mjs$');
  assert.equal(mjsSchema.properties.split.items.properties.groups.minItems, 2);
  assert.equal(mjsSchema.properties.split.items.properties.groups.items.properties.path.pattern, '^src/.*\\.mjs$');
  const tsxSchema = buildArchitectResponseSchema('.tsx');
  assert.equal(tsxSchema.properties.rename.additionalProperties.properties.path.pattern, '^src/.*\\.tsx$');

  const mods = [
    { id: 'mod_0', path: 'src/part-1.mjs', unitIds: ['u_a', 'u_b'], exports: ['parseCsv'], strings: ['csv'] },
    { id: 'mod_1', path: 'src/part-2.mjs', unitIds: ['u_c', 'u_d'], exports: ['renderTable'], strings: ['table'] },
  ];

  // 2. validateArchitectPlan flags 1-group split, unknown mod_id, unknown unit_id, and wrong extension.
  const badPlan = {
    rename: {
      mod_0: { path: 'src/csv/parser.js', summary: 'CSV parser.' },
      mod_99: { path: 'src/ghost.mjs', summary: 'Ghost.' },
    },
    merge: [],
    split: [{
      mod_id: 'mod_1',
      groups: [{ path: 'src/ui/table.js', summary: 'Table view.', unit_ids: ['u2', 'u_missing'] }],
    }],
  };
  const v = validateArchitectPlan(mods, badPlan, { ext: '.mjs' });
  assert.ok(v.some((m) => m.includes('unknown mod_id "mod_99"')), `expected unknown mod_id violation, got ${JSON.stringify(v)}`);
  assert.ok(v.some((m) => m.includes('does not end with ".mjs"')), `expected wrong ext violation, got ${JSON.stringify(v)}`);
  assert.ok(v.some((m) => m.includes('1 group(s)')), `expected <2 groups violation, got ${JSON.stringify(v)}`);
  assert.ok(v.some((m) => m.includes('unknown unit_id "u_missing"')), `expected unknown unit_id violation, got ${JSON.stringify(v)}`);

  // 3. runModuleArchitect triggers a 1-shot corrective retry naming the exact violation(s) and passes dynamic schema.
  let calls = 0;
  let sawViolationPrompt = '';
  let sawSchemaPattern = '';
  const retryClient = {
    async sampleJson({ messages, jsonSchema }) {
      calls += 1;
      sawSchemaPattern = jsonSchema?.properties?.rename?.additionalProperties?.properties?.path?.pattern || '';
      if (calls === 1) {
        return [{ parsed: badPlan, raw: JSON.stringify(badPlan) }];
      }
      sawViolationPrompt = messages[messages.length - 1].content;
      return [{
        parsed: {
          rename: {
            mod_0: { path: 'src/csv/parser.mjs', summary: 'Parses CSV rows.' },
            mod_1: { path: 'src/ui/table-view.mjs', summary: 'Renders the ledger table.' },
          },
          merge: [],
          split: [],
        },
        raw: '{}',
      }];
    },
  };
  const out = await runModuleArchitect(retryClient, mods, { filename: 'dist/app.mjs', ext: '.mjs' });
  assert.equal(calls, 2, 'expected exactly 1 corrective validation retry');
  assert.equal(sawSchemaPattern, '^src/.*\\.mjs$');
  assert.match(sawViolationPrompt, /unknown mod_id "mod_99"/);
  assert.match(sawViolationPrompt, /does not end with "\.mjs"/);
  assert.match(sawViolationPrompt, /1 group\(s\)/);
  assert.equal(out.applied, true);
  assert.equal(out.modules.length, 2);
  assert.equal(out.modules[0].path, 'src/csv/parser.mjs');
  assert.equal(out.modules[1].path, 'src/ui/table-view.mjs');

  // 4. If the retry still violates, safely fall back to applyArchitectPlan sanitization without extra retries.
  let fallbackCalls = 0;
  const stubbornClient = {
    async sampleJson() {
      fallbackCalls += 1;
      return [{
        parsed: {
          rename: { mod_0: { path: 'src/csv/parser.ts', summary: 'CSV parser.' } },
          merge: [],
          split: [{ mod_id: 'mod_1', groups: [{ path: 'src/ui/table.ts', summary: 'Table.', unit_ids: ['u2', 'u3'] }] }],
        },
        raw: '{}',
      }];
    },
  };
  const fbOut = await runModuleArchitect(stubbornClient, mods, { filename: 'dist/app.mjs', ext: '.mjs' });
  assert.equal(fallbackCalls, 2, 'must cap corrective validation retry at 1 shot');
  assert.equal(fbOut.applied, true);
  assert.ok(fbOut.modules.every((m) => m.path.endsWith('.mjs')), `expected safe fallback sanitization to .mjs, got ${fbOut.modules.map((m) => m.path)}`);
});

test('Audit Fix #4: structural JSON salvage, low-coverage/post-retry validation, graph edge remap, and RPC helpers', async () => {
  // 1. Structural salvager handles arbitrary key order (summary before path) AND completed split entries.
  const truncated = '{"rename":{"mod_0":{"summary":"Handles auth tokens.","path":"src/auth/tokens.js"},"mod_1":{"path":"src/api/client.js","summary":"HTTP wrapper."}},"merge":[["mod_2","mod_3"]],"split":[{"mod_id":"mod_4","groups":[{"path":"src/ui/a.js","unit_ids":["u0"]},{"path":"src/ui/b.js","unit_ids":["u1"]}]},{"mod_id":"mod_5","groups":[{"path":"src/trun';
  const salv = salvageTruncatedArchitectJson(truncated);
  assert.ok(salv, 'structural salvager must recover completed entries');
  assert.equal(salv.rename.mod_0?.path, 'src/auth/tokens.js');
  assert.equal(salv.rename.mod_0?.summary, 'Handles auth tokens.');
  assert.equal(salv.rename.mod_1?.path, 'src/api/client.js');
  assert.deepEqual(salv.merge, [['mod_2', 'mod_3']]);
  assert.equal(salv.split.length, 1);
  assert.equal(salv.split[0].mod_id, 'mod_4');

  // 2. reindexAndRemapModuleGraph remaps & deduplicates callsModules / calledByModules after merge+split.
  const preMods = [
    { id: 'mod_0', path: 'src/a.js', unitIds: ['u0'], callsModules: [{ id: 'mod_1', weight: 2 }, { id: 'mod_2', weight: 1 }], calledByModules: [] },
    { id: 'mod_1', path: 'src/b.js', unitIds: ['u1'], callsModules: [{ id: 'mod_2', weight: 3 }], calledByModules: [{ id: 'mod_0', weight: 2 }] },
    { id: 'mod_2', path: 'src/c.js', unitIds: ['u2', 'u3'], callsModules: [], calledByModules: [{ id: 'mod_0', weight: 1 }, { id: 'mod_1', weight: 3 }] },
  ];
  const mergedAndSplit = applyArchitectPlan(preMods, {
    rename: { mod_0: { path: 'src/merged/ab.js', summary: 'Merged A+B.' } },
    merge: [['mod_0', 'mod_1']],
    split: [{
      mod_id: 'mod_2',
      groups: [
        { path: 'src/c/left.js', summary: 'Left.', unit_ids: ['u2'] },
        { path: 'src/c/right.js', summary: 'Right.', unit_ids: ['u3'] },
      ],
    }],
  }, { ext: '.js' });
  const reindexed = reindexAndRemapModuleGraph(mergedAndSplit);
  assert.equal(reindexed.length, 3);
  assert.deepEqual(reindexed.map((m) => m.id), ['mod_0', 'mod_1', 'mod_2']);
  // Merged mod_0 (from old mod_0 + mod_1) should call BOTH split children mod_1 and mod_2 (and NEVER itself!).
  const m0Calls = reindexed[0].callsModules.map((e) => e.id).sort();
  assert.deepEqual(m0Calls, ['mod_1', 'mod_2']);
  assert.ok(!reindexed[0].callsModules.some((e) => e.id === 'mod_0'), 'self-loops from merged modules must be stripped');
  assert.deepEqual(reindexed[1].calledByModules.map((e) => e.id), ['mod_0']);
  assert.deepEqual(reindexed[2].calledByModules.map((e) => e.id), ['mod_0']);

  // 3. Low-coverage (< 80%) triggers retry AND maybeCorrectPlan still runs after retry!
  const threeMods = [
    { id: 'mod_0', path: 'src/p0.mjs', unitIds: ['u0'] },
    { id: 'mod_1', path: 'src/p1.mjs', unitIds: ['u1'] },
    { id: 'mod_2', path: 'src/p2.mjs', unitIds: ['u2'] },
  ];
  let seqCalls = 0;
  const lowCovThenExtClient = {
    async sampleJson() {
      seqCalls += 1;
      if (seqCalls === 1) {
        return [{ parsed: { rename: { mod_0: { path: 'src/a.mjs', summary: 'A.' } }, merge: [], split: [] }, raw: '{}' }];
      }
      if (seqCalls === 2) {
        return [{
          parsed: {
            rename: {
              mod_0: { path: 'src/a.js', summary: 'A.' },
              mod_1: { path: 'src/b.js', summary: 'B.' },
              mod_2: { path: 'src/c.js', summary: 'C.' },
            },
            merge: [],
            split: [],
          },
          raw: '{}',
        }];
      }
      return [{
        parsed: {
          rename: {
            mod_0: { path: 'src/a.mjs', summary: 'A.' },
            mod_1: { path: 'src/b.mjs', summary: 'B.' },
            mod_2: { path: 'src/c.mjs', summary: 'C.' },
          },
          merge: [],
          split: [],
        },
        raw: '{}',
      }];
    },
  };
  const retriedOut = await runModuleArchitect(lowCovThenExtClient, threeMods, { filename: 'app.mjs', ext: '.mjs' });
  assert.equal(seqCalls, 3, 'expected coverage retry (call 2) followed by corrective validation (call 3)');
  assert.equal(retriedOut.applied, true);
  assert.deepEqual(retriedOut.modules.map((m) => m.path), ['src/a.mjs', 'src/b.mjs', 'src/c.mjs']);

  // 4. RPC helpers (`architect-parse-validate`, `architect-sanitize-path`, `architect-reindex`) work via dispatch.
  const pv = await dispatch('architect-parse-validate', {
    modules: threeMods,
    raw_text: '{"rename":{"mod_0":{"summary":"Only one.","path":"src/a.mjs"}}}',
    filename: 'app.mjs',
    ext: '.mjs',
  });
  assert.equal(pv.ok, true);
  assert.equal(pv.usable, true);
  assert.equal(pv.needs_retry, true, '33% coverage must flag needs_retry');

  const sp = await dispatch('architect-sanitize-path', { raw_path: '../evil/foo.ts', ext: '.mjs', fallback_name: 'mod_0' });
  assert.equal(sp.ok, true);
  assert.equal(sp.path, 'src/evil/foo.mjs');
});

test('Review Fixes: Stage-A truncation salvage, strict validateArchitectPlan parity, and missing mod_id retry hints', async () => {
  // 1. Stage-A `subsystems` truncated JSON salvage
  const truncStageA = '{"subsystems":{"sub_0":{"dir":"src/player","summary":"Video player controls."},"sub_1":{"dir":"src/api","summary":"HTTP client."},"sub_2":{"dir":"src/st';
  const salvagedStageA = salvageTruncatedArchitectJson(truncStageA);
  assert.ok(salvagedStageA?.subsystems?.sub_0?.dir === 'src/player');
  assert.ok(salvagedStageA?.subsystems?.sub_1?.dir === 'src/api');
  assert.equal(Object.keys(salvagedStageA.subsystems).length, 2);

  // 2. validateArchitectPlan catches self_merge, traversal, empty split group, and duplicate target paths
  const mods = [
    { id: 'mod_0', path: 'src/m0.ts', unitIds: ['uA', 'uB'], charCount: 2000 },
    { id: 'mod_1', path: 'src/m1.ts', unitIds: ['uC'], charCount: 1500 },
  ];
  const badPlan = {
    rename: {
      mod_0: { path: 'src/shared/utils.ts', summary: 'One.' },
      mod_1: { path: 'src/shared/utils.ts', summary: 'Two.' },
    },
    merge: [['mod_1', 'mod_1']],
    split: [{
      mod_id: 'mod_0',
      groups: [
        { path: '../escape.ts', unit_ids: ['u0'] },
        { path: 'src/core/empty.ts', unit_ids: [] },
      ],
    }],
  };
  const viols = validateArchitectPlan(mods, badPlan, { ext: '.ts' });
  assert.ok(viols.some((v) => v.includes('self-merge')), `expected self-merge violation: ${viols}`);
  assert.ok(viols.some((v) => v.includes('path traversal')), `expected traversal violation: ${viols}`);
  assert.ok(viols.some((v) => v.includes('non-empty unit_ids or subgroup_ids')), `expected empty group violation: ${viols}`);

  const dupPlan = {
    rename: {
      mod_0: { path: 'src/shared/utils.ts', summary: 'One.' },
      mod_1: { path: 'src/shared/utils.ts', summary: 'Two.' },
    },
    merge: [],
    split: [],
  };
  const dupViols = validateArchitectPlan(mods, dupPlan, { ext: '.ts' });
  assert.ok(dupViols.some((v) => v.includes('duplicate target path')), `expected duplicate path violation: ${dupViols}`);

  // 3. architectPlanCoverage & architect-parse-validate expose missing_mod_ids and pass them into retry prompt
  const pv = await dispatch('architect-parse-validate', {
    modules: mods,
    raw_text: '{"rename":{"mod_0":{"path":"src/a.ts","summary":"A."}},"merge":[],"split":[]}',
    filename: 'app.ts',
    ext: '.ts',
  });
  assert.deepEqual(pv.missing_mod_ids, ['mod_1']);
  assert.equal(pv.needs_retry, true);

  let seenRetryUser = '';
  let callNum = 0;
  const retryClient = {
    async sampleJson({ messages }) {
      callNum += 1;
      if (callNum === 1) {
        return [{ parsed: { rename: { mod_0: { path: 'src/a.ts', summary: 'A.' } }, merge: [], split: [] }, raw: '{}' }];
      }
      seenRetryUser = messages[messages.length - 1]?.content || '';
      return [{
        parsed: {
          rename: {
            mod_0: { path: 'src/a.ts', summary: 'A.' },
            mod_1: { path: 'src/b.ts', summary: 'B.' },
          },
          merge: [],
          split: [],
        },
        raw: '{}',
      }];
    },
  };
  const out = await runModuleArchitect(retryClient, mods, { filename: 'app.ts', ext: '.ts' });
  assert.equal(out.applied, true);
  assert.ok(seenRetryUser.includes('mod_1'), `expected retry prompt to list missing mod_1: ${seenRetryUser}`);
});

test('Corrective retry coverage guard, merge hint on duplicate_path, and 1-group split self-collision clarity', async () => {
  const mods = [
    { id: 'mod_0', path: 'src/m0.js', unitIds: ['u0', 'u1'], charCount: 1200 },
    { id: 'mod_1', path: 'src/m1.js', unitIds: ['u2', 'u3'], charCount: 1200 },
    { id: 'mod_2', path: 'src/m2.js', unitIds: ['u4', 'u5'], charCount: 1200 },
    { id: 'mod_3', path: 'src/m3.js', unitIds: ['u6', 'u7'], charCount: 1200 },
  ];

  // 1. Degenerate 1-group split repeating rename[mod_1].path should report groups < 2 without a bogus self-duplicate,
  //    while still flagging duplicate paths against a DIFFERENT module (mod_0).
  const selfOneGrpPlan = {
    rename: {
      mod_0: { path: 'src/checkout/a.js', summary: 'A.' },
      mod_1: { path: 'src/checkout/b.js', summary: 'B.' },
      mod_2: { path: 'src/checkout/c.js', summary: 'C.' },
      mod_3: { path: 'src/checkout/d.js', summary: 'D.' },
    },
    merge: [],
    split: [{ mod_id: 'mod_1', groups: [{ path: 'src/checkout/b.js', unit_ids: ['u2', 'u3'] }] }],
  };
  const selfViols = validateArchitectPlan(mods, selfOneGrpPlan, { ext: '.js' });
  assert.ok(selfViols.some((v) => v.includes('has 1 group(s)')), `expected 1-group violation: ${selfViols}`);
  assert.ok(!selfViols.some((v) => v.includes('duplicate target path')), `should not self-collide: ${selfViols}`);

  const crossOneGrpPlan = {
    ...selfOneGrpPlan,
    split: [{ mod_id: 'mod_1', groups: [{ path: 'src/checkout/a.js', unit_ids: ['u2', 'u3'] }] }],
  };
  const crossViols = validateArchitectPlan(mods, crossOneGrpPlan, { ext: '.js' });
  assert.ok(crossViols.some((v) => v.includes('duplicate target path')), `must still flag cross-module duplicate: ${crossViols}`);

  // 2. Corrective retry MUST reject a coverage-collapsing plan (100% -> 25%) even if it has 0 violations,
  //    and MUST include the `merge` hint when correcting a duplicate target path.
  let seenCorrectivePrompt = '';
  let callIdx = 0;
  const collapseRetryClient = {
    async sampleJson({ messages }) {
      callIdx += 1;
      if (callIdx === 1) {
        return [{
          parsed: {
            rename: {
              mod_0: { path: 'src/audio/oscillator.js', summary: 'Oscillator core.' },
              mod_1: { path: 'src/audio/oscillator.js', summary: 'Oscillator helpers.' },
              mod_2: { path: 'src/audio/filter.js', summary: 'Filter module.' },
              mod_3: { path: 'src/audio/envelope.js', summary: 'Envelope generator.' },
            },
            merge: [],
            split: [],
          },
          raw: '{}',
        }];
      }
      seenCorrectivePrompt = messages[messages.length - 1]?.content || '';
      // Truncated/collapsed retry covering only 1/4 modules (25%) with 0 violations -> must be rejected!
      return [{
        parsed: {
          rename: { mod_0: { path: 'src/audio/oscillator.js', summary: 'Oscillator core.' } },
          merge: [],
          split: [],
        },
        raw: '{}',
      }];
    },
  };
  const kept = await runModuleArchitect(collapseRetryClient, mods, { filename: 'synth.js', ext: '.js' });
  assert.equal(kept.applied, true);
  assert.ok(seenCorrectivePrompt.includes('"merge": [[keepModId, dropModId]]'), `expected merge hint in corrective retry: ${seenCorrectivePrompt}`);
  assert.equal(Object.keys(kept.plan.rename).length, 4, 'must reject coverage-collapsing corrective retry and keep 4-module plan');

  // 3. Valid full-coverage corrective retry using `merge` is accepted!
  let okCallIdx = 0;
  const mergeFixClient = {
    async sampleJson() {
      okCallIdx += 1;
      if (okCallIdx === 1) {
        return [{
          parsed: {
            rename: {
              mod_0: { path: 'src/audio/oscillator.js', summary: 'Oscillator core.' },
              mod_1: { path: 'src/audio/oscillator.js', summary: 'Oscillator helpers.' },
              mod_2: { path: 'src/audio/filter.js', summary: 'Filter module.' },
              mod_3: { path: 'src/audio/envelope.js', summary: 'Envelope generator.' },
            },
            merge: [],
            split: [],
          },
          raw: '{}',
        }];
      }
      return [{
        parsed: {
          rename: {
            mod_0: { path: 'src/audio/oscillator.js', summary: 'Oscillator core and helpers.' },
            mod_2: { path: 'src/audio/filter.js', summary: 'Filter module.' },
            mod_3: { path: 'src/audio/envelope.js', summary: 'Envelope generator.' },
          },
          merge: [['mod_0', 'mod_1']],
          split: [],
        },
        raw: '{}',
      }];
    },
  };
  const fixed = await runModuleArchitect(mergeFixClient, mods, { filename: 'synth.js', ext: '.js' });
  assert.equal(fixed.applied, true);
  assert.deepEqual(fixed.plan.merge, [['mod_0', 'mod_1']]);
  assert.equal(fixed.modules.length, 3);
});

test('Harness-13: duplicate_path corrective prompt names exact (modA, modB) pair, 1-group splits demote cleanly, and disambiguation never steals unrelated explicit paths', async () => {
  // 1. maybeCorrectPlan formats duplicate_path violations with exact colliding pair (mod_0, mod_1)
  //    and concrete merge: [["mod_0", "mod_1"]] vs distinct leaf choice.
  const mods = [
    { id: 'mod_0', path: 'src/m0.js', unitIds: ['u0', 'u1'], charCount: 1200 },
    { id: 'mod_1', path: 'src/m1.js', unitIds: ['u2', 'u3'], charCount: 1200 },
    { id: 'mod_2', path: 'src/m2.js', unitIds: ['u4', 'u5'], charCount: 1200 },
  ];
  let seenDupPrompt = '';
  let dupCall = 0;
  const dupClient = {
    async sampleJson({ messages }) {
      dupCall += 1;
      if (dupCall === 1) {
        return [{
          parsed: {
            rename: {
              mod_0: { path: 'src/audio/oscillator.js', summary: 'Oscillator core.' },
              mod_1: { path: 'src/audio/oscillator.js', summary: 'Oscillator helpers.' },
              mod_2: { path: 'src/audio/filter.js', summary: 'Filter.' },
            },
            merge: [],
            split: [],
          },
          raw: '{}',
        }];
      }
      seenDupPrompt = messages[messages.length - 1]?.content || '';
      return [{
        parsed: {
          rename: {
            mod_0: { path: 'src/audio/oscillator.js', summary: 'Oscillator core and helpers.' },
            mod_2: { path: 'src/audio/filter.js', summary: 'Filter.' },
          },
          merge: [['mod_0', 'mod_1']],
          split: [],
        },
        raw: '{}',
      }];
    },
  };
  const dupOut = await runModuleArchitect(dupClient, mods, { filename: 'synth.js', ext: '.js' });
  assert.equal(dupOut.applied, true);
  assert.ok(seenDupPrompt.includes('(mod_0, mod_1)'), `expected exact colliding pair (mod_0, mod_1): ${seenDupPrompt}`);
  assert.ok(seenDupPrompt.includes('"merge": [["mod_0", "mod_1"]]'), `expected concrete merge choice: ${seenDupPrompt}`);
  assert.ok(seenDupPrompt.includes('distinct leaf filenames'), `expected distinct leaf alternative: ${seenDupPrompt}`);

  // 2. applyArchitectPlan: a 2-group split that collapses to 1 valid non-empty group demotes cleanly
  //    to a rename on `orig` without burning phantom paths or appending `-2`.
  const collapsedSplit = applyArchitectPlan([
    { id: 'mod_0', path: 'src/part-0.js', summary: 'Old.', unitIds: ['u0', 'u1'] },
    { id: 'mod_1', path: 'src/part-1.js', summary: 'Other.', unitIds: ['u2', 'u3'] },
  ], {
    rename: { mod_1: { path: 'src/core/other.js', summary: 'Other module.' } },
    merge: [],
    split: [{
      mod_id: 'mod_0',
      groups: [
        { path: 'src/core/scheduler.js', summary: 'Task scheduler.', unit_ids: ['u0', 'u1'] },
        { path: 'src/core/ghost.js', summary: 'Empty invalid group.', unit_ids: ['u_nonexistent'] },
      ],
    }],
  }, { ext: '.js' });
  assert.equal(collapsedSplit.length, 2);
  const m0 = collapsedSplit.find((m) => m.id === 'mod_0');
  assert.equal(m0?.path, 'src/core/scheduler.js', 'collapsed 1-group split must demote cleanly to rename without -2');
  assert.equal(m0?.summary, 'Task scheduler.');

  // 3. applyArchitectPlan: duplicate-rename disambiguator MUST NOT steal an unrelated module's explicit path!
  const noSteal = applyArchitectPlan([
    { id: 'mod_0', path: 'src/p0.js', unitIds: ['u0'], exports: ['parseDate'] },
    { id: 'mod_1', path: 'src/p1.js', unitIds: ['u1'], exports: ['formatDate'] },
    { id: 'mod_2', path: 'src/p2.js', unitIds: ['u2'], exports: ['isoDate'] },
  ], {
    rename: {
      mod_0: { path: 'src/utils.js', summary: 'Core utils.' },
      mod_1: { path: 'src/utils.js', summary: 'Date formatting utils.' },
      mod_2: { path: 'src/utils-format-date.js', summary: 'Explicit date formatter.' },
    },
    merge: [],
    split: [],
  }, { ext: '.js' });
  assert.equal(noSteal.find((m) => m.id === 'mod_0')?.path, 'src/utils.js');
  assert.equal(noSteal.find((m) => m.id === 'mod_2')?.path, 'src/utils-format-date.js', 'disambiguating mod_1 must not steal mod_2 explicit path');
  assert.equal(noSteal.find((m) => m.id === 'mod_1')?.path, 'src/utils-2.js');

  // 4. c3880e5 invariant: dropped merge source listed before target must not steal canonical path.
  const mergeNoSteal = applyArchitectPlan([
    { id: 'mod_0', path: 'src/p0.js', unitIds: ['u0'] },
    { id: 'mod_1', path: 'src/p1.js', unitIds: ['u1'] },
  ], {
    rename: {
      mod_0: { path: 'src/player/core.js', summary: 'Dropped part.' },
      mod_1: { path: 'src/player/core.js', summary: 'Surviving player core.' },
    },
    merge: [['mod_1', 'mod_0']],
    split: [],
  }, { ext: '.js' });
  assert.equal(mergeNoSteal.length, 1);
  assert.equal(mergeNoSteal[0].path, 'src/player/core.js');
});
