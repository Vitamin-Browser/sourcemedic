/**
 * Four genuinely heterogeneous, multi-module browser applications for Bench-v2.
 * Each app uses a distinct domain, module layout, and language/runtime feature set:
 *   1. b2-synth-sequencer     : TypeScript enums + private class fields + Canvas step grid
 *   2. b2-svg-dag-editor      : Interactive SVG DAG editor + cycle detection + topological sort
 *   3. b2-jsx-incident-triage : JSX VDOM runtime (`h` / `patchTree`) + SLA escalation console
 *   4. b2-ledger-reconciler   : Multi-currency ledger reconciliation + localStorage + CSV export
 *
 * Strictly reserved for evaluation (NEVER included in training or RL datasets).
 */

export const BENCH_V2_APPS = [
  {
    id: 'b2-synth-sequencer',
    framework: 'vanilla-ts',
    domain: 'audio-sequencer',
    entry: 'main.ts',
    html: `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>PulseGrid Polyphonic Step Sequencer</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #0f172a; color: #e2e8f0; margin: 20px; }
    .toolbar { display: flex; gap: 12px; align-items: center; margin-bottom: 14px; }
    button { background: #2563eb; color: #fff; border: 0; padding: 8px 14px; border-radius: 6px; cursor: pointer; }
    canvas { background: #1e293b; border-radius: 8px; display: block; margin-bottom: 12px; }
    #seq-readout { font-family: monospace; color: #38bdf8; }
  </style>
</head>
<body>
  <h1>PulseGrid Step Sequencer</h1>
  <div class="toolbar">
    <button id="btn-toggle-play" type="button">Play Pattern</button>
    <button id="btn-rotate-pattern" type="button">Rotate Steps</button>
    <button id="btn-cycle-scale" type="button">Next Scale</button>
    <label>Tempo BPM <input id="bpm-input" type="number" value="124" min="60" max="200" /></label>
    <span id="seq-readout">Stopped · Dorian · 124 BPM</span>
  </div>
  <canvas id="step-canvas" width="640" height="180"></canvas>
  <div id="channel-summary"></div>
</body>
</html>`,
    files: {
      'theory.ts': `export enum ScaleMode {
  Dorian = 'Dorian',
  Phrygian = 'Phrygian',
  Lydian = 'Lydian',
  Mixolydian = 'Mixolydian',
}

const SCALE_INTERVALS: Record<ScaleMode, number[]> = {
  [ScaleMode.Dorian]: [0, 2, 3, 5, 7, 9, 10, 12],
  [ScaleMode.Phrygian]: [0, 1, 3, 5, 7, 8, 10, 12],
  [ScaleMode.Lydian]: [0, 2, 4, 6, 7, 9, 11, 12],
  [ScaleMode.Mixolydian]: [0, 2, 4, 5, 7, 9, 10, 12],
};

export function midiNoteToHz(midiNote: number, tuningRef = 440): number {
  return Number((tuningRef * Math.pow(2, (midiNote - 69) / 12)).toFixed(2));
}

export function buildScaleFrequencies(rootMidi: number, mode: ScaleMode): number[] {
  const offsets = SCALE_INTERVALS[mode] || SCALE_INTERVALS[ScaleMode.Dorian];
  return offsets.map((semitone) => midiNoteToHz(rootMidi + semitone));
}

export function computeStepDurationMs(tempoBpm: number, subdivision = 4): number {
  const safeBpm = Math.max(40, Math.min(240, Number(tempoBpm) || 120));
  return Math.round((60000 / safeBpm) / subdivision);
}

export function nextScaleMode(current: ScaleMode): ScaleMode {
  const order = [ScaleMode.Dorian, ScaleMode.Phrygian, ScaleMode.Lydian, ScaleMode.Mixolydian];
  const idx = order.indexOf(current);
  return order[(idx + 1) % order.length];
}
`,
      'sequencer.ts': `import { ScaleMode, buildScaleFrequencies, computeStepDurationMs } from './theory.ts';

export interface VoiceTrack {
  voiceLabel: string;
  octaveMidi: number;
  accentGain: number;
  activeSteps: boolean[];
}

export class PatternEngine {
  #tracks: VoiceTrack[];
  #playheadIndex: number;
  #tempoBpm: number;
  #scaleMode: ScaleMode;
  #isRunning: boolean;

  constructor(initialTracks: VoiceTrack[], tempoBpm = 124) {
    this.#tracks = initialTracks.map((tr) => ({
      voiceLabel: tr.voiceLabel,
      octaveMidi: tr.octaveMidi,
      accentGain: tr.accentGain,
      activeSteps: [...tr.activeSteps],
    }));
    this.#playheadIndex = 0;
    this.#tempoBpm = tempoBpm;
    this.#scaleMode = ScaleMode.Dorian;
    this.#isRunning = false;
  }

  getSnapshot() {
    const stepMs = computeStepDurationMs(this.#tempoBpm, 4);
    const frequencies = buildScaleFrequencies(48, this.#scaleMode);
    const activeCount = this.#tracks.reduce(
      (sum, tr) => sum + tr.activeSteps.filter(Boolean).length,
      0,
    );
    return {
      tracks: this.#tracks,
      playheadIndex: this.#playheadIndex,
      tempoBpm: this.#tempoBpm,
      scaleMode: this.#scaleMode,
      isRunning: this.#isRunning,
      stepDurationMs: stepMs,
      rootFreqHz: frequencies[0],
      activeStepCount: activeCount,
    };
  }

  togglePlayback(): boolean {
    this.#isRunning = !this.#isRunning;
    if (this.#isRunning) {
      this.#playheadIndex = (this.#playheadIndex + 1) % 8;
    }
    return this.#isRunning;
  }

  rotateAllPatterns(shiftBy = 1): void {
    for (const track of this.#tracks) {
      const len = track.activeSteps.length;
      const offset = ((shiftBy % len) + len) % len;
      track.activeSteps = track.activeSteps.slice(len - offset).concat(track.activeSteps.slice(0, len - offset));
    }
    this.#playheadIndex = (this.#playheadIndex + 1) % 8;
  }

  setTempo(nextBpm: number): void {
    this.#tempoBpm = Math.max(60, Math.min(200, Math.round(nextBpm)));
  }

  setScale(nextMode: ScaleMode): void {
    this.#scaleMode = nextMode;
  }
}
`,
      'main.ts': `import { ScaleMode, nextScaleMode } from './theory.ts';
import { PatternEngine, VoiceTrack } from './sequencer.ts';

const DEFAULT_VOICES: VoiceTrack[] = [
  { voiceLabel: 'Sub Bass', octaveMidi: 36, accentGain: 0.9, activeSteps: [true, false, false, true, false, false, true, false] },
  { voiceLabel: 'Warm Pad', octaveMidi: 48, accentGain: 0.65, activeSteps: [true, false, true, false, false, true, false, true] },
  { voiceLabel: 'Lead Pluck', octaveMidi: 60, accentGain: 0.8, activeSteps: [false, true, false, true, true, false, true, false] },
];

const engine = new PatternEngine(DEFAULT_VOICES, 124);

function drawStepMatrix(canvas: HTMLCanvasElement | null, snapshot: ReturnType<PatternEngine['getSnapshot']>): void {
  if (!canvas || typeof canvas.getContext !== 'function') return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const cellW = 64;
  const cellH = 44;
  snapshot.tracks.forEach((track, rowIdx) => {
    track.activeSteps.forEach((enabled, colIdx) => {
      const x = 96 + colIdx * (cellW + 4);
      const y = 16 + rowIdx * (cellH + 8);
      ctx.fillStyle = enabled
        ? (colIdx === snapshot.playheadIndex ? '#38bdf8' : '#2563eb')
        : '#334155';
      ctx.fillRect(x, y, cellW, cellH);
    });
  });
}

function renderSequencerUi(): void {
  const snap = engine.getSnapshot();
  const readout = document.getElementById('seq-readout');
  const summary = document.getElementById('channel-summary');
  const canvas = document.getElementById('step-canvas') as HTMLCanvasElement | null;
  if (readout) {
    readout.textContent = \`\${snap.isRunning ? 'Playing' : 'Stopped'} · \${snap.scaleMode} · \${snap.tempoBpm} BPM (\${snap.stepDurationMs}ms/step) · \${snap.activeStepCount} gates\`;
  }
  if (summary) {
    summary.innerHTML = snap.tracks
      .map((tr) => \`<div><strong>\${tr.voiceLabel}</strong>: \${tr.activeSteps.map((s) => (s ? '●' : '○')).join(' ')}</div>\`)
      .join('');
  }
  drawStepMatrix(canvas, snap);
}

function wireControls(): void {
  const playBtn = document.getElementById('btn-toggle-play');
  const rotBtn = document.getElementById('btn-rotate-pattern');
  const scaleBtn = document.getElementById('btn-cycle-scale');
  const bpmInput = document.getElementById('bpm-input') as HTMLInputElement | null;

  playBtn?.addEventListener('click', () => {
    const playing = engine.togglePlayback();
    if (playBtn) playBtn.textContent = playing ? 'Stop Pattern' : 'Play Pattern';
    renderSequencerUi();
  });
  rotBtn?.addEventListener('click', () => {
    engine.rotateAllPatterns(1);
    renderSequencerUi();
  });
  scaleBtn?.addEventListener('click', () => {
    const curr = engine.getSnapshot().scaleMode;
    engine.setScale(nextScaleMode(curr));
    renderSequencerUi();
  });
  bpmInput?.addEventListener('change', () => {
    engine.setTempo(Number(bpmInput.value));
    renderSequencerUi();
  });
  renderSequencerUi();
}

wireControls();
`,
    },
  },
  {
    id: 'b2-svg-dag-editor',
    framework: 'vanilla-svg',
    domain: 'dag-pipeline-editor',
    entry: 'main.js',
    html: `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>BuildGraph Pipeline DAG Studio</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #f8fafc; color: #0f172a; margin: 20px; }
    .bar { display: flex; gap: 10px; margin-bottom: 12px; }
    button { background: #0f766e; color: #fff; border: 0; padding: 8px 12px; border-radius: 5px; cursor: pointer; }
    svg { background: #ffffff; border: 1px solid #cbd5e1; border-radius: 8px; }
    #topo-status { margin-top: 10px; font-family: monospace; }
  </style>
</head>
<body>
  <h1>BuildGraph DAG Studio</h1>
  <div class="bar">
    <button id="btn-add-stage" type="button">Add Verification Stage</button>
    <button id="btn-toggle-cycle" type="button">Test Cycle Guard</button>
    <button id="btn-reset-graph" type="button">Reset Pipeline</button>
  </div>
  <svg id="dag-canvas" width="680" height="240" viewBox="0 0 680 240"></svg>
  <div id="topo-status"></div>
</body>
</html>`,
    files: {
      'graph.js': `export function computeInDegrees(stageNodes, dependencyEdges) {
  const degreeMap = new Map();
  for (const node of stageNodes) degreeMap.set(node.stageId, 0);
  for (const edge of dependencyEdges) {
    if (degreeMap.has(edge.targetId)) {
      degreeMap.set(edge.targetId, degreeMap.get(edge.targetId) + 1);
    }
  }
  return degreeMap;
}

export function topologicalSchedule(stageNodes, dependencyEdges) {
  const inDegree = computeInDegrees(stageNodes, dependencyEdges);
  const adjacency = new Map();
  for (const node of stageNodes) adjacency.set(node.stageId, []);
  for (const edge of dependencyEdges) {
    if (adjacency.has(edge.sourceId)) adjacency.get(edge.sourceId).push(edge.targetId);
  }
  const readyQueue = [];
  for (const [stageId, deg] of inDegree.entries()) {
    if (deg === 0) readyQueue.push(stageId);
  }
  const orderedIds = [];
  while (readyQueue.length > 0) {
    const currentId = readyQueue.shift();
    orderedIds.push(currentId);
    for (const downstreamId of adjacency.get(currentId) || []) {
      const nextDeg = (inDegree.get(downstreamId) || 0) - 1;
      inDegree.set(downstreamId, nextDeg);
      if (nextDeg === 0) readyQueue.push(downstreamId);
    }
  }
  const hasCycle = orderedIds.length !== stageNodes.length;
  return { orderedIds, hasCycle, blockedCount: stageNodes.length - orderedIds.length };
}

export function computeCriticalDurationSec(stageNodes, dependencyEdges) {
  const durationById = new Map(stageNodes.map((n) => [n.stageId, n.durationSec]));
  const sched = topologicalSchedule(stageNodes, dependencyEdges);
  if (sched.hasCycle) return -1;
  const finishTime = new Map();
  for (const id of sched.orderedIds) {
    let earliestStart = 0;
    for (const edge of dependencyEdges) {
      if (edge.targetId === id) {
        earliestStart = Math.max(earliestStart, finishTime.get(edge.sourceId) || 0);
      }
    }
    finishTime.set(id, earliestStart + (durationById.get(id) || 0));
  }
  let maxFinish = 0;
  for (const val of finishTime.values()) maxFinish = Math.max(maxFinish, val);
  return maxFinish;
}
`,
      'svg_layout.js': `export function buildBezierConnector(fromPoint, toPoint) {
  const midX = Math.round((fromPoint.posX + toPoint.posX) / 2);
  return \`M \${fromPoint.posX} \${fromPoint.posY} C \${midX} \${fromPoint.posY}, \${midX} \${toPoint.posY}, \${toPoint.posX} \${toPoint.posY}\`;
}

export function assignGridCoordinates(stageNodes) {
  return stageNodes.map((node, idx) => ({
    ...node,
    posX: 60 + (idx % 4) * 160,
    posY: 56 + Math.floor(idx / 4) * 95,
  }));
}

export function renderDagSvgMarkup(positionedNodes, dependencyEdges, hasCycle) {
  const byId = new Map(positionedNodes.map((n) => [n.stageId, n]));
  const edgeSvg = dependencyEdges.map((edge) => {
    const src = byId.get(edge.sourceId);
    const dst = byId.get(edge.targetId);
    if (!src || !dst) return '';
    const dPath = buildBezierConnector(
      { posX: src.posX + 96, posY: src.posY + 20 },
      { posX: dst.posX, posY: dst.posY + 20 },
    );
    return \`<path d="\${dPath}" fill="none" stroke="\${hasCycle ? '#dc2626' : '#0f766e'}" stroke-width="2" />\`;
  }).join('');

  const nodeSvg = positionedNodes.map((node) => \`
    <g transform="translate(\${node.posX},\${node.posY})">
      <rect width="96" height="40" rx="6" fill="#ecfeff" stroke="#0e7490" />
      <text x="8" y="18" font-size="11" fill="#0f172a">\${node.title}</text>
      <text x="8" y="33" font-size="10" fill="#475569">\${node.durationSec}s</text>
    </g>\`).join('');
  return edgeSvg + nodeSvg;
}
`,
      'main.js': `import { topologicalSchedule, computeCriticalDurationSec } from './graph.js';
import { assignGridCoordinates, renderDagSvgMarkup } from './svg_layout.js';

function createBaselineGraph() {
  return {
    stages: [
      { stageId: 'checkout', title: 'Checkout', durationSec: 12 },
      { stageId: 'lint', title: 'Lint AST', durationSec: 18 },
      { stageId: 'compile', title: 'Bundle JS', durationSec: 34 },
      { stageId: 'smoke', title: 'Smoke E2E', durationSec: 45 },
    ],
    edges: [
      { sourceId: 'checkout', targetId: 'lint' },
      { sourceId: 'checkout', targetId: 'compile' },
      { sourceId: 'lint', targetId: 'smoke' },
      { sourceId: 'compile', targetId: 'smoke' },
    ],
    injectedCycle: false,
    extraCounter: 0,
  };
}

let graphState = createBaselineGraph();

function refreshPipelineView() {
  const svgEl = document.getElementById('dag-canvas');
  const statusEl = document.getElementById('topo-status');
  const schedule = topologicalSchedule(graphState.stages, graphState.edges);
  const criticalSec = computeCriticalDurationSec(graphState.stages, graphState.edges);
  const placed = assignGridCoordinates(graphState.stages);
  if (svgEl) {
    svgEl.innerHTML = renderDagSvgMarkup(placed, graphState.edges, schedule.hasCycle);
  }
  if (statusEl) {
    statusEl.textContent = schedule.hasCycle
      ? \`CYCLE DETECTED: \${schedule.blockedCount} blocked stages\`
      : \`Valid DAG · Order: \${schedule.orderedIds.join(' -> ')} · Critical path: \${criticalSec}s\`;
  }
}

document.getElementById('btn-add-stage')?.addEventListener('click', () => {
  graphState.extraCounter += 1;
  const stageId = \`verify-\${graphState.extraCounter}\`;
  graphState.stages.push({ stageId, title: \`Verify #\${graphState.extraCounter}\`, durationSec: 22 });
  graphState.edges.push({ sourceId: 'smoke', targetId: stageId });
  refreshPipelineView();
});

document.getElementById('btn-toggle-cycle')?.addEventListener('click', () => {
  graphState.injectedCycle = !graphState.injectedCycle;
  if (graphState.injectedCycle) {
    graphState.edges.push({ sourceId: 'smoke', targetId: 'checkout' });
  } else {
    graphState.edges = graphState.edges.filter((e) => !(e.sourceId === 'smoke' && e.targetId === 'checkout'));
  }
  refreshPipelineView();
});

document.getElementById('btn-reset-graph')?.addEventListener('click', () => {
  graphState = createBaselineGraph();
  refreshPipelineView();
});

refreshPipelineView();
`,
    },
  },
  {
    id: 'b2-jsx-incident-triage',
    framework: 'jsx-vdom',
    domain: 'incident-sla-console',
    entry: 'main.jsx',
    html: `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>OnCall Incident SLA Console</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #111827; color: #f3f4f6; margin: 20px; }
    .controls { display: flex; gap: 10px; margin-bottom: 12px; }
    button { background: #dc2626; color: #fff; border: 0; padding: 7px 12px; border-radius: 6px; cursor: pointer; }
    .card { background: #1f2937; padding: 10px 14px; border-radius: 6px; margin-bottom: 8px; border-left: 4px solid #f59e0b; }
    .sev-1 { border-left-color: #ef4444; }
  </style>
</head>
<body>
  <div id="triage-root"></div>
</body>
</html>`,
    files: {
      'vdom.jsx': `export function createVNode(tagName, props, ...children) {
  return {
    tagName,
    props: props || {},
    children: children.flat().filter((c) => c !== null && c !== undefined && c !== false),
  };
}

export function renderVNodeToDom(vnode) {
  if (typeof vnode === 'string' || typeof vnode === 'number') {
    return document.createTextNode(String(vnode));
  }
  const el = document.createElement(vnode.tagName);
  for (const [attrKey, attrVal] of Object.entries(vnode.props || {})) {
    if (attrKey.startsWith('on') && typeof attrVal === 'function') {
      el.addEventListener(attrKey.slice(2).toLowerCase(), attrVal);
    } else if (attrKey === 'className') {
      el.className = String(attrVal);
    } else if (attrVal !== false && attrVal != null) {
      el.setAttribute(attrKey, String(attrVal));
    }
  }
  for (const child of vnode.children || []) {
    el.appendChild(renderVNodeToDom(child));
  }
  return el;
}

export function mountVTree(containerEl, rootVNode) {
  if (!containerEl) return;
  containerEl.innerHTML = '';
  containerEl.appendChild(renderVNodeToDom(rootVNode));
}
`,
      'sla_model.js': `export function computeBreachRiskScore(incident) {
  const sevWeight = incident.severityLevel === 1 ? 3.0 : incident.severityLevel === 2 ? 1.8 : 1.0;
  const elapsedRatio = incident.elapsedMinutes / Math.max(1, incident.slaBudgetMinutes);
  const ackPenalty = incident.acknowledged ? 0.65 : 1.35;
  return Number((sevWeight * elapsedRatio * ackPenalty * 100).toFixed(1));
}

export function filterAndRankIncidents(incidentList, onlyUnacked) {
  const subset = onlyUnacked ? incidentList.filter((item) => !item.acknowledged) : [...incidentList];
  return subset
    .map((item) => ({ ...item, riskScore: computeBreachRiskScore(item) }))
    .sort((a, b) => b.riskScore - a.riskScore);
}

export function summarizeSlaMetrics(rankedIncidents) {
  const breaching = rankedIncidents.filter((it) => it.elapsedMinutes >= it.slaBudgetMinutes).length;
  const unacked = rankedIncidents.filter((it) => !it.acknowledged).length;
  const meanRisk = rankedIncidents.length
    ? Number((rankedIncidents.reduce((acc, it) => acc + it.riskScore, 0) / rankedIncidents.length).toFixed(1))
    : 0;
  return { totalOpen: rankedIncidents.length, breaching, unacked, meanRisk };
}
`,
      'main.jsx': `import { createVNode, mountVTree } from './vdom.jsx';
import { filterAndRankIncidents, summarizeSlaMetrics } from './sla_model.js';

const triageState = {
  onlyUnacked: false,
  incidents: [
    { ticketCode: 'INC-401', serviceName: 'edge-gateway', severityLevel: 1, elapsedMinutes: 28, slaBudgetMinutes: 30, acknowledged: false },
    { ticketCode: 'INC-402', serviceName: 'billing-worker', severityLevel: 2, elapsedMinutes: 42, slaBudgetMinutes: 60, acknowledged: true },
    { ticketCode: 'INC-403', serviceName: 'search-indexer', severityLevel: 1, elapsedMinutes: 35, slaBudgetMinutes: 30, acknowledged: false },
    { ticketCode: 'INC-404', serviceName: 'webhook-relay', severityLevel: 3, elapsedMinutes: 19, slaBudgetMinutes: 120, acknowledged: false },
  ],
};

function acknowledgeTopTicket() {
  const ranked = filterAndRankIncidents(triageState.incidents, true);
  if (ranked.length > 0) {
    const target = triageState.incidents.find((x) => x.ticketCode === ranked[0].ticketCode);
    if (target) target.acknowledged = true;
  }
  renderTriageApp();
}

function toggleUnackedFilter() {
  triageState.onlyUnacked = !triageState.onlyUnacked;
  renderTriageApp();
}

function renderTriageApp() {
  const root = document.getElementById('triage-root');
  const ranked = filterAndRankIncidents(triageState.incidents, triageState.onlyUnacked);
  const metrics = summarizeSlaMetrics(ranked);
  const tree = createVNode(
    'section',
    { className: 'console-shell' },
    createVNode('h1', null, 'OnCall Incident SLA Console'),
    createVNode(
      'div',
      { className: 'controls' },
      createVNode('button', { id: 'btn-ack-top', type: 'button', onClick: acknowledgeTopTicket }, 'Acknowledge Highest Risk'),
      createVNode('button', { id: 'btn-filter-unacked', type: 'button', onClick: toggleUnackedFilter }, triageState.onlyUnacked ? 'Show All Incidents' : 'Only Unacknowledged'),
    ),
    createVNode('p', { id: 'sla-banner' }, \`Open: \${metrics.totalOpen} | Unacked: \${metrics.unacked} | Breaching: \${metrics.breaching} | Mean Risk: \${metrics.meanRisk}\`),
    ...ranked.map((inc) =>
      createVNode(
        'article',
        { className: \`card sev-\${inc.severityLevel}\` },
        createVNode('strong', null, \`\${inc.ticketCode} · \${inc.serviceName}\`),
        createVNode('span', null, \` · SEV\${inc.severityLevel} · \${inc.elapsedMinutes}/\${inc.slaBudgetMinutes}m · Risk \${inc.riskScore} · \${inc.acknowledged ? 'ACKED' : 'UNACKED'}\`),
      ),
    ),
  );
  mountVTree(root, tree);
}

renderTriageApp();
`,
    },
  },
  {
    id: 'b2-ledger-reconciler',
    framework: 'vanilla-esm',
    domain: 'treasury-ledger',
    entry: 'main.js',
    html: `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Treasury Multi-Currency Reconciler</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #fafaf9; color: #1c1917; margin: 20px; }
    .actions { display: flex; gap: 10px; margin-bottom: 12px; }
    button { background: #1d4ed8; color: #fff; border: 0; padding: 7px 13px; border-radius: 5px; cursor: pointer; }
    table { border-collapse: collapse; width: 100%; max-width: 720px; }
    th, td { border: 1px solid #d6d3d1; padding: 6px 10px; text-align: left; }
    #recon-summary { margin: 10px 0; font-weight: 600; }
  </style>
</head>
<body>
  <h1>Treasury Ledger Reconciler</h1>
  <div class="actions">
    <button id="btn-auto-match" type="button">Auto-Match Tolerance</button>
    <button id="btn-toggle-unmatched" type="button">Unmatched Only</button>
    <button id="btn-export-csv" type="button">Preview CSV</button>
  </div>
  <div id="recon-summary"></div>
  <table>
    <thead><tr><th>Voucher</th><th>Account</th><th>Book USD</th><th>Bank USD</th><th>Variance</th><th>Status</th></tr></thead>
    <tbody id="ledger-rows"></tbody>
  </table>
  <pre id="csv-preview"></pre>
</body>
</html>`,
    files: {
      'currency.js': `const FX_TO_USD = {
  USD: 1.0,
  EUR: 1.085,
  GBP: 1.268,
  JPY: 0.0065,
  CHF: 1.124,
};

export function convertAmountToUsd(rawAmount, currencyCode) {
  const rate = FX_TO_USD[String(currencyCode || 'USD').toUpperCase()] || 1.0;
  return Number((Number(rawAmount || 0) * rate).toFixed(2));
}

export function formatUsdCents(amountUsd) {
  const sign = amountUsd < 0 ? '-' : '';
  return \`\${sign}$\${Math.abs(amountUsd).toFixed(2)}\`;
}

export function escapeCsvCell(value) {
  const text = String(value ?? '');
  return /[",\\n]/.test(text) ? \`"\${text.replace(/"/g, '""')}"\` : text;
}
`,
      'reconcile.js': `import { convertAmountToUsd, escapeCsvCell } from './currency.js';

export function evaluateLedgerEntries(ledgerEntries, toleranceUsd = 2.5) {
  return ledgerEntries.map((entry) => {
    const bookUsd = convertAmountToUsd(entry.bookAmount, entry.currencyCode);
    const bankUsd = convertAmountToUsd(entry.bankAmount, entry.currencyCode);
    const varianceUsd = Number((bankUsd - bookUsd).toFixed(2));
    const withinTolerance = Math.abs(varianceUsd) <= toleranceUsd;
    const matchStatus = entry.manuallyCleared || withinTolerance ? 'matched' : 'exception';
    return {
      ...entry,
      bookUsd,
      bankUsd,
      varianceUsd,
      matchStatus,
    };
  });
}

export function buildVarianceTotals(evaluatedRows) {
  let totalBookUsd = 0;
  let totalBankUsd = 0;
  let exceptionCount = 0;
  for (const row of evaluatedRows) {
    totalBookUsd += row.bookUsd;
    totalBankUsd += row.bankUsd;
    if (row.matchStatus !== 'matched') exceptionCount += 1;
  }
  return {
    totalBookUsd: Number(totalBookUsd.toFixed(2)),
    totalBankUsd: Number(totalBankUsd.toFixed(2)),
    netVarianceUsd: Number((totalBankUsd - totalBookUsd).toFixed(2)),
    exceptionCount,
  };
}

export function serializeLedgerCsv(evaluatedRows) {
  const header = ['voucherId', 'accountName', 'bookUsd', 'bankUsd', 'varianceUsd', 'matchStatus'];
  const lines = [header.join(',')];
  for (const row of evaluatedRows) {
    lines.push(header.map((col) => escapeCsvCell(row[col])).join(','));
  }
  return lines.join('\\n');
}
`,
      'main.js': `import { formatUsdCents } from './currency.js';
import { evaluateLedgerEntries, buildVarianceTotals, serializeLedgerCsv } from './reconcile.js';

const STORAGE_KEY = 'treasury_reconciler_tolerance_v1';
const ledgerState = {
  toleranceUsd: Number(localStorage.getItem(STORAGE_KEY) || '2.5'),
  unmatchedOnly: false,
  showCsv: false,
  entries: [
    { voucherId: 'VCH-901', accountName: 'EMEA Payroll', currencyCode: 'EUR', bookAmount: 14200, bankAmount: 14201.5, manuallyCleared: false },
    { voucherId: 'VCH-902', accountName: 'UK Cloud Hosting', currencyCode: 'GBP', bookAmount: 3850, bankAmount: 3862.0, manuallyCleared: false },
    { voucherId: 'VCH-903', accountName: 'APAC Vendor Wire', currencyCode: 'JPY', bookAmount: 980000, bankAmount: 980000, manuallyCleared: false },
    { voucherId: 'VCH-904', accountName: 'Swiss Escrow', currencyCode: 'CHF', bookAmount: 6400, bankAmount: 6411.5, manuallyCleared: false },
  ],
};

function renderLedgerTable() {
  const evaluated = evaluateLedgerEntries(ledgerState.entries, ledgerState.toleranceUsd);
  const totals = buildVarianceTotals(evaluated);
  const visible = ledgerState.unmatchedOnly ? evaluated.filter((r) => r.matchStatus !== 'matched') : evaluated;

  const summaryEl = document.getElementById('recon-summary');
  if (summaryEl) {
    summaryEl.textContent = \`Book: \${formatUsdCents(totals.totalBookUsd)} | Bank: \${formatUsdCents(totals.totalBankUsd)} | Net Var: \${formatUsdCents(totals.netVarianceUsd)} | Exceptions: \${totals.exceptionCount} (tol \${formatUsdCents(ledgerState.toleranceUsd)})\`;
  }
  const tbody = document.getElementById('ledger-rows');
  if (tbody) {
    tbody.innerHTML = visible.map((row) =>
      \`<tr><td>\${row.voucherId}</td><td>\${row.accountName}</td><td>\${formatUsdCents(row.bookUsd)}</td><td>\${formatUsdCents(row.bankUsd)}</td><td>\${formatUsdCents(row.varianceUsd)}</td><td>\${row.matchStatus}</td></tr>\`,
    ).join('');
  }
  const csvPre = document.getElementById('csv-preview');
  if (csvPre) {
    csvPre.textContent = ledgerState.showCsv ? serializeLedgerCsv(visible) : '';
  }
}

document.getElementById('btn-auto-match')?.addEventListener('click', () => {
  ledgerState.toleranceUsd = ledgerState.toleranceUsd < 20 ? 20.0 : 2.5;
  localStorage.setItem(STORAGE_KEY, String(ledgerState.toleranceUsd));
  renderLedgerTable();
});

document.getElementById('btn-toggle-unmatched')?.addEventListener('click', () => {
  ledgerState.unmatchedOnly = !ledgerState.unmatchedOnly;
  renderLedgerTable();
});

document.getElementById('btn-export-csv')?.addEventListener('click', () => {
  ledgerState.showCsv = !ledgerState.showCsv;
  renderLedgerTable();
});

renderLedgerTable();
`,
    },
  },
];
