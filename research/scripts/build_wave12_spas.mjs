#!/usr/bin/env node
/**
 * Build a strictly zero-contamination Wave 12 multi-framework compiled SPA + multi-chunk +
 * unseen-domain hard-compiler corpus into `.local/sourcemedic-wave12-spas-built/`.
 *
 * Targets Athelas-26B's exact remaining weak slices across Bench-v2 & Wide Bench:
 *   1. Vue 3 compiled multi-chunk ESM SPAs (`_openBlock`, `_createElementBlock`, `_renderList`,
 *      `_normalizeClass`, `_toDisplayString`, `_createCommentVNode`, `_withModifiers`, `_withDirectives`)
 *   2. SolidJS compiled multi-chunk ESM SPAs (`_$template`, `_$createComponent`, `_$insert`,
 *      `_$effect`, `_$setAttribute`, `_$delegateEvents`, `createSignal`, `createMemo`, `onMount`)
 *   3. SVG / Canvas / DAG / Audio-DSP multi-chunk apps (`multi_chunk_esm`, `multi_chunk_webpack5`,
 *      `terser_mangle_props`)
 *   4. Dense engineering/operations/telemetry unseen-domain apps (`closure_advanced`, `terser_mangle_props`,
 *      `webpack5_mangle_exports`, `terser_mangle`)
 *
 * Emits exact v3 sourcemaps + `prop_map.json` + `manifest.json` compatible with
 * `extract_wave8_oss_pairs.mjs` and `build_oss_v7_clusters.py` (with v12 harness alignment).
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const hardReq = createRequire(new URL('../../.local/hard-compilers/package.json', import.meta.url));
const esbuild = require('../../service/node_modules/esbuild');
const { minify: terserMinify } = require('../node_modules/terser');
const closureJarMod = hardReq('google-closure-compiler-java');
const CLOSURE_JAR = typeof closureJarMod === 'string' ? closureJarMod : closureJarMod.default;
const webpack = hardReq('webpack');

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const OUT_ROOT = path.join(REPO_ROOT, '.local/sourcemedic-wave12-spas-built');

// 24 strictly unseen engineering/scientific/ops/UI domains (0 overlap with Bench-v2, Wide Bench, v0, dev-unseen, w7, w8)
const VUE_DOMAINS = [
  { slug: 'w12spa__orbital-conjunction-board', title: 'Orbital Conjunction Board', item: 'conjunction', items: 'conjunctions', idField: 'catalogId', labelField: 'satelliteName', metricA: 'missDistanceKm', metricB: 'collisionProb', flagField: 'maneuverPlanned', unit: 'km', filterLabel: 'High Risk Only', actionLabel: 'Plan Burn' },
  { slug: 'w12spa__substation-breaker-console', title: 'Substation Breaker Console', item: 'feeder', items: 'feeders', idField: 'bayCode', labelField: 'circuitName', metricA: 'loadMegawatts', metricB: 'busVoltageKv', flagField: 'breakerClosed', unit: 'MW', filterLabel: 'Tripped Only', actionLabel: 'Reclose Bay' },
  { slug: 'w12spa__coldchain-vaccine-monitor', title: 'Cold-Chain Telemetry Monitor', item: 'shipment', items: 'shipments', idField: 'lotCode', labelField: 'depotName', metricA: 'chamberTempC', metricB: 'excursionMinutes', flagField: 'sealIntact', unit: 'C', filterLabel: 'Excursions Only', actionLabel: 'Acknowledge Alert' },
  { slug: 'w12spa__maritime-stowage-planner', title: 'Maritime Stowage Planner', item: 'container', items: 'containers', idField: 'isoNumber', labelField: 'dischargePort', metricA: 'grossWeightMt', metricB: 'stackTier', flagField: 'reeferPowered', unit: 'MT', filterLabel: 'Reefers Only', actionLabel: 'Verify Bay' },
  { slug: 'w12spa__clinical-trial-cohort-desk', title: 'Clinical Trial Cohort Desk', item: 'cohort', items: 'cohorts', idField: 'protocolCode', labelField: 'siteTitle', metricA: 'enrolledCount', metricB: 'adherencePct', flagField: 'blindedActive', unit: 'pts', filterLabel: 'Unblinded Only', actionLabel: 'Lock Visit' },
  { slug: 'w12spa__geothermal-wellhead-panel', title: 'Geothermal Wellhead Panel', item: 'wellhead', items: 'wellheads', idField: 'boreholeId', labelField: 'reservoirZone', metricA: 'wellheadBar', metricB: 'brineFlowLps', flagField: 'valveOpen', unit: 'bar', filterLabel: 'Throttled Only', actionLabel: 'Cycle Choke' },
];

const SOLID_DOMAINS = [
  { slug: 'w12spa__wind-turbine-scada-hub', title: 'Wind Turbine SCADA Hub', item: 'turbine', items: 'turbines', idField: 'nacelleId', labelField: 'padSector', metricA: 'windSpeedMs', metricB: 'rotorRpm', flagField: 'yawAligned', unit: 'm/s', actionLabel: 'Feather Pitch' },
  { slug: 'w12spa__railway-interlocking-desk', title: 'Railway Interlocking Desk', item: 'turnout', items: 'turnouts', idField: 'switchCode', labelField: 'corridorName', metricA: 'axleCount', metricB: 'headwaySec', flagField: 'routeLocked', unit: 's', actionLabel: 'Release Route' },
  { slug: 'w12spa__hydro-spillway-controller', title: 'Hydro Spillway Controller', item: 'gate', items: 'gates', idField: 'crestGateId', labelField: 'basinName', metricA: 'forebayMeters', metricB: 'dischargeCms', flagField: 'gateRaised', unit: 'cms', actionLabel: 'Trim Opening' },
  { slug: 'w12spa__semiconductor-wafer-lot', title: 'Wafer Fab Lot Tracker', item: 'waferLot', items: 'waferLots', idField: 'cassetteId', labelField: 'lithoStep', metricA: 'defectDensity', metricB: 'yieldPercent', flagField: 'metrologyPass', unit: '%', actionLabel: 'Release Hold' },
  { slug: 'w12spa__aquaculture-dissolved-o2', title: 'Aquaculture Dissolved O2', item: 'raceway', items: 'raceways', idField: 'tankCode', labelField: 'speciesBatch', metricA: 'oxygenMgL', metricB: 'salinityPpt', flagField: 'aeratorRunning', unit: 'mg/L', actionLabel: 'Boost Blower' },
  { slug: 'w12spa__telescope-dome-scheduler', title: 'Observatory Dome Scheduler', item: 'exposure', items: 'exposures', idField: 'targetCatalog', labelField: 'filterBand', metricA: 'airmassVal', metricB: 'seeingArcsec', flagField: 'shutterOpen', unit: 'arcsec', actionLabel: 'Slew Mount' },
];

const SVG_AUDIO_DOMAINS = [
  { slug: 'w12spa__cnc-toolpath-svg-sim', title: 'CNC Toolpath SVG Simulator', nodeKind: 'waypoint', edgeKind: 'cutSegment', metric: 'feedRateMm', paramA: 'spindleRpm', paramB: 'stepoverMm', modeList: ['Climb', 'Conventional', 'Adaptive', 'Finish'] },
  { slug: 'w12spa__chromatograph-peak-svg', title: 'HPLC Chromatograph Viewer', nodeKind: 'elutionPeak', edgeKind: 'baselineSpan', metric: 'retentionMin', paramA: 'flowRateMl', paramB: 'uvWavelengthNm', modeList: ['Isocratic', 'Gradient', 'Step', 'Purge'] },
  { slug: 'w12spa__modular-patchbay-synth', title: 'Modular Patchbay Synth', nodeKind: 'oscModule', edgeKind: 'patchCable', metric: 'cutoffHz', paramA: 'masterTempoBpm', paramB: 'resonanceQ', modeList: ['Sine', 'Sawtooth', 'Triangle', 'Square'] },
  { slug: 'w12spa__hydraulic-pipe-network', title: 'Hydraulic Pipe Network DAG', nodeKind: 'junction', edgeKind: 'conduit', metric: 'pressureKpa', paramA: 'pumpHeadM', paramB: 'viscosityCp', modeList: ['Laminar', 'Turbulent', 'Surge', 'Bypass'] },
  { slug: 'w12spa__pcb-differential-router', title: 'PCB Differential Pair Router', nodeKind: 'viaPad', edgeKind: 'traceRun', metric: 'impedanceOhm', paramA: 'dielectricEr', paramB: 'clearanceMil', modeList: ['Microstrip', 'Stripline', 'Coplanar', 'Meander'] },
  { slug: 'w12spa__acoustic-room-raytracer', title: 'Acoustic Room Raytracer', nodeKind: 'bafflePanel', edgeKind: 'reflectionRay', metric: 'decayRt60Ms', paramA: 'absorptionAlpha', paramB: 'sourceDbSpl', modeList: ['Direct', 'Early', 'Diffuse', 'Flutter'] },
];

const OPS_ENGINE_DOMAINS = [
  { slug: 'w12spa__runway-slot-allocator', title: 'Runway Slot Allocator', record: 'flightSlot', keyField: 'callsignCode', numA: 'wakeCategory', numB: 'taxiMinutes', numC: 'headwindKt', scaleLabel: 'curfewWeight', statusOk: 'cleared', statusBad: 'delayed', prefix: 'SLT' },
  { slug: 'w12spa__battery-bess-arbitrage', title: 'Grid BESS Arbitrage Engine', record: 'bidInterval', keyField: 'nodeTicker', numA: 'stateOfCharge', numB: 'lmpPriceMwh', numC: 'degradeCost', scaleLabel: 'rampFactor', statusOk: 'dispatch', statusBad: 'hold', prefix: 'BES' },
  { slug: 'w12spa__seismic-station-picker', title: 'Seismic P-Wave Picker', record: 'stationPick', keyField: 'stationCode', numA: 'snrRatioDb', numB: 'epicenterKm', numC: 'noiseFloorNm', scaleLabel: 'gainFactor', statusOk: 'triggered', statusBad: 'ambient', prefix: 'SEI' },
  { slug: 'w12spa__desalination-ro-membrane', title: 'RO Desalination Monitor', record: 'membraneRack', keyField: 'trainCode', numA: 'feedPpmTds', numB: 'permeateFlux', numC: 'foulingDeltaBar', scaleLabel: 'recoveryRatio', statusOk: 'nominal', statusBad: 'backwash', prefix: 'MEM' },
  { slug: 'w12spa__foundry-melt-chemistry', title: 'Alloy Melt Chemistry Calc', record: 'furnaceHeat', keyField: 'heatBatchId', numA: 'carbonPct', numB: 'siliconPct', numC: 'sulfurPpm', scaleLabel: 'slagBasicity', statusOk: 'in_spec', statusBad: 're_alloy', prefix: 'MLT' },
  { slug: 'w12spa__freight-rail-consist', title: 'Freight Rail Consist Planner', record: 'railCar', keyField: 'reportingMark', numA: 'tareTons', numB: 'cargoTons', numC: 'gradePercent', scaleLabel: 'tractiveMargin', statusOk: 'coupled', statusBad: 'overweight', prefix: 'CAR' },
];

const RESERVED_PROPS = [
  'length', 'prototype', 'constructor', 'toString', 'valueOf', 'name', 'message', 'stack', 'is', 'from', 'isArray',
  'push', 'pop', 'shift', 'unshift', 'slice', 'splice', 'map', 'filter', 'reduce', 'forEach', 'find', 'findIndex',
  'some', 'every', 'includes', 'indexOf', 'join', 'sort', 'reverse', 'concat', 'flat', 'keys', 'values', 'entries',
  'assign', 'create', 'freeze', 'defineProperty', 'hasOwnProperty', 'get', 'set', 'has', 'delete', 'clear', 'add', 'size',
  'trim', 'split', 'replace', 'match', 'test', 'toLowerCase', 'toUpperCase', 'toFixed', 'floor', 'ceil', 'round', 'abs',
  'min', 'max', 'sqrt', 'pow', 'PI', 'now', 'parse', 'stringify', 'document', 'window', 'console', 'log', 'getElementById',
  'querySelector', 'addEventListener', 'textContent', 'innerHTML', 'value', 'className', 'style', 'width', 'height',
  'dataset', 'children', 'default', 'exports', 'getContext', 'clearRect', 'fillStyle', 'fillRect', 'beginPath', 'moveTo',
  'lineTo', 'stroke', 'strokeStyle', 'Number', 'String', 'Boolean', 'Math', 'Object', 'Array', 'Map', 'Set', 'WeakMap', 'WeakSet',
];

function cap(s) { return s[0].toUpperCase() + s.slice(1); }

function makeVueSpaFiles(d) {
  const Item = cap(d.item);
  // Shared Vue-3-style runtime chunk (exports mangled by esbuild splitting!)
  const runtimeJs = `
export function _openBlock() { return { children: [] }; }
export function _createElementBlock(tag, props, children) { return { tag, props: props || null, children: children || [] }; }
export function _createElementVNode(tag, props, children) { return { tag, props: props || null, children: children || [] }; }
export function _createVNode(comp, props, slots) { return { comp, props: props || null, slots: slots || null }; }
export function _createCommentVNode(text, asBlock) { return { comment: text, asBlock: Boolean(asBlock) }; }
export function _toDisplayString(val) { return val == null ? "" : String(val); }
export function _renderList(list, renderItem) { return Array.isArray(list) ? list.map(renderItem) : []; }
export function _normalizeClass(val) { return Array.isArray(val) ? val.filter(Boolean).join(" ") : String(val || ""); }
export function _withModifiers(handler, mods) { return (ev) => { if (mods.includes("prevent") && ev?.preventDefault) ev.preventDefault(); return handler(ev); }; }
export function _withDirectives(vnode, dirs) { return { ...vnode, dirs }; }
export function _resolveDirective(name) { return { directiveName: name }; }
`;

  const domainJs = `
export function compute${Item}Risk(entry, threshold) {
  const primaryRatio = Number(entry.${d.metricA} || 0) / Math.max(1, threshold);
  const secondaryWeight = Number(entry.${d.metricB} || 0) * 0.35;
  const statusBonus = entry.${d.flagField} ? 0.6 : 1.45;
  return Number(((primaryRatio * 55 + secondaryWeight) * statusBonus).toFixed(2));
}
export function rank${Item}Records(records, onlyFlagged, threshold) {
  const filtered = onlyFlagged ? records.filter((rec) => !rec.${d.flagField}) : [...records];
  return filtered
    .map((rec) => ({ ...rec, riskIndex: compute${Item}Risk(rec, threshold) }))
    .sort((left, right) => right.riskIndex - left.riskIndex);
}
export function summarize${Item}Fleet(rankedRecords) {
  let totalMetric = 0;
  let criticalCount = 0;
  for (const rec of rankedRecords) {
    totalMetric += rec.${d.metricA};
    if (rec.riskIndex >= 65) criticalCount += 1;
  }
  const meanMetric = rankedRecords.length ? Number((totalMetric / rankedRecords.length).toFixed(2)) : 0;
  return { count: rankedRecords.length, criticalCount, meanMetric };
}
`;

  const entryJs = `
import {
  _openBlock, _createElementBlock, _createElementVNode, _createVNode,
  _createCommentVNode, _toDisplayString, _renderList, _normalizeClass,
  _withModifiers, _withDirectives, _resolveDirective,
} from "./vue-runtime.js";
import { rank${Item}Records, summarize${Item}Fleet } from "./domain-logic.js";

const INITIAL_${d.items.toUpperCase()} = [
  { ${d.idField}: "ID-101", ${d.labelField}: "Alpha Sector", ${d.metricA}: 42.5, ${d.metricB}: 18.2, ${d.flagField}: false },
  { ${d.idField}: "ID-102", ${d.labelField}: "Bravo Sector", ${d.metricA}: 88.1, ${d.metricB}: 31.4, ${d.flagField}: true },
  { ${d.idField}: "ID-103", ${d.labelField}: "Gamma Sector", ${d.metricA}: 64.0, ${d.metricB}: 24.7, ${d.flagField}: false },
];

export function render${Item}Dashboard(viewState, onSelect${Item}, onToggleFilter) {
  const tooltipDir = _resolveDirective("tooltip");
  const rankedList = rank${Item}Records(viewState.${d.items}, viewState.onlyAlerted, viewState.alertThreshold);
  const fleetStats = summarize${Item}Fleet(rankedList);

  return (_openBlock(), _createElementBlock("section", { class: _normalizeClass([{ alerted: fleetStats.criticalCount > 0 }, "dashboard-panel"]) }, [
    _createElementVNode("header", { class: "panel-header" }, [
      _createElementVNode("h2", null, _toDisplayString("${d.title}")),
      _createElementVNode("span", { class: "summary-badge" }, _toDisplayString(fleetStats.count) + " active / " + _toDisplayString(fleetStats.criticalCount) + " critical (" + _toDisplayString(fleetStats.meanMetric) + " ${d.unit})"),
      _withDirectives(_createElementVNode("button", { onClick: _withModifiers(onToggleFilter, ["prevent", "stop"]) }, "${d.filterLabel}"), [[tooltipDir, "Toggle priority filter"]]),
    ]),
    rankedList.length > 0
      ? (_openBlock(), _createElementBlock("ul", { key: 0, class: "record-list" }, _renderList(rankedList, (rowItem) => (
          _openBlock(), _createElementBlock("li", { key: rowItem.${d.idField}, class: _normalizeClass([{ flagged: !rowItem.${d.flagField} }, "record-row"]) }, [
            _createElementVNode("strong", null, _toDisplayString(rowItem.${d.idField}) + " · " + _toDisplayString(rowItem.${d.labelField})),
            _createElementVNode("span", null, _toDisplayString(rowItem.${d.metricA}) + " ${d.unit} | Risk " + _toDisplayString(rowItem.riskIndex)),
            _createElementVNode("button", { onClick: _withModifiers(() => onSelect${Item}(rowItem.${d.idField}), ["prevent"]) }, "${d.actionLabel}"),
          ])
        ))))
      : _createCommentVNode("v-if", true),
  ]));
}

export function bootstrap${Item}Console() {
  const consoleState = { ${d.items}: INITIAL_${d.items.toUpperCase()}, onlyAlerted: false, alertThreshold: 50, selectedId: null };
  function handleSelect(targetId) {
    consoleState.selectedId = targetId;
    return render${Item}Dashboard(consoleState, handleSelect, handleFilterToggle);
  }
  function handleFilterToggle() {
    consoleState.onlyAlerted = !consoleState.onlyAlerted;
    return render${Item}Dashboard(consoleState, handleSelect, handleFilterToggle);
  }
  return render${Item}Dashboard(consoleState, handleSelect, handleFilterToggle);
}
`;
  return { 'vue-runtime.js': runtimeJs, 'domain-logic.js': domainJs, 'entry.js': entryJs };
}

function makeSolidSpaFiles(d) {
  const Item = cap(d.item);
  const solidRt = `
export function _$template(html) { return () => ({ html, children: [] }); }
export function _$createComponent(Comp, props) { return Comp(props); }
export function _$insert(el, accessor) { const val = typeof accessor === "function" ? accessor() : accessor; el.children.push(val); return el; }
export function _$effect(fn) { fn(); }
export function _$setAttribute(el, attr, val) { el[attr] = val; }
export function _$delegateEvents(evList) { return evList.length; }
export function createSignal(init) { let cur = init; return [() => cur, (next) => { cur = typeof next === "function" ? next(cur) : next; return cur; }]; }
export function createMemo(fn) { return () => fn(); }
export function onMount(fn) { return fn(); }
`;

  const storeJs = `
export function evaluate${Item}Health(entry, nominalLimit) {
  const loadIndex = Number(entry.${d.metricA} || 0) / Math.max(1, nominalLimit);
  const driftScore = Number(entry.${d.metricB} || 0) * 0.4;
  const penalty = entry.${d.flagField} ? 1.0 : 1.75;
  return Number(((loadIndex * 50 + driftScore) * penalty).toFixed(1));
}
export function filterAndSort${Item}s(list, onlyDegraded, nominalLimit) {
  const subset = onlyDegraded ? list.filter((item) => !item.${d.flagField}) : [...list];
  return subset.map((item) => ({ ...item, healthScore: evaluate${Item}Health(item, nominalLimit) }))
    .sort((a, b) => b.healthScore - a.healthScore);
}
`;

  const entryJs = `
import {
  _$template, _$createComponent, _$insert, _$effect, _$setAttribute,
  _$delegateEvents, createSignal, createMemo, onMount,
} from "./solid-runtime.js";
import { filterAndSort${Item}s } from "./store-logic.js";

const _tmpl$ = _$template('<section class="scada-card"><h3></h3><div class="metrics"></div><button></button></section>');

function StatusPill(props) {
  const pillEl = _tmpl$();
  _$effect(() => {
    _$setAttribute(pillEl, "data-status", props.active ? "nominal" : "fault");
  });
  _$insert(pillEl, () => props.label + ": " + props.reading);
  return pillEl;
}

export function create${Item}View(initialList) {
  const [records, setRecords] = createSignal(initialList);
  const [onlyDegraded, setOnlyDegraded] = createSignal(false);
  const [limitVal, setLimitVal] = createSignal(45);

  const visible${Item}s = createMemo(() => filterAndSort${Item}s(records(), onlyDegraded(), limitVal()));
  const degradedCount = createMemo(() => visible${Item}s().filter((row) => !row.${d.flagField}).length);

  onMount(async () => {
    const firstBatch = visible${Item}s();
    if (firstBatch.length === 0) setLimitVal(60);
  });

  function toggle${Item}Flag(targetCode) {
    setRecords((prev) => prev.map((row) => row.${d.idField} === targetCode ? { ...row, ${d.flagField}: !row.${d.flagField} } : row));
  }

  const rootEl = _tmpl$();
  _$effect(() => {
    _$setAttribute(rootEl, "aria-label", "${d.title} (" + degradedCount() + " degraded)");
  });
  _$insert(rootEl, _$createComponent(StatusPill, {
    get active() { return degradedCount() === 0; },
    get label() { return "${d.title}"; },
    get reading() { return String(visible${Item}s().length) + " ${d.unit}"; },
  }));
  _$insert(rootEl, () => visible${Item}s().map((item) => ({ id: item.${d.idField}, score: item.healthScore, onAction: () => toggle${Item}Flag(item.${d.idField}) })));
  _$delegateEvents(["click", "input"]);
  return { rootEl, visible${Item}s, setOnlyDegraded, toggle${Item}Flag };
}
`;
  return { 'solid-runtime.js': solidRt, 'store-logic.js': storeJs, 'entry.js': entryJs };
}

function makeSvgAudioFiles(d) {
  const Node = cap(d.nodeKind);
  const Edge = cap(d.edgeKind);
  const engineJs = `
export const OPERATION_MODES = ${JSON.stringify(d.modeList)};

export function compute${Node}Topology(nodes, edges) {
  const inDegree = new Map();
  const adj = new Map();
  for (const nd of nodes) { inDegree.set(nd.id, 0); adj.set(nd.id, []); }
  for (const ed of edges) {
    if (!adj.has(ed.sourceId) || !inDegree.has(ed.targetId)) continue;
    adj.get(ed.sourceId).push(ed.targetId);
    inDegree.set(ed.targetId, inDegree.get(ed.targetId) + 1);
  }
  const queue = [];
  for (const [id, deg] of inDegree.entries()) if (deg === 0) queue.push(id);
  const ordered = [];
  while (queue.length) {
    const curr = queue.shift();
    ordered.push(curr);
    for (const next of adj.get(curr) || []) {
      const rem = inDegree.get(next) - 1;
      inDegree.set(next, rem);
      if (rem === 0) queue.push(next);
    }
  }
  return { orderedIds: ordered, hasCycle: ordered.length !== nodes.length, blockedCount: nodes.length - ordered.length };
}

export function layout${Node}Canvas(nodes, gridStep, marginPx) {
  return nodes.map((nd, idx) => ({
    ...nd,
    posX: marginPx + (idx % 4) * gridStep,
    posY: marginPx + Math.floor(idx / 4) * Math.round(gridStep * 0.7),
  }));
}

export function buildBezier${Edge}Path(startPt, endPt) {
  const midX = Math.round((startPt.posX + endPt.posX) / 2);
  return \`M \${startPt.posX} \${startPt.posY} C \${midX} \${startPt.posY}, \${midX} \${endPt.posY}, \${endPt.posX} \${endPt.posY}\`;
}

export function evaluate${Node}Budget(nodes, ${d.paramA}, ${d.paramB}) {
  let peakMetric = 0;
  let totalMetric = 0;
  for (const nd of nodes) {
    const scaled = Number(nd.${d.metric} || 0) * (${d.paramA} / Math.max(1, ${d.paramB}));
    totalMetric += scaled;
    if (scaled > peakMetric) peakMetric = scaled;
  }
  return { totalMetric: Number(totalMetric.toFixed(2)), peakMetric: Number(peakMetric.toFixed(2)) };
}
`;

  const entryJs = `
import { OPERATION_MODES, compute${Node}Topology, layout${Node}Canvas, buildBezier${Edge}Path, evaluate${Node}Budget } from "./graph-engine.js";

const WORKSPACE_STATE = {
  modeIndex: 0,
  ${d.paramA}: 120,
  ${d.paramB}: 12,
  nodes: [
    { id: "n1", label: "Input Stage", ${d.metric}: 14.5 },
    { id: "n2", label: "Filter Core", ${d.metric}: 28.2 },
    { id: "n3", label: "Output Bus", ${d.metric}: 19.8 },
  ],
  edges: [
    { sourceId: "n1", targetId: "n2" },
    { sourceId: "n2", targetId: "n3" },
  ],
};

function render${Node}SvgScene(state) {
  const topo = compute${Node}Topology(state.nodes, state.edges);
  const placed = layout${Node}Canvas(state.nodes, 160, 48);
  const byId = new Map(placed.map((item) => [item.id, item]));
  const budget = evaluate${Node}Budget(state.nodes, state.${d.paramA}, state.${d.paramB});
  const activeMode = OPERATION_MODES[state.modeIndex % OPERATION_MODES.length];

  const pathMarkup = state.edges.map((edge) => {
    const src = byId.get(edge.sourceId);
    const dst = byId.get(edge.targetId);
    if (!src || !dst) return "";
    return \`<path d="\${buildBezier${Edge}Path(src, dst)}" stroke="#38bdf8" fill="none" />\`;
  }).join("");

  const boxMarkup = placed.map((item) =>
    \`<g transform="translate(\${item.posX},\${item.posY})"><rect width="110" height="44" /><text>\${item.label} (\${item.${d.metric}})</text></g>\`
  ).join("");

  const host = typeof document !== "undefined" ? document.getElementById("svg-stage") : null;
  if (host) host.innerHTML = \`<svg viewBox="0 0 720 320">\${pathMarkup}\${boxMarkup}</svg>\`;
  const banner = typeof document !== "undefined" ? document.getElementById("budget-readout") : null;
  if (banner) banner.textContent = \`\${activeMode} | Total: \${budget.totalMetric} | Peak: \${budget.peakMetric} | Cycle: \${topo.hasCycle}\`;
  return { topo, budget, activeMode };
}

function wire${Node}Controls() {
  const modeBtn = typeof document !== "undefined" ? document.getElementById("btn-next-mode") : null;
  modeBtn?.addEventListener("click", () => {
    WORKSPACE_STATE.modeIndex = (WORKSPACE_STATE.modeIndex + 1) % OPERATION_MODES.length;
    render${Node}SvgScene(WORKSPACE_STATE);
  });
  return render${Node}SvgScene(WORKSPACE_STATE);
}

wire${Node}Controls();
`;
  return { 'graph-engine.js': engineJs, 'entry.js': entryJs };
}

function makeOpsSingleFile(d) {
  const Rec = cap(d.record);
  return `
(() => {
  const INITIAL_RECORDS = [
    { ${d.keyField}: "${d.prefix}-101", ${d.numA}: 18.4, ${d.numB}: 42.0, ${d.numC}: 6.5, priorityFlag: false },
    { ${d.keyField}: "${d.prefix}-102", ${d.numA}: 31.2, ${d.numB}: 27.5, ${d.numC}: 11.2, priorityFlag: true },
    { ${d.keyField}: "${d.prefix}-103", ${d.numA}: 24.8, ${d.numB}: 55.1, ${d.numC}: 4.1, priorityFlag: false },
    { ${d.keyField}: "${d.prefix}-104", ${d.numA}: 12.9, ${d.numB}: 19.3, ${d.numC}: 9.8, priorityFlag: false },
  ];

  const appState = {
    ${d.scaleLabel}: 1.25,
    onlyFlagged: false,
    thresholdLimit: 35.0,
    records: INITIAL_RECORDS,
  };

  function score${Rec}Row(entry, scaleFactor) {
    const weightedA = Number(entry.${d.numA} || 0) * scaleFactor;
    const weightedB = Number(entry.${d.numB} || 0) * 0.45;
    const penalty = Number(entry.${d.numC} || 0) * 1.15;
    const rawScore = Number((weightedA + weightedB - penalty).toFixed(2));
    return {
      ...entry,
      computedScore: rawScore,
      verdictLabel: entry.priorityFlag || rawScore >= appState.thresholdLimit ? "${d.statusOk}" : "${d.statusBad}",
    };
  }

  function rank${Rec}Batch(entries, scaleFactor, onlyFlagged) {
    const scored = [];
    for (let idx = 0; idx < entries.length; idx++) {
      const item = score${Rec}Row(entries[idx], scaleFactor);
      if (!onlyFlagged || item.verdictLabel === "${d.statusBad}") scored.push(item);
    }
    scored.sort((left, right) => right.computedScore - left.computedScore);
    return scored;
  }

  function aggregate${Rec}Metrics(rankedRows) {
    let scoreSum = 0;
    let alertCount = 0;
    let maxScore = -Infinity;
    for (const row of rankedRows) {
      scoreSum += row.computedScore;
      if (row.computedScore > maxScore) maxScore = row.computedScore;
      if (row.verdictLabel === "${d.statusBad}") alertCount += 1;
    }
    return {
      totalScore: Number(scoreSum.toFixed(2)),
      peakScore: rankedRows.length ? maxScore : 0,
      alertCount,
      batchSize: rankedRows.length,
    };
  }

  function refresh${Rec}View() {
    const ranked = rank${Rec}Batch(appState.records, appState.${d.scaleLabel}, appState.onlyFlagged);
    const summary = aggregate${Rec}Metrics(ranked);
    const summaryEl = typeof document !== "undefined" ? document.getElementById("ops-summary") : null;
    if (summaryEl) {
      summaryEl.textContent = "${d.title}: " + summary.batchSize + " rows | Total " + summary.totalScore + " | Alerts " + summary.alertCount;
    }
    const listEl = typeof document !== "undefined" ? document.getElementById("ops-rows") : null;
    if (listEl) {
      listEl.innerHTML = ranked.map((row) =>
        "<tr><td>" + row.${d.keyField} + "</td><td>" + row.computedScore + "</td><td>" + row.verdictLabel + "</td></tr>"
      ).join("");
    }
    return { ranked, summary };
  }

  const toggleBtn = typeof document !== "undefined" ? document.getElementById("btn-filter") : null;
  toggleBtn?.addEventListener("click", () => {
    appState.onlyFlagged = !appState.onlyFlagged;
    refresh${Rec}View();
  });
  const scaleBtn = typeof document !== "undefined" ? document.getElementById("btn-scale") : null;
  scaleBtn?.addEventListener("click", () => {
    appState.${d.scaleLabel} = appState.${d.scaleLabel} < 1.5 ? 1.65 : 1.1;
    refresh${Rec}View();
  });

  refresh${Rec}View();
})();
`;
}

function compileMultiChunkEsm(srcDir, entryName, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  esbuild.buildSync({
    entryPoints: [path.join(srcDir, entryName)],
    outdir: outDir,
    bundle: true,
    splitting: true,
    format: 'esm',
    minify: true,
    sourcemap: true,
    target: 'es2022',
    entryNames: 'main',
    chunkNames: 'chunk-[hash]',
  });
  // Keep main.js (+ main.js.map)
  return { asset: 'main.js', map: 'main.js.map' };
}

function compileMultiChunkWebpack5(srcDir, entryName, outDir, appSlug) {
  fs.mkdirSync(outDir, { recursive: true });
  return new Promise((resolve, reject) => {
    const compiler = webpack({
      mode: 'production',
      context: srcDir,
      entry: { [appSlug]: './' + entryName },
      output: {
        path: outDir,
        filename: '[name].js',
        chunkFilename: 'shared-chunk.js',
        publicPath: '',
      },
      devtool: 'source-map',
      optimization: {
        minimize: true,
        concatenateModules: false,
        mangleExports: 'size',
        splitChunks: {
          chunks: 'all',
          minSize: 1,
          cacheGroups: {
            shared: {
              test: /graph-engine\.js|domain-logic\.js|store-logic\.js/,
              name: 'shared-chunk',
              chunks: 'all',
              enforce: true,
            },
          },
        },
      },
    });
    compiler.run((err, stats) => {
      compiler.close(() => {});
      if (err || stats?.hasErrors()) {
        return reject(new Error(err?.message || stats?.toString('errors-only')));
      }
      resolve({
        entry: `${appSlug}.js`,
        shared: fs.existsSync(path.join(outDir, 'shared-chunk.js')) ? 'shared-chunk.js' : null,
      });
    });
  });
}

async function compileTerserProps(code, outDir, name) {
  fs.mkdirSync(outDir, { recursive: true });
  const nameCache = { props: { props: {} } };
  const res = await terserMinify(
    { [`${name}.js`]: code },
    {
      compress: { passes: 2, toplevel: true },
      mangle: {
        toplevel: true,
        properties: { reserved: RESERVED_PROPS },
      },
      nameCache,
      sourceMap: { filename: `${name}.js`, url: `${name}.js.map`, includeSources: true },
    },
  );
  fs.writeFileSync(path.join(outDir, `${name}.js`), res.code, 'utf8');
  fs.writeFileSync(path.join(outDir, `${name}.js.map`), res.map, 'utf8');
  const propMap = {};
  for (const [k, v] of Object.entries(nameCache.props?.props || {})) {
    const orig = k.startsWith('$') ? k.slice(1) : k;
    if (v && orig && v !== orig) propMap[v] = orig;
  }
  fs.writeFileSync(path.join(outDir, 'prop_map.json'), JSON.stringify(propMap, null, 2) + '\n', 'utf8');
  return { asset: `${name}.js`, map: `${name}.js.map`, props: Object.keys(propMap).length };
}

async function compileTerserMangle(code, outDir, name) {
  fs.mkdirSync(outDir, { recursive: true });
  const res = await terserMinify(
    { [`${name}.js`]: code },
    {
      compress: { passes: 2, toplevel: true },
      mangle: { toplevel: true },
      sourceMap: { filename: `${name}.js`, url: `${name}.js.map`, includeSources: true },
    },
  );
  fs.writeFileSync(path.join(outDir, `${name}.js`), res.code, 'utf8');
  fs.writeFileSync(path.join(outDir, `${name}.js.map`), res.map, 'utf8');
  return { asset: `${name}.js`, map: `${name}.js.map` };
}

function compileClosureAdvanced(code, outDir, name) {
  fs.mkdirSync(outDir, { recursive: true });
  const tmpIn = path.join(outDir, `_src_${name}.js`);
  const outJs = path.join(outDir, `${name}.js`);
  const outMap = path.join(outDir, `${name}.js.map`);
  const propRep = path.join(outDir, '_prop_report.txt');
  fs.writeFileSync(tmpIn, code, 'utf8');
  try {
    execFileSync('java', [
      '-Xmx768m', '-jar', CLOSURE_JAR,
      '--compilation_level', 'ADVANCED_OPTIMIZATIONS',
      '--language_in', 'ECMASCRIPT_2022',
      '--language_out', 'ECMASCRIPT_2020',
      '--js', tmpIn,
      '--js_output_file', outJs,
      '--create_source_map', outMap,
      '--source_map_include_content',
      '--property_renaming_report', propRep,
      '--warning_level', 'QUIET',
    ], { stdio: 'pipe', timeout: 60000 });
    const propMap = {};
    if (fs.existsSync(propRep)) {
      for (const line of fs.readFileSync(propRep, 'utf8').split(/\r?\n/)) {
        const m = line.match(/^([^:]+):(.+)$/);
        if (m && m[1].trim() !== m[2].trim()) propMap[m[2].trim()] = m[1].trim();
      }
      fs.unlinkSync(propRep);
    }
    fs.writeFileSync(path.join(outDir, 'prop_map.json'), JSON.stringify(propMap, null, 2) + '\n', 'utf8');
    fs.unlinkSync(tmpIn);
    return { asset: `${name}.js`, map: `${name}.js.map`, props: Object.keys(propMap).length };
  } catch (e) {
    if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn);
    return null;
  }
}

async function main() {
  fs.rmSync(OUT_ROOT, { recursive: true, force: true });
  fs.mkdirSync(OUT_ROOT, { recursive: true });
  const packages = [];

  // 1. Vue 3 compiled multi-chunk ESM SPAs (plus bundled terser_mangle_props)
  for (const d of VUE_DOMAINS) {
    const pkgDir = path.join(OUT_ROOT, d.slug);
    const srcDir = path.join(pkgDir, '_src');
    fs.mkdirSync(srcDir, { recursive: true });
    const files = makeVueSpaFiles(d);
    for (const [fn, content] of Object.entries(files)) fs.writeFileSync(path.join(srcDir, fn), content, 'utf8');
    const variants = {};
    // Build multi-chunk ESM keeping vue-runtime externalized as a separate chunk so `import { ... } from "./chunk-..."` triggers v12 Vue 3 idiom hints!
    const esmDir = path.join(pkgDir, 'variants', 'vite_rollup_native');
    fs.mkdirSync(esmDir, { recursive: true });
    esbuild.buildSync({
      entryPoints: [path.join(srcDir, 'entry.js'), path.join(srcDir, 'vue-runtime.js')],
      outdir: esmDir,
      bundle: true,
      splitting: true,
      format: 'esm',
      minify: true,
      sourcemap: true,
      target: 'es2022',
    });
    if (fs.existsSync(path.join(esmDir, 'entry.js')) && fs.existsSync(path.join(esmDir, 'entry.js.map'))) {
      variants.vite_rollup_native = { asset: 'variants/vite_rollup_native/entry.js', map: 'variants/vite_rollup_native/entry.js.map' };
    }
    // Also compile domain-logic + entry bundled with terser_mangle_props
    const bundled = esbuild.buildSync({ entryPoints: [path.join(srcDir, 'entry.js')], bundle: true, write: false, format: 'iife', target: 'es2020' }).outputFiles[0].text;
    const tp = await compileTerserProps(bundled, path.join(pkgDir, 'variants', 'terser_mangle_props'), 'app');
    variants.terser_mangle_props = { asset: `variants/terser_mangle_props/${tp.asset}`, map: `variants/terser_mangle_props/${tp.map}` };
    fs.rmSync(srcDir, { recursive: true, force: true });
    packages.push({ slug: d.slug, repo: d.slug, domain: 'vue3_spa', variants });
  }

  // 2. SolidJS compiled multi-chunk ESM SPAs
  for (const d of SOLID_DOMAINS) {
    const pkgDir = path.join(OUT_ROOT, d.slug);
    const srcDir = path.join(pkgDir, '_src');
    fs.mkdirSync(srcDir, { recursive: true });
    const files = makeSolidSpaFiles(d);
    for (const [fn, content] of Object.entries(files)) fs.writeFileSync(path.join(srcDir, fn), content, 'utf8');
    const variants = {};
    const esmDir = path.join(pkgDir, 'variants', 'vite_rollup_native');
    fs.mkdirSync(esmDir, { recursive: true });
    esbuild.buildSync({
      entryPoints: [path.join(srcDir, 'entry.js'), path.join(srcDir, 'solid-runtime.js')],
      outdir: esmDir,
      bundle: true,
      splitting: true,
      format: 'esm',
      minify: true,
      sourcemap: true,
      target: 'es2022',
    });
    if (fs.existsSync(path.join(esmDir, 'entry.js')) && fs.existsSync(path.join(esmDir, 'entry.js.map'))) {
      variants.vite_rollup_native = { asset: 'variants/vite_rollup_native/entry.js', map: 'variants/vite_rollup_native/entry.js.map' };
    }
    const bundled = esbuild.buildSync({ entryPoints: [path.join(srcDir, 'entry.js')], bundle: true, write: false, format: 'iife', target: 'es2020' }).outputFiles[0].text;
    const tp = await compileTerserProps(bundled, path.join(pkgDir, 'variants', 'terser_mangle_props'), 'app');
    variants.terser_mangle_props = { asset: `variants/terser_mangle_props/${tp.asset}`, map: `variants/terser_mangle_props/${tp.map}` };
    fs.rmSync(srcDir, { recursive: true, force: true });
    packages.push({ slug: d.slug, repo: d.slug, domain: 'solidjs_spa', variants });
  }

  // 3. SVG / Audio / DAG multi-chunk apps (multi_chunk_esm + multi_chunk_webpack5 + terser_mangle_props)
  for (const d of SVG_AUDIO_DOMAINS) {
    const pkgDir = path.join(OUT_ROOT, d.slug);
    const srcDir = path.join(pkgDir, '_src');
    fs.mkdirSync(srcDir, { recursive: true });
    const files = makeSvgAudioFiles(d);
    for (const [fn, content] of Object.entries(files)) fs.writeFileSync(path.join(srcDir, fn), content, 'utf8');
    const variants = {};
    const esmDir = path.join(pkgDir, 'variants', 'multi_chunk_esm');
    const esm = compileMultiChunkEsm(srcDir, 'entry.js', esmDir);
    variants.multi_chunk_esm = { asset: `variants/multi_chunk_esm/${esm.asset}`, map: `variants/multi_chunk_esm/${esm.map}` };
    const wpDir = path.join(pkgDir, 'variants', 'multi_chunk_webpack5');
    try {
      const wp = await compileMultiChunkWebpack5(srcDir, 'entry.js', wpDir, 'app');
      if (wp.shared) {
        variants.multi_chunk_webpack5 = { asset: `variants/multi_chunk_webpack5/${wp.shared}`, map: `variants/multi_chunk_webpack5/${wp.shared}.map` };
      } else {
        variants.multi_chunk_webpack5 = { asset: `variants/multi_chunk_webpack5/${wp.entry}`, map: `variants/multi_chunk_webpack5/${wp.entry}.map` };
      }
    } catch (e) {
      console.error('WP5 failed for', d.slug, e.message);
    }
    const bundled = esbuild.buildSync({ entryPoints: [path.join(srcDir, 'entry.js')], bundle: true, write: false, format: 'iife', target: 'es2020' }).outputFiles[0].text;
    const tp = await compileTerserProps(bundled, path.join(pkgDir, 'variants', 'terser_mangle_props'), 'app');
    variants.terser_mangle_props = { asset: `variants/terser_mangle_props/${tp.asset}`, map: `variants/terser_mangle_props/${tp.map}` };
    fs.rmSync(srcDir, { recursive: true, force: true });
    packages.push({ slug: d.slug, repo: d.slug, domain: 'svg_audio_dag', variants });
  }

  // 4. Dense unseen-domain engineering/ops engines (terser_mangle, terser_mangle_props, closure_advanced)
  for (const d of OPS_ENGINE_DOMAINS) {
    const pkgDir = path.join(OUT_ROOT, d.slug);
    const code = makeOpsSingleFile(d);
    const variants = {};
    const tm = await compileTerserMangle(code, path.join(pkgDir, 'variants', 'terser_mangle'), 'app');
    variants.terser_mangle = { asset: `variants/terser_mangle/${tm.asset}`, map: `variants/terser_mangle/${tm.map}` };
    const tp = await compileTerserProps(code, path.join(pkgDir, 'variants', 'terser_mangle_props'), 'app');
    variants.terser_mangle_props = { asset: `variants/terser_mangle_props/${tp.asset}`, map: `variants/terser_mangle_props/${tp.map}` };
    const ca = compileClosureAdvanced(code, path.join(pkgDir, 'variants', 'closure_advanced'), 'app');
    if (ca) variants.closure_advanced = { asset: `variants/closure_advanced/${ca.asset}`, map: `variants/closure_advanced/${ca.map}` };
    packages.push({ slug: d.slug, repo: d.slug, domain: 'ops_engineering', variants });
  }

  fs.writeFileSync(path.join(OUT_ROOT, 'manifest.json'), JSON.stringify({ packages }, null, 2) + '\n', 'utf8');
  console.log(`Built ${packages.length} Wave 12 multi-framework SPA/WP5/ops apps -> ${OUT_ROOT}`);
}

main().catch((err) => { console.error(err); process.exit(1); });
