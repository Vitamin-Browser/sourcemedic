#!/usr/bin/env node
/**
 * Build 64 brand-new, train-only multimodal interactive web apps (v2 corpus) across
 * 8 genuinely distinct UI architecture families (8 domain themes per family = 64 apps):
 *
 *   1. kanban      — Multi-column workflow boards (column moves, priority filters, WIP counters)
 *   2. canvas      — SVG/Canvas interactive editors & visualizers (tools, zoom/grid, inspector, undo/redo)
 *   3. analytics   — Analytics dashboards & KPI ledgers (date ranges, sparkline, alerts, CSV export)
 *   4. wizard      — Multi-step forms / wizards / calculators (steps, validation, presets, derived totals)
 *   5. table       — Sortable/filterable data tables & inventory consoles (sort, search, bulk actions, pagination, drawer)
 *   6. scheduler   — Calendar / timeline / shift schedulers (day/week view, booking, conflict detection, recurring tags)
 *   7. workspace   — Rich editors / chat / inbox workspaces (threads, star/archive, toolbar, live markdown preview)
 *   8. controller  — Interactive quiz / flashcard / habit & media controllers (progress, streaks, scoring, shortcuts)
 *
 * Compiler diversity across the 64 apps:
 *   - ~40% esbuild --bundle --minify --sourcemap (26 apps)
 *   - ~40% esbuild --bundle --sourcemap -> terser (compress + mangle toplevel + chained sourcemap) (25 apps)
 *   - ~20% esbuild --bundle --sourcemap -> light javascript-obfuscator (stringArray + hex + compact + remapped sourcemap) (13 apps)
 *
 * Outputs to `.local/sourcemedic-v2-web-apps-v2/` (strictly disjoint from v1 24 apps & all benchmarks).
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {createRequire} from 'node:module';
import {parse as babelParse} from '../../service/node_modules/@babel/parser/lib/index.js';
import {TraceMap, originalPositionFor} from '../../service/node_modules/@jridgewell/trace-mapping/dist/trace-mapping.mjs';

const require = createRequire(import.meta.url);
const esbuild = require('../../service/node_modules/esbuild');
const terser = require('../node_modules/terser');
const JavaScriptObfuscator = require('../node_modules/javascript-obfuscator');
const remapping = require('../node_modules/@jridgewell/remapping');
const {chromium} = require('../node_modules/playwright-core');

const OUT_ROOT = path.resolve('.local/sourcemedic-v2-web-apps-v2');
const CHROME_PATH = process.env.CHROMIUM_PATH || '/usr/bin/google-chrome';

function cap(s) {
  return s[0].toUpperCase() + s.slice(1);
}

function themeCss(t) {
  const dark = Boolean(t.dark);
  return {
    bg: t.bg || (dark ? '#0f172a' : '#f8fafc'),
    surface: t.surface || (dark ? '#1e293b' : '#ffffff'),
    surfaceAlt: t.surfaceAlt || (dark ? '#0b1220' : '#f1f5f9'),
    border: t.border || (dark ? '#334155' : '#cbd5e1'),
    text: t.text || (dark ? '#f1f5f9' : '#0f172a'),
    muted: t.muted || (dark ? '#94a3b8' : '#475569'),
    accent: t.accent,
    accentSoft: t.accentSoft || (dark ? 'rgba(56,189,248,0.16)' : 'rgba(37,99,235,0.10)'),
    danger: dark ? '#f87171' : '#dc2626',
    ok: dark ? '#34d399' : '#059669',
  };
}

// ============================================================================
// FAMILY 1: KANBAN / MULTI-COLUMN WORKFLOW BOARDS (8 domains)
// ============================================================================
const KANBAN_SPECS = [
  {
    id: 'v2-kanban-release-train', family: 'kanban', title: 'Release Train Board', heading: 'Production Release Train',
    itemType: 'ReleaseTicket', statsType: 'StageMetrics', prefix: 'release', noun: 'Release',
    stages: ['Queued', 'Canary', 'Shipped'], wipLimit: 2,
    theme: {dark: true, accent: '#38bdf8', bg: '#0b1120', surface: '#162033'},
    seed: [
      {ticketId: 'REL-101', title: 'Checkout edge cache', stageIdx: 0, priority: 'high', effort: 5, owner: 'Nadia'},
      {ticketId: 'REL-102', title: 'JWT key rotation', stageIdx: 1, priority: 'urgent', effort: 8, owner: 'Devon'},
      {ticketId: 'REL-103', title: 'Stripe webhook v4', stageIdx: 1, priority: 'high', effort: 3, owner: 'Kenji'},
      {ticketId: 'REL-104', title: 'Audit log export', stageIdx: 2, priority: 'normal', effort: 2, owner: 'Tara'},
    ],
  },
  {
    id: 'v2-kanban-hiring-funnel', family: 'kanban', title: 'Hiring Pipeline Board', heading: 'Engineering Candidate Funnel',
    itemType: 'CandidateCard', statsType: 'FunnelMetrics', prefix: 'candidate', noun: 'Candidate',
    stages: ['Screening', 'Onsite', 'Offer'], wipLimit: 3,
    theme: {dark: false, accent: '#4f46e5', bg: '#eef2ff', surface: '#ffffff'},
    seed: [
      {ticketId: 'CND-21', title: 'A. Patel — Systems', stageIdx: 0, priority: 'high', effort: 4, owner: 'Rina'},
      {ticketId: 'CND-22', title: 'M. Lind — Compilers', stageIdx: 1, priority: 'urgent', effort: 6, owner: 'Omar'},
      {ticketId: 'CND-23', title: 'S. Park — Frontend', stageIdx: 2, priority: 'normal', effort: 3, owner: 'Liam'},
    ],
  },
  {
    id: 'v2-kanban-support-desk', family: 'kanban', title: 'Tier-2 Support Board', heading: 'Customer Escalation Queue',
    itemType: 'SupportCase', statsType: 'QueueMetrics', prefix: 'case', noun: 'Case',
    stages: ['Triage', 'Investigating', 'Resolved'], wipLimit: 2,
    theme: {dark: false, accent: '#0f766e', bg: '#f0fdfa', surface: '#ffffff'},
    seed: [
      {ticketId: 'SUP-401', title: 'SSO SAML clock skew', stageIdx: 0, priority: 'urgent', effort: 5, owner: 'Hana'},
      {ticketId: 'SUP-402', title: 'CSV export UTF-8 BOM', stageIdx: 1, priority: 'high', effort: 2, owner: 'Ben'},
      {ticketId: 'SUP-403', title: 'Webhook TLS timeout', stageIdx: 1, priority: 'urgent', effort: 4, owner: 'Zoe'},
      {ticketId: 'SUP-404', title: 'Seat count sync lag', stageIdx: 2, priority: 'normal', effort: 1, owner: 'Ian'},
    ],
  },
  {
    id: 'v2-kanban-editorial-desk', family: 'kanban', title: 'Editorial Desk Board', heading: 'Quarterly Print & Web Desk',
    itemType: 'StoryPitch', statsType: 'DeskMetrics', prefix: 'story', noun: 'Story',
    stages: ['Drafting', 'Copyedit', 'Layout'], wipLimit: 2,
    theme: {dark: false, accent: '#be123c', bg: '#fff1f2', surface: '#ffffff'},
    seed: [
      {ticketId: 'ED-14', title: 'Deep-sea cable routes', stageIdx: 0, priority: 'high', effort: 7, owner: 'Clara'},
      {ticketId: 'ED-15', title: 'Grid battery storage', stageIdx: 1, priority: 'urgent', effort: 5, owner: 'Jules'},
      {ticketId: 'ED-16', title: 'Urban timber towers', stageIdx: 2, priority: 'normal', effort: 4, owner: 'Milo'},
    ],
  },
  {
    id: 'v2-kanban-lab-samples', family: 'kanban', title: 'Biotech Sample Board', heading: 'Assay Specimen Workflow',
    itemType: 'SpecimenJob', statsType: 'AssayMetrics', prefix: 'specimen', noun: 'Specimen',
    stages: ['Intake', 'Sequencing', 'Validated'], wipLimit: 2,
    theme: {dark: false, accent: '#047857', bg: '#ecfdf5', surface: '#ffffff'},
    seed: [
      {ticketId: 'BIO-71', title: 'Plate 4B RNA-seq', stageIdx: 0, priority: 'urgent', effort: 6, owner: 'Dr. Wu'},
      {ticketId: 'BIO-72', title: 'Control serum QC', stageIdx: 1, priority: 'high', effort: 3, owner: 'Elena'},
      {ticketId: 'BIO-73', title: 'Batch 19 PCR panel', stageIdx: 2, priority: 'normal', effort: 2, owner: 'Ravi'},
    ],
  },
  {
    id: 'v2-kanban-freight-dispatch', family: 'kanban', title: 'Freight Dispatch Board', heading: 'Regional Carrier Dispatch',
    itemType: 'ShipmentOrder', statsType: 'DispatchMetrics', prefix: 'shipment', noun: 'Shipment',
    stages: ['Staging', 'In Transit', 'Delivered'], wipLimit: 2,
    theme: {dark: true, accent: '#f59e0b', bg: '#18181b', surface: '#27272a'},
    seed: [
      {ticketId: 'FRT-88', title: 'Port Oakland -> Reno', stageIdx: 0, priority: 'high', effort: 9, owner: 'Carl'},
      {ticketId: 'FRT-89', title: 'Cold-chain Boise run', stageIdx: 1, priority: 'urgent', effort: 6, owner: 'Dina'},
      {ticketId: 'FRT-90', title: 'Tacoma depot pallet', stageIdx: 2, priority: 'normal', effort: 4, owner: 'Owen'},
    ],
  },
  {
    id: 'v2-kanban-film-postprod', family: 'kanban', title: 'VFX Shot Pipeline', heading: 'Episode 4 VFX Shot Board',
    itemType: 'VfxShotCard', statsType: 'ShotMetrics', prefix: 'shot', noun: 'Shot',
    stages: ['Roto', 'Compositing', 'Final Cut'], wipLimit: 2,
    theme: {dark: true, accent: '#a855f7', bg: '#140f24', surface: '#22183b'},
    seed: [
      {ticketId: 'SH-012', title: 'Orbital dock matte', stageIdx: 0, priority: 'urgent', effort: 8, owner: 'Sora'},
      {ticketId: 'SH-019', title: 'Rain street reflections', stageIdx: 1, priority: 'high', effort: 5, owner: 'Gabe'},
      {ticketId: 'SH-024', title: 'Title sequence glow', stageIdx: 2, priority: 'normal', effort: 3, owner: 'Nora'},
    ],
  },
  {
    id: 'v2-kanban-grant-review', family: 'kanban', title: 'Grant Review Board', heading: 'Foundation Grant Committee',
    itemType: 'GrantProposal', statsType: 'ReviewMetrics', prefix: 'grant', noun: 'Proposal',
    stages: ['Submitted', 'Peer Review', 'Awarded'], wipLimit: 2,
    theme: {dark: false, accent: '#1d4ed8', bg: '#f8fafc', surface: '#ffffff'},
    seed: [
      {ticketId: 'GR-305', title: 'Open soil sensor mesh', stageIdx: 0, priority: 'high', effort: 6, owner: 'Prof. Lin'},
      {ticketId: 'GR-308', title: 'Low-cost Braille pad', stageIdx: 1, priority: 'urgent', effort: 9, owner: 'Amina'},
      {ticketId: 'GR-312', title: 'Coastal kelp study', stageIdx: 2, priority: 'normal', effort: 4, owner: 'Theo'},
    ],
  },
];

function generateKanbanApp(spec) {
  const T = spec.itemType;
  const S = spec.statsType;
  const P = cap(spec.prefix);
  const c = themeCss(spec.theme);

  const typesTs = `export interface ${T} {
  ticketId: string;
  title: string;
  stageIdx: number;
  priority: string;
  effort: number;
  owner: string;
}

export interface ${S} {
  stageIdx: number;
  itemCount: number;
  totalEffort: number;
  overWip: boolean;
}
`;

  const logicTs = `import type { ${T}, ${S} } from './types';

export function priorityWeightFor${P}(priority: string): number {
  let weight = 1;
  if (priority === 'urgent') {
    weight = 3;
  } else if (priority === 'high') {
    weight = 2;
  }
  return weight;
}

export function filter${P}Items(items: ${T}[], filterMode: string): ${T}[] {
  const matched: ${T}[] = [];
  for (const item of items) {
    if (filterMode === 'all' || item.priority === filterMode) {
      matched.push(item);
    }
  }
  return matched;
}

export function compute${P}StageStats(items: ${T}[], stageIdx: number, wipLimit: number): ${S} {
  let count = 0;
  let effortSum = 0;
  for (const item of items) {
    if (item.stageIdx === stageIdx) {
      count += 1;
      effortSum += item.effort;
    }
  }
  return {
    stageIdx: stageIdx,
    itemCount: count,
    totalEffort: effortSum,
    overWip: stageIdx === 1 && count > wipLimit,
  };
}

export function build${P}Card(title: string, priority: string, effort: number, seq: number): ${T} {
  const cleanTitle = String(title || '').trim();
  const safeEffort = Math.max(1, Number(effort) || 1);
  return {
    ticketId: '${spec.prefix.slice(0, 3).toUpperCase()}-' + String(200 + seq),
    title: cleanTitle || 'Untitled ${spec.noun}',
    stageIdx: 0,
    priority: priority || 'normal',
    effort: safeEffort,
    owner: 'Unassigned',
  };
}

export function move${P}Stage(items: ${T}[], ticketId: string, delta: number): boolean {
  let moved = false;
  for (const item of items) {
    if (item.ticketId === ticketId) {
      const nextStage = Math.max(0, Math.min(2, item.stageIdx + delta));
      item.stageIdx = nextStage;
      moved = true;
    }
  }
  return moved;
}

export function clearCompleted${P}s(items: ${T}[]): ${T}[] {
  const remaining: ${T}[] = [];
  for (const item of items) {
    if (item.stageIdx < 2) {
      remaining.push(item);
    }
  }
  return remaining;
}
`;

  const uiTs = `import type { ${T}, ${S} } from './types';
import { compute${P}StageStats, filter${P}Items, priorityWeightFor${P} } from './logic';

const STAGE_NAMES = ${JSON.stringify(spec.stages)};

export function render${P}ColumnHeader(stats: ${S}, wipLimit: number): HTMLElement {
  const head = document.createElement('div');
  head.className = stats.overWip ? 'col-head wip-alert' : 'col-head';
  const label = STAGE_NAMES[stats.stageIdx] || 'Stage';
  const suffix = stats.stageIdx === 1 ? ' / WIP ' + String(wipLimit) : '';
  head.textContent = label + ' (' + String(stats.itemCount) + suffix + ') · ' + String(stats.totalEffort) + 'pt';
  return head;
}

export function render${P}CardNode(item: ${T}, onMove: (id: string, delta: number) => void): HTMLElement {
  const card = document.createElement('article');
  card.className = 'kanban-card prio-' + item.priority;
  card.setAttribute('data-ticket-id', item.ticketId);
  const top = document.createElement('div');
  top.className = 'card-top';
  top.textContent = item.ticketId + ' · ' + item.priority.toUpperCase() + ' (' + String(item.effort) + 'pt)';
  const body = document.createElement('div');
  body.className = 'card-title';
  body.textContent = item.title;
  const foot = document.createElement('div');
  foot.className = 'card-foot';
  const owner = document.createElement('span');
  owner.textContent = item.owner;
  const actions = document.createElement('div');
  actions.className = 'card-actions';
  const backBtn = document.createElement('button');
  backBtn.type = 'button';
  backBtn.className = 'mini-btn';
  backBtn.textContent = '←';
  backBtn.setAttribute('aria-label', 'Move ' + item.ticketId + ' back');
  backBtn.onclick = () => onMove(item.ticketId, -1);
  const fwdBtn = document.createElement('button');
  fwdBtn.type = 'button';
  fwdBtn.className = 'mini-btn';
  fwdBtn.textContent = '→';
  fwdBtn.setAttribute('aria-label', 'Advance ' + item.ticketId);
  fwdBtn.onclick = () => onMove(item.ticketId, 1);
  actions.appendChild(backBtn);
  actions.appendChild(fwdBtn);
  foot.appendChild(owner);
  foot.appendChild(actions);
  card.appendChild(top);
  card.appendChild(body);
  card.appendChild(foot);
  return card;
}

export function render${P}Board(boardEl: HTMLElement | null, summaryEl: HTMLElement | null, items: ${T}[], filterMode: string, wipLimit: number, onMove: (id: string, delta: number) => void): void {
  if (!boardEl) {
    return;
  }
  boardEl.innerHTML = '';
  const visible = filter${P}Items(items, filterMode);
  visible.sort((a, b) => priorityWeightFor${P}(b.priority) - priorityWeightFor${P}(a.priority));
  let totalWeight = 0;
  for (const v of visible) {
    totalWeight += v.effort;
  }
  if (summaryEl) {
    summaryEl.textContent = String(visible.length) + ' active · ' + String(totalWeight) + ' pts · Filter: ' + filterMode;
  }
  for (let s = 0; s < 3; s += 1) {
    const col = document.createElement('section');
    col.className = 'kanban-col';
    col.setAttribute('data-stage', String(s));
    const stats = compute${P}StageStats(visible, s, wipLimit);
    col.appendChild(render${P}ColumnHeader(stats, wipLimit));
    const list = document.createElement('div');
    list.className = 'col-cards';
    for (const item of visible) {
      if (item.stageIdx === s) {
        list.appendChild(render${P}CardNode(item, onMove));
      }
    }
    col.appendChild(list);
    boardEl.appendChild(col);
  }
}
`;

  const mainTs = `import type { ${T} } from './types';
import { build${P}Card, clearCompleted${P}s, move${P}Stage } from './logic';
import { render${P}Board } from './ui';

const boardState: { items: ${T}[]; filterMode: string; wipLimit: number; seq: number } = {
  items: ${JSON.stringify(spec.seed)},
  filterMode: 'all',
  wipLimit: ${spec.wipLimit},
  seq: ${spec.seed.length + 1},
};

export function refresh${P}View(): void {
  const boardEl = document.getElementById('kanban-board');
  const summaryEl = document.getElementById('board-summary');
  render${P}Board(boardEl, summaryEl, boardState.items, boardState.filterMode, boardState.wipLimit, handleMove${P});
}

export function handleMove${P}(ticketId: string, delta: number): void {
  move${P}Stage(boardState.items, ticketId, delta);
  refresh${P}View();
}

export function handleAdd${P}(event: Event): void {
  event.preventDefault();
  const titleEl = document.getElementById('new-card-title') as HTMLInputElement | null;
  const prioEl = document.getElementById('new-card-priority') as HTMLSelectElement | null;
  const effortEl = document.getElementById('new-card-effort') as HTMLInputElement | null;
  const card = build${P}Card(titleEl ? titleEl.value : '', prioEl ? prioEl.value : 'normal', Number(effortEl ? effortEl.value : 3), boardState.seq);
  boardState.seq += 1;
  boardState.items.push(card);
  if (titleEl) {
    titleEl.value = '';
  }
  refresh${P}View();
}

export function handleFilter${P}Change(mode: string): void {
  boardState.filterMode = mode;
  refresh${P}View();
}

export function handleClearDone${P}s(): void {
  boardState.items = clearCompleted${P}s(boardState.items);
  refresh${P}View();
}

export function boot${P}Board(): void {
  const form = document.getElementById('add-card-form');
  if (form) {
    form.addEventListener('submit', handleAdd${P});
  }
  const allBtn = document.getElementById('filter-all-btn');
  if (allBtn) {
    allBtn.addEventListener('click', () => handleFilter${P}Change('all'));
  }
  const highBtn = document.getElementById('filter-high-btn');
  if (highBtn) {
    highBtn.addEventListener('click', () => handleFilter${P}Change('high'));
  }
  const urgentBtn = document.getElementById('filter-urgent-btn');
  if (urgentBtn) {
    urgentBtn.addEventListener('click', () => handleFilter${P}Change('urgent'));
  }
  const clearBtn = document.getElementById('clear-done-btn');
  if (clearBtn) {
    clearBtn.addEventListener('click', handleClearDone${P}s);
  }
  refresh${P}View();
}

boot${P}Board();
`;

  const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${spec.title}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 12px 14px; font-family: system-ui, -apple-system, sans-serif; background: ${c.bg}; color: ${c.text}; }
    header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; border-bottom: 2px solid ${c.accent}; padding-bottom: 6px; }
    h1 { margin: 0; font-size: 16px; color: ${c.accent}; }
    #board-summary { font-size: 11px; font-weight: 600; background: ${c.surfaceAlt}; border: 1px solid ${c.border}; padding: 3px 9px; border-radius: 999px; }
    .controls { display: flex; gap: 6px; margin-bottom: 10px; align-items: center; flex-wrap: wrap; }
    form { display: flex; gap: 6px; flex: 1; }
    input, select { padding: 5px 8px; border-radius: 5px; border: 1px solid ${c.border}; background: ${c.surface}; color: ${c.text}; font-size: 11.5px; }
    input[type="text"] { flex: 1; }
    button { padding: 5px 9px; border-radius: 5px; border: none; background: ${c.accent}; color: #fff; font-weight: 600; font-size: 11px; cursor: pointer; }
    button.pill { background: ${c.surfaceAlt}; color: ${c.text}; border: 1px solid ${c.border}; }
    .board { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
    .kanban-col { background: ${c.surfaceAlt}; border: 1px solid ${c.border}; border-radius: 8px; padding: 7px; min-height: 255px; }
    .col-head { font-size: 11px; font-weight: 700; margin-bottom: 7px; padding-bottom: 4px; border-bottom: 1px solid ${c.border}; }
    .col-head.wip-alert { color: ${c.danger}; }
    .col-cards { display: flex; flex-direction: column; gap: 6px; }
    .kanban-card { background: ${c.surface}; border: 1px solid ${c.border}; border-left: 3px solid ${c.accent}; border-radius: 6px; padding: 6px 8px; }
    .kanban-card.prio-urgent { border-left-color: ${c.danger}; }
    .card-top { font-size: 10px; color: ${c.muted}; font-weight: 600; }
    .card-title { font-size: 12px; font-weight: 600; margin: 3px 0 5px; }
    .card-foot { display: flex; justify-content: space-between; align-items: center; font-size: 10.5px; color: ${c.muted}; }
    .card-actions { display: flex; gap: 4px; }
    .mini-btn { padding: 2px 6px; font-size: 10px; }
  </style>
</head>
<body>
  <header>
    <h1>${spec.heading}</h1>
    <div id="board-summary">Loading board...</div>
  </header>
  <div class="controls">
    <form id="add-card-form">
      <input id="new-card-title" type="text" placeholder="Add ${spec.noun.toLowerCase()} title..." aria-label="New ${spec.noun} Title" />
      <select id="new-card-priority" aria-label="${spec.noun} Priority">
        <option value="normal">Normal</option>
        <option value="high">High</option>
        <option value="urgent">Urgent</option>
      </select>
      <input id="new-card-effort" type="number" value="3" style="width:46px" aria-label="${spec.noun} Effort" />
      <button id="add-card-btn" type="submit" aria-label="Add ${spec.noun}">Add ${spec.noun}</button>
    </form>
    <button id="filter-all-btn" class="pill" type="button" aria-label="Show All">All</button>
    <button id="filter-high-btn" class="pill" type="button" aria-label="Filter High Priority">High</button>
    <button id="filter-urgent-btn" class="pill" type="button" aria-label="Filter Urgent">Urgent</button>
    <button id="clear-done-btn" class="pill" type="button" aria-label="Clear Completed">Clear Done</button>
  </div>
  <main id="kanban-board" class="board"></main>
  <script type="module" src="./app.min.js"></script>
</body>
</html>`;

  return {typesTs, logicTs, uiTs, mainTs, indexHtml, readySelector: '.kanban-card'};
}

// ============================================================================
// FAMILY 2: SVG / CANVAS INTERACTIVE EDITORS & VISUALIZERS (8 domains)
// ============================================================================
const CANVAS_SPECS = [
  {
    id: 'v2-canvas-circuit-bench', family: 'canvas', title: 'Logic Gate Circuit Bench', heading: 'Digital Circuit Schematic',
    nodeType: 'CircuitNode', vpType: 'CanvasViewport', prefix: 'circuit', noun: 'Gate',
    theme: {dark: true, accent: '#38bdf8', bg: '#091526', surface: '#10223b'},
    seed: [
      {nodeId: 'G1', label: 'CLK_IN', kind: 'rect', x: 60, y: 70, size: 32, color: '#38bdf8'},
      {nodeId: 'G2', label: 'AND_0', kind: 'circle', x: 180, y: 110, size: 30, color: '#22d3ee'},
      {nodeId: 'G3', label: 'MUX_OUT', kind: 'rect', x: 310, y: 85, size: 34, color: '#34d399'},
    ],
  },
  {
    id: 'v2-canvas-floorplan-cad', family: 'canvas', title: 'Studio Floorplan CAD', heading: 'Architectural Room Planner',
    nodeType: 'RoomFixture', vpType: 'DraftingViewport', prefix: 'floor', noun: 'Fixture',
    theme: {dark: false, accent: '#2563eb', bg: '#f8fafc', surface: '#ffffff'},
    seed: [
      {nodeId: 'F1', label: 'Worktable', kind: 'rect', x: 80, y: 65, size: 36, color: '#2563eb'},
      {nodeId: 'F2', label: 'Drafting Lamp', kind: 'circle', x: 210, y: 120, size: 28, color: '#f59e0b'},
      {nodeId: 'F3', label: 'Bookshelf', kind: 'rect', x: 320, y: 75, size: 34, color: '#475569'},
    ],
  },
  {
    id: 'v2-canvas-cloud-topology', family: 'canvas', title: 'Cloud VPC Topology', heading: 'Multi-AZ Network Graph',
    nodeType: 'ServiceNode', vpType: 'GraphViewport', prefix: 'vpc', noun: 'Service',
    theme: {dark: true, accent: '#06b6d4', bg: '#0c1222', surface: '#172038'},
    seed: [
      {nodeId: 'N1', label: 'Edge ALB', kind: 'rect', x: 55, y: 95, size: 34, color: '#06b6d4'},
      {nodeId: 'N2', label: 'Auth API', kind: 'circle', x: 185, y: 65, size: 30, color: '#818cf8'},
      {nodeId: 'N3', label: 'Primary DB', kind: 'rect', x: 310, y: 125, size: 34, color: '#34d399'},
    ],
  },
  {
    id: 'v2-canvas-state-machine', family: 'canvas', title: 'Finite Automaton Studio', heading: 'DFA State Transition Editor',
    nodeType: 'AutomatonState', vpType: 'AutomatonViewport', prefix: 'dfa', noun: 'State',
    theme: {dark: true, accent: '#10b981', bg: '#111827', surface: '#1f2937'},
    seed: [
      {nodeId: 'Q0', label: 'Start q0', kind: 'circle', x: 75, y: 115, size: 30, color: '#10b981'},
      {nodeId: 'Q1', label: 'Scan q1', kind: 'circle', x: 195, y: 75, size: 30, color: '#3b82f6'},
      {nodeId: 'Q2', label: 'Accept q2', kind: 'circle', x: 315, y: 120, size: 32, color: '#f59e0b'},
    ],
  },
  {
    id: 'v2-canvas-garden-beds', family: 'canvas', title: 'Permaculture Plot Planner', heading: 'Raised Garden Bed Layout',
    nodeType: 'GardenBed', vpType: 'PlotViewport', prefix: 'plot', noun: 'Bed',
    theme: {dark: false, accent: '#15803d', bg: '#f7fee7', surface: '#ffffff'},
    seed: [
      {nodeId: 'B1', label: 'Tomatoes', kind: 'rect', x: 70, y: 75, size: 36, color: '#dc2626'},
      {nodeId: 'B2', label: 'Basil Herb', kind: 'circle', x: 195, y: 125, size: 28, color: '#16a34a'},
      {nodeId: 'B3', label: 'Compost', kind: 'rect', x: 315, y: 80, size: 34, color: '#a16207'},
    ],
  },
  {
    id: 'v2-canvas-stage-lighting', family: 'canvas', title: 'Stage Lighting Rig Plot', heading: 'Mainstage DMX Truss Plot',
    nodeType: 'FixtureLamp', vpType: 'RigViewport', prefix: 'rig', noun: 'Lamp',
    theme: {dark: true, accent: '#f59e0b', bg: '#13111c', surface: '#201c2d'},
    seed: [
      {nodeId: 'L1', label: 'Spot Left', kind: 'circle', x: 80, y: 70, size: 28, color: '#f59e0b'},
      {nodeId: 'L2', label: 'Key Wash', kind: 'circle', x: 200, y: 110, size: 32, color: '#ec4899'},
      {nodeId: 'L3', label: 'Back Strobe', kind: 'rect', x: 315, y: 75, size: 30, color: '#38bdf8'},
    ],
  },
  {
    id: 'v2-canvas-mindmap-canvas', family: 'canvas', title: 'Concept Mindmap Canvas', heading: 'Product Discovery Map',
    nodeType: 'IdeaBubble', vpType: 'MapViewport', prefix: 'idea', noun: 'Concept',
    theme: {dark: false, accent: '#e11d48', bg: '#fffbeb', surface: '#ffffff'},
    seed: [
      {nodeId: 'M1', label: 'Core Thesis', kind: 'circle', x: 190, y: 105, size: 34, color: '#e11d48'},
      {nodeId: 'M2', label: 'User Study', kind: 'rect', x: 65, y: 65, size: 30, color: '#0284c7'},
      {nodeId: 'M3', label: 'Prototype', kind: 'rect', x: 315, y: 135, size: 30, color: '#7c3aed'},
    ],
  },
  {
    id: 'v2-canvas-pipeline-dag', family: 'canvas', title: 'ETL Dataflow DAG Studio', heading: 'Warehouse Transform DAG',
    nodeType: 'TransformOp', vpType: 'DagViewport', prefix: 'dag', noun: 'Operator',
    theme: {dark: true, accent: '#818cf8', bg: '#0f172a', surface: '#1e293b'},
    seed: [
      {nodeId: 'OP1', label: 'Ingest S3', kind: 'rect', x: 60, y: 95, size: 34, color: '#818cf8'},
      {nodeId: 'OP2', label: 'Dedupe Join', kind: 'circle', x: 195, y: 80, size: 30, color: '#38bdf8'},
      {nodeId: 'OP3', label: 'Parquet Sink', kind: 'rect', x: 320, y: 115, size: 34, color: '#10b981'},
    ],
  },
];

function generateCanvasApp(spec) {
  const N = spec.nodeType;
  const V = spec.vpType;
  const P = cap(spec.prefix);
  const c = themeCss(spec.theme);

  const typesTs = `export interface ${N} {
  nodeId: string;
  label: string;
  kind: string;
  x: number;
  y: number;
  size: number;
  color: string;
}

export interface ${V} {
  zoomPct: number;
  showGrid: boolean;
  activeTool: string;
  selectedId: string;
}
`;

  const logicTs = `import type { ${N}, ${V} } from './types';

export function snap${P}Coord(val: number, showGrid: boolean): number {
  const clamped = Math.max(24, Math.min(380, Math.round(val)));
  return showGrid ? Math.round(clamped / 20) * 20 : clamped;
}

export function create${P}Node(seq: number, kind: string, showGrid: boolean): ${N} {
  const rawX = 60 + ((seq * 53) % 280);
  const rawY = 50 + ((seq * 37) % 160);
  return {
    nodeId: 'N' + String(seq),
    label: '${spec.noun} ' + String(seq),
    kind: kind || 'rect',
    x: snap${P}Coord(rawX, showGrid),
    y: snap${P}Coord(rawY, showGrid),
    size: 32,
    color: '${spec.theme.accent}',
  };
}

export function clone${P}Nodes(nodes: ${N}[]): ${N}[] {
  const out: ${N}[] = [];
  for (const n of nodes) {
    out.push({
      nodeId: n.nodeId,
      label: n.label,
      kind: n.kind,
      x: n.x,
      y: n.y,
      size: n.size,
      color: n.color,
    });
  }
  return out;
}

export function find${P}Node(nodes: ${N}[], nodeId: string): ${N} | null {
  for (const n of nodes) {
    if (n.nodeId === nodeId) {
      return n;
    }
  }
  return null;
}

export function update${P}NodeProps(nodes: ${N}[], nodeId: string, label: string, x: number, y: number, showGrid: boolean): boolean {
  const target = find${P}Node(nodes, nodeId);
  if (!target) {
    return false;
  }
  target.label = String(label || '').trim() || target.label;
  target.x = snap${P}Coord(x, showGrid);
  target.y = snap${P}Coord(y, showGrid);
  return true;
}

export function adjust${P}Zoom(vp: ${V}, delta: number): number {
  const next = Math.max(50, Math.min(200, vp.zoomPct + delta));
  vp.zoomPct = next;
  return next;
}
`;

  const uiTs = `import type { ${N}, ${V} } from './types';
import { find${P}Node } from './logic';

const SVG_NS = 'http://www.w3.org/2000/svg';

export function render${P}Stage(svgEl: SVGSVGElement | null, nodes: ${N}[], vp: ${V}, onSelect: (id: string) => void): void {
  if (!svgEl) {
    return;
  }
  svgEl.innerHTML = '';
  if (vp.showGrid) {
    for (let gx = 20; gx < 420; gx += 20) {
      const line = document.createElementNS(SVG_NS, 'line');
      line.setAttribute('x1', String(gx));
      line.setAttribute('y1', '0');
      line.setAttribute('x2', String(gx));
      line.setAttribute('y2', '240');
      line.setAttribute('stroke', '${c.border}');
      line.setAttribute('stroke-opacity', '0.35');
      svgEl.appendChild(line);
    }
  }
  for (let i = 0; i < nodes.length - 1; i += 1) {
    const a = nodes[i];
    const b = nodes[i + 1];
    const edge = document.createElementNS(SVG_NS, 'line');
    edge.setAttribute('x1', String(a.x));
    edge.setAttribute('y1', String(a.y));
    edge.setAttribute('x2', String(b.x));
    edge.setAttribute('y2', String(b.y));
    edge.setAttribute('stroke', '${c.muted}');
    edge.setAttribute('stroke-width', '2');
    svgEl.appendChild(edge);
  }
  for (const n of nodes) {
    const g = document.createElementNS(SVG_NS, 'g');
    g.setAttribute('data-node-id', n.nodeId);
    g.style.cursor = 'pointer';
    g.onclick = () => onSelect(n.nodeId);
    const isSel = n.nodeId === vp.selectedId;
    if (n.kind === 'circle') {
      const circ = document.createElementNS(SVG_NS, 'circle');
      circ.setAttribute('cx', String(n.x));
      circ.setAttribute('cy', String(n.y));
      circ.setAttribute('r', String(Math.round(n.size / 2)));
      circ.setAttribute('fill', n.color);
      circ.setAttribute('stroke', isSel ? '#ffffff' : '${c.border}');
      circ.setAttribute('stroke-width', isSel ? '3' : '1.5');
      g.appendChild(circ);
    } else {
      const rect = document.createElementNS(SVG_NS, 'rect');
      rect.setAttribute('x', String(n.x - Math.round(n.size / 2)));
      rect.setAttribute('y', String(n.y - Math.round(n.size / 2)));
      rect.setAttribute('width', String(n.size));
      rect.setAttribute('height', String(n.size));
      rect.setAttribute('rx', '6');
      rect.setAttribute('fill', n.color);
      rect.setAttribute('stroke', isSel ? '#ffffff' : '${c.border}');
      rect.setAttribute('stroke-width', isSel ? '3' : '1.5');
      g.appendChild(rect);
    }
    const txt = document.createElementNS(SVG_NS, 'text');
    txt.setAttribute('x', String(n.x));
    txt.setAttribute('y', String(n.y + Math.round(n.size / 2) + 14));
    txt.setAttribute('text-anchor', 'middle');
    txt.setAttribute('fill', '${c.text}');
    txt.setAttribute('font-size', '10');
    txt.textContent = n.label;
    g.appendChild(txt);
    svgEl.appendChild(g);
  }
}

export function render${P}Inspector(nodes: ${N}[], vp: ${V}): void {
  const statusEl = document.getElementById('canvas-status');
  const labelInput = document.getElementById('insp-label') as HTMLInputElement | null;
  const xInput = document.getElementById('insp-x') as HTMLInputElement | null;
  const yInput = document.getElementById('insp-y') as HTMLInputElement | null;
  const sel = find${P}Node(nodes, vp.selectedId);
  if (statusEl) {
    statusEl.textContent = String(nodes.length) + ' shapes · Zoom ' + String(vp.zoomPct) + '% · Tool: ' + vp.activeTool;
  }
  if (sel && labelInput && xInput && yInput) {
    labelInput.value = sel.label;
    xInput.value = String(sel.x);
    yInput.value = String(sel.y);
  }
}
`;

  const mainTs = `import type { ${N}, ${V} } from './types';
import { adjust${P}Zoom, clone${P}Nodes, create${P}Node, update${P}NodeProps } from './logic';
import { render${P}Inspector, render${P}Stage } from './ui';

const studio: { nodes: ${N}[]; undoStack: ${N}[][]; redoStack: ${N}[][]; vp: ${V}; seq: number } = {
  nodes: ${JSON.stringify(spec.seed)},
  undoStack: [],
  redoStack: [],
  vp: { zoomPct: 100, showGrid: true, activeTool: 'select', selectedId: '${spec.seed[0].nodeId}' },
  seq: ${spec.seed.length + 1},
};

export function refresh${P}Studio(): void {
  const svgEl = document.getElementById('editor-stage') as SVGSVGElement | null;
  render${P}Stage(svgEl, studio.nodes, studio.vp, handleSelect${P}Node);
  render${P}Inspector(studio.nodes, studio.vp);
}

export function handleSelect${P}Node(nodeId: string): void {
  studio.vp.selectedId = nodeId;
  refresh${P}Studio();
}

export function handleAdd${P}Shape(kind: string): void {
  studio.undoStack.push(clone${P}Nodes(studio.nodes));
  studio.redoStack = [];
  const next = create${P}Node(studio.seq, kind, studio.vp.showGrid);
  studio.seq += 1;
  studio.nodes.push(next);
  studio.vp.selectedId = next.nodeId;
  studio.vp.activeTool = 'add-' + kind;
  refresh${P}Studio();
}

export function handleApply${P}Inspector(event: Event): void {
  event.preventDefault();
  const labelEl = document.getElementById('insp-label') as HTMLInputElement | null;
  const xEl = document.getElementById('insp-x') as HTMLInputElement | null;
  const yEl = document.getElementById('insp-y') as HTMLInputElement | null;
  studio.undoStack.push(clone${P}Nodes(studio.nodes));
  studio.redoStack = [];
  update${P}NodeProps(studio.nodes, studio.vp.selectedId, labelEl ? labelEl.value : '', Number(xEl ? xEl.value : 100), Number(yEl ? yEl.value : 100), studio.vp.showGrid);
  refresh${P}Studio();
}

export function handleToggle${P}Grid(): void {
  studio.vp.showGrid = !studio.vp.showGrid;
  refresh${P}Studio();
}

export function handle${P}Zoom(delta: number): void {
  adjust${P}Zoom(studio.vp, delta);
  refresh${P}Studio();
}

export function handleUndo${P}Action(): void {
  const prev = studio.undoStack.pop();
  if (prev) {
    studio.redoStack.push(clone${P}Nodes(studio.nodes));
    studio.nodes = prev;
    refresh${P}Studio();
  }
}

export function handleRedo${P}Action(): void {
  const next = studio.redoStack.pop();
  if (next) {
    studio.undoStack.push(clone${P}Nodes(studio.nodes));
    studio.nodes = next;
    refresh${P}Studio();
  }
}

export function boot${P}Studio(): void {
  const addRect = document.getElementById('tool-add-rect');
  if (addRect) {
    addRect.addEventListener('click', () => handleAdd${P}Shape('rect'));
  }
  const addCirc = document.getElementById('tool-add-circle');
  if (addCirc) {
    addCirc.addEventListener('click', () => handleAdd${P}Shape('circle'));
  }
  const gridBtn = document.getElementById('tool-grid-btn');
  if (gridBtn) {
    gridBtn.addEventListener('click', handleToggle${P}Grid);
  }
  const zin = document.getElementById('tool-zoom-in');
  if (zin) {
    zin.addEventListener('click', () => handle${P}Zoom(10));
  }
  const zout = document.getElementById('tool-zoom-out');
  if (zout) {
    zout.addEventListener('click', () => handle${P}Zoom(-10));
  }
  const undoBtn = document.getElementById('tool-undo-btn');
  if (undoBtn) {
    undoBtn.addEventListener('click', handleUndo${P}Action);
  }
  const redoBtn = document.getElementById('tool-redo-btn');
  if (redoBtn) {
    redoBtn.addEventListener('click', handleRedo${P}Action);
  }
  const inspForm = document.getElementById('inspector-form');
  if (inspForm) {
    inspForm.addEventListener('submit', handleApply${P}Inspector);
  }
  refresh${P}Studio();
}

boot${P}Studio();
`;

  const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${spec.title}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 10px 12px; font-family: system-ui, -apple-system, sans-serif; background: ${c.bg}; color: ${c.text}; }
    header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
    h1 { margin: 0; font-size: 15px; color: ${c.accent}; }
    #canvas-status { font-size: 11px; color: ${c.muted}; }
    .toolbar { display: flex; gap: 5px; margin-bottom: 8px; flex-wrap: wrap; }
    button { padding: 4px 8px; border-radius: 5px; border: 1px solid ${c.border}; background: ${c.surface}; color: ${c.text}; font-size: 11px; font-weight: 600; cursor: pointer; }
    button.primary { background: ${c.accent}; color: #fff; border-color: ${c.accent}; }
    .workspace { display: grid; grid-template-columns: 1fr 175px; gap: 10px; }
    .stage-wrap { background: ${c.surface}; border: 1px solid ${c.border}; border-radius: 8px; padding: 4px; }
    svg { width: 100%; height: 245px; display: block; }
    .inspector { background: ${c.surface}; border: 1px solid ${c.border}; border-radius: 8px; padding: 10px; display: flex; flex-direction: column; gap: 7px; }
    .inspector h2 { margin: 0 0 2px; font-size: 12px; color: ${c.accent}; }
    label { font-size: 10.5px; color: ${c.muted}; display: flex; flex-direction: column; gap: 3px; }
    input { padding: 5px 7px; border-radius: 5px; border: 1px solid ${c.border}; background: ${c.surfaceAlt}; color: ${c.text}; font-size: 11.5px; }
  </style>
</head>
<body>
  <header>
    <h1>${spec.heading}</h1>
    <div id="canvas-status">Loading canvas...</div>
  </header>
  <div class="toolbar">
    <button id="tool-add-rect" class="primary" type="button" aria-label="Add Box ${spec.noun}">+ Box ${spec.noun}</button>
    <button id="tool-add-circle" class="primary" type="button" aria-label="Add Circle ${spec.noun}">+ Node</button>
    <button id="tool-grid-btn" type="button" aria-label="Toggle Snap Grid">Snap Grid</button>
    <button id="tool-zoom-in" type="button" aria-label="Zoom In">Zoom +</button>
    <button id="tool-zoom-out" type="button" aria-label="Zoom Out">Zoom -</button>
    <button id="tool-undo-btn" type="button" aria-label="Undo Edit">Undo</button>
    <button id="tool-redo-btn" type="button" aria-label="Redo Edit">Redo</button>
  </div>
  <div class="workspace">
    <div class="stage-wrap">
      <svg id="editor-stage" viewBox="0 0 420 240" aria-label="${spec.heading} canvas"></svg>
    </div>
    <form id="inspector-form" class="inspector">
      <h2>${spec.noun} Inspector</h2>
      <label>Label<input id="insp-label" type="text" aria-label="Selected ${spec.noun} Label" /></label>
      <label>X Position<input id="insp-x" type="number" aria-label="X Coordinate" /></label>
      <label>Y Position<input id="insp-y" type="number" aria-label="Y Coordinate" /></label>
      <button id="insp-apply-btn" class="primary" type="submit" aria-label="Apply Inspector Changes">Apply</button>
    </form>
  </div>
  <script type="module" src="./app.min.js"></script>
</body>
</html>`;

  return {typesTs, logicTs, uiTs, mainTs, indexHtml, readySelector: '#editor-stage g'};
}

// ============================================================================
// FAMILY 3: ANALYTICS DASHBOARDS & KPI LEDGERS (8 domains)
// ============================================================================
const ANALYTICS_SPECS = [
  {
    id: 'v2-analytics-saas-mrr', family: 'analytics', title: 'SaaS MRR Ledger', heading: 'Recurring Revenue Analytics',
    recType: 'RevenueEntry', kpiType: 'RevenueKpi', prefix: 'revenue', unit: '$', threshold: 4500,
    theme: {dark: false, accent: '#2563eb', bg: '#f8fafc', surface: '#ffffff'},
    seed: [
      {recId: 'R1', category: 'Enterprise', periodDays: 7, amount: 6400, baseline: 5800},
      {recId: 'R2', category: 'Pro Team', periodDays: 7, amount: 3900, baseline: 3600},
      {recId: 'R3', category: 'Usage Addon', periodDays: 30, amount: 5200, baseline: 4100},
      {recId: 'R4', category: 'Enterprise', periodDays: 90, amount: 7100, baseline: 6500},
    ],
  },
  {
    id: 'v2-analytics-solar-grid', family: 'analytics', title: 'Solar Microgrid Console', heading: 'Microgrid Yield Telemetry',
    recType: 'GridReading', kpiType: 'GridKpi', prefix: 'grid', unit: 'kWh', threshold: 320,
    theme: {dark: true, accent: '#f59e0b', bg: '#111827', surface: '#1f2937'},
    seed: [
      {recId: 'SG1', category: 'Array North', periodDays: 7, amount: 410, baseline: 380},
      {recId: 'SG2', category: 'Array South', periodDays: 7, amount: 295, baseline: 310},
      {recId: 'SG3', category: 'Battery Bank', periodDays: 30, amount: 360, baseline: 300},
      {recId: 'SG4', category: 'Array North', periodDays: 90, amount: 440, baseline: 390},
    ],
  },
  {
    id: 'v2-analytics-api-latency', family: 'analytics', title: 'API P99 Latency Console', heading: 'Gateway Latency Telemetry',
    recType: 'EndpointMetric', kpiType: 'LatencyKpi', prefix: 'latency', unit: 'ms', threshold: 180,
    theme: {dark: true, accent: '#10b981', bg: '#090d16', surface: '#131c2e'},
    seed: [
      {recId: 'EP1', category: 'Checkout', periodDays: 7, amount: 215, baseline: 140},
      {recId: 'EP2', category: 'Search', periodDays: 7, amount: 145, baseline: 130},
      {recId: 'EP3', category: 'Auth', periodDays: 30, amount: 192, baseline: 120},
      {recId: 'EP4', category: 'Search', periodDays: 90, amount: 168, baseline: 150},
    ],
  },
  {
    id: 'v2-analytics-clinic-ops', family: 'analytics', title: 'Clinic Throughput Ledger', heading: 'Outpatient Intake Metrics',
    recType: 'ClinicMetric', kpiType: 'ClinicKpi', prefix: 'clinic', unit: 'pts', threshold: 85,
    theme: {dark: false, accent: '#0891b2', bg: '#ecfeff', surface: '#ffffff'},
    seed: [
      {recId: 'CL1', category: 'Cardiology', periodDays: 7, amount: 94, baseline: 80},
      {recId: 'CL2', category: 'Pediatrics', periodDays: 7, amount: 78, baseline: 75},
      {recId: 'CL3', category: 'Imaging', periodDays: 30, amount: 112, baseline: 90},
      {recId: 'CL4', category: 'Cardiology', periodDays: 90, amount: 88, baseline: 82},
    ],
  },
  {
    id: 'v2-analytics-carbon-audit', family: 'analytics', title: 'Fleet Carbon Audit', heading: 'Scope-1 Fleet Emissions',
    recType: 'EmissionLog', kpiType: 'CarbonKpi', prefix: 'carbon', unit: 'kg', threshold: 500,
    theme: {dark: false, accent: '#15803d', bg: '#f0fdf4', surface: '#ffffff'},
    seed: [
      {recId: 'CB1', category: 'Long Haul', periodDays: 7, amount: 620, baseline: 580},
      {recId: 'CB2', category: 'City Vans', periodDays: 7, amount: 340, baseline: 390},
      {recId: 'CB3', category: 'Cold Chain', periodDays: 30, amount: 540, baseline: 490},
      {recId: 'CB4', category: 'City Vans', periodDays: 90, amount: 410, baseline: 430},
    ],
  },
  {
    id: 'v2-analytics-ad-funnel', family: 'analytics', title: 'Campaign Attribution Hub', heading: 'Paid Acquisition Spend',
    recType: 'ChannelSpend', kpiType: 'FunnelKpi', prefix: 'funnel', unit: '$', threshold: 1200,
    theme: {dark: true, accent: '#d946ef', bg: '#181024', surface: '#261a38'},
    seed: [
      {recId: 'AD1', category: 'Search SEM', periodDays: 7, amount: 1450, baseline: 1200},
      {recId: 'AD2', category: 'Podcasts', periodDays: 7, amount: 920, baseline: 900},
      {recId: 'AD3', category: 'Newsletter', periodDays: 30, amount: 1310, baseline: 1050},
      {recId: 'AD4', category: 'Search SEM', periodDays: 90, amount: 1580, baseline: 1400},
    ],
  },
  {
    id: 'v2-analytics-water-reservoir', family: 'analytics', title: 'Watershed Flow Telemetry', heading: 'Basin Inflow & Reserves',
    recType: 'BasinSample', kpiType: 'HydroKpi', prefix: 'hydro', unit: 'cfs', threshold: 250,
    theme: {dark: true, accent: '#0284c7', bg: '#081b2d', surface: '#102a43'},
    seed: [
      {recId: 'HY1', category: 'North Fork', periodDays: 7, amount: 285, baseline: 240},
      {recId: 'HY2', category: 'East Weir', periodDays: 7, amount: 190, baseline: 210},
      {recId: 'HY3', category: 'Spillway', periodDays: 30, amount: 310, baseline: 260},
      {recId: 'HY4', category: 'North Fork', periodDays: 90, amount: 265, baseline: 245},
    ],
  },
  {
    id: 'v2-analytics-warehouse-sla', family: 'analytics', title: 'Fulfillment SLA Scorecard', heading: 'Pack & Dispatch SLA',
    recType: 'HubScorecard', kpiType: 'SlaKpi', prefix: 'sla', unit: 'ord', threshold: 700,
    theme: {dark: false, accent: '#ea580c', bg: '#fff7ed', surface: '#ffffff'},
    seed: [
      {recId: 'WH1', category: 'Midwest Hub', periodDays: 7, amount: 810, baseline: 720},
      {recId: 'WH2', category: 'West Coast', periodDays: 7, amount: 640, baseline: 680},
      {recId: 'WH3', category: 'Northeast', periodDays: 30, amount: 760, baseline: 700},
      {recId: 'WH4', category: 'Midwest Hub', periodDays: 90, amount: 850, baseline: 790},
    ],
  },
];

function generateAnalyticsApp(spec) {
  const R = spec.recType;
  const K = spec.kpiType;
  const P = cap(spec.prefix);
  const c = themeCss(spec.theme);

  const typesTs = `export interface ${R} {
  recId: string;
  category: string;
  periodDays: number;
  amount: number;
  baseline: number;
}

export interface ${K} {
  totalAmount: number;
  meanAmount: number;
  alertCount: number;
  recordCount: number;
}
`;

  const logicTs = `import type { ${R}, ${K} } from './types';

export function filter${P}ByWindow(records: ${R}[], windowDays: number): ${R}[] {
  const out: ${R}[] = [];
  for (const r of records) {
    if (r.periodDays <= windowDays) {
      out.push(r);
    }
  }
  return out;
}

export function compute${P}Kpi(records: ${R}[], threshold: number): ${K} {
  let total = 0;
  let alerts = 0;
  for (const r of records) {
    total += r.amount;
    if (r.amount >= threshold) {
      alerts += 1;
    }
  }
  const mean = records.length > 0 ? Math.round(total / records.length) : 0;
  return {
    totalAmount: total,
    meanAmount: mean,
    alertCount: alerts,
    recordCount: records.length,
  };
}

export function group${P}ByCategory(records: ${R}[]): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const r of records) {
    totals[r.category] = (totals[r.category] || 0) + r.amount;
  }
  return totals;
}

export function format${P}Csv(records: ${R}[]): string {
  const lines: string[] = ['id,category,days,amount,baseline'];
  for (const r of records) {
    lines.push(r.recId + ',' + r.category + ',' + String(r.periodDays) + ',' + String(r.amount) + ',' + String(r.baseline));
  }
  return lines.join('\\n');
}

export function sparklinePointsFor${P}(records: ${R}[]): string {
  if (records.length === 0) {
    return '0,40 160,40';
  }
  let maxVal = 1;
  for (const r of records) {
    if (r.amount > maxVal) {
      maxVal = r.amount;
    }
  }
  const pts: string[] = [];
  for (let i = 0; i < records.length; i += 1) {
    const x = records.length > 1 ? Math.round((i / (records.length - 1)) * 160) : 80;
    const y = Math.round(44 - (records[i].amount / maxVal) * 36);
    pts.push(String(x) + ',' + String(y));
  }
  return pts.join(' ');
}
`;

  const uiTs = `import type { ${R}, ${K} } from './types';
import { group${P}ByCategory, sparklinePointsFor${P} } from './logic';

export function render${P}KpiCards(kpi: ${K}): void {
  const tEl = document.getElementById('kpi-total');
  const mEl = document.getElementById('kpi-mean');
  const aEl = document.getElementById('kpi-alerts');
  if (tEl) {
    tEl.textContent = String(kpi.totalAmount) + ' ${spec.unit}';
  }
  if (mEl) {
    mEl.textContent = String(kpi.meanAmount) + ' ${spec.unit}';
  }
  if (aEl) {
    aEl.textContent = String(kpi.alertCount) + ' / ' + String(kpi.recordCount);
  }
}

export function render${P}Breakdown(barsEl: HTMLElement | null, sparkEl: SVGPolylineElement | null, records: ${R}[]): void {
  if (sparkEl) {
    sparkEl.setAttribute('points', sparklinePointsFor${P}(records));
  }
  if (!barsEl) {
    return;
  }
  barsEl.innerHTML = '';
  const grouped = group${P}ByCategory(records);
  let maxSum = 1;
  for (const val of Object.values(grouped)) {
    if (val > maxSum) {
      maxSum = val;
    }
  }
  for (const [cat, sum] of Object.entries(grouped)) {
    const row = document.createElement('div');
    row.className = 'bar-row';
    const pct = Math.round((sum / maxSum) * 100);
    row.innerHTML = '<span>' + cat + '</span><div class="bar-track"><div class="bar-fill" style="width:' + String(pct) + '%"></div></div><strong>' + String(sum) + '</strong>';
    barsEl.appendChild(row);
  }
}

export function render${P}Ledger(listEl: HTMLElement | null, records: ${R}[], threshold: number): void {
  if (!listEl) {
    return;
  }
  listEl.innerHTML = '';
  for (const r of records) {
    const li = document.createElement('li');
    const isAlert = r.amount >= threshold;
    li.className = isAlert ? 'ledger-row alert' : 'ledger-row';
    const delta = r.amount - r.baseline;
    const sign = delta >= 0 ? '+' : '';
    li.textContent = r.recId + ' · ' + r.category + ' (' + String(r.periodDays) + 'd): ' + String(r.amount) + ' ${spec.unit} (' + sign + String(delta) + ' vs base)';
    listEl.appendChild(li);
  }
}
`;

  const mainTs = `import type { ${R} } from './types';
import { compute${P}Kpi, filter${P}ByWindow, format${P}Csv } from './logic';
import { render${P}Breakdown, render${P}KpiCards, render${P}Ledger } from './ui';

const dashState: { records: ${R}[]; windowDays: number; threshold: number } = {
  records: ${JSON.stringify(spec.seed)},
  windowDays: 90,
  threshold: ${spec.threshold},
};

export function refresh${P}Dashboard(): void {
  const visible = filter${P}ByWindow(dashState.records, dashState.windowDays);
  const kpi = compute${P}Kpi(visible, dashState.threshold);
  render${P}KpiCards(kpi);
  render${P}Breakdown(document.getElementById('category-bars'), document.getElementById('sparkline-poly') as SVGPolylineElement | null, visible);
  render${P}Ledger(document.getElementById('ledger-list'), visible, dashState.threshold);
}

export function handle${P}WindowSwitch(days: number): void {
  dashState.windowDays = days;
  refresh${P}Dashboard();
}

export function handle${P}ThresholdInput(event: Event): void {
  const input = event.target as HTMLInputElement | null;
  if (input) {
    dashState.threshold = Math.max(1, Number(input.value) || 1);
    refresh${P}Dashboard();
  }
}

export function handle${P}ExportCsv(): void {
  const visible = filter${P}ByWindow(dashState.records, dashState.windowDays);
  const outEl = document.getElementById('csv-preview');
  if (outEl) {
    outEl.textContent = format${P}Csv(visible);
  }
}

export function boot${P}Analytics(): void {
  const b7 = document.getElementById('range-7d-btn');
  if (b7) {
    b7.addEventListener('click', () => handle${P}WindowSwitch(7));
  }
  const b30 = document.getElementById('range-30d-btn');
  if (b30) {
    b30.addEventListener('click', () => handle${P}WindowSwitch(30));
  }
  const b90 = document.getElementById('range-90d-btn');
  if (b90) {
    b90.addEventListener('click', () => handle${P}WindowSwitch(90));
  }
  const thresh = document.getElementById('threshold-input');
  if (thresh) {
    thresh.addEventListener('change', handle${P}ThresholdInput);
  }
  const expBtn = document.getElementById('export-csv-btn');
  if (expBtn) {
    expBtn.addEventListener('click', handle${P}ExportCsv);
  }
  refresh${P}Dashboard();
}

boot${P}Analytics();
`;

  const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${spec.title}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 12px 14px; font-family: system-ui, -apple-system, sans-serif; background: ${c.bg}; color: ${c.text}; }
    header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; }
    h1 { margin: 0; font-size: 16px; color: ${c.accent}; }
    .range-bar { display: flex; gap: 5px; align-items: center; }
    button { padding: 4px 9px; border-radius: 5px; border: 1px solid ${c.border}; background: ${c.surface}; color: ${c.text}; font-size: 11px; font-weight: 600; cursor: pointer; }
    button.primary { background: ${c.accent}; color: #fff; border-color: ${c.accent}; }
    input { width: 68px; padding: 4px 6px; border-radius: 5px; border: 1px solid ${c.border}; background: ${c.surface}; color: ${c.text}; font-size: 11px; }
    .kpi-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-bottom: 10px; }
    .kpi-card { background: ${c.surface}; border: 1px solid ${c.border}; border-radius: 8px; padding: 8px 10px; }
    .kpi-label { font-size: 10px; color: ${c.muted}; text-transform: uppercase; letter-spacing: 0.04em; }
    .kpi-val { font-size: 17px; font-weight: 700; margin-top: 3px; color: ${c.accent}; }
    .mid { display: grid; grid-template-columns: 1fr 185px; gap: 10px; margin-bottom: 10px; }
    .panel { background: ${c.surface}; border: 1px solid ${c.border}; border-radius: 8px; padding: 9px 10px; }
    .panel h2 { margin: 0 0 6px; font-size: 11.5px; color: ${c.muted}; }
    .bar-row { display: grid; grid-template-columns: 82px 1fr 44px; align-items: center; gap: 6px; font-size: 11px; margin-bottom: 5px; }
    .bar-track { height: 8px; background: ${c.surfaceAlt}; border-radius: 99px; overflow: hidden; }
    .bar-fill { height: 100%; background: ${c.accent}; }
    ul { list-style: none; padding: 0; margin: 0; display: grid; gap: 5px; }
    li.ledger-row { background: ${c.surface}; border: 1px solid ${c.border}; border-radius: 6px; padding: 5px 9px; font-size: 11.5px; }
    li.ledger-row.alert { border-left: 3px solid ${c.danger}; }
    #csv-preview { font-size: 9.5px; color: ${c.muted}; margin-top: 5px; white-space: pre; overflow: hidden; max-height: 28px; }
  </style>
</head>
<body>
  <header>
    <h1>${spec.heading}</h1>
    <div class="range-bar">
      <button id="range-7d-btn" type="button" aria-label="Last 7 Days">7D</button>
      <button id="range-30d-btn" type="button" aria-label="Last 30 Days">30D</button>
      <button id="range-90d-btn" class="primary" type="button" aria-label="Last 90 Days">90D</button>
      <input id="threshold-input" type="number" value="${spec.threshold}" aria-label="Alert Threshold" />
      <button id="export-csv-btn" class="primary" type="button" aria-label="Export CSV">CSV</button>
    </div>
  </header>
  <section class="kpi-grid">
    <div class="kpi-card"><div class="kpi-label">Total</div><div id="kpi-total" class="kpi-val">--</div></div>
    <div class="kpi-card"><div class="kpi-label">Average</div><div id="kpi-mean" class="kpi-val">--</div></div>
    <div class="kpi-card"><div class="kpi-label">Threshold Alerts</div><div id="kpi-alerts" class="kpi-val">--</div></div>
  </section>
  <section class="mid">
    <div class="panel"><h2>Category Breakdown</h2><div id="category-bars"></div></div>
    <div class="panel"><h2>Trend Sparkline</h2><svg viewBox="0 0 160 50" style="width:100%;height:54px"><polyline id="sparkline-poly" fill="none" stroke="${c.accent}" stroke-width="2.5" points="0,40 160,10" /></svg><div id="csv-preview"></div></div>
  </section>
  <ul id="ledger-list"></ul>
  <script type="module" src="./app.min.js"></script>
</body>
</html>`;

  return {typesTs, logicTs, uiTs, mainTs, indexHtml, readySelector: '#ledger-list li'};
}

// ============================================================================
// FAMILY 4: MULTI-STEP FORMS / WIZARDS / CALCULATORS (8 domains)
// ============================================================================
const WIZARD_SPECS = [
  {
    id: 'v2-wizard-mortgage-calc', family: 'wizard', title: 'Mortgage Escrow Wizard', heading: 'Home Mortgage Estimator',
    inType: 'LoanScenario', outType: 'LoanBreakdown', prefix: 'loan', unitLabel: 'Principal ($k)', durationLabel: 'Term (yrs)', rateLabel: 'APR %',
    theme: {dark: false, accent: '#1e3a8a', bg: '#f8fafc', surface: '#ffffff'},
    defaults: {planName: 'Fixed 30Y', units: 420, duration: 30, unitRate: 6, includeBuffer: true},
    presets: [{name: 'Starter 15Y', units: 280, duration: 15, unitRate: 5}, {name: 'Standard 30Y', units: 420, duration: 30, unitRate: 6}, {name: 'Jumbo 30Y', units: 780, duration: 30, unitRate: 7}],
  },
  {
    id: 'v2-wizard-cloud-sizing', family: 'wizard', title: 'GPU Cluster Sizing Wizard', heading: 'Training Cluster Estimator',
    inType: 'ClusterSpec', outType: 'ClusterCost', prefix: 'cluster', unitLabel: 'GPU Nodes', durationLabel: 'Run Hours', rateLabel: '$/Node-Hr',
    theme: {dark: true, accent: '#8b5cf6', bg: '#0f1020', surface: '#1b1d36'},
    defaults: {planName: 'H100-8x', units: 4, duration: 48, unitRate: 28, includeBuffer: true},
    presets: [{name: 'Dev Single', units: 1, duration: 12, unitRate: 18}, {name: 'Mid Train', units: 4, duration: 48, unitRate: 28}, {name: 'Full Cluster', units: 16, duration: 96, unitRate: 32}],
  },
  {
    id: 'v2-wizard-catering-quote', family: 'wizard', title: 'Event Catering Wizard', heading: 'Banquet Catering Quote',
    inType: 'CateringPlan', outType: 'CateringQuote', prefix: 'catering', unitLabel: 'Guest Count', durationLabel: 'Courses', rateLabel: '$/Plate',
    theme: {dark: false, accent: '#c2410c', bg: '#fffbeb', surface: '#ffffff'},
    defaults: {planName: 'Seasonal Plated', units: 85, duration: 3, unitRate: 24, includeBuffer: true},
    presets: [{name: 'Cocktail', units: 40, duration: 2, unitRate: 18}, {name: 'Plated Gala', units: 85, duration: 3, unitRate: 24}, {name: 'Grand Banquet', units: 180, duration: 4, unitRate: 32}],
  },
  {
    id: 'v2-wizard-solar-roi', family: 'wizard', title: 'Rooftop Solar Payback', heading: 'PV Array ROI Calculator',
    inType: 'SolarQuote', outType: 'SolarBreakdown', prefix: 'solar', unitLabel: 'Panels', durationLabel: 'Sun Hrs/Day', rateLabel: '$/Panel',
    theme: {dark: false, accent: '#059669', bg: '#ecfdf5', surface: '#ffffff'},
    defaults: {planName: '9.6kW Roof', units: 24, duration: 5, unitRate: 180, includeBuffer: false},
    presets: [{name: 'Small 5kW', units: 12, duration: 5, unitRate: 170}, {name: 'Home 9.6kW', units: 24, duration: 5, unitRate: 180}, {name: 'Estate 16kW', units: 40, duration: 6, unitRate: 175}],
  },
  {
    id: 'v2-wizard-freight-tariff', family: 'wizard', title: 'Customs Tariff Wizard', heading: 'Container Duty Calculator',
    inType: 'TariffQuote', outType: 'TariffSummary', prefix: 'tariff', unitLabel: 'Pallets', durationLabel: 'Transit Days', rateLabel: '$/Pallet',
    theme: {dark: true, accent: '#f59e0b', bg: '#111827', surface: '#1f2937'},
    defaults: {planName: 'FCL Pacific', units: 18, duration: 14, unitRate: 145, includeBuffer: true},
    presets: [{name: 'LCL Express', units: 6, duration: 8, unitRate: 190}, {name: 'FCL Standard', units: 18, duration: 14, unitRate: 145}, {name: 'Bulk Charter', units: 42, duration: 21, unitRate: 120}],
  },
  {
    id: 'v2-wizard-print-estimator', family: 'wizard', title: 'Book Print-Run Estimator', heading: 'Offset Press Quote Wizard',
    inType: 'PrintJobSpec', outType: 'PrintBreakdown', prefix: 'print', unitLabel: 'Copies (x10)', durationLabel: 'Signatures', rateLabel: '$/Batch',
    theme: {dark: false, accent: '#881337', bg: '#fdf2f8', surface: '#ffffff'},
    defaults: {planName: 'Smyth Hardcover', units: 50, duration: 12, unitRate: 14, includeBuffer: true},
    presets: [{name: 'Zine Run', units: 20, duration: 4, unitRate: 10}, {name: 'Trade Paper', units: 50, duration: 12, unitRate: 14}, {name: 'Art Monograph', units: 120, duration: 16, unitRate: 22}],
  },
  {
    id: 'v2-wizard-conference-budget', family: 'wizard', title: 'Tech Summit Planner', heading: 'Conference Budget Wizard',
    inType: 'SummitBudget', outType: 'SummitTotals', prefix: 'summit', unitLabel: 'Attendees', durationLabel: 'Event Days', rateLabel: '$/Day-Pass',
    theme: {dark: false, accent: '#4338ca', bg: '#eef2ff', surface: '#ffffff'},
    defaults: {planName: 'Regional DevConf', units: 220, duration: 2, unitRate: 45, includeBuffer: true},
    presets: [{name: 'Workshop', units: 60, duration: 1, unitRate: 35}, {name: 'Regional Conf', units: 220, duration: 2, unitRate: 45}, {name: 'Global Summit', units: 600, duration: 3, unitRate: 58}],
  },
  {
    id: 'v2-wizard-insurance-quote', family: 'wizard', title: 'Fleet Policy Wizard', heading: 'Commercial Fleet Underwriter',
    inType: 'PolicyDraft', outType: 'PolicyTotals', prefix: 'policy', unitLabel: 'Vehicles', durationLabel: 'Policy Months', rateLabel: '$/Veh-Mo',
    theme: {dark: true, accent: '#14b8a6', bg: '#0c1618', surface: '#16272b'},
    defaults: {planName: 'Regional Delivery', units: 12, duration: 12, unitRate: 110, includeBuffer: true},
    presets: [{name: 'Local Courier', units: 5, duration: 6, unitRate: 95}, {name: 'Regional Fleet', units: 12, duration: 12, unitRate: 110}, {name: 'National Line', units: 30, duration: 12, unitRate: 125}],
  },
];

function generateWizardApp(spec) {
  const I = spec.inType;
  const O = spec.outType;
  const P = cap(spec.prefix);
  const c = themeCss(spec.theme);

  const typesTs = `export interface ${I} {
  planName: string;
  units: number;
  duration: number;
  unitRate: number;
  includeBuffer: boolean;
}

export interface ${O} {
  subtotal: number;
  bufferFee: number;
  taxAmount: number;
  grandTotal: number;
  valid: boolean;
}
`;

  const logicTs = `import type { ${I}, ${O} } from './types';

export function validate${P}Input(input: ${I}): string {
  let err = '';
  if (!input.planName || input.planName.trim().length < 2) {
    err = 'Plan name must be at least 2 characters';
  } else if (input.units <= 0 || input.duration <= 0) {
    err = 'Units and duration must be positive';
  } else if (input.unitRate <= 0) {
    err = 'Rate must be greater than zero';
  }
  return err;
}

export function compute${P}Breakdown(input: ${I}): ${O} {
  const err = validate${P}Input(input);
  const subtotal = Math.round(input.units * input.duration * input.unitRate);
  const bufferFee = input.includeBuffer ? Math.round(subtotal * 0.12) : 0;
  const taxAmount = Math.round((subtotal + bufferFee) * 0.08);
  return {
    subtotal: subtotal,
    bufferFee: bufferFee,
    taxAmount: taxAmount,
    grandTotal: subtotal + bufferFee + taxAmount,
    valid: err.length === 0,
  };
}

export function apply${P}Preset(target: ${I}, name: string, units: number, duration: number, rate: number): void {
  target.planName = name;
  target.units = units;
  target.duration = duration;
  target.unitRate = rate;
}

export function clamp${P}Step(step: number): number {
  return Math.max(1, Math.min(3, step));
}

export function format${P}Money(amount: number): string {
  return '$' + String(Math.round(amount));
}
`;

  const uiTs = `import type { ${I}, ${O} } from './types';
import { format${P}Money, validate${P}Input } from './logic';

export function render${P}Stepper(activeStep: number): void {
  for (let s = 1; s <= 3; s += 1) {
    const pill = document.getElementById('step-pill-' + String(s));
    if (pill) {
      pill.className = s === activeStep ? 'step-pill active' : 'step-pill';
    }
    const pane = document.getElementById('step-pane-' + String(s));
    if (pane) {
      pane.style.display = s === activeStep ? 'flex' : 'none';
    }
  }
}

export function render${P}Summary(input: ${I}, out: ${O}): void {
  const errEl = document.getElementById('wizard-error');
  const errMsg = validate${P}Input(input);
  if (errEl) {
    errEl.textContent = errMsg || 'Configuration valid · Ready for step review';
    errEl.className = errMsg ? 'banner err' : 'banner ok';
  }
  const subEl = document.getElementById('sum-subtotal');
  const bufEl = document.getElementById('sum-buffer');
  const taxEl = document.getElementById('sum-tax');
  const totEl = document.getElementById('sum-total');
  const revEl = document.getElementById('review-summary');
  if (subEl) {
    subEl.textContent = format${P}Money(out.subtotal);
  }
  if (bufEl) {
    bufEl.textContent = format${P}Money(out.bufferFee);
  }
  if (taxEl) {
    taxEl.textContent = format${P}Money(out.taxAmount);
  }
  if (totEl) {
    totEl.textContent = format${P}Money(out.grandTotal);
  }
  if (revEl) {
    revEl.textContent = input.planName + ' · ' + String(input.units) + ' × ' + String(input.duration) + ' @ ' + String(input.unitRate);
  }
}

export function sync${P}FormFields(input: ${I}): void {
  const nEl = document.getElementById('inp-plan') as HTMLInputElement | null;
  const uEl = document.getElementById('inp-units') as HTMLInputElement | null;
  const dEl = document.getElementById('inp-duration') as HTMLInputElement | null;
  const rEl = document.getElementById('inp-rate') as HTMLInputElement | null;
  const bEl = document.getElementById('inp-buffer') as HTMLInputElement | null;
  if (nEl) {
    nEl.value = input.planName;
  }
  if (uEl) {
    uEl.value = String(input.units);
  }
  if (dEl) {
    dEl.value = String(input.duration);
  }
  if (rEl) {
    rEl.value = String(input.unitRate);
  }
  if (bEl) {
    bEl.checked = input.includeBuffer;
  }
}
`;

  const mainTs = `import type { ${I} } from './types';
import { apply${P}Preset, clamp${P}Step, compute${P}Breakdown } from './logic';
import { render${P}Stepper, render${P}Summary, sync${P}FormFields } from './ui';

const PRESETS = ${JSON.stringify(spec.presets)};

const wizState: { step: number; input: ${I} } = {
  step: 1,
  input: ${JSON.stringify(spec.defaults)},
};

export function refresh${P}Wizard(): void {
  render${P}Stepper(wizState.step);
  const out = compute${P}Breakdown(wizState.input);
  render${P}Summary(wizState.input, out);
}

export function handle${P}StepChange(delta: number): void {
  wizState.step = clamp${P}Step(wizState.step + delta);
  refresh${P}Wizard();
}

export function handle${P}FieldUpdate(): void {
  const nEl = document.getElementById('inp-plan') as HTMLInputElement | null;
  const uEl = document.getElementById('inp-units') as HTMLInputElement | null;
  const dEl = document.getElementById('inp-duration') as HTMLInputElement | null;
  const rEl = document.getElementById('inp-rate') as HTMLInputElement | null;
  const bEl = document.getElementById('inp-buffer') as HTMLInputElement | null;
  if (nEl) {
    wizState.input.planName = nEl.value;
  }
  if (uEl) {
    wizState.input.units = Number(uEl.value) || 0;
  }
  if (dEl) {
    wizState.input.duration = Number(dEl.value) || 0;
  }
  if (rEl) {
    wizState.input.unitRate = Number(rEl.value) || 0;
  }
  if (bEl) {
    wizState.input.includeBuffer = bEl.checked;
  }
  refresh${P}Wizard();
}

export function handle${P}PresetSelect(idx: number): void {
  const p = PRESETS[idx];
  if (p) {
    apply${P}Preset(wizState.input, p.name, p.units, p.duration, p.unitRate);
    sync${P}FormFields(wizState.input);
    refresh${P}Wizard();
  }
}

export function boot${P}Wizard(): void {
  const form = document.getElementById('wizard-form');
  if (form) {
    form.addEventListener('input', handle${P}FieldUpdate);
    form.addEventListener('change', handle${P}FieldUpdate);
  }
  const prevBtn = document.getElementById('wiz-prev-btn');
  if (prevBtn) {
    prevBtn.addEventListener('click', () => handle${P}StepChange(-1));
  }
  const nextBtn = document.getElementById('wiz-next-btn');
  if (nextBtn) {
    nextBtn.addEventListener('click', () => handle${P}StepChange(1));
  }
  for (let i = 0; i < 3; i += 1) {
    const pBtn = document.getElementById('preset-btn-' + String(i));
    if (pBtn) {
      pBtn.addEventListener('click', () => handle${P}PresetSelect(i));
    }
  }
  sync${P}FormFields(wizState.input);
  refresh${P}Wizard();
}

boot${P}Wizard();
`;

  const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${spec.title}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 12px 14px; font-family: system-ui, -apple-system, sans-serif; background: ${c.bg}; color: ${c.text}; }
    header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 9px; }
    h1 { margin: 0; font-size: 16px; color: ${c.accent}; }
    .presets { display: flex; gap: 5px; }
    button { padding: 5px 9px; border-radius: 5px; border: 1px solid ${c.border}; background: ${c.surface}; color: ${c.text}; font-size: 11px; font-weight: 600; cursor: pointer; }
    button.primary { background: ${c.accent}; color: #fff; border-color: ${c.accent}; }
    .steps { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; margin-bottom: 9px; }
    .step-pill { background: ${c.surfaceAlt}; border: 1px solid ${c.border}; border-radius: 6px; padding: 5px 8px; font-size: 11px; font-weight: 600; text-align: center; }
    .step-pill.active { background: ${c.accent}; color: #fff; border-color: ${c.accent}; }
    .banner { font-size: 11px; padding: 5px 9px; border-radius: 6px; margin-bottom: 9px; }
    .banner.ok { background: ${c.surfaceAlt}; color: ${c.ok}; border: 1px solid ${c.border}; }
    .banner.err { background: #fee2e2; color: ${c.danger}; }
    .grid { display: grid; grid-template-columns: 1fr 205px; gap: 10px; }
    .card { background: ${c.surface}; border: 1px solid ${c.border}; border-radius: 8px; padding: 11px; }
    .pane { display: flex; flex-direction: column; gap: 8px; min-height: 155px; }
    label { font-size: 11px; color: ${c.muted}; display: flex; flex-direction: column; gap: 3px; }
    input[type="text"], input[type="number"] { padding: 6px 8px; border-radius: 5px; border: 1px solid ${c.border}; background: ${c.surfaceAlt}; color: ${c.text}; font-size: 12px; }
    .row { display: flex; justify-content: space-between; font-size: 12px; padding: 4px 0; border-bottom: 1px dashed ${c.border}; }
    .total { display: flex; justify-content: space-between; font-size: 15px; font-weight: 700; color: ${c.accent}; padding-top: 8px; }
    .nav { display: flex; justify-content: space-between; margin-top: 10px; }
  </style>
</head>
<body>
  <header>
    <h1>${spec.heading}</h1>
    <div class="presets">
      <button id="preset-btn-0" type="button" aria-label="Apply ${spec.presets[0].name}">${spec.presets[0].name}</button>
      <button id="preset-btn-1" type="button" aria-label="Apply ${spec.presets[1].name}">${spec.presets[1].name}</button>
      <button id="preset-btn-2" type="button" aria-label="Apply ${spec.presets[2].name}">${spec.presets[2].name}</button>
    </div>
  </header>
  <div class="steps">
    <div id="step-pill-1" class="step-pill active">1. Parameters</div>
    <div id="step-pill-2" class="step-pill">2. Options & Rate</div>
    <div id="step-pill-3" class="step-pill">3. Review Quote</div>
  </div>
  <div id="wizard-error" class="banner ok">Loading...</div>
  <div class="grid">
    <form id="wizard-form" class="card">
      <div id="step-pane-1" class="pane">
        <label>Scenario Name<input id="inp-plan" type="text" aria-label="Scenario Name" /></label>
        <label>${spec.unitLabel}<input id="inp-units" type="number" aria-label="${spec.unitLabel}" /></label>
        <label>${spec.durationLabel}<input id="inp-duration" type="number" aria-label="${spec.durationLabel}" /></label>
      </div>
      <div id="step-pane-2" class="pane" style="display:none">
        <label>${spec.rateLabel}<input id="inp-rate" type="number" aria-label="${spec.rateLabel}" /></label>
        <label style="flex-direction:row;align-items:center;gap:6px"><input id="inp-buffer" type="checkbox" aria-label="Include 12% Contingency Buffer" /> Include 12% Contingency Buffer</label>
      </div>
      <div id="step-pane-3" class="pane" style="display:none">
        <div id="review-summary" style="font-size:12px;font-weight:600"></div>
      </div>
      <div class="nav">
        <button id="wiz-prev-btn" type="button" aria-label="Previous Step">← Previous</button>
        <button id="wiz-next-btn" class="primary" type="button" aria-label="Next Step">Next Step →</button>
      </div>
    </form>
    <aside class="card">
      <div class="row"><span>Subtotal</span><strong id="sum-subtotal">$0</strong></div>
      <div class="row"><span>Contingency</span><strong id="sum-buffer">$0</strong></div>
      <div class="row"><span>Estimated Tax</span><strong id="sum-tax">$0</strong></div>
      <div class="total"><span>Total</span><span id="sum-total">$0</span></div>
    </aside>
  </div>
  <script type="module" src="./app.min.js"></script>
</body>
</html>`;

  return {typesTs, logicTs, uiTs, mainTs, indexHtml, readySelector: '#sum-total'};
}

// ============================================================================
// FAMILY 5: SORTABLE / FILTERABLE DATA TABLES & INVENTORY CONSOLES (8 domains)
// ============================================================================
const TABLE_SPECS = [
  {
    id: 'v2-table-pharmacy-dispensary', family: 'table', title: 'Clinical Pharmacy Stock', heading: 'Dispensary Lot Inventory',
    rowType: 'MedicationLot', queryType: 'InventoryQuery', prefix: 'lot', noun: 'Lot',
    theme: {dark: false, accent: '#0d9488', bg: '#f0fdfa', surface: '#ffffff'},
    seed: [
      {rowId: 'RX-10', title: 'Amoxicillin 500mg', category: 'Antibiotic', qty: 42, unitPrice: 18, status: 'active'},
      {rowId: 'RX-11', title: 'Lisinopril 10mg', category: 'Cardiac', qty: 14, unitPrice: 12, status: 'low'},
      {rowId: 'RX-12', title: 'Metformin 850mg', category: 'Endocrine', qty: 65, unitPrice: 9, status: 'active'},
      {rowId: 'RX-13', title: 'Albuterol Inhaler', category: 'Respiratory', qty: 8, unitPrice: 44, status: 'low'},
      {rowId: 'RX-14', title: 'Omeprazole 20mg', category: 'GI Care', qty: 30, unitPrice: 15, status: 'active'},
    ],
  },
  {
    id: 'v2-table-library-catalog', family: 'table', title: 'University Archive Catalog', heading: 'Special Collections Registry',
    rowType: 'ArchiveVolume', queryType: 'CatalogQuery', prefix: 'volume', noun: 'Volume',
    theme: {dark: false, accent: '#1e3a8a', bg: '#fafaf9', surface: '#ffffff'},
    seed: [
      {rowId: 'ARC-01', title: 'Principia 1726 Folio', category: 'Physics', qty: 2, unitPrice: 950, status: 'active'},
      {rowId: 'ARC-02', title: 'Mercator Sea Atlas', category: 'Cartography', qty: 1, unitPrice: 780, status: 'low'},
      {rowId: 'ARC-03', title: 'Botanical Plates Vol 3', category: 'Biology', qty: 4, unitPrice: 420, status: 'active'},
      {rowId: 'ARC-04', title: 'Euclid Elements Latin', category: 'Math', qty: 1, unitPrice: 890, status: 'low'},
      {rowId: 'ARC-05', title: 'Astronomia Nova', category: 'Astronomy', qty: 3, unitPrice: 610, status: 'active'},
    ],
  },
  {
    id: 'v2-table-server-fleet', family: 'table', title: 'Bare-Metal Fleet Console', heading: 'Rack Compute Host Table',
    rowType: 'HostMachine', queryType: 'FleetQuery', prefix: 'host', noun: 'Host',
    theme: {dark: true, accent: '#22c55e', bg: '#090d12', surface: '#111827'},
    seed: [
      {rowId: 'SRV-01', title: 'us-west-gpu-01', category: 'GPU', qty: 8, unitPrice: 420, status: 'active'},
      {rowId: 'SRV-02', title: 'us-west-db-04', category: 'Storage', qty: 2, unitPrice: 310, status: 'low'},
      {rowId: 'SRV-03', title: 'eu-cent-web-12', category: 'Compute', qty: 16, unitPrice: 180, status: 'active'},
      {rowId: 'SRV-04', title: 'ap-east-edge-03', category: 'Edge', qty: 4, unitPrice: 140, status: 'low'},
      {rowId: 'SRV-05', title: 'us-east-gpu-09', category: 'GPU', qty: 8, unitPrice: 420, status: 'active'},
    ],
  },
  {
    id: 'v2-table-botanical-seeds', family: 'table', title: 'Heirloom Seed Bank', heading: 'Cold-Vault Seed Inventory',
    rowType: 'SeedBatch', queryType: 'SeedQuery', prefix: 'seed', noun: 'Batch',
    theme: {dark: false, accent: '#4d7c0f', bg: '#f7fee7', surface: '#ffffff'},
    seed: [
      {rowId: 'SD-201', title: 'Cherokee Purple Tomato', category: 'Nightshade', qty: 84, unitPrice: 4, status: 'active'},
      {rowId: 'SD-202', title: 'Lacinato Kale', category: 'Brassica', qty: 19, unitPrice: 3, status: 'low'},
      {rowId: 'SD-203', title: 'Scarlet Runner Bean', category: 'Legume', qty: 52, unitPrice: 5, status: 'active'},
      {rowId: 'SD-204', title: 'Golden Beetroot', category: 'Root', qty: 11, unitPrice: 4, status: 'low'},
      {rowId: 'SD-205', title: 'Genovese Sweet Basil', category: 'Herb', qty: 63, unitPrice: 3, status: 'active'},
    ],
  },
  {
    id: 'v2-table-vinyl-records', family: 'table', title: 'Vinyl Pressing Ledger', heading: 'Boutique Record Stock',
    rowType: 'VinylPressing', queryType: 'RecordQuery', prefix: 'vinyl', noun: 'Pressing',
    theme: {dark: true, accent: '#f59e0b', bg: '#18181b', surface: '#27272a'},
    seed: [
      {rowId: 'LP-77', title: 'Kind of Blue 180g', category: 'Jazz', qty: 9, unitPrice: 34, status: 'active'},
      {rowId: 'LP-78', title: 'Ambient 1 Airports', category: 'Electronic', qty: 3, unitPrice: 29, status: 'low'},
      {rowId: 'LP-79', title: 'Head Hunters Mono', category: 'Funk', qty: 14, unitPrice: 31, status: 'active'},
      {rowId: 'LP-80', title: 'Blue Train Tone Poet', category: 'Jazz', qty: 2, unitPrice: 38, status: 'low'},
      {rowId: 'LP-81', title: 'Disintegration 2LP', category: 'Alt Rock', qty: 11, unitPrice: 36, status: 'active'},
    ],
  },
  {
    id: 'v2-table-museum-artifacts', family: 'table', title: 'Museum Artifact Registry', heading: 'Curatorial Collection Ledger',
    rowType: 'ArtifactPiece', queryType: 'RegistryQuery', prefix: 'artifact', noun: 'Artifact',
    theme: {dark: false, accent: '#7e22ce', bg: '#faf5ff', surface: '#ffffff'},
    seed: [
      {rowId: 'MU-41', title: 'Astrolabe Brass 1610', category: 'Science', qty: 1, unitPrice: 1200, status: 'active'},
      {rowId: 'MU-42', title: 'Celadon Bowl Song', category: 'Ceramics', qty: 2, unitPrice: 880, status: 'active'},
      {rowId: 'MU-43', title: 'Silk Loom Fragment', category: 'Textiles', qty: 1, unitPrice: 540, status: 'low'},
      {rowId: 'MU-44', title: 'Bronze Mirror Han', category: 'Metalwork', qty: 3, unitPrice: 710, status: 'active'},
      {rowId: 'MU-45', title: 'Woodblock Wave Print', category: 'Prints', qty: 2, unitPrice: 640, status: 'low'},
    ],
  },
  {
    id: 'v2-table-camera-rentals', family: 'table', title: 'Cinema Gear Rental Desk', heading: 'Camera & Lens Inventory',
    rowType: 'GearUnit', queryType: 'RentalQuery', prefix: 'gear', noun: 'Unit',
    theme: {dark: true, accent: '#e11d48', bg: '#141418', surface: '#22222a'},
    seed: [
      {rowId: 'CAM-1', title: 'Alexa Mini LF Body', category: 'Camera', qty: 3, unitPrice: 650, status: 'active'},
      {rowId: 'CAM-2', title: 'Cooke 35mm Prime', category: 'Lens', qty: 1, unitPrice: 220, status: 'low'},
      {rowId: 'CAM-3', title: 'Aputure 600d Pro', category: 'Lighting', qty: 6, unitPrice: 95, status: 'active'},
      {rowId: 'CAM-4', title: 'OConnor 2575D Head', category: 'Grip', qty: 2, unitPrice: 140, status: 'low'},
      {rowId: 'CAM-5', title: 'Teradek Bolt 4K', category: 'Video', qty: 5, unitPrice: 110, status: 'active'},
    ],
  },
  {
    id: 'v2-table-coffee-roastery', family: 'table', title: 'Green Coffee Lot Console', heading: 'Roastery Warehouse Lots',
    rowType: 'CoffeeLot', queryType: 'RoastQuery', prefix: 'coffee', noun: 'Lot',
    theme: {dark: false, accent: '#92400e', bg: '#fefce8', surface: '#ffffff'},
    seed: [
      {rowId: 'CF-09', title: 'Ethiopia Yirgacheffe', category: 'Washed', qty: 28, unitPrice: 14, status: 'active'},
      {rowId: 'CF-10', title: 'Colombia Huila Pink', category: 'Honey', qty: 7, unitPrice: 17, status: 'low'},
      {rowId: 'CF-11', title: 'Kenya Nyeri AA', category: 'Washed', qty: 19, unitPrice: 16, status: 'active'},
      {rowId: 'CF-12', title: 'Guatemala Antigua', category: 'Natural', qty: 5, unitPrice: 15, status: 'low'},
      {rowId: 'CF-13', title: 'Peru Cajamarca Org', category: 'Washed', qty: 34, unitPrice: 13, status: 'active'},
    ],
  },
];

function generateTableApp(spec) {
  const R = spec.rowType;
  const Q = spec.queryType;
  const P = cap(spec.prefix);
  const c = themeCss(spec.theme);

  const typesTs = `export interface ${R} {
  rowId: string;
  title: string;
  category: string;
  qty: number;
  unitPrice: number;
  status: string;
}

export interface ${Q} {
  searchText: string;
  statusFilter: string;
  sortField: string;
  sortAsc: boolean;
  pageIndex: number;
  pageSize: number;
}
`;

  const logicTs = `import type { ${R}, ${Q} } from './types';

export function filter${P}Rows(rows: ${R}[], query: ${Q}): ${R}[] {
  const needle = query.searchText.trim().toLowerCase();
  const out: ${R}[] = [];
  for (const row of rows) {
    const okStatus = query.statusFilter === 'all' || row.status === query.statusFilter;
    const okSearch = needle.length === 0 || row.title.toLowerCase().includes(needle) || row.category.toLowerCase().includes(needle);
    if (okStatus && okSearch) {
      out.push(row);
    }
  }
  return out;
}

export function sort${P}Rows(rows: ${R}[], field: string, asc: boolean): ${R}[] {
  const copy = rows.slice();
  const dir = asc ? 1 : -1;
  copy.sort((a, b) => {
    if (field === 'qty') {
      return (a.qty - b.qty) * dir;
    }
    if (field === 'unitPrice') {
      return (a.unitPrice - b.unitPrice) * dir;
    }
    return a.title.localeCompare(b.title) * dir;
  });
  return copy;
}

export function paginate${P}Rows(rows: ${R}[], pageIndex: number, pageSize: number): ${R}[] {
  const start = Math.max(0, pageIndex) * pageSize;
  return rows.slice(start, start + pageSize);
}

export function applyBulkRestock${P}(rows: ${R}[], selectedIds: string[], bonusQty: number): number {
  let updated = 0;
  for (const row of rows) {
    if (selectedIds.includes(row.rowId)) {
      row.qty += bonusQty;
      row.status = 'active';
      updated += 1;
    }
  }
  return updated;
}

export function compute${P}InventoryValue(rows: ${R}[]): number {
  let total = 0;
  for (const row of rows) {
    total += row.qty * row.unitPrice;
  }
  return total;
}
`;

  const uiTs = `import type { ${R}, ${Q} } from './types';
import { compute${P}InventoryValue } from './logic';

export function render${P}TableBody(tbodyEl: HTMLElement | null, pageRows: ${R}[], selectedIds: string[], onToggle: (id: string) => void, onInspect: (id: string) => void): void {
  if (!tbodyEl) {
    return;
  }
  tbodyEl.innerHTML = '';
  for (const row of pageRows) {
    const tr = document.createElement('tr');
    tr.setAttribute('data-row-id', row.rowId);
    const tdChk = document.createElement('td');
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.checked = selectedIds.includes(row.rowId);
    chk.setAttribute('aria-label', 'Select ' + row.rowId);
    chk.onchange = () => onToggle(row.rowId);
    tdChk.appendChild(chk);

    const tdTitle = document.createElement('td');
    tdTitle.textContent = row.rowId + ' · ' + row.title;
    tdTitle.style.cursor = 'pointer';
    tdTitle.onclick = () => onInspect(row.rowId);

    const tdCat = document.createElement('td');
    tdCat.textContent = row.category;

    const tdQty = document.createElement('td');
    tdQty.textContent = String(row.qty);

    const tdPrice = document.createElement('td');
    tdPrice.textContent = '$' + String(row.unitPrice);

    const tdStat = document.createElement('td');
    tdStat.className = row.status === 'low' ? 'badge-low' : 'badge-ok';
    tdStat.textContent = row.status.toUpperCase();

    tr.appendChild(tdChk);
    tr.appendChild(tdTitle);
    tr.appendChild(tdCat);
    tr.appendChild(tdQty);
    tr.appendChild(tdPrice);
    tr.appendChild(tdStat);
    tbodyEl.appendChild(tr);
  }
}

export function render${P}Meta(filtered: ${R}[], query: ${Q}, selectedIds: string[], inspectedId: string): void {
  const valEl = document.getElementById('table-value-badge');
  const pageEl = document.getElementById('page-indicator');
  const drawerEl = document.getElementById('detail-drawer');
  const pages = Math.max(1, Math.ceil(filtered.length / query.pageSize));
  if (valEl) {
    valEl.textContent = String(filtered.length) + ' rows · Value $' + String(compute${P}InventoryValue(filtered)) + ' · ' + String(selectedIds.length) + ' selected';
  }
  if (pageEl) {
    pageEl.textContent = 'Page ' + String(query.pageIndex + 1) + ' / ' + String(pages);
  }
  if (drawerEl) {
    let found: ${R} | null = null;
    for (const r of filtered) {
      if (r.rowId === inspectedId) {
        found = r;
      }
    }
    drawerEl.textContent = found ? 'Inspecting ' + found.rowId + ': ' + found.title + ' (' + found.category + ', qty ' + String(found.qty) + ' @ $' + String(found.unitPrice) + ')' : 'Click any row title to inspect lot details';
  }
}
`;

  const mainTs = `import type { ${R}, ${Q} } from './types';
import { applyBulkRestock${P}, filter${P}Rows, paginate${P}Rows, sort${P}Rows } from './logic';
import { render${P}Meta, render${P}TableBody } from './ui';

const tblState: { rows: ${R}[]; query: ${Q}; selectedIds: string[]; inspectedId: string } = {
  rows: ${JSON.stringify(spec.seed)},
  query: { searchText: '', statusFilter: 'all', sortField: 'title', sortAsc: true, pageIndex: 0, pageSize: 4 },
  selectedIds: ['${spec.seed[1].rowId}'],
  inspectedId: '${spec.seed[0].rowId}',
};

export function refresh${P}Table(): void {
  const filtered = filter${P}Rows(tblState.rows, tblState.query);
  const sorted = sort${P}Rows(filtered, tblState.query.sortField, tblState.query.sortAsc);
  const pageRows = paginate${P}Rows(sorted, tblState.query.pageIndex, tblState.query.pageSize);
  render${P}TableBody(document.getElementById('catalog-tbody'), pageRows, tblState.selectedIds, handleToggle${P}Select, handleInspect${P}Row);
  render${P}Meta(sorted, tblState.query, tblState.selectedIds, tblState.inspectedId);
}

export function handleToggle${P}Select(rowId: string): void {
  const idx = tblState.selectedIds.indexOf(rowId);
  if (idx >= 0) {
    tblState.selectedIds.splice(idx, 1);
  } else {
    tblState.selectedIds.push(rowId);
  }
  refresh${P}Table();
}

export function handleInspect${P}Row(rowId: string): void {
  tblState.inspectedId = rowId;
  refresh${P}Table();
}

export function handle${P}SortClick(field: string): void {
  if (tblState.query.sortField === field) {
    tblState.query.sortAsc = !tblState.query.sortAsc;
  } else {
    tblState.query.sortField = field;
    tblState.query.sortAsc = true;
  }
  refresh${P}Table();
}

export function handle${P}SearchChange(event: Event): void {
  const input = event.target as HTMLInputElement | null;
  if (input) {
    tblState.query.searchText = input.value;
    tblState.query.pageIndex = 0;
    refresh${P}Table();
  }
}

export function handle${P}BulkRestock(): void {
  applyBulkRestock${P}(tblState.rows, tblState.selectedIds, 10);
  refresh${P}Table();
}

export function handle${P}PageStep(delta: number): void {
  const filtered = filter${P}Rows(tblState.rows, tblState.query);
  const maxPage = Math.max(0, Math.ceil(filtered.length / tblState.query.pageSize) - 1);
  tblState.query.pageIndex = Math.max(0, Math.min(maxPage, tblState.query.pageIndex + delta));
  refresh${P}Table();
}

export function boot${P}Table(): void {
  const searchEl = document.getElementById('table-search');
  if (searchEl) {
    searchEl.addEventListener('input', handle${P}SearchChange);
  }
  const restockBtn = document.getElementById('bulk-restock-btn');
  if (restockBtn) {
    restockBtn.addEventListener('click', handle${P}BulkRestock);
  }
  const sortTitle = document.getElementById('sort-title-btn');
  if (sortTitle) {
    sortTitle.addEventListener('click', () => handle${P}SortClick('title'));
  }
  const sortQty = document.getElementById('sort-qty-btn');
  if (sortQty) {
    sortQty.addEventListener('click', () => handle${P}SortClick('qty'));
  }
  const sortPrice = document.getElementById('sort-price-btn');
  if (sortPrice) {
    sortPrice.addEventListener('click', () => handle${P}SortClick('unitPrice'));
  }
  const prevBtn = document.getElementById('page-prev-btn');
  if (prevBtn) {
    prevBtn.addEventListener('click', () => handle${P}PageStep(-1));
  }
  const nextBtn = document.getElementById('page-next-btn');
  if (nextBtn) {
    nextBtn.addEventListener('click', () => handle${P}PageStep(1));
  }
  refresh${P}Table();
}

boot${P}Table();
`;

  const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${spec.title}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 11px 14px; font-family: system-ui, -apple-system, sans-serif; background: ${c.bg}; color: ${c.text}; }
    header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
    h1 { margin: 0; font-size: 16px; color: ${c.accent}; }
    #table-value-badge { font-size: 11px; font-weight: 600; color: ${c.muted}; }
    .toolbar { display: flex; gap: 6px; margin-bottom: 8px; }
    input[type="search"] { flex: 1; padding: 5px 8px; border-radius: 5px; border: 1px solid ${c.border}; background: ${c.surface}; color: ${c.text}; font-size: 12px; }
    button { padding: 5px 9px; border-radius: 5px; border: 1px solid ${c.border}; background: ${c.surface}; color: ${c.text}; font-size: 11px; font-weight: 600; cursor: pointer; }
    button.primary { background: ${c.accent}; color: #fff; border-color: ${c.accent}; }
    table { width: 100%; border-collapse: collapse; background: ${c.surface}; border: 1px solid ${c.border}; font-size: 11.5px; }
    th, td { padding: 6px 8px; border-bottom: 1px solid ${c.border}; text-align: left; }
    th { background: ${c.surfaceAlt}; font-size: 10.5px; text-transform: uppercase; }
    .badge-low { color: ${c.danger}; font-weight: 700; }
    .badge-ok { color: ${c.ok}; font-weight: 700; }
    .footer { display: flex; justify-content: space-between; align-items: center; margin-top: 8px; font-size: 11px; }
    #detail-drawer { margin-top: 8px; background: ${c.surfaceAlt}; border: 1px solid ${c.border}; border-left: 3px solid ${c.accent}; border-radius: 6px; padding: 7px 10px; font-size: 11.5px; }
  </style>
</head>
<body>
  <header>
    <h1>${spec.heading}</h1>
    <div id="table-value-badge">Loading...</div>
  </header>
  <div class="toolbar">
    <input id="table-search" type="search" placeholder="Search ${spec.noun.toLowerCase()}s by name or category..." aria-label="Search Inventory" />
    <button id="bulk-restock-btn" class="primary" type="button" aria-label="Restock Selected">Restock Selected (+10)</button>
  </div>
  <table>
    <thead>
      <tr>
        <th style="width:26px"></th>
        <th><button id="sort-title-btn" type="button" aria-label="Sort by Name">Item ↕</button></th>
        <th>Category</th>
        <th><button id="sort-qty-btn" type="button" aria-label="Sort by Quantity">Qty ↕</button></th>
        <th><button id="sort-price-btn" type="button" aria-label="Sort by Price">Price ↕</button></th>
        <th>Status</th>
      </tr>
    </thead>
    <tbody id="catalog-tbody"></tbody>
  </table>
  <div class="footer">
    <span id="page-indicator">Page 1 / 1</span>
    <div>
      <button id="page-prev-btn" type="button" aria-label="Previous Page">Prev</button>
      <button id="page-next-btn" type="button" aria-label="Next Page">Next</button>
    </div>
  </div>
  <div id="detail-drawer"></div>
  <script type="module" src="./app.min.js"></script>
</body>
</html>`;

  return {typesTs, logicTs, uiTs, mainTs, indexHtml, readySelector: '#catalog-tbody tr'};
}

// ============================================================================
// FAMILY 6: CALENDAR / TIMELINE / SHIFT SCHEDULERS (8 domains)
// ============================================================================
const SCHEDULER_SPECS = [
  {
    id: 'v2-scheduler-nurse-shifts', family: 'scheduler', title: 'ICU Nurse Shift Roster', heading: 'Ward-3 Shift Timeline',
    slotType: 'NurseShift', utilType: 'WardUtilization', prefix: 'shift', noun: 'Shift',
    theme: {dark: false, accent: '#0284c7', bg: '#f0f9ff', surface: '#ffffff'},
    seed: [
      {slotId: 'SH1', label: 'RN Patel — Day', dayIdx: 0, startHour: 8, durationHrs: 4, recurring: true},
      {slotId: 'SH2', label: 'RN Chen — Rounds', dayIdx: 0, startHour: 10, durationHrs: 3, recurring: false},
      {slotId: 'SH3', label: 'RN Ortiz — Swing', dayIdx: 1, startHour: 14, durationHrs: 4, recurring: true},
      {slotId: 'SH4', label: 'RN Novak — Triage', dayIdx: 2, startHour: 9, durationHrs: 5, recurring: false},
    ],
  },
  {
    id: 'v2-scheduler-recording-studio', family: 'scheduler', title: 'Mastering Studio Grid', heading: 'Studio A Booking Schedule',
    slotType: 'StudioSession', utilType: 'StudioUtilization', prefix: 'studio', noun: 'Session',
    theme: {dark: true, accent: '#a855f7', bg: '#130d1e', surface: '#201633'},
    seed: [
      {slotId: 'ST1', label: 'Drum Tracking', dayIdx: 0, startHour: 10, durationHrs: 3, recurring: false},
      {slotId: 'ST2', label: 'Vocal Overdubs', dayIdx: 1, startHour: 13, durationHrs: 2, recurring: true},
      {slotId: 'ST3', label: 'Vinyl Master Cut', dayIdx: 2, startHour: 11, durationHrs: 4, recurring: false},
      {slotId: 'ST4', label: 'Synth Patch Mix', dayIdx: 3, startHour: 15, durationHrs: 3, recurring: true},
    ],
  },
  {
    id: 'v2-scheduler-telescope-time', family: 'scheduler', title: 'Observatory Queue Grid', heading: '3.6m Telescope Observation Slots',
    slotType: 'ObservationSlot', utilType: 'DomeUtilization', prefix: 'dome', noun: 'Window',
    theme: {dark: true, accent: '#38bdf8', bg: '#070e1c', surface: '#101d36'},
    seed: [
      {slotId: 'OB1', label: 'Exoplanet Transit', dayIdx: 0, startHour: 20, durationHrs: 2, recurring: true},
      {slotId: 'OB2', label: 'Spectroscopy Calibration', dayIdx: 1, startHour: 19, durationHrs: 2, recurring: true},
      {slotId: 'OB3', label: 'Deep Field Stack', dayIdx: 2, startHour: 21, durationHrs: 3, recurring: false},
      {slotId: 'OB4', label: 'Comet Astrometry', dayIdx: 3, startHour: 20, durationHrs: 2, recurring: false},
    ],
  },
  {
    id: 'v2-scheduler-court-docket', family: 'scheduler', title: 'Municipal Court Docket', heading: 'Courtroom 4B Hearing Calendar',
    slotType: 'HearingSlot', utilType: 'DocketUtilization', prefix: 'docket', noun: 'Hearing',
    theme: {dark: false, accent: '#9f1239', bg: '#fafaf9', surface: '#ffffff'},
    seed: [
      {slotId: 'DK1', label: 'Motion Calendar', dayIdx: 0, startHour: 9, durationHrs: 2, recurring: true},
      {slotId: 'DK2', label: 'Civil Mediation', dayIdx: 1, startHour: 13, durationHrs: 3, recurring: false},
      {slotId: 'DK3', label: 'Status Conference', dayIdx: 2, startHour: 10, durationHrs: 2, recurring: true},
      {slotId: 'DK4', label: 'Evidentiary Review', dayIdx: 4, startHour: 14, durationHrs: 3, recurring: false},
    ],
  },
  {
    id: 'v2-scheduler-ferry-dock', family: 'scheduler', title: 'Harbor Berth Dispatch', heading: 'Pier 7 Ferry Berth Grid',
    slotType: 'BerthWindow', utilType: 'BerthUtilization', prefix: 'berth', noun: 'Berth',
    theme: {dark: false, accent: '#0f766e', bg: '#f0fdfa', surface: '#ffffff'},
    seed: [
      {slotId: 'BR1', label: 'MV Bainbridge Load', dayIdx: 0, startHour: 7, durationHrs: 2, recurring: true},
      {slotId: 'BR2', label: 'Fuel Barge Refill', dayIdx: 0, startHour: 8, durationHrs: 2, recurring: false},
      {slotId: 'BR3', label: 'MV Orcas Express', dayIdx: 1, startHour: 11, durationHrs: 3, recurring: true},
      {slotId: 'BR4', label: 'Coast Guard Inspect', dayIdx: 2, startHour: 15, durationHrs: 2, recurring: false},
    ],
  },
  {
    id: 'v2-scheduler-lab-cleanroom', family: 'scheduler', title: 'Cleanroom Tool Roster', heading: 'Lithography Bay Schedule',
    slotType: 'ToolBooking', utilType: 'BayUtilization', prefix: 'bay', noun: 'Booking',
    theme: {dark: false, accent: '#059669', bg: '#f8fafc', surface: '#ffffff'},
    seed: [
      {slotId: 'CR1', label: 'E-Beam Writer Run', dayIdx: 0, startHour: 9, durationHrs: 3, recurring: false},
      {slotId: 'CR2', label: 'ALD Oxide Cycle', dayIdx: 1, startHour: 11, durationHrs: 2, recurring: true},
      {slotId: 'CR3', label: 'SEM Inspection', dayIdx: 2, startHour: 14, durationHrs: 2, recurring: false},
      {slotId: 'CR4', label: 'Plasma Etch Batch', dayIdx: 3, startHour: 10, durationHrs: 3, recurring: true},
    ],
  },
  {
    id: 'v2-scheduler-tutor-hours', family: 'scheduler', title: 'Campus Tutoring Grid', heading: 'Math & CS Lab Office Hours',
    slotType: 'TutorBlock', utilType: 'LabUtilization', prefix: 'tutor', noun: 'Block',
    theme: {dark: false, accent: '#e11d48', bg: '#fff1f2', surface: '#ffffff'},
    seed: [
      {slotId: 'TU1', label: 'Linear Algebra Help', dayIdx: 0, startHour: 10, durationHrs: 2, recurring: true},
      {slotId: 'TU2', label: 'Systems C Lab', dayIdx: 1, startHour: 13, durationHrs: 2, recurring: true},
      {slotId: 'TU3', label: 'Algorithms Review', dayIdx: 2, startHour: 15, durationHrs: 2, recurring: false},
      {slotId: 'TU4', label: 'Calc II Drop-In', dayIdx: 3, startHour: 11, durationHrs: 2, recurring: true},
    ],
  },
  {
    id: 'v2-scheduler-bakery-ovens', family: 'scheduler', title: 'Artisan Oven Timeline', heading: 'Deck Oven Bake Schedule',
    slotType: 'BakeBatch', utilType: 'OvenUtilization', prefix: 'oven', noun: 'Batch',
    theme: {dark: false, accent: '#b45309', bg: '#fffbeb', surface: '#ffffff'},
    seed: [
      {slotId: 'BK1', label: 'Country Sourdough', dayIdx: 0, startHour: 5, durationHrs: 2, recurring: true},
      {slotId: 'BK2', label: 'Rye Boule Load', dayIdx: 1, startHour: 7, durationHrs: 2, recurring: true},
      {slotId: 'BK3', label: 'Croissant Proof/Bake', dayIdx: 2, startHour: 6, durationHrs: 3, recurring: true},
      {slotId: 'BK4', label: 'Focaccia Rosemary', dayIdx: 3, startHour: 9, durationHrs: 2, recurring: false},
    ],
  },
];

function generateSchedulerApp(spec) {
  const S = spec.slotType;
  const U = spec.utilType;
  const P = cap(spec.prefix);
  const c = themeCss(spec.theme);

  const typesTs = `export interface ${S} {
  slotId: string;
  label: string;
  dayIdx: number;
  startHour: number;
  durationHrs: number;
  recurring: boolean;
}

export interface ${U} {
  totalHours: number;
  conflictCount: number;
  recurringCount: number;
  visibleCount: number;
}
`;

  const logicTs = `import type { ${S}, ${U} } from './types';

export function slotsOverlap${P}(a: ${S}, b: ${S}): boolean {
  if (a.dayIdx !== b.dayIdx) {
    return false;
  }
  const aEnd = a.startHour + a.durationHrs;
  const bEnd = b.startHour + b.durationHrs;
  return a.startHour < bEnd && b.startHour < aEnd;
}

export function find${P}Conflicts(slots: ${S}[]): string[] {
  const conflicted: string[] = [];
  for (let i = 0; i < slots.length; i += 1) {
    for (let j = i + 1; j < slots.length; j += 1) {
      if (slotsOverlap${P}(slots[i], slots[j])) {
        if (!conflicted.includes(slots[i].slotId)) {
          conflicted.push(slots[i].slotId);
        }
        if (!conflicted.includes(slots[j].slotId)) {
          conflicted.push(slots[j].slotId);
        }
      }
    }
  }
  return conflicted;
}

export function filter${P}Slots(slots: ${S}[], viewMode: string, selectedDay: number): ${S}[] {
  const out: ${S}[] = [];
  for (const s of slots) {
    if (viewMode === 'week' || s.dayIdx === selectedDay) {
      out.push(s);
    }
  }
  return out;
}

export function compute${P}Utilization(slots: ${S}[]): ${U} {
  let hours = 0;
  let recur = 0;
  for (const s of slots) {
    hours += s.durationHrs;
    if (s.recurring) {
      recur += 1;
    }
  }
  const conflicts = find${P}Conflicts(slots);
  return {
    totalHours: hours,
    conflictCount: conflicts.length,
    recurringCount: recur,
    visibleCount: slots.length,
  };
}

export function create${P}Slot(label: string, dayIdx: number, startHour: number, durationHrs: number, recurring: boolean, seq: number): ${S} {
  const clean = String(label || '').trim();
  return {
    slotId: 'SL-' + String(seq),
    label: clean || '${spec.noun} #' + String(seq),
    dayIdx: Math.max(0, Math.min(4, dayIdx)),
    startHour: Math.max(5, Math.min(22, startHour)),
    durationHrs: Math.max(1, Math.min(6, durationHrs)),
    recurring: Boolean(recurring),
  };
}
`;

  const uiTs = `import type { ${S}, ${U} } from './types';
import { find${P}Conflicts } from './logic';

const DAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];

export function render${P}HeaderStats(util: ${U}, viewMode: string): void {
  const el = document.getElementById('sched-stats');
  if (el) {
    el.textContent = viewMode.toUpperCase() + ' · ' + String(util.visibleCount) + ' slots · ' + String(util.totalHours) + 'h booked · ' + String(util.conflictCount) + ' conflicts';
  }
}

export function render${P}Grid(gridEl: HTMLElement | null, slots: ${S}[], viewMode: string, selectedDay: number, onToggleRecur: (id: string) => void, onRemove: (id: string) => void): void {
  if (!gridEl) {
    return;
  }
  gridEl.innerHTML = '';
  const conflictIds = find${P}Conflicts(slots);
  const days = viewMode === 'week' ? [0, 1, 2, 3, 4] : [selectedDay];
  for (const d of days) {
    const col = document.createElement('div');
    col.className = 'day-col';
    const title = document.createElement('div');
    title.className = 'day-head';
    title.textContent = DAY_LABELS[d] || 'Day';
    col.appendChild(title);
    for (const s of slots) {
      if (s.dayIdx !== d) {
        continue;
      }
      const card = document.createElement('div');
      const isConflict = conflictIds.includes(s.slotId);
      card.className = isConflict ? 'slot-card conflict' : 'slot-card';
      const meta = document.createElement('div');
      meta.className = 'slot-time';
      meta.textContent = String(s.startHour) + ':00 (' + String(s.durationHrs) + 'h)' + (s.recurring ? ' ↻' : '');
      const name = document.createElement('div');
      name.className = 'slot-title';
      name.textContent = s.label;
      const bar = document.createElement('div');
      bar.className = 'slot-actions';
      const rBtn = document.createElement('button');
      rBtn.type = 'button';
      rBtn.className = 'tiny';
      rBtn.textContent = s.recurring ? 'Weekly' : 'Once';
      rBtn.onclick = () => onToggleRecur(s.slotId);
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'tiny';
      delBtn.textContent = '×';
      delBtn.onclick = () => onRemove(s.slotId);
      bar.appendChild(rBtn);
      bar.appendChild(delBtn);
      card.appendChild(meta);
      card.appendChild(name);
      card.appendChild(bar);
      col.appendChild(card);
    }
    gridEl.appendChild(col);
  }
}
`;

  const mainTs = `import type { ${S} } from './types';
import { compute${P}Utilization, create${P}Slot, filter${P}Slots } from './logic';
import { render${P}Grid, render${P}HeaderStats } from './ui';

const schedState: { slots: ${S}[]; viewMode: string; selectedDay: number; seq: number } = {
  slots: ${JSON.stringify(spec.seed)},
  viewMode: 'week',
  selectedDay: 0,
  seq: ${spec.seed.length + 1},
};

export function refresh${P}Schedule(): void {
  const visible = filter${P}Slots(schedState.slots, schedState.viewMode, schedState.selectedDay);
  const util = compute${P}Utilization(visible);
  render${P}HeaderStats(util, schedState.viewMode);
  render${P}Grid(document.getElementById('schedule-grid'), visible, schedState.viewMode, schedState.selectedDay, handleToggle${P}Recur, handleRemove${P}Slot);
}

export function handle${P}ViewSwitch(mode: string): void {
  schedState.viewMode = mode;
  refresh${P}Schedule();
}

export function handleBook${P}Slot(event: Event): void {
  event.preventDefault();
  const labelEl = document.getElementById('slot-label-input') as HTMLInputElement | null;
  const dayEl = document.getElementById('slot-day-select') as HTMLSelectElement | null;
  const hourEl = document.getElementById('slot-hour-input') as HTMLInputElement | null;
  const recurEl = document.getElementById('slot-recur-check') as HTMLInputElement | null;
  const next = create${P}Slot(labelEl ? labelEl.value : '', Number(dayEl ? dayEl.value : 0), Number(hourEl ? hourEl.value : 9), 2, Boolean(recurEl && recurEl.checked), schedState.seq);
  schedState.seq += 1;
  schedState.slots.push(next);
  if (labelEl) {
    labelEl.value = '';
  }
  refresh${P}Schedule();
}

export function handleToggle${P}Recur(slotId: string): void {
  for (const s of schedState.slots) {
    if (s.slotId === slotId) {
      s.recurring = !s.recurring;
    }
  }
  refresh${P}Schedule();
}

export function handleRemove${P}Slot(slotId: string): void {
  const next: ${S}[] = [];
  for (const s of schedState.slots) {
    if (s.slotId !== slotId) {
      next.push(s);
    }
  }
  schedState.slots = next;
  refresh${P}Schedule();
}

export function boot${P}Scheduler(): void {
  const weekBtn = document.getElementById('view-week-btn');
  if (weekBtn) {
    weekBtn.addEventListener('click', () => handle${P}ViewSwitch('week'));
  }
  const dayBtn = document.getElementById('view-day-btn');
  if (dayBtn) {
    dayBtn.addEventListener('click', () => handle${P}ViewSwitch('day'));
  }
  const form = document.getElementById('book-slot-form');
  if (form) {
    form.addEventListener('submit', handleBook${P}Slot);
  }
  refresh${P}Schedule();
}

boot${P}Scheduler();
`;

  const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${spec.title}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 11px 13px; font-family: system-ui, -apple-system, sans-serif; background: ${c.bg}; color: ${c.text}; }
    header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
    h1 { margin: 0; font-size: 16px; color: ${c.accent}; }
    #sched-stats { font-size: 11px; font-weight: 600; color: ${c.muted}; }
    .bar { display: flex; gap: 6px; margin-bottom: 9px; align-items: center; }
    form { display: flex; gap: 5px; flex: 1; align-items: center; }
    input[type="text"], input[type="number"], select { padding: 4px 7px; border-radius: 5px; border: 1px solid ${c.border}; background: ${c.surface}; color: ${c.text}; font-size: 11px; }
    input[type="text"] { flex: 1; }
    button { padding: 4px 8px; border-radius: 5px; border: 1px solid ${c.border}; background: ${c.surface}; color: ${c.text}; font-size: 11px; font-weight: 600; cursor: pointer; }
    button.primary { background: ${c.accent}; color: #fff; border-color: ${c.accent}; }
    .grid { display: grid; grid-template-columns: repeat(5, 1fr); gap: 6px; }
    .day-col { background: ${c.surfaceAlt}; border: 1px solid ${c.border}; border-radius: 7px; padding: 6px; min-height: 255px; display: flex; flex-direction: column; gap: 6px; }
    .day-head { font-size: 11px; font-weight: 700; color: ${c.accent}; border-bottom: 1px solid ${c.border}; padding-bottom: 3px; }
    .slot-card { background: ${c.surface}; border: 1px solid ${c.border}; border-left: 3px solid ${c.accent}; border-radius: 5px; padding: 5px 6px; }
    .slot-card.conflict { border-left-color: ${c.danger}; }
    .slot-time { font-size: 9.5px; color: ${c.muted}; font-weight: 600; }
    .slot-title { font-size: 11px; font-weight: 600; margin: 2px 0 4px; }
    .slot-actions { display: flex; justify-content: space-between; gap: 4px; }
    button.tiny { padding: 1px 5px; font-size: 9.5px; }
  </style>
</head>
<body>
  <header>
    <h1>${spec.heading}</h1>
    <div id="sched-stats">Loading schedule...</div>
  </header>
  <div class="bar">
    <form id="book-slot-form">
      <input id="slot-label-input" type="text" placeholder="Book ${spec.noun.toLowerCase()}..." aria-label="New ${spec.noun} Label" />
      <select id="slot-day-select" aria-label="Day of Week"><option value="0">Mon</option><option value="1">Tue</option><option value="2">Wed</option><option value="3">Thu</option><option value="4">Fri</option></select>
      <input id="slot-hour-input" type="number" value="10" style="width:46px" aria-label="Start Hour" />
      <label style="font-size:10.5px"><input id="slot-recur-check" type="checkbox" checked aria-label="Recurring Weekly" /> ↻</label>
      <button id="book-slot-btn" class="primary" type="submit" aria-label="Book ${spec.noun}">Book</button>
    </form>
    <button id="view-week-btn" class="primary" type="button" aria-label="Week View">Week</button>
    <button id="view-day-btn" type="button" aria-label="Day View">Day</button>
  </div>
  <main id="schedule-grid" class="grid"></main>
  <script type="module" src="./app.min.js"></script>
</body>
</html>`;

  return {typesTs, logicTs, uiTs, mainTs, indexHtml, readySelector: '.slot-card'};
}

// ============================================================================
// FAMILY 7: RICH EDITORS / CHAT / INBOX WORKSPACES (8 domains)
// ============================================================================
const WORKSPACE_SPECS = [
  {
    id: 'v2-workspace-oncall-warroom', family: 'workspace', title: 'Incident War-Room Hub', heading: 'SEV-1 Incident Threads',
    itemType: 'IncidentThread', countsType: 'WarRoomCounts', prefix: 'incident', noun: 'Incident',
    theme: {dark: true, accent: '#ef4444', bg: '#0f172a', surface: '#1e293b'},
    seed: [
      {threadId: 'INC-1', subject: 'EU-West Postgres Failover', sender: 'SRE Bot', body: 'Replica promoted at **14:02 UTC**. Verify `pgbouncer` pool.', starred: true, archived: false, unread: true},
      {threadId: 'INC-2', subject: 'CDN Purge Queue Backlog', sender: 'Maya K.', body: 'Edge workers draining cleanly; watch `429` rates.', starred: false, archived: false, unread: false},
      {threadId: 'INC-3', subject: 'TLS Cert Renewal Notice', sender: 'InfraOps', body: 'Staging wildcard rotated without errors.', starred: false, archived: true, unread: false},
    ],
  },
  {
    id: 'v2-workspace-legal-notes', family: 'workspace', title: 'Case Brief Annotation Desk', heading: 'Appellate Brief Workspace',
    itemType: 'CaseMemo', countsType: 'DocketCounts', prefix: 'memo', noun: 'Memo',
    theme: {dark: false, accent: '#1e3a8a', bg: '#fafaf9', surface: '#ffffff'},
    seed: [
      {threadId: 'CM-1', subject: 'Exhibit B Chain of Custody', sender: 'A. Sterling', body: 'Confirm **notarized stamp** on page `14` before filing.', starred: true, archived: false, unread: true},
      {threadId: 'CM-2', subject: 'Deposition Summary — Witness 3', sender: 'J. Morales', body: 'Timeline aligns with shipping manifest.', starred: false, archived: false, unread: false},
      {threadId: 'CM-3', subject: 'Prior Art Citation Index', sender: 'K. Wu', body: 'Archived draft from preliminary conference.', starred: false, archived: true, unread: false},
    ],
  },
  {
    id: 'v2-workspace-customer-inbox', family: 'workspace', title: 'Shared Helpdesk Inbox', heading: 'Support Inbox Console',
    itemType: 'CustomerThread', countsType: 'InboxCounts', prefix: 'inbox', noun: 'Thread',
    theme: {dark: false, accent: '#0284c7', bg: '#f0f9ff', surface: '#ffffff'},
    seed: [
      {threadId: 'TH-1', subject: 'Enterprise SSO Setup Question', sender: 'ops@acme.io', body: 'Need **ACS URL** and `entityId` for Okta integration.', starred: true, archived: false, unread: true},
      {threadId: 'TH-2', subject: 'Annual Invoice PDF Copy', sender: 'ap@northstar.co', body: 'Resend Q2 receipt with PO number attached.', starred: false, archived: false, unread: false},
      {threadId: 'TH-3', subject: 'Seat Downgrade Completed', sender: 'sam@studio.dev', body: 'Confirmed billing cycle prorated.', starred: false, archived: true, unread: false},
    ],
  },
  {
    id: 'v2-workspace-design-critique', family: 'workspace', title: 'Design Critique Workspace', heading: 'Component Spec Threads',
    itemType: 'CritiqueNote', countsType: 'CritiqueCounts', prefix: 'critique', noun: 'Critique',
    theme: {dark: false, accent: '#7c3aed', bg: '#f5f3ff', surface: '#ffffff'},
    seed: [
      {threadId: 'CR-1', subject: 'Command Palette Focus Ring', sender: 'Lina V.', body: 'Bump contrast on **focus-visible** outline to `3:1`.', starred: true, archived: false, unread: true},
      {threadId: 'CR-2', subject: 'Mobile Drawer Gesture Velocity', sender: 'Tom H.', body: 'Spring damping feels snappy on iOS.', starred: false, archived: false, unread: false},
      {threadId: 'CR-3', subject: 'Icon Stroke Audit v2', sender: 'Priya S.', body: 'All 24px icons aligned to 1.5px stroke.', starred: false, archived: true, unread: false},
    ],
  },
  {
    id: 'v2-workspace-lab-notebook', family: 'workspace', title: 'Wet-Lab Markdown Notebook', heading: 'Assay Experiment Entries',
    itemType: 'ExperimentLog', countsType: 'NotebookCounts', prefix: 'lablog', noun: 'Entry',
    theme: {dark: false, accent: '#047857', bg: '#ecfdf5', surface: '#ffffff'},
    seed: [
      {threadId: 'EX-1', subject: 'Run 42 — Buffer pH 7.4', sender: 'Dr. Rivera', body: 'Observed **clean peak** at `280nm` after dialysis.', starred: true, archived: false, unread: true},
      {threadId: 'EX-2', subject: 'Run 41 — Control Titration', sender: 'E. Cho', body: 'Baseline drift under 0.3% across 4 hours.', starred: false, archived: false, unread: false},
      {threadId: 'EX-3', subject: 'Calibration Protocol v1', sender: 'Lab Admin', body: 'Superseded by Q4 SOP update.', starred: false, archived: true, unread: false},
    ],
  },
  {
    id: 'v2-workspace-dispatch-radio', family: 'workspace', title: 'Field Crew Comms Console', heading: 'Utility Dispatch Log',
    itemType: 'DispatchMsg', countsType: 'CommsCounts', prefix: 'comms', noun: 'Channel',
    theme: {dark: true, accent: '#f59e0b', bg: '#18181b', surface: '#27272a'},
    seed: [
      {threadId: 'RD-1', subject: 'Substation 9 Feeder Check', sender: 'Crew Alpha', body: 'Transformer temp nominal at **64C**; `relay-3` clear.', starred: true, archived: false, unread: true},
      {threadId: 'RD-2', subject: 'Ridge Access Gate Code', sender: 'Crew Bravo', body: 'Cleared fallen pine near milepost 12.', starred: false, archived: false, unread: false},
      {threadId: 'RD-3', subject: 'Shift Handover Summary', sender: 'Dispatch HQ', body: 'All overnight tickets closed.', starred: false, archived: true, unread: false},
    ],
  },
  {
    id: 'v2-workspace-adr-editor', family: 'workspace', title: 'Architecture Decision Hub', heading: 'Engineering ADR Drafts',
    itemType: 'AdrDocument', countsType: 'AdrCounts', prefix: 'adr', noun: 'ADR',
    theme: {dark: true, accent: '#6366f1', bg: '#0f172a', surface: '#1e293b'},
    seed: [
      {threadId: 'ADR-14', subject: 'Adopt Content-Addressed Cache', sender: 'Staff Arch', body: 'Use **SHA-256** digest keys in `artifact_store`.', starred: true, archived: false, unread: true},
      {threadId: 'ADR-15', subject: 'Switch RPC Framing to NDJSON', sender: 'Core Team', body: 'Cuts parser allocations by 40% under load.', starred: false, archived: false, unread: false},
      {threadId: 'ADR-12', subject: 'Legacy XML Config Removal', sender: 'Platform', body: 'Completed migration in release 3.4.', starred: false, archived: true, unread: false},
    ],
  },
  {
    id: 'v2-workspace-bookclub-forum', family: 'workspace', title: 'Reading Group Discussion', heading: 'Chapter Notes & Threads',
    itemType: 'BookThread', countsType: 'ForumCounts', prefix: 'forum', noun: 'Topic',
    theme: {dark: false, accent: '#be185d', bg: '#fff1f2', surface: '#ffffff'},
    seed: [
      {threadId: 'BK-1', subject: 'Ch. 4 — Unreliable Narrator', sender: 'Hannah', body: 'Notice the **mirror motif** on page `112`.', starred: true, archived: false, unread: true},
      {threadId: 'BK-2', subject: 'Next Month Poll Shortlist', sender: 'David', body: 'Three sci-fi novellas nominated so far.', starred: false, archived: false, unread: false},
      {threadId: 'BK-3', subject: 'August Recap Notes', sender: 'Nadia', body: 'Saved quotes and favorite passages.', starred: false, archived: true, unread: false},
    ],
  },
];

function generateWorkspaceApp(spec) {
  const I = spec.itemType;
  const C = spec.countsType;
  const P = cap(spec.prefix);
  const c = themeCss(spec.theme);

  const typesTs = `export interface ${I} {
  threadId: string;
  subject: string;
  sender: string;
  body: string;
  starred: boolean;
  archived: boolean;
  unread: boolean;
}

export interface ${C} {
  inboxCount: number;
  starredCount: number;
  archivedCount: number;
  unreadCount: number;
}
`;

  const logicTs = `import type { ${I}, ${C} } from './types';

export function filter${P}Threads(threads: ${I}[], folder: string, searchText: string): ${I}[] {
  const q = searchText.trim().toLowerCase();
  const out: ${I}[] = [];
  for (const t of threads) {
    let okFolder = !t.archived;
    if (folder === 'starred') {
      okFolder = t.starred && !t.archived;
    } else if (folder === 'archived') {
      okFolder = t.archived;
    }
    const okQuery = q.length === 0 || t.subject.toLowerCase().includes(q) || t.body.toLowerCase().includes(q);
    if (okFolder && okQuery) {
      out.push(t);
    }
  }
  return out;
}

export function compute${P}Counts(threads: ${I}[]): ${C} {
  let inbox = 0;
  let starred = 0;
  let archived = 0;
  let unread = 0;
  for (const t of threads) {
    if (t.archived) {
      archived += 1;
    } else {
      inbox += 1;
      if (t.starred) {
        starred += 1;
      }
      if (t.unread) {
        unread += 1;
      }
    }
  }
  return {
    inboxCount: inbox,
    starredCount: starred,
    archivedCount: archived,
    unreadCount: unread,
  };
}

export function format${P}MarkdownHtml(text: string): string {
  const safe = String(text || '').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return safe.replace(/\\*\\*(.+?)\\*\\*/g, '<strong>$1</strong>').replace(/\`([^\`]+)\`/g, '<code>$1</code>');
}

export function append${P}Reply(thread: ${I}, replyText: string): boolean {
  const clean = String(replyText || '').trim();
  if (!clean) {
    return false;
  }
  thread.body = thread.body + '\\n\\n— Reply: ' + clean;
  thread.unread = false;
  return true;
}

export function insert${P}FormatSnippet(current: string, kind: string): string {
  let snippet = ' **bold**';
  if (kind === 'code') {
    snippet = ' \`code\`';
  } else if (kind === 'check') {
    snippet = '\\n- [ ] action item';
  }
  return current + snippet;
}
`;

  const uiTs = `import type { ${I}, ${C} } from './types';
import { format${P}MarkdownHtml } from './logic';

export function render${P}Sidebar(listEl: HTMLElement | null, threads: ${I}[], activeId: string, onSelect: (id: string) => void): void {
  if (!listEl) {
    return;
  }
  listEl.innerHTML = '';
  for (const t of threads) {
    const li = document.createElement('li');
    li.className = t.threadId === activeId ? 'thread-item active' : 'thread-item';
    li.setAttribute('data-thread-id', t.threadId);
    li.onclick = () => onSelect(t.threadId);
    const subj = document.createElement('div');
    subj.className = 't-subj';
    subj.textContent = (t.starred ? '★ ' : '') + t.subject;
    const meta = document.createElement('div');
    meta.className = 't-meta';
    meta.textContent = t.sender + (t.unread ? ' · UNREAD' : '');
    li.appendChild(subj);
    li.appendChild(meta);
    listEl.appendChild(li);
  }
}

export function render${P}ActivePane(thread: ${I} | null, counts: ${C}): void {
  const badge = document.getElementById('folder-counts');
  if (badge) {
    badge.textContent = 'Inbox ' + String(counts.inboxCount) + ' · ★ ' + String(counts.starredCount) + ' · Unread ' + String(counts.unreadCount);
  }
  const titleEl = document.getElementById('active-subject');
  const bodyEl = document.getElementById('active-preview');
  if (!thread) {
    if (titleEl) {
      titleEl.textContent = 'No thread selected';
    }
    if (bodyEl) {
      bodyEl.innerHTML = '';
    }
    return;
  }
  if (titleEl) {
    titleEl.textContent = thread.threadId + ' — ' + thread.subject;
  }
  if (bodyEl) {
    bodyEl.innerHTML = format${P}MarkdownHtml(thread.body);
  }
}
`;

  const mainTs = `import type { ${I} } from './types';
import { append${P}Reply, compute${P}Counts, filter${P}Threads, insert${P}FormatSnippet } from './logic';
import { render${P}ActivePane, render${P}Sidebar } from './ui';

const wsState: { threads: ${I}[]; folder: string; searchText: string; activeId: string } = {
  threads: ${JSON.stringify(spec.seed)},
  folder: 'inbox',
  searchText: '',
  activeId: '${spec.seed[0].threadId}',
};

export function findActive${P}(): ${I} | null {
  for (const t of wsState.threads) {
    if (t.threadId === wsState.activeId) {
      return t;
    }
  }
  return null;
}

export function refresh${P}Workspace(): void {
  const visible = filter${P}Threads(wsState.threads, wsState.folder, wsState.searchText);
  const counts = compute${P}Counts(wsState.threads);
  render${P}Sidebar(document.getElementById('thread-list'), visible, wsState.activeId, handleSelect${P}Thread);
  render${P}ActivePane(findActive${P}(), counts);
}

export function handleSelect${P}Thread(threadId: string): void {
  wsState.activeId = threadId;
  const active = findActive${P}();
  if (active) {
    active.unread = false;
  }
  refresh${P}Workspace();
}

export function handle${P}FolderChange(folder: string): void {
  wsState.folder = folder;
  refresh${P}Workspace();
}

export function handleToggle${P}Star(): void {
  const active = findActive${P}();
  if (active) {
    active.starred = !active.starred;
    refresh${P}Workspace();
  }
}

export function handleArchive${P}Thread(): void {
  const active = findActive${P}();
  if (active) {
    active.archived = !active.archived;
    refresh${P}Workspace();
  }
}

export function handleSend${P}Reply(event: Event): void {
  event.preventDefault();
  const box = document.getElementById('composer-input') as HTMLTextAreaElement | null;
  const active = findActive${P}();
  if (box && active && append${P}Reply(active, box.value)) {
    box.value = '';
    refresh${P}Workspace();
  }
}

export function handleFormat${P}Click(kind: string): void {
  const box = document.getElementById('composer-input') as HTMLTextAreaElement | null;
  if (box) {
    box.value = insert${P}FormatSnippet(box.value, kind);
  }
}

export function handle${P}Search(event: Event): void {
  const input = event.target as HTMLInputElement | null;
  if (input) {
    wsState.searchText = input.value;
    refresh${P}Workspace();
  }
}

export function boot${P}Workspace(): void {
  const sEl = document.getElementById('ws-search');
  if (sEl) {
    sEl.addEventListener('input', handle${P}Search);
  }
  const fInbox = document.getElementById('tab-inbox-btn');
  if (fInbox) {
    fInbox.addEventListener('click', () => handle${P}FolderChange('inbox'));
  }
  const fStar = document.getElementById('tab-starred-btn');
  if (fStar) {
    fStar.addEventListener('click', () => handle${P}FolderChange('starred'));
  }
  const fArch = document.getElementById('tab-archived-btn');
  if (fArch) {
    fArch.addEventListener('click', () => handle${P}FolderChange('archived'));
  }
  const starBtn = document.getElementById('action-star-btn');
  if (starBtn) {
    starBtn.addEventListener('click', handleToggle${P}Star);
  }
  const archBtn = document.getElementById('action-archive-btn');
  if (archBtn) {
    archBtn.addEventListener('click', handleArchive${P}Thread);
  }
  const boldBtn = document.getElementById('fmt-bold-btn');
  if (boldBtn) {
    boldBtn.addEventListener('click', () => handleFormat${P}Click('bold'));
  }
  const codeBtn = document.getElementById('fmt-code-btn');
  if (codeBtn) {
    codeBtn.addEventListener('click', () => handleFormat${P}Click('code'));
  }
  const form = document.getElementById('composer-form');
  if (form) {
    form.addEventListener('submit', handleSend${P}Reply);
  }
  refresh${P}Workspace();
}

boot${P}Workspace();
`;

  const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${spec.title}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 10px 12px; font-family: system-ui, -apple-system, sans-serif; background: ${c.bg}; color: ${c.text}; }
    header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
    h1 { margin: 0; font-size: 15px; color: ${c.accent}; }
    #folder-counts { font-size: 11px; color: ${c.muted}; font-weight: 600; }
    .split { display: grid; grid-template-columns: 215px 1fr; gap: 10px; height: 342px; }
    .sidebar { background: ${c.surface}; border: 1px solid ${c.border}; border-radius: 8px; padding: 8px; display: flex; flex-direction: column; gap: 6px; }
    .tabs { display: flex; gap: 4px; }
    button { padding: 4px 7px; border-radius: 5px; border: 1px solid ${c.border}; background: ${c.surfaceAlt}; color: ${c.text}; font-size: 10.5px; font-weight: 600; cursor: pointer; }
    button.primary { background: ${c.accent}; color: #fff; border-color: ${c.accent}; }
    input[type="search"] { width: 100%; padding: 5px 7px; border-radius: 5px; border: 1px solid ${c.border}; background: ${c.surfaceAlt}; color: ${c.text}; font-size: 11px; }
    ul { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 5px; overflow-y: auto; }
    li.thread-item { padding: 6px 7px; border-radius: 6px; border: 1px solid ${c.border}; cursor: pointer; }
    li.thread-item.active { border-color: ${c.accent}; background: ${c.accentSoft}; }
    .t-subj { font-size: 11.5px; font-weight: 600; }
    .t-meta { font-size: 10px; color: ${c.muted}; margin-top: 2px; }
    .pane { background: ${c.surface}; border: 1px solid ${c.border}; border-radius: 8px; padding: 9px 10px; display: flex; flex-direction: column; gap: 8px; }
    .pane-head { display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid ${c.border}; padding-bottom: 6px; }
    #active-subject { font-size: 13px; font-weight: 700; }
    #active-preview { flex: 1; font-size: 12px; line-height: 1.45; white-space: pre-wrap; background: ${c.surfaceAlt}; padding: 8px; border-radius: 6px; }
    code { background: ${c.border}; padding: 1px 4px; border-radius: 3px; font-size: 11px; }
    .fmt-bar { display: flex; gap: 4px; }
    textarea { width: 100%; height: 52px; padding: 6px 8px; border-radius: 5px; border: 1px solid ${c.border}; background: ${c.surfaceAlt}; color: ${c.text}; font-size: 11.5px; resize: none; }
    .send-row { display: flex; justify-content: space-between; align-items: center; margin-top: 4px; }
  </style>
</head>
<body>
  <header>
    <h1>${spec.heading}</h1>
    <div id="folder-counts">Loading...</div>
  </header>
  <div class="split">
    <aside class="sidebar">
      <input id="ws-search" type="search" placeholder="Search ${spec.noun.toLowerCase()}s..." aria-label="Search Threads" />
      <div class="tabs">
        <button id="tab-inbox-btn" type="button" aria-label="Inbox Folder">Inbox</button>
        <button id="tab-starred-btn" type="button" aria-label="Starred Folder">Starred</button>
        <button id="tab-archived-btn" type="button" aria-label="Archived Folder">Archive</button>
      </div>
      <ul id="thread-list"></ul>
    </aside>
    <section class="pane">
      <div class="pane-head">
        <div id="active-subject">Loading...</div>
        <div class="fmt-bar">
          <button id="action-star-btn" type="button" aria-label="Toggle Star">★ Star</button>
          <button id="action-archive-btn" type="button" aria-label="Archive Thread">Archive</button>
        </div>
      </div>
      <div id="active-preview"></div>
      <form id="composer-form">
        <textarea id="composer-input" placeholder="Write markdown reply..." aria-label="Reply Composer"></textarea>
        <div class="send-row">
          <div class="fmt-bar">
            <button id="fmt-bold-btn" type="button" aria-label="Insert Bold">B</button>
            <button id="fmt-code-btn" type="button" aria-label="Insert Code">&lt;/&gt;</button>
          </div>
          <button id="send-reply-btn" class="primary" type="submit" aria-label="Send Reply">Send Reply</button>
        </div>
      </form>
    </section>
  </div>
  <script type="module" src="./app.min.js"></script>
</body>
</html>`;

  return {typesTs, logicTs, uiTs, mainTs, indexHtml, readySelector: '#thread-list li'};
}

// ============================================================================
// FAMILY 8: INTERACTIVE QUIZ / FLASHCARD / HABIT & MEDIA CONTROLLERS (8 domains)
// ============================================================================
const CONTROLLER_SPECS = [
  {
    id: 'v2-controller-anatomy-quiz', family: 'controller', title: 'Medical Anatomy Drill', heading: 'Neuroanatomy Rapid Review',
    cardType: 'AnatomyItem', progType: 'QuizProgress', prefix: 'anatomy', noun: 'Card',
    theme: {dark: false, accent: '#dc2626', bg: '#fef2f2', surface: '#ffffff'},
    seed: [
      {cardId: 'AN-1', prompt: 'Cranial Nerve X primary parasympathetic role?', answer: 'Vagus nerve: thoracic & abdominal viscera', category: 'Cranial', difficulty: 'hard', attempts: 2, correctCount: 2},
      {cardId: 'AN-2', prompt: 'Blood supply to Broca speech area?', answer: 'Superior division of left MCA', category: 'Vascular', difficulty: 'medium', attempts: 1, correctCount: 1},
      {cardId: 'AN-3', prompt: 'Muscle innervated by long thoracic nerve?', answer: 'Serratus anterior', category: 'Brachial', difficulty: 'easy', attempts: 3, correctCount: 2},
    ],
  },
  {
    id: 'v2-controller-piano-ear', family: 'controller', title: 'Interval Ear Trainer', heading: 'Harmonic Interval Studio',
    cardType: 'IntervalDrill', progType: 'EarProgress', prefix: 'interval', noun: 'Interval',
    theme: {dark: true, accent: '#f59e0b', bg: '#121016', surface: '#1e1b26'},
    seed: [
      {cardId: 'IV-1', prompt: 'C4 → G4 (7 semitones)', answer: 'Perfect Fifth (3:2 ratio)', category: 'Consonant', difficulty: 'easy', attempts: 4, correctCount: 4},
      {cardId: 'IV-2', prompt: 'C4 → F#4 (6 semitones)', answer: 'Augmented Fourth / Tritone', category: 'Dissonant', difficulty: 'hard', attempts: 2, correctCount: 1},
      {cardId: 'IV-3', prompt: 'C4 → Ab4 (8 semitones)', answer: 'Minor Sixth', category: 'Lyrical', difficulty: 'medium', attempts: 2, correctCount: 2},
    ],
  },
  {
    id: 'v2-controller-kanji-sprint', family: 'controller', title: 'Kanji Reading Deck', heading: 'JLPT N2 Kanji Sprint',
    cardType: 'KanjiCard', progType: 'DeckProgress', prefix: 'kanji', noun: 'Kanji',
    theme: {dark: false, accent: '#4338ca', bg: '#eef2ff', surface: '#ffffff'},
    seed: [
      {cardId: 'KJ-1', prompt: '構造 (structure / architecture)', answer: 'こうぞう (kouzou)', category: 'Nouns', difficulty: 'medium', attempts: 3, correctCount: 2},
      {cardId: 'KJ-2', prompt: '検証 (verification / proof)', answer: 'けんしょう (kenshou)', category: 'Tech', difficulty: 'hard', attempts: 2, correctCount: 2},
      {cardId: 'KJ-3', prompt: '改善 (continuous improvement)', answer: 'かいぜん (kaizen)', category: 'Core', difficulty: 'easy', attempts: 5, correctCount: 5},
    ],
  },
  {
    id: 'v2-controller-synth-deck', family: 'controller', title: 'Modular Loop Controller', heading: 'Live Performance Clip Deck',
    cardType: 'LoopClip', progType: 'DeckPlayback', prefix: 'loop', noun: 'Clip',
    theme: {dark: true, accent: '#06b6d4', bg: '#081018', surface: '#112030'},
    seed: [
      {cardId: 'LP-1', prompt: 'Bassline Acid 128 BPM (4 bars)', answer: 'Filter Cutoff 62% · Resonance 40%', category: 'Bass', difficulty: 'easy', attempts: 3, correctCount: 3},
      {cardId: 'LP-2', prompt: 'Polyrhythm Perc 7/8 Loop', answer: 'Swing 18% · Tape Delay 1/8D', category: 'Drums', difficulty: 'hard', attempts: 2, correctCount: 1},
      {cardId: 'LP-3', prompt: 'Granular Pad Swell Dm9', answer: 'Grain Size 95ms · Shimmer Mix 30%', category: 'Pads', difficulty: 'medium', attempts: 2, correctCount: 2},
    ],
  },
  {
    id: 'v2-controller-chess-tactics', family: 'controller', title: 'Endgame Tactics Trainer', heading: 'Tactical Pattern Drill',
    cardType: 'TacticPuzzle', progType: 'TacticProgress', prefix: 'tactic', noun: 'Puzzle',
    theme: {dark: false, accent: '#15803d', bg: '#f0fdf4', surface: '#ffffff'},
    seed: [
      {cardId: 'CH-1', prompt: 'Lucena Position: Rook on 4th rank?', answer: 'Build the bridge with Re4 after Kf7', category: 'Rook', difficulty: 'hard', attempts: 2, correctCount: 1},
      {cardId: 'CH-2', prompt: 'Philidor Defense key defensive rank?', answer: 'Keep defending rook on 6th rank until pawn advances', category: 'Rook', difficulty: 'medium', attempts: 3, correctCount: 3},
      {cardId: 'CH-3', prompt: 'Opposition in King + Pawn endgame?', answer: 'Move king directly opposite with even squares between', category: 'Pawn', difficulty: 'easy', attempts: 4, correctCount: 4},
    ],
  },
  {
    id: 'v2-controller-morse-trainer', family: 'controller', title: 'Morse Speed Trainer', heading: 'CW Koch Method Console',
    cardType: 'MorseDrill', progType: 'CwProgress', prefix: 'morse', noun: 'Signal',
    theme: {dark: true, accent: '#eab308', bg: '#141710', surface: '#22271b'},
    seed: [
      {cardId: 'CW-1', prompt: '--.-  .-.  ...  (20 WPM)', answer: 'QRS — Slow down sending speed', category: 'Q-Code', difficulty: 'easy', attempts: 3, correctCount: 3},
      {cardId: 'CW-2', prompt: '-.-.  --.-  -..  -..-', answer: 'CQ DX — Calling distant stations', category: 'Call', difficulty: 'medium', attempts: 2, correctCount: 2},
      {cardId: 'CW-3', prompt: '--.-  - ....', answer: 'QTH — Station geographic location', category: 'Q-Code', difficulty: 'hard', attempts: 2, correctCount: 1},
    ],
  },
  {
    id: 'v2-controller-sql-drills', family: 'controller', title: 'SQL Optimizer Quiz Deck', heading: 'Query Plan Flashcards',
    cardType: 'SqlQuestion', progType: 'SqlProgress', prefix: 'sql', noun: 'Drill',
    theme: {dark: true, accent: '#3b82f6', bg: '#0c1220', surface: '#172236'},
    seed: [
      {cardId: 'SQ-1', prompt: 'Index type for JSONB `@>` containment?', answer: 'GIN inverted index on jsonb_path_ops', category: 'Indexes', difficulty: 'medium', attempts: 3, correctCount: 2},
      {cardId: 'SQ-2', prompt: 'Avoid offset pagination scan cost?', answer: 'Use keyset cursor `WHERE (ts, id) < ($1, $2)`', category: 'Pagination', difficulty: 'hard', attempts: 2, correctCount: 2},
      {cardId: 'SQ-3', prompt: 'Difference between UNION and UNION ALL?', answer: 'UNION deduplicates via sort/hash; UNION ALL streams directly', category: 'Basics', difficulty: 'easy', attempts: 4, correctCount: 4},
    ],
  },
  {
    id: 'v2-controller-aviation-check', family: 'controller', title: 'Preflight Checklist Trainer', heading: 'C172 Cockpit Procedure Deck',
    cardType: 'CheckItem', progType: 'FlightProgress', prefix: 'check', noun: 'Step',
    theme: {dark: true, accent: '#f97316', bg: '#0f172a', surface: '#1e293b'},
    seed: [
      {cardId: 'AV-1', prompt: 'Magneto check max RPM drop at 1700 RPM?', answer: 'Max 125 RPM drop, max 50 RPM differential', category: 'Runup', difficulty: 'medium', attempts: 3, correctCount: 3},
      {cardId: 'AV-2', prompt: 'Best glide speed (Vg) at gross weight?', answer: '65 KIAS flaps up', category: 'Emergency', difficulty: 'hard', attempts: 2, correctCount: 2},
      {cardId: 'AV-3', prompt: 'Fuel selector setting before takeoff?', answer: 'BOTH — verified detented', category: 'Pre-Takeoff', difficulty: 'easy', attempts: 4, correctCount: 4},
    ],
  },
];

function generateControllerApp(spec) {
  const C = spec.cardType;
  const G = spec.progType;
  const P = cap(spec.prefix);
  const c = themeCss(spec.theme);

  const typesTs = `export interface ${C} {
  cardId: string;
  prompt: string;
  answer: string;
  category: string;
  difficulty: string;
  attempts: number;
  correctCount: number;
}

export interface ${G} {
  currentIndex: number;
  totalCards: number;
  streak: number;
  accuracyPct: number;
  revealed: boolean;
}
`;

  const logicTs = `import type { ${C}, ${G} } from './types';

export function filter${P}Deck(cards: ${C}[], difficulty: string): ${C}[] {
  const out: ${C}[] = [];
  for (const card of cards) {
    if (difficulty === 'all' || card.difficulty === difficulty) {
      out.push(card);
    }
  }
  return out;
}

export function compute${P}Progress(cards: ${C}[], currentIndex: number, streak: number, revealed: boolean): ${G} {
  let attempts = 0;
  let hits = 0;
  for (const card of cards) {
    attempts += card.attempts;
    hits += card.correctCount;
  }
  const pct = attempts > 0 ? Math.round((hits / attempts) * 100) : 100;
  return {
    currentIndex: currentIndex,
    totalCards: cards.length,
    streak: streak,
    accuracyPct: pct,
    revealed: revealed,
  };
}

export function record${P}Answer(card: ${C}, isCorrect: boolean, streak: number): number {
  card.attempts += 1;
  if (isCorrect) {
    card.correctCount += 1;
    return streak + 1;
  }
  return 0;
}

export function step${P}Index(currentIndex: number, delta: number, total: number): number {
  if (total <= 0) {
    return 0;
  }
  return (currentIndex + delta + total) % total;
}

export function format${P}CardAccuracy(card: ${C}): string {
  const pct = card.attempts > 0 ? Math.round((card.correctCount / card.attempts) * 100) : 0;
  return card.category + ' · ' + card.difficulty.toUpperCase() + ' · ' + String(pct) + '%';
}
`;

  const uiTs = `import type { ${C}, ${G} } from './types';
import { format${P}CardAccuracy } from './logic';

export function render${P}Header(prog: ${G}, difficulty: string): void {
  const statsEl = document.getElementById('ctrl-stats');
  const barEl = document.getElementById('progress-fill');
  if (statsEl) {
    statsEl.textContent = 'Streak ' + String(prog.streak) + ' · Accuracy ' + String(prog.accuracyPct) + '% · Filter: ' + difficulty;
  }
  if (barEl) {
    const pct = prog.totalCards > 0 ? Math.round(((prog.currentIndex + 1) / prog.totalCards) * 100) : 0;
    barEl.style.width = String(pct) + '%';
  }
}

export function render${P}Stage(card: ${C} | null, prog: ${G}): void {
  const metaEl = document.getElementById('card-meta');
  const promptEl = document.getElementById('card-prompt');
  const ansEl = document.getElementById('card-answer');
  if (!card) {
    if (promptEl) {
      promptEl.textContent = 'No cards match filter';
    }
    return;
  }
  if (metaEl) {
    metaEl.textContent = String(prog.currentIndex + 1) + '/' + String(prog.totalCards) + ' · ' + format${P}CardAccuracy(card);
  }
  if (promptEl) {
    promptEl.textContent = card.prompt;
  }
  if (ansEl) {
    ansEl.textContent = prog.revealed ? card.answer : 'Press Reveal or Space to inspect answer / parameters';
    ansEl.className = prog.revealed ? 'answer shown' : 'answer hidden';
  }
}

export function render${P}HistoryStrip(stripEl: HTMLElement | null, cards: ${C}[], activeIdx: number): void {
  if (!stripEl) {
    return;
  }
  stripEl.innerHTML = '';
  for (let i = 0; i < cards.length; i += 1) {
    const pill = document.createElement('span');
    pill.className = i === activeIdx ? 'hist-pill active' : 'hist-pill';
    pill.textContent = cards[i].cardId + ' (' + String(cards[i].correctCount) + '/' + String(cards[i].attempts) + ')';
    stripEl.appendChild(pill);
  }
}
`;

  const mainTs = `import type { ${C} } from './types';
import { compute${P}Progress, filter${P}Deck, record${P}Answer, step${P}Index } from './logic';
import { render${P}Header, render${P}HistoryStrip, render${P}Stage } from './ui';

const ctrlState: { cards: ${C}[]; difficulty: string; index: number; streak: number; revealed: boolean } = {
  cards: ${JSON.stringify(spec.seed)},
  difficulty: 'all',
  index: 0,
  streak: 3,
  revealed: true,
};

export function refresh${P}Deck(): void {
  const deck = filter${P}Deck(ctrlState.cards, ctrlState.difficulty);
  if (ctrlState.index >= deck.length) {
    ctrlState.index = 0;
  }
  const prog = compute${P}Progress(deck, ctrlState.index, ctrlState.streak, ctrlState.revealed);
  render${P}Header(prog, ctrlState.difficulty);
  render${P}Stage(deck[ctrlState.index] || null, prog);
  render${P}HistoryStrip(document.getElementById('history-strip'), deck, ctrlState.index);
}

export function handle${P}RevealToggle(): void {
  ctrlState.revealed = !ctrlState.revealed;
  refresh${P}Deck();
}

export function handle${P}Score(isCorrect: boolean): void {
  const deck = filter${P}Deck(ctrlState.cards, ctrlState.difficulty);
  const current = deck[ctrlState.index];
  if (current) {
    ctrlState.streak = record${P}Answer(current, isCorrect, ctrlState.streak);
    ctrlState.index = step${P}Index(ctrlState.index, 1, deck.length);
    ctrlState.revealed = false;
    refresh${P}Deck();
  }
}

export function handle${P}Step(delta: number): void {
  const deck = filter${P}Deck(ctrlState.cards, ctrlState.difficulty);
  ctrlState.index = step${P}Index(ctrlState.index, delta, deck.length);
  ctrlState.revealed = false;
  refresh${P}Deck();
}

export function handle${P}Difficulty(diff: string): void {
  ctrlState.difficulty = diff;
  ctrlState.index = 0;
  refresh${P}Deck();
}

export function handle${P}Keydown(event: KeyboardEvent): void {
  if (event.key === ' ') {
    handle${P}RevealToggle();
  } else if (event.key === 'ArrowRight') {
    handle${P}Step(1);
  }
}

export function boot${P}Controller(): void {
  const revBtn = document.getElementById('btn-reveal');
  if (revBtn) {
    revBtn.addEventListener('click', handle${P}RevealToggle);
  }
  const okBtn = document.getElementById('btn-correct');
  if (okBtn) {
    okBtn.addEventListener('click', () => handle${P}Score(true));
  }
  const missBtn = document.getElementById('btn-missed');
  if (missBtn) {
    missBtn.addEventListener('click', () => handle${P}Score(false));
  }
  const prevBtn = document.getElementById('btn-prev');
  if (prevBtn) {
    prevBtn.addEventListener('click', () => handle${P}Step(-1));
  }
  const nextBtn = document.getElementById('btn-next');
  if (nextBtn) {
    nextBtn.addEventListener('click', () => handle${P}Step(1));
  }
  const diffSel = document.getElementById('diff-select') as HTMLSelectElement | null;
  if (diffSel) {
    diffSel.addEventListener('change', () => handle${P}Difficulty(diffSel.value));
  }
  document.addEventListener('keydown', handle${P}Keydown);
  refresh${P}Deck();
}

boot${P}Controller();
`;

  const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${spec.title}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 12px 16px; font-family: system-ui, -apple-system, sans-serif; background: ${c.bg}; color: ${c.text}; }
    header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
    h1 { margin: 0; font-size: 16px; color: ${c.accent}; }
    #ctrl-stats { font-size: 11px; font-weight: 600; color: ${c.muted}; }
    .progress-track { height: 7px; background: ${c.surfaceAlt}; border: 1px solid ${c.border}; border-radius: 999px; overflow: hidden; margin-bottom: 12px; }
    #progress-fill { height: 100%; background: ${c.accent}; width: 33%; }
    .stage { background: ${c.surface}; border: 1px solid ${c.border}; border-radius: 10px; padding: 16px; margin-bottom: 12px; min-height: 170px; display: flex; flex-direction: column; justify-content: space-between; }
    #card-meta { font-size: 11px; font-weight: 700; color: ${c.accent}; }
    #card-prompt { font-size: 17px; font-weight: 700; margin: 10px 0; }
    .answer { padding: 10px 12px; border-radius: 7px; font-size: 12.5px; background: ${c.surfaceAlt}; border: 1px dashed ${c.border}; }
    .answer.shown { border-style: solid; border-color: ${c.accent}; }
    .deck-controls { display: flex; justify-content: space-between; align-items: center; gap: 6px; margin-bottom: 12px; }
    .btn-group { display: flex; gap: 6px; }
    button, select { padding: 6px 10px; border-radius: 6px; border: 1px solid ${c.border}; background: ${c.surface}; color: ${c.text}; font-size: 11.5px; font-weight: 600; cursor: pointer; }
    button.primary { background: ${c.accent}; color: #fff; border-color: ${c.accent}; }
    button.good { background: ${c.ok}; color: #fff; border-color: ${c.ok}; }
    button.miss { background: ${c.danger}; color: #fff; border-color: ${c.danger}; }
    #history-strip { display: flex; gap: 6px; flex-wrap: wrap; }
    .hist-pill { font-size: 10.5px; padding: 3px 8px; border-radius: 999px; background: ${c.surfaceAlt}; border: 1px solid ${c.border}; }
    .hist-pill.active { border-color: ${c.accent}; color: ${c.accent}; font-weight: 700; }
  </style>
</head>
<body>
  <header>
    <h1>${spec.heading}</h1>
    <div id="ctrl-stats">Loading session...</div>
  </header>
  <div class="progress-track"><div id="progress-fill"></div></div>
  <section class="stage">
    <div id="card-meta">1/3</div>
    <div id="card-prompt">Loading...</div>
    <div id="card-answer" class="answer"></div>
  </section>
  <div class="deck-controls">
    <div class="btn-group">
      <button id="btn-prev" type="button" aria-label="Previous ${spec.noun}">← Prev</button>
      <button id="btn-reveal" class="primary" type="button" aria-label="Toggle Reveal">Reveal / Hide</button>
      <button id="btn-next" type="button" aria-label="Next ${spec.noun}">Next →</button>
    </div>
    <div class="btn-group">
      <button id="btn-correct" class="good" type="button" aria-label="Mark Correct">✓ Mastered</button>
      <button id="btn-missed" class="miss" type="button" aria-label="Mark Missed">✗ Retry</button>
      <select id="diff-select" aria-label="Filter Difficulty">
        <option value="all">All Levels</option>
        <option value="easy">Easy</option>
        <option value="medium">Medium</option>
        <option value="hard">Hard</option>
      </select>
    </div>
  </div>
  <div id="history-strip"></div>
  <script type="module" src="./app.min.js"></script>
</body>
</html>`;

  return {typesTs, logicTs, uiTs, mainTs, indexHtml, readySelector: '#history-strip .hist-pill'};
}

