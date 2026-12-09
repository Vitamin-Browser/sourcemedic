/**
 * Wave 8 Architecture Generators — Part 2 (Arch E through Arch H):
 *   - Arch E (`canvas_sim_workbench`): Interactive Canvas 2D / Data-Plot / Simulation Workbench
 *   - Arch F (`svg_topology_editor`):  Interactive SVG Diagram / Floorplan / Network Topology Editor
 *   - Arch G (`form_rule_wizard`):     Multi-Module Form / Validation / Rule-Builder Wizard + localStorage + JSON/CSV
 *   - Arch H (`split_pane_explorer`):  Keyboard-Driven Split-Pane Explorer / Command Palette / Diff or Log Viewer
 */

import { pascalPrefix, palette, escHtml, seedObjectsLiteral } from './w8_arch_generators_a.mjs';

// =============================================================================
// ARCH E: Interactive Canvas 2D / Data-Plot / Simulation Workbench (.js)
// 4 modules: model.js, simulator.js, canvas_plot.js, main.js
// =============================================================================
export function genCanvasSimWorkbench(spec) {
  const P = pascalPrefix(spec.slug);
  const [p0, p1, p2, p3, p4, p5, p6, p7, p8, p9, p10, p11] = spec.props;
  const [d0, d1, d2, d3] = spec.derivedProps;
  const [l0, l1, l2, l3, l4, l5, l6, l7, l8, l9, l10, l11] = spec.labels;
  const [uA, uB, uC, uD] = spec.units;
  const pal = palette(spec.theme);

  const modelJs = `export const CASE_PRESETS_${spec.slug.toUpperCase()} = ${seedObjectsLiteral(spec)};

export function build${P}SimCase(rawCase, idxSeed) {
  const paramA = Number(rawCase.${p3}) || 1;
  const paramB = Number(rawCase.${p4}) || 1;
  const paramC = Number(rawCase.${p5}) || 1;
  const paramD = Number(rawCase.${p6}) || 1;
  const primaryOut = Number((Math.abs(paramA) * 0.62 + Math.abs(paramB) * 0.45 + Math.abs(paramC) * 0.14).toFixed(2));
  const secondaryOut = Number((Math.abs(paramC) / Math.max(1, Math.abs(paramD) + 1)).toFixed(2));
  const phaseSpread = Number((0.45 + (idxSeed % 5) * 0.22 + Math.abs(paramB) * 0.01).toFixed(2));
  const statusStr = rawCase.${p7} ? 'Converged' : 'Divergent';
  return {
    ${p0}: rawCase.${p0},
    ${p1}: rawCase.${p1},
    ${p2}: rawCase.${p2},
    ${p3}: paramA,
    ${p4}: paramB,
    ${p5}: paramC,
    ${p6}: paramD,
    ${p7}: Boolean(rawCase.${p7}),
    ${p8}: rawCase.${p8},
    ${p9}: rawCase.${p9},
    ${p10}: rawCase.${p10},
    ${p11}: rawCase.${p11},
    ${d0}: primaryOut,
    ${d1}: secondaryOut,
    ${d2}: phaseSpread,
    ${d3}: statusStr,
  };
}
`;

  const simulatorJs = `export function sample${P}CurvePoints(simCase, simTick, gainFactor, sampleCount) {
  const points = [];
  const freqBase = 0.08 + Math.abs(simCase.${p3}) * 0.002 + simCase.${d2} * 0.04;
  const dampRate = 0.004 + Math.abs(simCase.${p6}) * 0.0005;
  const ampScale = (28 + (Math.abs(simCase.${p4}) % 45)) * gainFactor;
  for (let stepIdx = 0; stepIdx < sampleCount; stepIdx += 1) {
    const tNorm = stepIdx / Math.max(1, sampleCount - 1);
    const phaseArg = stepIdx * freqBase + simTick * 0.16;
    const envelope = Math.exp(-stepIdx * dampRate * 0.25);
    const waveY = Math.sin(phaseArg) * ampScale * envelope + Math.cos(phaseArg * 0.5) * (ampScale * 0.34);
    const worldX = -100 + tNorm * 200;
    const worldY = Number(waveY.toFixed(2));
    points.push({ worldX, worldY, sampleIdx: stepIdx });
  }
  return points;
}

export function build${P}MarkerNodes(cases, simTick, gainFactor) {
  return cases.map((simCase, idx) => {
    const pts = sample${P}CurvePoints(simCase, simTick, gainFactor, 72);
    const probeIdx = Math.min(pts.length - 1, 12 + idx * 10);
    const pt = pts[probeIdx];
    return {
      caseRef: simCase,
      curvePoints: pts,
      markerWorldX: pt.worldX,
      markerWorldY: pt.worldY,
      markerRadius: 7,
    };
  });
}

export function hitTest${P}Marker(markers, canvasX, canvasY, viewportState, canvasW, canvasH) {
  for (let i = markers.length - 1; i >= 0; i -= 1) {
    const m = markers[i];
    const sx = worldToScreenX(m.markerWorldX, viewportState, canvasW);
    const sy = worldToScreenY(m.markerWorldY, viewportState, canvasH);
    const dist = Math.hypot(canvasX - sx, canvasY - sy);
    if (dist <= m.markerRadius + 8) {
      return m.caseRef.${p0};
    }
  }
  return null;
}

export function worldToScreenX(wx, viewportState, canvasW) {
  return canvasW * 0.5 + (wx + viewportState.panOffsetX) * (canvasW / 240) * viewportState.zoomLevel;
}

export function worldToScreenY(wy, viewportState, canvasH) {
  return canvasH * 0.5 - (wy + viewportState.panOffsetY) * (canvasH / 160) * viewportState.zoomLevel;
}
`;

  const canvasPlotJs = `import { worldToScreenX, worldToScreenY } from './simulator.js';

export function draw${P}GridAxes(ctx, width, height, viewportState) {
  ctx.fillStyle = '${pal.dark ? '#08101d' : '#f8fafc'}';
  ctx.fillRect(0, 0, width, height);

  ctx.strokeStyle = '${pal.dark ? '#1c2a42' : '#e2e8f0'}';
  ctx.lineWidth = 1;
  for (let gx = -120; gx <= 120; gx += 20) {
    const sx = worldToScreenX(gx, viewportState, width);
    ctx.beginPath();
    ctx.moveTo(sx, 0);
    ctx.lineTo(sx, height);
    ctx.stroke();
  }
  for (let gy = -80; gy <= 80; gy += 20) {
    const sy = worldToScreenY(gy, viewportState, height);
    ctx.beginPath();
    ctx.moveTo(0, sy);
    ctx.lineTo(width, sy);
    ctx.stroke();
  }

  const originX = worldToScreenX(0, viewportState, width);
  const originY = worldToScreenY(0, viewportState, height);
  ctx.strokeStyle = '${pal.dark ? '#475569' : '#94a3b8'}';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(0, originY);
  ctx.lineTo(width, originY);
  ctx.moveTo(originX, 0);
  ctx.lineTo(originX, height);
  ctx.stroke();
}

export function render${P}WorkbenchCanvas(canvasEl, markerNodes, selectedCode, hoveredCode, viewportState) {
  if (!canvasEl || typeof canvasEl.getContext !== 'function') return;
  const ctx = canvasEl.getContext('2d');
  if (!ctx) return;
  const w = canvasEl.width;
  const h = canvasEl.height;

  draw${P}GridAxes(ctx, w, h, viewportState);

  for (const node of markerNodes) {
    const rec = node.caseRef;
    const isSel = rec.${p0} === selectedCode;
    const isHov = rec.${p0} === hoveredCode;
    const strokeHex = rec.${p9} || '${pal.accent}';

    ctx.save();
    ctx.strokeStyle = strokeHex;
    ctx.lineWidth = isSel ? 3.2 : isHov ? 2.4 : 1.6;
    ctx.globalAlpha = isSel || isHov ? 1.0 : 0.65;
    ctx.beginPath();
    node.curvePoints.forEach((pt, idx) => {
      const sx = worldToScreenX(pt.worldX, viewportState, w);
      const sy = worldToScreenY(pt.worldY, viewportState, h);
      if (idx === 0) ctx.moveTo(sx, sy);
      else ctx.lineTo(sx, sy);
    });
    ctx.stroke();

    const mx = worldToScreenX(node.markerWorldX, viewportState, w);
    const my = worldToScreenY(node.markerWorldY, viewportState, h);
    ctx.fillStyle = strokeHex;
    ctx.beginPath();
    ctx.arc(mx, my, isSel ? 9 : 6.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '${pal.dark ? '#ffffff' : '#0f172a'}';
    ctx.lineWidth = isSel ? 2.2 : 1.2;
    ctx.stroke();

    ctx.fillStyle = '${pal.ink}';
    ctx.font = isSel ? '700 12px Inter, system-ui, sans-serif' : '600 11px Inter, system-ui, sans-serif';
    ctx.fillText(rec.${p0} + ' · ' + rec.${p1}, mx + 12, my - 6);
    ctx.restore();
  }

  ctx.fillStyle = '${pal.muted}';
  ctx.font = '11px ui-monospace, monospace';
  ctx.fillText('Zoom: ' + viewportState.zoomLevel.toFixed(2) + 'x  Pan: (' + viewportState.panOffsetX + ', ' + viewportState.panOffsetY + ')', 14, h - 12);
}
`;

  const mainJs = `import { CASE_PRESETS_${spec.slug.toUpperCase()}, build${P}SimCase } from './model.js';
import { build${P}MarkerNodes, hitTest${P}Marker } from './simulator.js';
import { render${P}WorkbenchCanvas } from './canvas_plot.js';

const simState = {
  simCases: CASE_PRESETS_${spec.slug.toUpperCase()}.map((c, idx) => build${P}SimCase(c, idx)),
  selectedCaseCode: CASE_PRESETS_${spec.slug.toUpperCase()}[0].${p0},
  hoveredCaseCode: null,
  simTick: 12,
  gainFactor: 1.0,
  isPlaying: false,
  rafHandle: 0,
  viewportState: {
    zoomLevel: 1.0,
    panOffsetX: 0,
    panOffsetY: 0,
  },
  latestMarkers: [],
};

function render${P}SideInspector() {
  const listEl = document.getElementById('sim-case-list');
  const detailEl = document.getElementById('sim-inspector');
  const tickEl = document.getElementById('sim-tick-readout');
  if (tickEl) {
    tickEl.textContent = 'Tick ' + simState.simTick + ' · Gain ' + simState.gainFactor.toFixed(2) + 'x · Zoom ' + simState.viewportState.zoomLevel.toFixed(2) + 'x';
  }
  if (listEl) {
    listEl.innerHTML = '';
    for (const c of simState.simCases) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = c.${p0} === simState.selectedCaseCode ? 'case-row active' : 'case-row';
      btn.innerHTML = \`
        <span class="swatch" style="background:\${c.${p9}}"></span>
        <span class="case-meta"><strong>\${c.${p0}}</strong> · \${c.${p1}}</span>
        <span class="case-val">\${c.${d0}}</span>
      \`;
      btn.addEventListener('click', () => {
        simState.selectedCaseCode = c.${p0};
        redrawWorkbench();
      });
      listEl.appendChild(btn);
    }
  }
  const active = simState.simCases.find((c) => c.${p0} === simState.selectedCaseCode) || simState.simCases[0];
  if (detailEl && active) {
    detailEl.innerHTML = \`
      <div class="insp-hdr">
        <span class="mono">\${active.${p0}} · \${active.${p2}}</span>
        <h2>\${active.${p1}}</h2>
        <p class="muted">\${active.${p8}} · \${active.${p11}} · \${active.${d3}}</p>
      </div>
      <dl class="insp-dl">
        <div><dt>${escHtml(l3)}</dt><dd>\${active.${p3}} ${escHtml(uA)}</dd></div>
        <div><dt>${escHtml(l4)}</dt><dd>\${active.${p4}} ${escHtml(uB)}</dd></div>
        <div><dt>${escHtml(l5)}</dt><dd>\${active.${p5}} ${escHtml(uC)}</dd></div>
        <div><dt>${escHtml(l6)}</dt><dd>\${active.${p6}} ${escHtml(uD)}</dd></div>
        <div><dt>Solver Index</dt><dd>\${active.${d0}}</dd></div>
        <div><dt>Phase / Ratio</dt><dd>\${active.${d2}} / \${active.${d1}}</dd></div>
      </dl>
      <p class="memo">\${active.${p10}}</p>
    \`;
  }
}

function redrawWorkbench() {
  const canvasEl = document.getElementById('sim-canvas');
  simState.latestMarkers = build${P}MarkerNodes(simState.simCases, simState.simTick, simState.gainFactor);
  render${P}WorkbenchCanvas(
    canvasEl,
    simState.latestMarkers,
    simState.selectedCaseCode,
    simState.hoveredCaseCode,
    simState.viewportState,
  );
  render${P}SideInspector();
}

function stepAnimationLoop() {
  if (!simState.isPlaying) return;
  simState.simTick += 1;
  redrawWorkbench();
  simState.rafHandle = window.requestAnimationFrame(stepAnimationLoop);
}

function bind${P}WorkbenchEvents() {
  const canvasEl = document.getElementById('sim-canvas');
  canvasEl?.addEventListener('pointerdown', (ev) => {
    const rect = canvasEl.getBoundingClientRect();
    const hit = hitTest${P}Marker(
      simState.latestMarkers,
      (ev.clientX - rect.left) * (canvasEl.width / Math.max(1, rect.width)),
      (ev.clientY - rect.top) * (canvasEl.height / Math.max(1, rect.height)),
      simState.viewportState,
      canvasEl.width,
      canvasEl.height,
    );
    if (hit) {
      simState.selectedCaseCode = hit;
      redrawWorkbench();
    }
  });
  canvasEl?.addEventListener('mousemove', (ev) => {
    const rect = canvasEl.getBoundingClientRect();
    const hit = hitTest${P}Marker(
      simState.latestMarkers,
      (ev.clientX - rect.left) * (canvasEl.width / Math.max(1, rect.width)),
      (ev.clientY - rect.top) * (canvasEl.height / Math.max(1, rect.height)),
      simState.viewportState,
      canvasEl.width,
      canvasEl.height,
    );
    if (hit !== simState.hoveredCaseCode) {
      simState.hoveredCaseCode = hit;
      redrawWorkbench();
    }
  });

  document.getElementById('btn-step-tick')?.addEventListener('click', () => {
    simState.simTick += 4;
    redrawWorkbench();
  });
  document.getElementById('btn-play-sim')?.addEventListener('click', (ev) => {
    simState.isPlaying = !simState.isPlaying;
    ev.currentTarget.textContent = simState.isPlaying ? 'Pause' : 'Play';
    if (simState.isPlaying) stepAnimationLoop();
    else window.cancelAnimationFrame(simState.rafHandle);
  });
  document.getElementById('btn-zoom-in')?.addEventListener('click', () => {
    simState.viewportState.zoomLevel = Math.min(2.4, Number((simState.viewportState.zoomLevel + 0.2).toFixed(2)));
    redrawWorkbench();
  });
  document.getElementById('btn-zoom-out')?.addEventListener('click', () => {
    simState.viewportState.zoomLevel = Math.max(0.6, Number((simState.viewportState.zoomLevel - 0.2).toFixed(2)));
    redrawWorkbench();
  });
  document.getElementById('btn-pan-right')?.addEventListener('click', () => {
    simState.viewportState.panOffsetX += 15;
    redrawWorkbench();
  });
  document.getElementById('btn-reset-view')?.addEventListener('click', () => {
    simState.viewportState.zoomLevel = 1.0;
    simState.viewportState.panOffsetX = 0;
    simState.viewportState.panOffsetY = 0;
    simState.simTick = 12;
    redrawWorkbench();
  });
  document.getElementById('gain-range')?.addEventListener('input', (ev) => {
    simState.gainFactor = Number(ev.target.value);
    redrawWorkbench();
  });

  redrawWorkbench();
}

bind${P}WorkbenchEvents();
`;

  const indexHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escHtml(spec.title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: Inter, system-ui, sans-serif; background: ${pal.bg}; color: ${pal.ink}; }
    .sim-shell { max-width: 1240px; margin: 0 auto; padding: 16px 24px 24px; }
    .sim-hdr { display: flex; justify-content: space-between; align-items: flex-end; border-bottom: 1px solid ${pal.border}; padding-bottom: 12px; margin-bottom: 14px; }
    .kicker { font-size: 11px; font-weight: 700; letter-spacing: 0.1em; color: ${pal.accent}; }
    h1 { margin: 3px 0; font-size: 22px; }
    .muted { margin: 0; font-size: 13px; color: ${pal.muted}; }
    .mono { font-family: ui-monospace, monospace; font-size: 12px; color: ${pal.accent}; }
    .toolbar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 10px; padding: 9px 14px; margin-bottom: 14px; }
    button { background: ${pal.surfaceAlt}; color: ${pal.ink}; border: 1px solid ${pal.border}; border-radius: 7px; padding: 6px 11px; font-size: 12px; font-weight: 600; cursor: pointer; }
    button.primary { background: ${pal.accent}; color: #fff; border-color: ${pal.accent}; }
    .sim-layout { display: grid; grid-template-columns: 820px 1fr; gap: 16px; align-items: start; }
    .canvas-card { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 12px; padding: 10px; }
    canvas { width: 100%; height: auto; display: block; border-radius: 8px; }
    .side-col { display: flex; flex-direction: column; gap: 12px; }
    .side-card { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 12px; padding: 14px; }
    .case-list { display: flex; flex-direction: column; gap: 6px; }
    .case-row { display: flex; align-items: center; gap: 8px; width: 100%; text-align: left; padding: 8px 10px; background: ${pal.surfaceAlt}; border: 1px solid ${pal.border}; border-radius: 8px; }
    .case-row.active { border-color: ${pal.accent}; box-shadow: 0 0 0 1.5px ${pal.accent}55; }
    .swatch { width: 10px; height: 10px; border-radius: 50%; flex-shrink: 0; }
    .case-meta { flex: 1; font-size: 12px; color: ${pal.ink}; }
    .case-val { font-family: ui-monospace, monospace; font-size: 12px; color: ${pal.accent}; }
    .insp-hdr h2 { margin: 5px 0 3px; font-size: 17px; }
    .insp-dl { display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; margin: 12px 0; }
    .insp-dl dt { font-size: 10px; text-transform: uppercase; color: ${pal.muted}; }
    .insp-dl dd { margin: 2px 0 0; font-size: 13px; font-weight: 700; }
    .memo { background: ${pal.surfaceAlt}; border-left: 3px solid ${pal.accent2}; padding: 8px 10px; border-radius: 6px; font-size: 12px; color: ${pal.muted}; margin: 0; }
  </style>
</head>
<body>
  <div class="sim-shell" id="w8-ready-root">
    <header class="sim-hdr">
      <div>
        <span class="kicker">CANVAS 2D SIMULATION + HIT-TEST WORKBENCH</span>
        <h1>${escHtml(spec.heading)}</h1>
        <p class="muted">${escHtml(spec.subtitle)}</p>
      </div>
      <span class="mono" id="sim-tick-readout">Tick 12</span>
    </header>
    <div class="toolbar">
      <button type="button" class="primary" id="btn-play-sim">Play</button>
      <button type="button" id="btn-step-tick">Step +4</button>
      <button type="button" id="btn-zoom-in">Zoom +</button>
      <button type="button" id="btn-zoom-out">Zoom -</button>
      <button type="button" id="btn-pan-right">Pan +X</button>
      <button type="button" id="btn-reset-view">Reset View</button>
      <label style="margin-left:auto;font-size:12px;display:flex;align-items:center;gap:6px;">
        Amplitude Gain <input id="gain-range" type="range" min="0.6" max="1.6" step="0.05" value="1.0" />
      </label>
    </div>
    <main class="sim-layout">
      <section class="canvas-card">
        <canvas id="sim-canvas" width="800" height="440"></canvas>
      </section>
      <aside class="side-col">
        <div class="side-card">
          <strong style="display:block;font-size:12px;margin-bottom:8px;color:${pal.muted};">ACTIVE ${escHtml(spec.noun.toUpperCase())} TRACES</strong>
          <div class="case-list" id="sim-case-list"></div>
        </div>
        <div class="side-card" id="sim-inspector"></div>
      </aside>
    </main>
  </div>
  <script src="./app.bundle.js"></script>
</body>
</html>
`;

  return {
    entryFile: 'main.js',
    files: {
      'model.js': modelJs,
      'simulator.js': simulatorJs,
      'canvas_plot.js': canvasPlotJs,
      'main.js': mainJs,
    },
    indexHtml,
    readySelector: '#sim-case-list .case-row',
  };
}

// =============================================================================
// ARCH F: Interactive SVG Diagram / Floorplan / Network Topology Editor (.js)
// 4 modules: topology.js, layout_solver.js, svg_canvas.js, main.js
// =============================================================================
export function genSvgTopologyEditor(spec) {
  const P = pascalPrefix(spec.slug);
  const [p0, p1, p2, p3, p4, p5, p6, p7, p8, p9, p10, p11] = spec.props;
  const [d0, d1, d2, d3] = spec.derivedProps;
  const [l0, l1, l2, l3, l4, l5, l6, l7, l8, l9, l10, l11] = spec.labels;
  const [uA, uB, uC, uD] = spec.units;
  const pal = palette(spec.theme);

  const topologyJs = `export const BASE_NODES_${spec.slug.toUpperCase()} = ${seedObjectsLiteral(spec)};

export function enrich${P}TopologyNode(raw) {
  const capacityMetric = Number((raw.${p3} * 0.45 + raw.${p5} * 0.25).toFixed(2));
  const deltaMetric = Number((Math.abs(raw.${p3} - raw.${p4}) * 0.9 + raw.${p6} * 1.1).toFixed(2));
  const effRatio = Number((raw.${p5} / Math.max(1, raw.${p6} + 1)).toFixed(2));
  const nodeHealth = !raw.${p7} ? 'Degraded' : deltaMetric > 80 ? 'Loaded' : 'Healthy';
  return {
    ${p0}: raw.${p0},
    ${p1}: raw.${p1},
    ${p2}: raw.${p2},
    ${p3}: raw.${p3},
    ${p4}: raw.${p4},
    ${p5}: raw.${p5},
    ${p6}: raw.${p6},
    ${p7}: Boolean(raw.${p7}),
    ${p8}: raw.${p8},
    ${p9}: raw.${p9},
    ${p10}: raw.${p10},
    ${p11}: raw.${p11},
    ${d0}: capacityMetric,
    ${d1}: deltaMetric,
    ${d2}: effRatio,
    ${d3}: nodeHealth,
  };
}

export function createInitial${P}Edges(nodes) {
  const edges = [];
  for (let i = 0; i < nodes.length - 1; i += 1) {
    edges.push({
      edgeKey: 'E-' + i,
      fromCode: nodes[i].${p0},
      toCode: nodes[i + 1].${p0},
      linkLoad: Number(((nodes[i].${p5} + nodes[i + 1].${p5}) * 0.35).toFixed(1)),
      linkLoss: Number((0.8 + i * 0.45).toFixed(2)),
      linkActive: true,
    });
  }
  if (nodes.length >= 4) {
    edges.push({
      edgeKey: 'E-LOOP-A',
      fromCode: nodes[0].${p0},
      toCode: nodes[3].${p0},
      linkLoad: Number((nodes[0].${p5} * 0.42).toFixed(1)),
      linkLoss: 1.4,
      linkActive: true,
    });
    edges.push({
      edgeKey: 'E-LOOP-B',
      fromCode: nodes[nodes.length - 1].${p0},
      toCode: nodes[1].${p0},
      linkLoad: Number((nodes[1].${p5} * 0.38).toFixed(1)),
      linkLoss: 1.9,
      linkActive: true,
    });
  }
  return edges;
}
`;

  const layoutSolverJs = `export function place${P}Nodes(nodes, layoutMode) {
  const placed = [];
  const total = nodes.length;
  for (let idx = 0; idx < total; idx += 1) {
    const node = nodes[idx];
    let posX = 140;
    let posY = 220;
    if (layoutMode === 'ring') {
      const ang = (idx / Math.max(1, total)) * Math.PI * 2 - Math.PI / 2;
      posX = Math.round(410 + Math.cos(ang) * 280);
      posY = Math.round(230 + Math.sin(ang) * 150);
    } else if (layoutMode === 'grid') {
      const col = idx % 3;
      const row = Math.floor(idx / 3);
      posX = 160 + col * 255;
      posY = 140 + row * 185;
    } else {
      const tier = idx === 0 ? 0 : idx >= total - 1 ? 2 : 1;
      const laneIdx = tier === 1 ? idx - 1 : 0;
      const laneCount = Math.max(1, total - 2);
      posX = 135 + tier * 275;
      posY = tier === 1 ? Math.round(90 + (laneIdx / Math.max(1, laneCount - 1)) * 280) : 230;
    }
    placed.push({ nodeRef: node, posX, posY });
  }
  return placed;
}

export function solve${P}ShortestRoute(nodes, edges, startCode, targetCode) {
  const distMap = new Map();
  const prevEdge = new Map();
  const prevNode = new Map();
  const unvisited = new Set();
  for (const n of nodes) {
    distMap.set(n.${p0}, Infinity);
    unvisited.add(n.${p0});
  }
  distMap.set(startCode, 0);

  while (unvisited.size > 0) {
    let bestCode = null;
    let bestDist = Infinity;
    for (const c of unvisited) {
      const d = distMap.get(c);
      if (d < bestDist) {
        bestDist = d;
        bestCode = c;
      }
    }
    if (!bestCode || bestCode === targetCode) break;
    unvisited.delete(bestCode);
    for (const ed of edges) {
      if (!ed.linkActive || ed.fromCode !== bestCode) continue;
      const alt = bestDist + ed.linkLoss;
      if (alt < (distMap.get(ed.toCode) ?? Infinity)) {
        distMap.set(ed.toCode, alt);
        prevNode.set(ed.toCode, bestCode);
        prevEdge.set(ed.toCode, ed.edgeKey);
      }
    }
  }

  const pathEdges = new Set();
  const pathNodes = [];
  let cursor = targetCode;
  while (cursor && prevNode.has(cursor)) {
    pathNodes.unshift(cursor);
    pathEdges.add(prevEdge.get(cursor));
    cursor = prevNode.get(cursor);
  }
  if (cursor === startCode) pathNodes.unshift(startCode);

  return {
    routeNodes: pathNodes,
    routeEdgeSet: pathEdges,
    totalRouteLoss: Number((distMap.get(targetCode) ?? 0).toFixed(2)),
  };
}
`;

  const svgCanvasJs = `export function build${P}SvgDiagram(placedNodes, edges, selectedCode, routeInfo) {
  const coordMap = new Map();
  for (const pn of placedNodes) {
    coordMap.set(pn.nodeRef.${p0}, pn);
  }

  const edgeParts = [];
  for (const ed of edges) {
    const src = coordMap.get(ed.fromCode);
    const dst = coordMap.get(ed.toCode);
    if (!src || !dst) continue;
    const onRoute = routeInfo.routeEdgeSet.has(ed.edgeKey);
    const strokeCol = !ed.linkActive ? '${pal.bad}' : onRoute ? '${pal.accent}' : '${pal.dark ? '#475569' : '#94a3b8'}';
    const dashAttr = ed.linkActive ? '' : 'stroke-dasharray="6 4"';
    const midX = Math.round((src.posX + dst.posX) * 0.5);
    const midY = Math.round((src.posY + dst.posY) * 0.5 - 10);
    edgeParts.push(\`
      <g class="topo-edge">
        <line x1="\${src.posX}" y1="\${src.posY}" x2="\${dst.posX}" y2="\${dst.posY}"
          stroke="\${strokeCol}" stroke-width="\${onRoute ? 3.2 : 1.8}" \${dashAttr} marker-end="url(#w8-arrow)" />
        <rect x="\${midX - 28}" y="\${midY - 10}" width="56" height="18" rx="4" fill="${pal.surface}" stroke="\${strokeCol}" stroke-width="1" />
        <text x="\${midX}" y="\${midY + 3}" text-anchor="middle" fill="${pal.ink}" font-size="10" font-family="ui-monospace, monospace">\${ed.linkLoad}</text>
      </g>
    \`);
  }

  const nodeParts = [];
  for (const pn of placedNodes) {
    const rec = pn.nodeRef;
    const isSel = rec.${p0} === selectedCode;
    const toneCol = rec.${d3} === 'Degraded' ? '${pal.bad}' : rec.${d3} === 'Loaded' ? '${pal.warn}' : '${pal.ok}';
    nodeParts.push(\`
      <g class="topo-node" data-node-code="\${rec.${p0}}" style="cursor:pointer;">
        <rect x="\${pn.posX - 74}" y="\${pn.posY - 30}" width="148" height="60" rx="10"
          fill="${pal.surface}" stroke="\${isSel ? '${pal.accent}' : toneCol}" stroke-width="\${isSel ? 3 : 1.6}" />
        <circle cx="\${pn.posX - 56}" cy="\${pn.posY - 12}" r="5" fill="\${toneCol}" />
        <text x="\${pn.posX - 44}" y="\${pn.posY - 8}" fill="${pal.accent}" font-size="11" font-weight="700" font-family="ui-monospace, monospace">\${rec.${p0}}</text>
        <text x="\${pn.posX - 58}" y="\${pn.posY + 9}" fill="${pal.ink}" font-size="11" font-weight="600">\${rec.${p1}.slice(0, 19)}</text>
        <text x="\${pn.posX - 58}" y="\${pn.posY + 23}" fill="${pal.muted}" font-size="10">\${rec.${p3}} ${escHtml(uA)} · \${rec.${p5}} ${escHtml(uC)}</text>
      </g>
    \`);
  }

  return \`
    <defs>
      <marker id="w8-arrow" viewBox="0 0 10 10" refX="26" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 0 1 L 10 5 L 0 9 z" fill="${pal.accent}" />
      </marker>
    </defs>
    <rect x="0" y="0" width="820" height="460" fill="${pal.dark ? '#09111e' : '#f8fafc'}" />
    \${edgeParts.join('')}
    \${nodeParts.join('')}
  \`;
}
`;

  const mainJs = `import { BASE_NODES_${spec.slug.toUpperCase()}, enrich${P}TopologyNode, createInitial${P}Edges } from './topology.js';
import { place${P}Nodes, solve${P}ShortestRoute } from './layout_solver.js';
import { build${P}SvgDiagram } from './svg_canvas.js';

const initialNodes = BASE_NODES_${spec.slug.toUpperCase()}.map(enrich${P}TopologyNode);

const editorState = {
  topoNodes: initialNodes,
  topoEdges: createInitial${P}Edges(initialNodes),
  layoutMode: 'ring',
  selectedCode: initialNodes[0].${p0},
  addedSeq: 1,
};

function render${P}TopologyEditor() {
  const placed = place${P}Nodes(editorState.topoNodes, editorState.layoutMode);
  const startCode = editorState.topoNodes[0].${p0};
  const endCode = editorState.topoNodes[editorState.topoNodes.length - 1].${p0};
  const routeInfo = solve${P}ShortestRoute(editorState.topoNodes, editorState.topoEdges, startCode, endCode);

  const svgHost = document.getElementById('topo-svg');
  if (svgHost) {
    svgHost.innerHTML = build${P}SvgDiagram(placed, editorState.topoEdges, editorState.selectedCode, routeInfo);
    svgHost.querySelectorAll('.topo-node').forEach((gEl) => {
      gEl.addEventListener('click', () => {
        const code = gEl.getAttribute('data-node-code');
        if (code) {
          editorState.selectedCode = code;
          render${P}TopologyEditor();
        }
      });
    });
  }

  const routeBanner = document.getElementById('route-banner');
  if (routeBanner) {
    routeBanner.textContent = 'Primary Path: ' + (routeInfo.routeNodes.join(' -> ') || 'Isolated') + ' · Loss: ' + routeInfo.totalRouteLoss;
  }

  const sel = editorState.topoNodes.find((n) => n.${p0} === editorState.selectedCode) || editorState.topoNodes[0];
  const sideEl = document.getElementById('topo-inspector');
  if (sideEl && sel) {
    const incidentEdges = editorState.topoEdges.filter((e) => e.fromCode === sel.${p0} || e.toCode === sel.${p0});
    sideEl.innerHTML = \`
      <span class="mono">\${sel.${p0}} · \${sel.${p2}}</span>
      <h2>\${sel.${p1}}</h2>
      <p class="muted">\${sel.${p8}} · \${sel.${p9}} · \${sel.${p11}}</p>
      <dl class="insp-grid">
        <div><dt>${escHtml(l3)}</dt><dd>\${sel.${p3}} ${escHtml(uA)}</dd></div>
        <div><dt>${escHtml(l4)}</dt><dd>\${sel.${p4}} ${escHtml(uB)}</dd></div>
        <div><dt>${escHtml(l5)}</dt><dd>\${sel.${p5}} ${escHtml(uC)}</dd></div>
        <div><dt>${escHtml(l6)}</dt><dd>\${sel.${p6}} ${escHtml(uD)}</dd></div>
        <div><dt>Capacity Index</dt><dd>\${sel.${d0}}</dd></div>
        <div><dt>Health Tier</dt><dd>\${sel.${d3}}</dd></div>
      </dl>
      <p class="memo">\${sel.${p10}}</p>
      <div class="edge-box">
        <strong>Connected Conduits (\${incidentEdges.length})</strong>
        <ul>\${incidentEdges.map((e) => \`<li>\${e.fromCode} -> \${e.toCode} (Load \${e.linkLoad}, Loss \${e.linkLoss})</li>\`).join('')}</ul>
      </div>
    \`;
  }
}

function wire${P}EditorControls() {
  document.getElementById('layout-select')?.addEventListener('change', (ev) => {
    editorState.layoutMode = ev.target.value;
    render${P}TopologyEditor();
  });
  document.getElementById('btn-toggle-fault')?.addEventListener('click', () => {
    const target = editorState.topoEdges[1];
    if (target) target.linkActive = !target.linkActive;
    render${P}TopologyEditor();
  });
  document.getElementById('btn-add-node')?.addEventListener('click', () => {
    const seq = editorState.addedSeq++;
    const base = editorState.topoNodes[0];
    const nextCode = base.${p0}.split('-')[0] + '-X' + seq;
    const fresh = enrich${P}TopologyNode({
      ...base,
      ${p0}: nextCode,
      ${p1}: 'Aux ${spec.noun} ' + seq,
      ${p9}: 'AUX-' + seq,
      ${p7}: true,
    });
    const prevLast = editorState.topoNodes[editorState.topoNodes.length - 1];
    editorState.topoNodes.push(fresh);
    editorState.topoEdges.push({
      edgeKey: 'E-AUX-' + seq,
      fromCode: prevLast.${p0},
      toCode: fresh.${p0},
      linkLoad: 84.5,
      linkLoss: 1.15,
      linkActive: true,
    });
    editorState.selectedCode = fresh.${p0};
    render${P}TopologyEditor();
  });
  render${P}TopologyEditor();
}

wire${P}EditorControls();
`;

  const indexHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escHtml(spec.title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: Inter, system-ui, sans-serif; background: ${pal.bg}; color: ${pal.ink}; }
    .topo-wrap { max-width: 1240px; margin: 0 auto; padding: 16px 24px 24px; }
    .topo-hdr { display: flex; justify-content: space-between; align-items: flex-end; border-bottom: 1px solid ${pal.border}; padding-bottom: 12px; margin-bottom: 14px; }
    .kicker { font-size: 11px; font-weight: 700; letter-spacing: 0.1em; color: ${pal.accent}; }
    h1 { margin: 3px 0; font-size: 22px; }
    .muted { margin: 0; font-size: 13px; color: ${pal.muted}; }
    .mono { font-family: ui-monospace, monospace; font-size: 12px; color: ${pal.accent}; }
    .bar { display: flex; gap: 10px; align-items: center; background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 10px; padding: 9px 14px; margin-bottom: 14px; flex-wrap: wrap; }
    select, button { background: ${pal.surfaceAlt}; color: ${pal.ink}; border: 1px solid ${pal.border}; border-radius: 7px; padding: 7px 12px; font-size: 12px; font-weight: 600; cursor: pointer; }
    button.primary { background: ${pal.accent}; color: #fff; border-color: ${pal.accent}; }
    .grid { display: grid; grid-template-columns: 830px 1fr; gap: 16px; align-items: start; }
    .svg-card { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 12px; padding: 10px; }
    svg { width: 100%; height: auto; display: block; border-radius: 8px; }
    .insp-card { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 12px; padding: 16px; }
    .insp-card h2 { margin: 6px 0 3px; font-size: 18px; }
    .insp-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 9px; margin: 12px 0; }
    .insp-grid dt { font-size: 11px; text-transform: uppercase; color: ${pal.muted}; }
    .insp-grid dd { margin: 2px 0 0; font-size: 14px; font-weight: 700; }
    .memo { background: ${pal.surfaceAlt}; border-left: 3px solid ${pal.accent}; padding: 8px 10px; border-radius: 6px; font-size: 12px; color: ${pal.muted}; }
    .edge-box { margin-top: 12px; font-size: 12px; }
    .edge-box ul { margin: 6px 0 0; padding-left: 18px; color: ${pal.muted}; }
  </style>
</head>
<body>
  <div class="topo-wrap" id="w8-ready-root">
    <header class="topo-hdr">
      <div>
        <span class="kicker">INTERACTIVE SVG TOPOLOGY + ROUTE SOLVER</span>
        <h1>${escHtml(spec.heading)}</h1>
        <p class="muted">${escHtml(spec.subtitle)}</p>
      </div>
      <span class="mono" id="route-banner">Solving route...</span>
    </header>
    <div class="bar">
      <label style="font-size:12px;">Layout
        <select id="layout-select">
          <option value="ring">Ring Loop</option>
          <option value="layered">Tiered Flow</option>
          <option value="grid">Floorplan Grid</option>
        </select>
      </label>
      <button type="button" class="primary" id="btn-add-node">+ Add ${escHtml(spec.noun)}</button>
      <button type="button" id="btn-toggle-fault">Toggle Conduit Fault</button>
    </div>
    <main class="grid">
      <section class="svg-card">
        <svg id="topo-svg" viewBox="0 0 820 460"></svg>
      </section>
      <aside class="insp-card" id="topo-inspector"></aside>
    </main>
  </div>
  <script src="./app.bundle.js"></script>
</body>
</html>
`;

  return {
    entryFile: 'main.js',
    files: {
      'topology.js': topologyJs,
      'layout_solver.js': layoutSolverJs,
      'svg_canvas.js': svgCanvasJs,
      'main.js': mainJs,
    },
    indexHtml,
    readySelector: '#topo-svg .topo-node',
  };
}

// =============================================================================
// ARCH G: Multi-Module Form / Validation / Rule-Builder Wizard + localStorage + JSON/CSV (.js)
// 4 modules: schema.js, rule_engine.js, exporter.js, main.js
// =============================================================================
export function genFormRuleWizard(spec) {
  const P = pascalPrefix(spec.slug);
  const [p0, p1, p2, p3, p4, p5, p6, p7, p8, p9, p10, p11] = spec.props;
  const [d0, d1, d2, d3] = spec.derivedProps;
  const [l0, l1, l2, l3, l4, l5, l6, l7, l8, l9, l10, l11] = spec.labels;
  const [uA, uB, uC, uD] = spec.units;
  const pal = palette(spec.theme);
  const storeKey = `w8_wiz_${spec.slug}`;
  const midA = Math.round(spec.rows.reduce((s, r) => s + Number(r[3]), 0) / spec.rows.length);
  const midB = Number((spec.rows.reduce((s, r) => s + Number(r[4]), 0) / spec.rows.length).toFixed(1));

  const schemaJs = `export const DRAFT_STORAGE_KEY = ${JSON.stringify(storeKey)};

export const SEED_POLICY_${spec.slug.toUpperCase()} = ${seedObjectsLiteral(spec)};

export const DEFAULT_${P.toUpperCase()}_RULES = [
  { ruleCode: 'R-01', ruleLabel: 'Max ${l3} Ceiling', targetMetric: 'metricA', comparatorOp: '<=', limitVal: ${Math.round(midA * 1.15)}, severityLvl: 'Error', ruleEnabled: true },
  { ruleCode: 'R-02', ruleLabel: 'Min ${l4} Guard', targetMetric: 'metricB', comparatorOp: '>=', limitVal: ${Number((midB * 0.65).toFixed(1))}, severityLvl: 'Warn', ruleEnabled: true },
  { ruleCode: 'R-03', ruleLabel: 'Mandatory ${l7} Verification', targetMetric: 'flagOk', comparatorOp: '==', limitVal: 1, severityLvl: 'Error', ruleEnabled: true },
];

export function save${P}Draft(profileName, reviewerName, rulesList) {
  try {
    const payload = {
      "profileName": profileName,
      "reviewerName": reviewerName,
      "rules": rulesList.map((r) => ({
        "ruleCode": r.ruleCode,
        "ruleLabel": r.ruleLabel,
        "targetMetric": r.targetMetric,
        "comparatorOp": r.comparatorOp,
        "limitVal": r.limitVal,
        "severityLvl": r.severityLvl,
        "ruleEnabled": r.ruleEnabled,
      })),
    };
    window.localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(payload));
  } catch (_err) {
    // Ignore restricted storage mode
  }
}

export function load${P}Draft() {
  try {
    const raw = window.localStorage.getItem(DRAFT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed["rules"])) return null;
    return {
      profileTitle: String(parsed["profileName"] || ''),
      reviewerTitle: String(parsed["reviewerName"] || ''),
      restoredRules: parsed["rules"].map((r) => ({
        ruleCode: String(r["ruleCode"] || 'R-99'),
        ruleLabel: String(r["ruleLabel"] || 'Custom Rule'),
        targetMetric: String(r["targetMetric"] || 'metricA'),
        comparatorOp: String(r["comparatorOp"] || '<='),
        limitVal: Number(r["limitVal"]) || 0,
        severityLvl: String(r["severityLvl"] || 'Warn'),
        ruleEnabled: Boolean(r["ruleEnabled"]),
      })),
    };
  } catch (_err) {
    return null;
  }
}
`;

  const ruleEngineJs = `export function evaluateRuleAgainstItem(rule, item) {
  let observed = 0;
  if (rule.targetMetric === 'metricA') observed = item.${p3};
  else if (rule.targetMetric === 'metricB') observed = item.${p4};
  else if (rule.targetMetric === 'metricC') observed = item.${p5};
  else if (rule.targetMetric === 'metricD') observed = item.${p6};
  else observed = item.${p7} ? 1 : 0;

  if (rule.comparatorOp === '<=') return observed <= rule.limitVal;
  if (rule.comparatorOp === '>=') return observed >= rule.limitVal;
  return observed === rule.limitVal;
}

export function audit${P}Dataset(items, rules) {
  const activeRules = rules.filter((r) => r.ruleEnabled);
  return items.map((item) => {
    const failedCodes = [];
    let errorHits = 0;
    let warnHits = 0;
    for (const rule of activeRules) {
      if (!evaluateRuleAgainstItem(rule, item)) {
        failedCodes.push(rule.ruleCode);
        if (rule.severityLvl === 'Error') errorHits += 1;
        else warnHits += 1;
      }
    }
    const riskWeight = Number((errorHits * 35 + warnHits * 15 + Math.abs(item.${p3}) * 0.05).toFixed(1));
    const marginVal = Number((100 - riskWeight).toFixed(1));
    const verdictStr = errorHits > 0 ? 'Reject' : warnHits > 0 ? 'Review' : 'Pass';
    return {
      ${p0}: item.${p0},
      ${p1}: item.${p1},
      ${p2}: item.${p2},
      ${p3}: item.${p3},
      ${p4}: item.${p4},
      ${p5}: item.${p5},
      ${p6}: item.${p6},
      ${p7}: item.${p7},
      ${p8}: item.${p8},
      ${p9}: item.${p9},
      ${p10}: item.${p10},
      ${p11}: item.${p11},
      ${d0}: riskWeight,
      ${d1}: failedCodes.length,
      ${d2}: marginVal,
      ${d3}: verdictStr,
      failedRuleCodes: failedCodes,
    };
  });
}

export function summarize${P}Audit(auditedRows) {
  const passCount = auditedRows.filter((r) => r.${d3} === 'Pass').length;
  const reviewCount = auditedRows.filter((r) => r.${d3} === 'Review').length;
  const rejectCount = auditedRows.filter((r) => r.${d3} === 'Reject').length;
  return {
    totalEvaluated: auditedRows.length,
    passCount,
    reviewCount,
    rejectCount,
  };
}
`;

  const exporterJs = `export function serialize${P}Json(profileName, reviewerName, auditedRows) {
  const rowsOut = auditedRows.map((r) => ({
    "code": r.${p0},
    "title": r.${p1},
    "group": r.${p2},
    "metricA": r.${p3},
    "metricB": r.${p4},
    "verdict": r.${d3},
    "riskScore": r.${d0},
    "failedRules": r.failedRuleCodes,
  }));
  return JSON.stringify({ "profile": profileName, "reviewer": reviewerName, "items": rowsOut }, null, 2);
}

export function serialize${P}Csv(auditedRows) {
  const header = ['Code', 'Title', 'Group', '${l3}', '${l4}', 'Verdict', 'RiskScore', 'FailedRules'].join(',');
  const lines = auditedRows.map((r) => [
    r.${p0},
    '"' + String(r.${p1}).replace(/"/g, '""') + '"',
    r.${p2},
    r.${p3},
    r.${p4},
    r.${d3},
    r.${d0},
    '"' + r.failedRuleCodes.join(';') + '"',
  ].join(','));
  return [header, ...lines].join('\\n');
}

export function triggerFileDownload(filename, textBody, mimeType) {
  const blob = new Blob([textBody], { type: mimeType });
  const blobUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = blobUrl;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(blobUrl);
}
`;

  const mainJs = `import {
  SEED_POLICY_${spec.slug.toUpperCase()},
  DEFAULT_${P.toUpperCase()}_RULES,
  save${P}Draft,
  load${P}Draft,
} from './schema.js';
import { audit${P}Dataset, summarize${P}Audit } from './rule_engine.js';
import { serialize${P}Json, serialize${P}Csv, triggerFileDownload } from './exporter.js';

const restored = load${P}Draft();

const wizardState = {
  activeStep: 2,
  exportFormat: 'csv',
  profileTitle: restored ? restored.profileTitle : '${spec.slug.replace(/_/g, '-').toUpperCase()}-POLICY-V1',
  reviewerTitle: restored ? restored.reviewerTitle : ${JSON.stringify(spec.rows[0][8])},
  policyRules: restored ? restored.restoredRules : DEFAULT_${P.toUpperCase()}_RULES.map((r) => ({ ...r })),
  datasetItems: SEED_POLICY_${spec.slug.toUpperCase()}.slice(),
  nextRuleNum: 4,
};

function render${P}Wizard() {
  const audited = audit${P}Dataset(wizardState.datasetItems, wizardState.policyRules);
  const summary = summarize${P}Audit(audited);

  document.querySelectorAll('.step-btn').forEach((btn) => {
    const stepNum = Number(btn.getAttribute('data-step'));
    btn.className = stepNum === wizardState.activeStep ? 'step-btn active' : 'step-btn';
  });

  const leftPane = document.getElementById('wizard-step-body');
  if (leftPane) {
    if (wizardState.activeStep === 1) {
      leftPane.innerHTML = \`
        <h2>Step 1 · Policy Scope & Draft Storage</h2>
        <div class="field-stack">
          <label>Policy Profile Name<input id="inp-profile" type="text" value="\${wizardState.profileTitle}" /></label>
          <label>Lead Compliance Reviewer<input id="inp-reviewer" type="text" value="\${wizardState.reviewerTitle}" /></label>
        </div>
        <div class="step-actions">
          <button type="button" class="primary" id="btn-save-draft">Save Draft to localStorage</button>
          <button type="button" id="btn-goto-rules">Continue to Rule Builder -></button>
        </div>
      \`;
      document.getElementById('inp-profile')?.addEventListener('input', (ev) => { wizardState.profileTitle = ev.target.value; });
      document.getElementById('inp-reviewer')?.addEventListener('input', (ev) => { wizardState.reviewerTitle = ev.target.value; });
      document.getElementById('btn-save-draft')?.addEventListener('click', () => {
        save${P}Draft(wizardState.profileTitle, wizardState.reviewerTitle, wizardState.policyRules);
      });
      document.getElementById('btn-goto-rules')?.addEventListener('click', () => {
        wizardState.activeStep = 2;
        render${P}Wizard();
      });
    } else if (wizardState.activeStep === 2) {
      leftPane.innerHTML = \`
        <div class="pane-head">
          <h2>Step 2 · Validation Rule Builder (\${wizardState.policyRules.length})</h2>
          <button type="button" class="primary" id="btn-add-rule">+ Add Rule</button>
        </div>
        <div class="rule-list">
          \${wizardState.policyRules.map((r, idx) => \`
            <div class="rule-card">
              <div class="rule-top">
                <span class="mono">\${r.ruleCode}</span>
                <strong>\${r.ruleLabel}</strong>
                <span class="sev \${r.severityLvl.toLowerCase()}">\${r.severityLvl}</span>
              </div>
              <div class="rule-meta">
                <span>Condition: <code>\${r.targetMetric} \${r.comparatorOp} \${r.limitVal}</code></span>
                <button type="button" class="mini-btn" data-toggle-rule="\${idx}">\${r.ruleEnabled ? 'Enabled' : 'Disabled'}</button>
              </div>
            </div>
          \`).join('')}
        </div>
        <div class="step-actions">
          <button type="button" id="btn-save-draft-2">Save Draft</button>
          <button type="button" class="primary" id="btn-goto-export">Review & Export -></button>
        </div>
      \`;
      document.getElementById('btn-add-rule')?.addEventListener('click', () => {
        const num = wizardState.nextRuleNum++;
        wizardState.policyRules.push({
          ruleCode: 'R-0' + num,
          ruleLabel: 'Custom ${l5} Check #' + num,
          targetMetric: 'metricC',
          comparatorOp: '>=',
          limitVal: 10,
          severityLvl: 'Warn',
          ruleEnabled: true,
        });
        save${P}Draft(wizardState.profileTitle, wizardState.reviewerTitle, wizardState.policyRules);
        render${P}Wizard();
      });
      document.querySelectorAll('[data-toggle-rule]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const i = Number(btn.getAttribute('data-toggle-rule'));
          if (wizardState.policyRules[i]) {
            wizardState.policyRules[i].ruleEnabled = !wizardState.policyRules[i].ruleEnabled;
            save${P}Draft(wizardState.profileTitle, wizardState.reviewerTitle, wizardState.policyRules);
            render${P}Wizard();
          }
        });
      });
      document.getElementById('btn-save-draft-2')?.addEventListener('click', () => {
        save${P}Draft(wizardState.profileTitle, wizardState.reviewerTitle, wizardState.policyRules);
      });
      document.getElementById('btn-goto-export')?.addEventListener('click', () => {
        wizardState.activeStep = 3;
        render${P}Wizard();
      });
    } else {
      const exportText = wizardState.exportFormat === 'json'
        ? serialize${P}Json(wizardState.profileTitle, wizardState.reviewerTitle, audited)
        : serialize${P}Csv(audited);
      leftPane.innerHTML = \`
        <div class="pane-head">
          <h2>Step 3 · Serialized Export (\${wizardState.exportFormat.toUpperCase()})</h2>
          <div style="display:flex;gap:6px;">
            <button type="button" id="btn-fmt-csv">CSV</button>
            <button type="button" id="btn-fmt-json">JSON</button>
            <button type="button" class="primary" id="btn-download-out">Download</button>
          </div>
        </div>
        <pre class="export-pre">\${exportText.replace(/</g, '&lt;')}</pre>
      \`;
      document.getElementById('btn-fmt-csv')?.addEventListener('click', () => { wizardState.exportFormat = 'csv'; render${P}Wizard(); });
      document.getElementById('btn-fmt-json')?.addEventListener('click', () => { wizardState.exportFormat = 'json'; render${P}Wizard(); });
      document.getElementById('btn-download-out')?.addEventListener('click', () => {
        const mime = wizardState.exportFormat === 'json' ? 'application/json' : 'text/csv';
        triggerFileDownload('${spec.slug}.' + wizardState.exportFormat, exportText, mime);
      });
    }
  }

  const kpiHost = document.getElementById('wiz-kpis');
  if (kpiHost) {
    kpiHost.innerHTML = \`
      <div class="kpi"><span>Evaluated</span><strong>\${summary.totalEvaluated}</strong></div>
      <div class="kpi"><span>Pass</span><strong style="color:${pal.ok}">\${summary.passCount}</strong></div>
      <div class="kpi"><span>Review</span><strong style="color:${pal.warn}">\${summary.reviewCount}</strong></div>
      <div class="kpi"><span>Reject</span><strong style="color:${pal.bad}">\${summary.rejectCount}</strong></div>
    \`;
  }

  const tbody = document.getElementById('wiz-audit-tbody');
  if (tbody) {
    tbody.innerHTML = audited.map((r) => {
      const cls = r.${d3} === 'Reject' ? 'badge bad' : r.${d3} === 'Review' ? 'badge warn' : 'badge ok';
      return \`<tr>
        <td class="mono">\${r.${p0}}</td>
        <td><strong>\${r.${p1}}</strong><div class="sub">\${r.${p2}} · \${r.${p9}}</div></td>
        <td>\${r.${p3}} ${escHtml(uA)}</td>
        <td>\${r.${p4}} ${escHtml(uB)}</td>
        <td><span class="\${cls}">\${r.${d3}}</span></td>
        <td class="mono">\${r.failedRuleCodes.join(', ') || 'ALL OK'}</td>
      </tr>\`;
    }).join('');
  }

  const previewEl = document.getElementById('wiz-export-snippet');
  if (previewEl) {
    previewEl.textContent = serialize${P}Csv(audited);
  }
}

document.querySelectorAll('.step-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    wizardState.activeStep = Number(btn.getAttribute('data-step')) || 1;
    render${P}Wizard();
  });
});

render${P}Wizard();
`;

  const indexHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escHtml(spec.title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: Inter, system-ui, sans-serif; background: ${pal.bg}; color: ${pal.ink}; }
    .wiz-shell { max-width: 1240px; margin: 0 auto; padding: 18px 24px 26px; }
    .wiz-hdr { display: flex; justify-content: space-between; align-items: flex-end; border-bottom: 1px solid ${pal.border}; padding-bottom: 12px; margin-bottom: 14px; }
    .kicker { font-size: 11px; font-weight: 700; letter-spacing: 0.1em; color: ${pal.accent}; }
    h1 { margin: 3px 0; font-size: 22px; }
    .muted { margin: 0; font-size: 13px; color: ${pal.muted}; }
    .stepper { display: flex; gap: 8px; }
    .step-btn { background: ${pal.surface}; color: ${pal.ink}; border: 1px solid ${pal.border}; border-radius: 999px; padding: 7px 14px; font-size: 12px; font-weight: 600; cursor: pointer; }
    .step-btn.active { background: ${pal.accent}; color: #fff; border-color: ${pal.accent}; }
    .kpi-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin-bottom: 14px; }
    .kpi { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 10px; padding: 10px 14px; }
    .kpi span { display: block; font-size: 11px; text-transform: uppercase; color: ${pal.muted}; }
    .kpi strong { display: block; font-size: 21px; margin-top: 2px; }
    .wiz-grid { display: grid; grid-template-columns: 1fr 1.35fr; gap: 16px; align-items: start; }
    .card { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 12px; padding: 16px; }
    .pane-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; }
    .pane-head h2, .card h2 { margin: 0 0 10px; font-size: 16px; }
    button { background: ${pal.surfaceAlt}; color: ${pal.ink}; border: 1px solid ${pal.border}; border-radius: 7px; padding: 7px 12px; font-size: 12px; font-weight: 600; cursor: pointer; }
    button.primary { background: ${pal.accent}; color: #fff; border-color: ${pal.accent}; }
    .rule-list { display: flex; flex-direction: column; gap: 8px; margin-bottom: 14px; }
    .rule-card { background: ${pal.surfaceAlt}; border: 1px solid ${pal.border}; border-radius: 9px; padding: 10px 12px; }
    .rule-top { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; font-size: 13px; }
    .rule-meta { display: flex; justify-content: space-between; align-items: center; font-size: 12px; color: ${pal.muted}; }
    .sev { margin-left: auto; font-size: 10px; font-weight: 700; padding: 2px 7px; border-radius: 999px; }
    .sev.error { background: ${pal.bad}22; color: ${pal.bad}; }
    .sev.warn { background: ${pal.warn}22; color: ${pal.warn}; }
    .mini-btn { padding: 3px 8px; font-size: 11px; }
    .step-actions { display: flex; gap: 8px; justify-content: flex-end; }
    .field-stack { display: flex; flex-direction: column; gap: 12px; margin-bottom: 14px; }
    .field-stack label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: ${pal.muted}; }
    .field-stack input { background: ${pal.surfaceAlt}; color: ${pal.ink}; border: 1px solid ${pal.border}; border-radius: 7px; padding: 8px 10px; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th { text-align: left; padding: 8px 10px; font-size: 11px; text-transform: uppercase; color: ${pal.muted}; background: ${pal.surfaceAlt}; border-bottom: 1px solid ${pal.border}; }
    td { padding: 8px 10px; border-bottom: 1px solid ${pal.border}; }
    .mono { font-family: ui-monospace, monospace; font-size: 11px; color: ${pal.accent}; }
    .sub { font-size: 11px; color: ${pal.muted}; }
    .badge { font-size: 11px; font-weight: 700; padding: 2px 8px; border-radius: 999px; }
    .badge.ok { background: ${pal.ok}22; color: ${pal.ok}; }
    .badge.warn { background: ${pal.warn}22; color: ${pal.warn}; }
    .badge.bad { background: ${pal.bad}22; color: ${pal.bad}; }
    .export-pre { background: ${pal.surfaceAlt}; border: 1px solid ${pal.border}; border-radius: 8px; padding: 10px; font-size: 11px; overflow-x: auto; max-height: 220px; margin: 10px 0 0; }
  </style>
</head>
<body>
  <div class="wiz-shell" id="w8-ready-root">
    <header class="wiz-hdr">
      <div>
        <span class="kicker">RULE-BUILDER WIZARD · LOCALSTORAGE + JSON/CSV EXPORT</span>
        <h1>${escHtml(spec.heading)}</h1>
        <p class="muted">${escHtml(spec.subtitle)}</p>
      </div>
      <nav class="stepper">
        <button type="button" class="step-btn" data-step="1">1. Scope & Draft</button>
        <button type="button" class="step-btn active" data-step="2">2. Rule Builder</button>
        <button type="button" class="step-btn" data-step="3">3. JSON/CSV Export</button>
      </nav>
    </header>
    <section class="kpi-grid" id="wiz-kpis"></section>
    <main class="wiz-grid">
      <section class="card" id="wizard-step-body"></section>
      <section class="card">
        <h2>Live Validation Evaluation Matrix</h2>
        <table>
          <thead><tr><th>${escHtml(l0)}</th><th>${escHtml(l1)}</th><th>${escHtml(l3)}</th><th>${escHtml(l4)}</th><th>Verdict</th><th>Failed</th></tr></thead>
          <tbody id="wiz-audit-tbody"></tbody>
        </table>
        <pre class="export-pre" id="wiz-export-snippet"></pre>
      </section>
    </main>
  </div>
  <script src="./app.bundle.js"></script>
</body>
</html>
`;

  return {
    entryFile: 'main.js',
    files: {
      'schema.js': schemaJs,
      'rule_engine.js': ruleEngineJs,
      'exporter.js': exporterJs,
      'main.js': mainJs,
    },
    indexHtml,
    readySelector: '#wiz-audit-tbody tr',
  };
}

// =============================================================================
// ARCH H: Keyboard-Driven Split-Pane Explorer / Command Palette / Diff or Log Viewer (.js)
// 4 modules: corpus_data.js, search_index.js, command_palette.js, main.js
// =============================================================================
export function genSplitPaneExplorer(spec) {
  const P = pascalPrefix(spec.slug);
  const [p0, p1, p2, p3, p4, p5, p6, p7, p8, p9, p10, p11] = spec.props;
  const [d0, d1, d2, d3] = spec.derivedProps;
  const [l0, l1, l2, l3, l4, l5, l6, l7, l8, l9, l10, l11] = spec.labels;
  const [uA, uB, uC, uD] = spec.units;
  const pal = palette(spec.theme);

  const corpusDataJs = `export const STREAM_RECORDS_${spec.slug.toUpperCase()} = ${seedObjectsLiteral(spec)};

export function build${P}DiffLines(rec) {
  return [
    { lineNo: 1, diffKind: 'ctx', lineText: '--- baseline/' + rec.${p9} + '/' + rec.${p0} + '.cfg' },
    { lineNo: 2, diffKind: 'ctx', lineText: '+++ candidate/' + rec.${p9} + '/' + rec.${p0} + '.cfg' },
    { lineNo: 3, diffKind: 'del', lineText: '- ${l3}: ' + (rec.${p3} * 0.92).toFixed(1) + ' ${uA}  |  ${l4}: ' + (rec.${p4} * 0.95).toFixed(1) + ' ${uB}' },
    { lineNo: 4, diffKind: 'add', lineText: '+ ${l3}: ' + rec.${p3} + ' ${uA}  |  ${l4}: ' + rec.${p4} + ' ${uB}' },
    { lineNo: 5, diffKind: 'ctx', lineText: '  ${l5}: ' + rec.${p5} + ' ${uC}  |  ${l6}: ' + rec.${p6} + ' ${uD}' },
    { lineNo: 6, diffKind: rec.${p7} ? 'add' : 'del', lineText: (rec.${p7} ? '+ ' : '- ') + '${l7}: ' + (rec.${p7} ? 'VERIFIED' : 'ANOMALY_FLAGGED') + ' (' + rec.${p8} + ')' },
    { lineNo: 7, diffKind: 'ctx', lineText: '  note: ' + rec.${p10} },
  ];
}

export function build${P}LogEntries(rec) {
  return [
    { logSeq: 1, logLevel: 'INFO', logTime: rec.${p11}, logBody: 'Ingested ' + rec.${p0} + ' from ' + rec.${p9} + ' (' + rec.${p2} + ')' },
    { logSeq: 2, logLevel: 'METRIC', logTime: rec.${p11}, logBody: '${l3}=' + rec.${p3} + '${uA}, ${l4}=' + rec.${p4} + '${uB}, ${l5}=' + rec.${p5} + '${uC}' },
    { logSeq: 3, logLevel: rec.${p7} ? 'OK' : 'WARN', logTime: rec.${p11}, logBody: rec.${p10} },
    { logSeq: 4, logLevel: 'AUDIT', logTime: rec.${p11}, logBody: 'Reviewer ' + rec.${p8} + ' signed stamp ' + rec.${p11} },
  ];
}

export function hydrate${P}ExplorerItem(raw) {
  const churnMetric = Number((Math.abs(raw.${p3}) * 0.25 + Math.abs(raw.${p6}) * 4.5).toFixed(1));
  const weightMetric = Number((Math.abs(raw.${p4}) * 0.6 + Math.abs(raw.${p5}) * 0.4).toFixed(1));
  const latencyEst = Number((12 + Math.abs(raw.${p6}) * 3.2).toFixed(1));
  const severityTag = !raw.${p7} ? 'Critical' : churnMetric > 50 ? 'Warning' : 'Clean';
  return {
    ${p0}: raw.${p0},
    ${p1}: raw.${p1},
    ${p2}: raw.${p2},
    ${p3}: raw.${p3},
    ${p4}: raw.${p4},
    ${p5}: raw.${p5},
    ${p6}: raw.${p6},
    ${p7}: Boolean(raw.${p7}),
    ${p8}: raw.${p8},
    ${p9}: raw.${p9},
    ${p10}: raw.${p10},
    ${p11}: raw.${p11},
    ${d0}: churnMetric,
    ${d1}: weightMetric,
    ${d2}: latencyEst,
    ${d3}: severityTag,
  };
}
`;

  const searchIndexJs = `export function scoreFuzzyMatch(queryStr, targetStr) {
  const q = String(queryStr || '').trim().toLowerCase();
  const t = String(targetStr || '').toLowerCase();
  if (!q) return 100;
  if (t.includes(q)) return 90 - t.indexOf(q);
  let qi = 0;
  let score = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti += 1) {
    if (t[ti] === q[qi]) {
      qi += 1;
      score += 10;
    }
  }
  return qi === q.length ? score : 0;
}

export function query${P}Items(items, queryStr, severityFilter) {
  const out = [];
  for (const item of items) {
    if (severityFilter !== 'ALL' && item.${d3} !== severityFilter) continue;
    const hay = item.${p0} + ' ' + item.${p1} + ' ' + item.${p2} + ' ' + item.${p9} + ' ' + item.${p10};
    const matchRank = scoreFuzzyMatch(queryStr, hay);
    if (matchRank > 0) out.push({ itemRef: item, matchRank });
  }
  return out.sort((a, b) => b.matchRank - a.matchRank).map((x) => x.itemRef);
}
`;

  const commandPaletteJs = `import { scoreFuzzyMatch } from './search_index.js';

export function build${P}Commands(actions) {
  return [
    { cmdId: 'mode-diff', cmdTitle: 'Switch to Unified Diff Pane', shortcutKey: '1', runAction: actions.showDiffMode },
    { cmdId: 'mode-log', cmdTitle: 'Switch to Structured Event Log', shortcutKey: '2', runAction: actions.showLogMode },
    { cmdId: 'filter-crit', cmdTitle: 'Filter Critical Anomalies Only', shortcutKey: 'C', runAction: actions.filterCritical },
    { cmdId: 'filter-all', cmdTitle: 'Reset All Filters', shortcutKey: 'R', runAction: actions.resetFilters },
    { cmdId: 'next-item', cmdTitle: 'Select Next Record', shortcutKey: 'J', runAction: actions.selectNext },
    { cmdId: 'prev-item', cmdTitle: 'Select Previous Record', shortcutKey: 'K', runAction: actions.selectPrev },
  ];
}

export function filterPaletteCommands(commands, queryText) {
  return commands
    .map((cmd) => ({ cmd, score: scoreFuzzyMatch(queryText, cmd.cmdTitle + ' ' + cmd.cmdId) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.cmd);
}
`;

  const mainJs = `import { STREAM_RECORDS_${spec.slug.toUpperCase()}, hydrate${P}ExplorerItem, build${P}DiffLines, build${P}LogEntries } from './corpus_data.js';
import { query${P}Items } from './search_index.js';
import { build${P}Commands, filterPaletteCommands } from './command_palette.js';

const explorerState = {
  allItems: STREAM_RECORDS_${spec.slug.toUpperCase()}.map(hydrate${P}ExplorerItem),
  searchQuery: '',
  severityFilter: 'ALL',
  paneTab: 'diff',
  selectedIndex: 0,
  paletteOpen: false,
  paletteQuery: '',
};

function getVisibleList() {
  return query${P}Items(explorerState.allItems, explorerState.searchQuery, explorerState.severityFilter);
}

const commandList = build${P}Commands({
  showDiffMode: () => { explorerState.paneTab = 'diff'; },
  showLogMode: () => { explorerState.paneTab = 'log'; },
  filterCritical: () => { explorerState.severityFilter = 'Critical'; explorerState.selectedIndex = 0; },
  resetFilters: () => { explorerState.severityFilter = 'ALL'; explorerState.searchQuery = ''; explorerState.selectedIndex = 0; },
  selectNext: () => {
    const vis = getVisibleList();
    if (vis.length) explorerState.selectedIndex = (explorerState.selectedIndex + 1) % vis.length;
  },
  selectPrev: () => {
    const vis = getVisibleList();
    if (vis.length) explorerState.selectedIndex = (explorerState.selectedIndex - 1 + vis.length) % vis.length;
  },
});

function render${P}Explorer() {
  const visible = getVisibleList();
  if (explorerState.selectedIndex >= visible.length) explorerState.selectedIndex = 0;
  const active = visible[explorerState.selectedIndex] || null;

  const listHost = document.getElementById('pane-list');
  if (listHost) {
    listHost.innerHTML = '';
    visible.forEach((rec, idx) => {
      const rowBtn = document.createElement('button');
      rowBtn.type = 'button';
      rowBtn.className = idx === explorerState.selectedIndex ? 'list-item active' : 'list-item';
      const sevCls = rec.${d3} === 'Critical' ? 'sev bad' : rec.${d3} === 'Warning' ? 'sev warn' : 'sev ok';
      rowBtn.innerHTML = \`
        <div class="li-top">
          <span class="mono">\${rec.${p0}}</span>
          <span class="\${sevCls}">\${rec.${d3}}</span>
        </div>
        <div class="li-title">\${rec.${p1}}</div>
        <div class="li-sub">\${rec.${p9}} · \${rec.${p2}} · \${rec.${p11}}</div>
      \`;
      rowBtn.addEventListener('click', () => {
        explorerState.selectedIndex = idx;
        render${P}Explorer();
      });
      listHost.appendChild(rowBtn);
    });
  }

  const viewerHost = document.getElementById('pane-viewer');
  if (viewerHost && active) {
    const diffLines = build${P}DiffLines(active);
    const logRows = build${P}LogEntries(active);
    viewerHost.innerHTML = \`
      <div class="viewer-hdr">
        <div>
          <span class="mono">\${active.${p0}} · \${active.${p9}} · \${active.${p11}}</span>
          <h2>\${active.${p1}}</h2>
        </div>
        <div class="tab-group">
          <button type="button" id="tab-diff" class="\${explorerState.paneTab === 'diff' ? 'tab on' : 'tab'}">Unified Diff</button>
          <button type="button" id="tab-log" class="\${explorerState.paneTab === 'log' ? 'tab on' : 'tab'}">Event Log</button>
        </div>
      </div>
      <div class="meta-strip">
        <span>${escHtml(l3)}: <strong>\${active.${p3}} ${escHtml(uA)}</strong></span>
        <span>${escHtml(l4)}: <strong>\${active.${p4}} ${escHtml(uB)}</strong></span>
        <span>${escHtml(l5)}: <strong>\${active.${p5}} ${escHtml(uC)}</strong></span>
        <span>${escHtml(l6)}: <strong>\${active.${p6}} ${escHtml(uD)}</strong></span>
        <span>Score: <strong>\${active.${d0}}</strong></span>
      </div>
      \${explorerState.paneTab === 'diff' ? \`
        <div class="diff-box">
          \${diffLines.map((ln) => \`<div class="diff-line \${ln.diffKind}"><span class="ln">\${ln.lineNo}</span><code>\${ln.lineText}</code></div>\`).join('')}
        </div>
      \` : \`
        <div class="log-box">
          \${logRows.map((lg) => \`<div class="log-row"><span class="mono">\${lg.logTime}</span><span class="lvl \${lg.logLevel.toLowerCase()}">\${lg.logLevel}</span><span>\${lg.logBody}</span></div>\`).join('')}
        </div>
      \`}
      <div class="log-box" style="margin-top:14px;">
        <div class="sub-hdr">Structured Telemetry Stream (\${active.${p8}})</div>
        \${logRows.map((lg) => \`<div class="log-row"><span class="mono">#\${lg.logSeq}</span><span class="lvl \${lg.logLevel.toLowerCase()}">\${lg.logLevel}</span><span>\${lg.logBody}</span></div>\`).join('')}
      </div>
    \`;
    document.getElementById('tab-diff')?.addEventListener('click', () => { explorerState.paneTab = 'diff'; render${P}Explorer(); });
    document.getElementById('tab-log')?.addEventListener('click', () => { explorerState.paneTab = 'log'; render${P}Explorer(); });
  }

  const palModal = document.getElementById('cmd-palette-modal');
  const palList = document.getElementById('cmd-palette-list');
  if (palModal) {
    palModal.style.display = explorerState.paletteOpen ? 'flex' : 'none';
  }
  if (palList && explorerState.paletteOpen) {
    const matched = filterPaletteCommands(commandList, explorerState.paletteQuery);
    palList.innerHTML = '';
    for (const cmd of matched) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'pal-item';
      b.innerHTML = \`<span>\${cmd.cmdTitle}</span><kbd>\${cmd.shortcutKey}</kbd>\`;
      b.addEventListener('click', () => {
        cmd.runAction();
        explorerState.paletteOpen = false;
        render${P}Explorer();
      });
      palList.appendChild(b);
    }
  }
}

function wire${P}KeyboardAndUi() {
  const searchInput = document.getElementById('explorer-search');
  searchInput?.addEventListener('input', (ev) => {
    explorerState.searchQuery = ev.target.value;
    explorerState.selectedIndex = 0;
    render${P}Explorer();
  });
  document.getElementById('sev-select')?.addEventListener('change', (ev) => {
    explorerState.severityFilter = ev.target.value;
    explorerState.selectedIndex = 0;
    render${P}Explorer();
  });
  document.getElementById('btn-open-palette')?.addEventListener('click', () => {
    explorerState.paletteOpen = !explorerState.paletteOpen;
    explorerState.paletteQuery = '';
    render${P}Explorer();
  });
  document.getElementById('palette-input')?.addEventListener('input', (ev) => {
    explorerState.paletteQuery = ev.target.value;
    render${P}Explorer();
  });

  window.addEventListener('keydown', (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'k') {
      ev.preventDefault();
      explorerState.paletteOpen = !explorerState.paletteOpen;
      render${P}Explorer();
      return;
    }
    if (ev.key === 'Escape' && explorerState.paletteOpen) {
      explorerState.paletteOpen = false;
      render${P}Explorer();
      return;
    }
    if (document.activeElement && document.activeElement.tagName === 'INPUT') return;
    if (ev.key === 'ArrowDown' || ev.key === 'j') {
      const vis = getVisibleList();
      if (vis.length) explorerState.selectedIndex = (explorerState.selectedIndex + 1) % vis.length;
      render${P}Explorer();
    } else if (ev.key === 'ArrowUp' || ev.key === 'k') {
      const vis = getVisibleList();
      if (vis.length) explorerState.selectedIndex = (explorerState.selectedIndex - 1 + vis.length) % vis.length;
      render${P}Explorer();
    }
  });

  render${P}Explorer();
}

wire${P}KeyboardAndUi();
`;

  const indexHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escHtml(spec.title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: Inter, system-ui, sans-serif; background: ${pal.bg}; color: ${pal.ink}; }
    .ide-shell { max-width: 1240px; margin: 0 auto; padding: 14px 22px 22px; }
    .ide-top { display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid ${pal.border}; padding-bottom: 10px; margin-bottom: 12px; gap: 14px; }
    .kicker { font-size: 11px; font-weight: 700; letter-spacing: 0.1em; color: ${pal.accent}; }
    h1 { margin: 2px 0; font-size: 21px; }
    .muted { margin: 0; font-size: 12px; color: ${pal.muted}; }
    .top-bar-right { display: flex; gap: 8px; align-items: center; }
    input, select, button { background: ${pal.surface}; color: ${pal.ink}; border: 1px solid ${pal.border}; border-radius: 7px; padding: 7px 11px; font-size: 12px; }
    button { cursor: pointer; font-weight: 600; }
    .kbd-btn { border-color: ${pal.accent}; color: ${pal.accent}; }
    .split-frame { display: grid; grid-template-columns: 360px 1fr; gap: 14px; min-height: 580px; }
    .left-pane { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 11px; padding: 10px; display: flex; flex-direction: column; gap: 7px; }
    .list-item { text-align: left; width: 100%; background: ${pal.surfaceAlt}; border: 1px solid ${pal.border}; border-radius: 8px; padding: 9px 11px; }
    .list-item.active { border-color: ${pal.accent}; box-shadow: 0 0 0 1.5px ${pal.accent}55; }
    .li-top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 3px; }
    .li-title { font-size: 13px; font-weight: 700; color: ${pal.ink}; }
    .li-sub { font-size: 11px; color: ${pal.muted}; margin-top: 2px; }
    .mono { font-family: ui-monospace, monospace; font-size: 11px; color: ${pal.accent}; }
    .sev { font-size: 10px; font-weight: 700; padding: 2px 7px; border-radius: 999px; }
    .sev.ok { background: ${pal.ok}22; color: ${pal.ok}; }
    .sev.warn { background: ${pal.warn}22; color: ${pal.warn}; }
    .sev.bad { background: ${pal.bad}22; color: ${pal.bad}; }
    .right-pane { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 11px; padding: 16px; }
    .viewer-hdr { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; margin-bottom: 12px; }
    .viewer-hdr h2 { margin: 4px 0 0; font-size: 19px; }
    .tab-group { display: flex; gap: 6px; }
    .tab.on { background: ${pal.accent}; color: #fff; border-color: ${pal.accent}; }
    .meta-strip { display: flex; flex-wrap: wrap; gap: 14px; font-size: 12px; color: ${pal.muted}; background: ${pal.surfaceAlt}; padding: 9px 12px; border-radius: 8px; margin-bottom: 12px; }
    .meta-strip strong { color: ${pal.ink}; }
    .diff-box, .log-box { background: ${pal.surfaceAlt}; border: 1px solid ${pal.border}; border-radius: 9px; overflow: hidden; font-family: ui-monospace, monospace; font-size: 12px; }
    .diff-line { display: flex; gap: 12px; padding: 6px 10px; border-bottom: 1px solid ${pal.border}55; }
    .diff-line.add { background: ${pal.ok}1c; color: ${pal.ok}; }
    .diff-line.del { background: ${pal.bad}1c; color: ${pal.bad}; }
    .ln { color: ${pal.muted}; min-width: 22px; text-align: right; }
    .sub-hdr { padding: 7px 10px; font-weight: 700; border-bottom: 1px solid ${pal.border}; color: ${pal.muted}; }
    .log-row { display: flex; gap: 10px; align-items: center; padding: 7px 10px; border-bottom: 1px solid ${pal.border}55; }
    .lvl { font-size: 10px; font-weight: 700; padding: 2px 6px; border-radius: 4px; background: ${pal.accent}22; color: ${pal.accent}; }
    .lvl.warn { background: ${pal.bad}22; color: ${pal.bad}; }
    .lvl.ok { background: ${pal.ok}22; color: ${pal.ok}; }
    .kbd-bar { margin-top: 10px; display: flex; gap: 16px; font-size: 11px; color: ${pal.muted}; }
    kbd { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 4px; padding: 1px 5px; font-family: ui-monospace, monospace; color: ${pal.ink}; }
    .pal-backdrop { position: fixed; inset: 0; background: rgba(0,0,0,0.55); display: none; align-items: flex-start; justify-content: center; padding-top: 90px; }
    .pal-box { width: 460px; background: ${pal.surface}; border: 1px solid ${pal.accent}; border-radius: 12px; padding: 12px; display: flex; flex-direction: column; gap: 8px; }
    .pal-item { display: flex; justify-content: space-between; align-items: center; width: 100%; background: ${pal.surfaceAlt}; }
  </style>
</head>
<body>
  <div class="ide-shell" id="w8-ready-root">
    <header class="ide-top">
      <div>
        <span class="kicker">KEYBOARD SPLIT-PANE EXPLORER · COMMAND PALETTE</span>
        <h1>${escHtml(spec.heading)}</h1>
        <p class="muted">${escHtml(spec.subtitle)}</p>
      </div>
      <div class="top-bar-right">
        <input id="explorer-search" type="text" placeholder="Fuzzy filter records..." />
        <select id="sev-select">
          <option value="ALL">All Severity</option>
          <option value="Critical">Critical</option>
          <option value="Warning">Warning</option>
          <option value="Clean">Clean</option>
        </select>
        <button type="button" class="kbd-btn" id="btn-open-palette">Commands (Ctrl+K)</button>
      </div>
    </header>
    <main class="split-frame">
      <section class="left-pane" id="pane-list"></section>
      <section class="right-pane" id="pane-viewer"></section>
    </main>
    <footer class="kbd-bar">
      <span><kbd>J</kbd>/<kbd>K</kbd> Navigate</span>
      <span><kbd>Ctrl+K</kbd> Command Palette</span>
      <span><kbd>Esc</kbd> Close Overlay</span>
    </footer>
  </div>
  <div class="pal-backdrop" id="cmd-palette-modal">
    <div class="pal-box">
      <input id="palette-input" type="text" placeholder="Type a command..." />
      <div id="cmd-palette-list" style="display:flex;flex-direction:column;gap:6px;"></div>
    </div>
  </div>
  <script src="./app.bundle.js"></script>
</body>
</html>
`;

  return {
    entryFile: 'main.js',
    files: {
      'corpus_data.js': corpusDataJs,
      'search_index.js': searchIndexJs,
      'command_palette.js': commandPaletteJs,
      'main.js': mainJs,
    },
    indexHtml,
    readySelector: '#pane-list .list-item',
  };
}