// ============================================================================
// ALL 64 SPECS + COMPILER PIPELINES + CHROME CAPTURE
// ============================================================================
const ALL_SPECS = [
  ...KANBAN_SPECS,
  ...CANVAS_SPECS,
  ...ANALYTICS_SPECS,
  ...WIZARD_SPECS,
  ...TABLE_SPECS,
  ...SCHEDULER_SPECS,
  ...WORKSPACE_SPECS,
  ...CONTROLLER_SPECS,
];

const GENERATORS = {
  kanban: generateKanbanApp,
  canvas: generateCanvasApp,
  analytics: generateAnalyticsApp,
  wizard: generateWizardApp,
  table: generateTableApp,
  scheduler: generateSchedulerApp,
  workspace: generateWorkspaceApp,
  controller: generateControllerApp,
};

function compilerForIndex(idx) {
  // 26 esbuild (40.6%), 25 terser (39.1%), 13 javascript-obfuscator (20.3%)
  if (idx === 63) return 'javascript-obfuscator';
  const r = idx % 5;
  if (r === 0 || r === 1) return 'esbuild';
  if (r === 2 || r === 3) return 'terser';
  return 'javascript-obfuscator';
}

function lineColAt(code, offset) {
  let line = 1;
  let col = 0;
  for (let i = 0; i < offset && i < code.length; i++) {
    if (code.charCodeAt(i) === 10) {
      line++;
      col = 0;
    } else {
      col++;
    }
  }
  return {line, col};
}

function stripTsAnnotations(fnSource) {
  return esbuild.transformSync(fnSource, {
    loader: 'tsx',
    jsx: 'preserve',
    target: 'esnext',
  }).code.trim();
}

function extractAuthoredFunctions(srcDir) {
  const byFile = new Map();
  for (const name of fs.readdirSync(srcDir)) {
    if (!name.endsWith('.ts') && !name.endsWith('.tsx')) continue;
    const full = path.join(srcDir, name);
    const code = fs.readFileSync(full, 'utf8');
    const ast = babelParse(code, {sourceType: 'module', plugins: ['typescript', 'jsx']});
    const fns = [];
    for (const stmt of ast.program.body) {
      const decl = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt;
      if (decl?.type === 'FunctionDeclaration' && decl.id?.name) {
        const rawSrc = code.slice(decl.start, decl.end);
        fns.push({
          name: decl.id.name,
          startLine: decl.loc.start.line,
          endLine: decl.loc.end.line,
          source: stripTsAnnotations(rawSrc),
          authoredPath: `src/${name}`,
        });
      }
    }
    byFile.set(`src/${name}`, fns);
  }
  return byFile;
}

function alignCompiledToAuthored(compiledCode, mapJson, authoredByFile, repoId, assetName, compiler) {
  const trace = new TraceMap(mapJson);
  const ast = babelParse(compiledCode, {sourceType: 'unambiguous', errorRecovery: true});
  const pairs = [];
  const seenAuthored = new Set();

  for (const stmt of ast.program.body) {
    let fnNode = null;
    let emittedName = null;
    let spanNode = stmt;
    if (stmt.type === 'FunctionDeclaration' && stmt.id?.name) {
      fnNode = stmt;
      emittedName = stmt.id.name;
    } else if (stmt.type === 'VariableDeclaration') {
      for (const d of stmt.declarations) {
        if (d.id?.type === 'Identifier' && (d.init?.type === 'FunctionExpression' || d.init?.type === 'ArrowFunctionExpression')) {
          fnNode = d.init;
          emittedName = d.id.name;
          spanNode = d;
          break;
        }
      }
    }
    if (!fnNode || !emittedName) continue;

    // Try start, id start, and body start to handle slight sourcemap offset shifts
    const probeOffsets = [spanNode.start];
    if (fnNode.id?.start != null) probeOffsets.push(fnNode.id.start);
    if (fnNode.body?.start != null) probeOffsets.push(fnNode.body.start + 1);

    let hit = null;
    for (const off of probeOffsets) {
      const lc = lineColAt(compiledCode, off);
      const orig = originalPositionFor(trace, {line: lc.line, column: lc.col});
      if (!orig?.source || orig.line == null) continue;
      const normSrc = orig.source.replace(/^\.\//, '').replace(/^.*?src\//, 'src/');
      const fns = authoredByFile.get(normSrc) || [];
      const found = fns.find(f => orig.line >= f.startLine && orig.line <= f.endLine);
      if (found) {
        hit = found;
        break;
      }
    }
    if (!hit) continue;
    const key = `${hit.authoredPath}::${hit.name}`;
    if (seenAuthored.has(key)) continue;
    seenAuthored.add(key);

    pairs.push({
      unitKind: 'function',
      language: 'js',
      authoredPath: hit.authoredPath,
      suggestedName: hit.name,
      source: hit.source,
      compiled: [{asset: assetName, start: spanNode.start, end: spanNode.end, code: compiledCode.slice(spanNode.start, spanNode.end)}],
      repo: repoId,
      split: 'train',
      wave: 'sourcemedic-v2-web-apps-v2',
      profile: `native-${compiler}`,
    });
  }
  return pairs;
}

async function compileAppBundle(entryFile, capDir, compiler) {
  const outJs = path.join(capDir, 'app.min.js');
  const outMap = path.join(capDir, 'app.min.js.map');

  if (compiler === 'esbuild') {
    await esbuild.build({
      entryPoints: [entryFile],
      bundle: true,
      minify: true,
      sourcemap: 'external',
      format: 'esm',
      target: 'es2020',
      outfile: outJs,
    });
    const compiledCode = fs.readFileSync(outJs, 'utf8');
    const mapJson = JSON.parse(fs.readFileSync(outMap, 'utf8'));
    return {compiledCode, mapJson};
  }

  // First stage: esbuild --bundle --sourcemap (unminified)
  const rawBuild = await esbuild.build({
    entryPoints: [entryFile],
    bundle: true,
    minify: false,
    sourcemap: 'external',
    format: 'esm',
    target: 'es2020',
    write: false,
    outfile: 'app.js',
  });
  const rawCode = rawBuild.outputFiles.find(f => f.path.endsWith('.js')).text;
  const rawMapText = rawBuild.outputFiles.find(f => f.path.endsWith('.map')).text;

  if (compiler === 'terser') {
    const tRes = await terser.minify(rawCode, {
      module: true,
      compress: {
        defaults: true,
        inline: false,
        reduce_funcs: false,
      },
      mangle: {toplevel: true},
      sourceMap: {
        content: rawMapText,
        url: 'app.min.js.map',
      },
    });
    if (!tRes.code || !tRes.map) {
      throw new Error('terser failed to emit code/map');
    }
    fs.writeFileSync(outJs, tRes.code);
    fs.writeFileSync(outMap, typeof tRes.map === 'string' ? tRes.map : JSON.stringify(tRes.map));
    return {compiledCode: tRes.code, mapJson: typeof tRes.map === 'string' ? JSON.parse(tRes.map) : tRes.map};
  }

  if (compiler === 'javascript-obfuscator') {
    const obfRes = JavaScriptObfuscator.obfuscate(rawCode, {
      compact: true,
      stringArray: true,
      stringArrayThreshold: 0.75,
      numbersToExpressions: false,
      simplify: true,
      splitStrings: false,
      controlFlowFlattening: false,
      deadCodeInjection: false,
      identifierNamesGenerator: 'hexadecimal',
      renameGlobals: false,
      transformObjectKeys: false,
      sourceMap: true,
      sourceMapMode: 'separate',
    });
    const obfCode = obfRes.getObfuscatedCode();
    const obfMapObj = JSON.parse(obfRes.getSourceMap());
    obfMapObj.sources = ['app.js'];
    const chainedMap = remapping([obfMapObj, JSON.parse(rawMapText)], () => null);
    fs.writeFileSync(outJs, obfCode);
    fs.writeFileSync(outMap, JSON.stringify(chainedMap));
    return {compiledCode: obfCode, mapJson: chainedMap};
  }

  throw new Error(`Unknown compiler: ${compiler}`);
}

async function renderAppInChrome(browser, appDir, capDir, readySelector) {
  const srv = http.createServer((req, res) => {
    const cleanUrl = (req.url || '/').split('?')[0];
    const p = cleanUrl === '/' || cleanUrl === '/index.html' ? 'index.html' : cleanUrl.replace(/^\/+/, '');
    const full = path.join(capDir, p);
    if (!fs.existsSync(full)) {
      res.writeHead(404);
      res.end();
      return;
    }
    const ct = p.endsWith('.html') ? 'text/html; charset=utf-8'
      : p.endsWith('.js') ? 'application/javascript; charset=utf-8'
      : p.endsWith('.map') ? 'application/json; charset=utf-8'
      : 'application/octet-stream';
    res.writeHead(200, {'Content-Type': ct});
    res.end(fs.readFileSync(full));
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;

  const pageErrors = [];
  const page = await browser.newPage({viewport: {width: 640, height: 400}});
  page.on('pageerror', err => pageErrors.push(String(err)));
  try {
    await page.goto(`http://127.0.0.1:${port}/`, {waitUntil: 'networkidle'});
    await page.waitForSelector(readySelector, {timeout: 8000});
    const shotPath = path.join(appDir, 'screenshot.png');
    await page.screenshot({path: shotPath, type: 'png'});
    const renderedHtml = await page.content();
    const domInfo = await page.evaluate(() => ({
      title: document.title,
      text: (document.body.innerText || '').slice(0, 800),
      buttons: Array.from(document.querySelectorAll('button')).map(b => b.textContent?.trim() || b.getAttribute('aria-label') || '').filter(Boolean).slice(0, 20),
      headings: Array.from(document.querySelectorAll('h1,h2')).map(h => h.textContent?.trim() || '').filter(Boolean).slice(0, 10),
    }));
    fs.writeFileSync(path.join(appDir, 'rendered.html'), renderedHtml);
    fs.writeFileSync(path.join(appDir, 'ref_dom.json'), JSON.stringify(domInfo, null, 2));
    if (pageErrors.length > 0) {
      throw new Error(`Page errors in ${appDir}: ${pageErrors.join(' | ')}`);
    }
    const stat = fs.statSync(shotPath);
    if (stat.size < 2000) {
      throw new Error(`Screenshot too small (${stat.size} bytes) in ${appDir}`);
    }
    return {shotPath, shotBytes: stat.size};
  } finally {
    await page.close();
    await new Promise(resolve => srv.close(resolve));
  }
}

async function main() {
  // Verify zero slug collisions with v1 24 apps
  const v1Dir = path.resolve('.local/sourcemedic-v2-web-apps');
  const v1Slugs = new Set(fs.existsSync(v1Dir) ? fs.readdirSync(v1Dir) : []);
  const seenIds = new Set();
  for (const spec of ALL_SPECS) {
    if (seenIds.has(spec.id)) throw new Error(`Duplicate v2 slug: ${spec.id}`);
    if (v1Slugs.has(spec.id)) throw new Error(`Slug overlaps v1 app: ${spec.id}`);
    seenIds.add(spec.id);
  }
  if (ALL_SPECS.length !== 64) {
    throw new Error(`Expected 64 apps, got ${ALL_SPECS.length}`);
  }

  fs.mkdirSync(OUT_ROOT, {recursive: true});
  const browser = await chromium.launch({
    executablePath: CHROME_PATH,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  const manifestApps = [];
  const byFamily = {};
  const byCompiler = {};

  try {
    for (let idx = 0; idx < ALL_SPECS.length; idx++) {
      const spec = ALL_SPECS[idx];
      const compiler = compilerForIndex(idx);
      const gen = GENERATORS[spec.family];
      if (!gen) throw new Error(`No generator for family ${spec.family}`);

      const appDir = path.join(OUT_ROOT, spec.id);
      const srcDir = path.join(appDir, 'source/src');
      const capDir = path.join(appDir, 'capture/native');
      fs.mkdirSync(srcDir, {recursive: true});
      fs.mkdirSync(capDir, {recursive: true});

      const {typesTs, logicTs, uiTs, mainTs, indexHtml, readySelector} = gen(spec);
      fs.writeFileSync(path.join(srcDir, 'types.ts'), typesTs);
      fs.writeFileSync(path.join(srcDir, 'logic.ts'), logicTs);
      fs.writeFileSync(path.join(srcDir, 'ui.ts'), uiTs);
      fs.writeFileSync(path.join(srcDir, 'main.ts'), mainTs);
      fs.writeFileSync(path.join(capDir, 'index.html'), indexHtml);

      const {compiledCode, mapJson} = await compileAppBundle(path.join(srcDir, 'main.ts'), capDir, compiler);
      const authoredByFile = extractAuthoredFunctions(srcDir);
      const pairs = alignCompiledToAuthored(compiledCode, mapJson, authoredByFile, spec.id, 'app.min.js', compiler);
      if (pairs.length < 6) {
        throw new Error(`Too few aligned pairs (${pairs.length}) for ${spec.id} (${compiler})`);
      }
      fs.writeFileSync(
        path.join(appDir, 'pairs-native.jsonl'),
        pairs.map(p => JSON.stringify(p)).join('\n') + '\n',
      );

      const {shotPath, shotBytes} = await renderAppInChrome(browser, appDir, capDir, readySelector);

      byFamily[spec.family] = (byFamily[spec.family] || 0) + 1;
      byCompiler[compiler] = (byCompiler[compiler] || 0) + 1;

      manifestApps.push({
        id: spec.id,
        family: spec.family,
        compiler,
        title: spec.title,
        pairs: pairs.length,
        screenshot: shotPath,
        screenshot_bytes: shotBytes,
        bundle_bytes: compiledCode.length,
      });
    }
  } finally {
    await browser.close();
  }

  const manifest = {
    schema_version: 'sourcemedic.v2.web-apps-v2.v1',
    total_apps: manifestApps.length,
    total_pairs: manifestApps.reduce((a, b) => a + b.pairs, 0),
    by_family: byFamily,
    by_compiler: byCompiler,
    apps: manifestApps,
  };
  fs.writeFileSync(path.join(OUT_ROOT, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(JSON.stringify({
    ok: true,
    total_apps: manifest.total_apps,
    total_pairs: manifest.total_pairs,
    by_family: byFamily,
    by_compiler: byCompiler,
  }, null, 2));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
