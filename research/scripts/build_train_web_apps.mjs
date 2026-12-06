#!/usr/bin/env node
/**
 * Build 24 fresh, train-only multimodal full-stack web apps with:
 *   - Multi-module TypeScript source (types.ts, logic.ts, ui.ts, main.ts) with real domain structs,
 *     multi-hop top-down call graphs, callbacks, and DOM event listeners
 *   - Real styled `index.html` with headings, forms, inputs, buttons, aria-labels, data-testids
 *   - Minified production bundles (`esbuild --bundle --minify --sourcemap`) with exact source maps
 *   - Real live rendered `640x400` PNG screenshots + rendered DOM telemetry via headless Chrome
 *   - Source-map aligned `pairs-native.jsonl` (`split: "train"`) ready for `build_cluster_training_rows.py`
 *
 * Strictly disjoint from all eval/benchmark families (zero overlap with v0/v1/diversity fixtures).
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {createRequire} from 'node:module';
import {parse as babelParse} from '../../service/node_modules/@babel/parser/lib/index.js';
import {TraceMap, originalPositionFor} from '../../service/node_modules/@jridgewell/trace-mapping/dist/trace-mapping.mjs';

const require = createRequire(import.meta.url);
const esbuild = require('../../service/node_modules/esbuild');
const {chromium} = require('../node_modules/playwright-core');

const OUT_ROOT = path.resolve('.local/sourcemedic-v2-web-apps');
const CHROME_PATH = process.env.CHROMIUM_PATH || '/usr/bin/google-chrome';

const APP_SPECS = [
  {id: 'train-kanban-sprint', title: 'Sprint Kanban Board', heading: 'Active Sprint Tasks', accent: '#2563eb', typeName: 'SprintCard', fields: ['cardId', 'title', 'points', 'column', 'assignee'], itemLabel: 'Add Task', actionLabel: 'Move to Done', filterLabel: 'Filter High Priority', metricName: 'Velocity Points', seed: [{cardId: 'T-101', title: 'Migrate auth middleware', points: 5, column: 'doing', assignee: 'Ada'}, {cardId: 'T-102', title: 'Fix billing webhook retry', points: 3, column: 'todo', assignee: 'Linus'}, {cardId: 'T-103', title: 'Ship dark mode tokens', points: 2, column: 'done', assignee: 'Grace'}]},
  {id: 'train-expense-splitter', title: 'Trip Expense Splitter', heading: 'Shared Group Expenses', accent: '#059669', typeName: 'ExpenseRecord', fields: ['expenseId', 'description', 'amountCents', 'payer', 'splitCount'], itemLabel: 'Log Expense', actionLabel: 'Settle Balances', filterLabel: 'Show Unsettled', metricName: 'Total Spend', seed: [{expenseId: 'E-1', description: 'Mountain cabin rental', amountCents: 48000, payer: 'Maya', splitCount: 4}, {expenseId: 'E-2', description: 'Groceries and coffee', amountCents: 12400, payer: 'Sam', splitCount: 4}]},
  {id: 'train-recipe-macros', title: 'Recipe Nutrition Lab', heading: 'Ingredient Macro Calculator', accent: '#d97706', typeName: 'IngredientItem', fields: ['sku', 'ingredient', 'grams', 'proteinG', 'calories'], itemLabel: 'Add Ingredient', actionLabel: 'Scale Servings', filterLabel: 'High Protein Only', metricName: 'Total Calories', seed: [{sku: 'I-1', ingredient: 'Rolled oats', grams: 80, proteinG: 11, calories: 304}, {sku: 'I-2', ingredient: 'Greek yogurt', grams: 150, proteinG: 15, calories: 130}]},
  {id: 'train-stock-watchlist', title: 'Equity Watchlist Terminal', heading: 'Portfolio Watchlist', accent: '#0f766e', typeName: 'EquityQuote', fields: ['ticker', 'company', 'price', 'changePct', 'shares'], itemLabel: 'Track Ticker', actionLabel: 'Rebalance Alerts', filterLabel: 'Gainers Only', metricName: 'Market Value', seed: [{ticker: 'ACME', company: 'Acme Robotics', price: 142.5, changePct: 2.4, shares: 15}, {ticker: 'NOVA', company: 'Nova Energy', price: 68.2, changePct: -1.1, shares: 30}]},
  {id: 'train-habit-streaks', title: 'Daily Habit Tracker', heading: 'Consistency Streaks', accent: '#7c3aed', typeName: 'HabitEntry', fields: ['habitId', 'habitName', 'streakDays', 'targetPerWeek', 'completedToday'], itemLabel: 'Create Habit', actionLabel: 'Check In Today', filterLabel: 'Active Streaks', metricName: 'Completion Rate', seed: [{habitId: 'H-1', habitName: 'Morning 5k run', streakDays: 14, targetPerWeek: 5, completedToday: 1}, {habitId: 'H-2', habitName: 'Read 30 pages', streakDays: 9, targetPerWeek: 7, completedToday: 0}]},
  {id: 'train-flight-wizard', title: 'Flight Itinerary Planner', heading: 'Multi-Leg Flight Search', accent: '#0284c7', typeName: 'FlightLeg', fields: ['flightNo', 'route', 'durationMin', 'fareUsd', 'stops'], itemLabel: 'Add Flight Leg', actionLabel: 'Compare Fares', filterLabel: 'Nonstop Only', metricName: 'Total Airfare', seed: [{flightNo: 'SK402', route: 'SFO -> LHR', durationMin: 615, fareUsd: 780, stops: 0}, {flightNo: 'LH904', route: 'LHR -> ZRH', durationMin: 105, fareUsd: 165, stops: 0}]},
  {id: 'train-invoice-studio', title: 'Freelance Invoice Studio', heading: 'Client Billing Line Items', accent: '#4f46e5', typeName: 'InvoiceLine', fields: ['lineId', 'service', 'hours', 'rateUsd', 'taxable'], itemLabel: 'Add Line Item', actionLabel: 'Finalize Invoice', filterLabel: 'Taxable Services', metricName: 'Grand Total', seed: [{lineId: 'L-1', service: 'Backend API architecture', hours: 12, rateUsd: 150, taxable: 1}, {lineId: 'L-2', service: 'Security audit review', hours: 6, rateUsd: 180, taxable: 1}]},
  {id: 'train-workout-logger', title: 'Strength Workout Log', heading: 'Training Session Sets', accent: '#dc2626', typeName: 'LiftSet', fields: ['setId', 'exercise', 'weightKg', 'reps', 'rpe'], itemLabel: 'Record Set', actionLabel: 'Compute 1RM', filterLabel: 'Compound Lifts', metricName: 'Session Volume', seed: [{setId: 'S-1', exercise: 'Back Squat', weightKg: 120, reps: 5, rpe: 8}, {setId: 'S-2', exercise: 'Overhead Press', weightKg: 60, reps: 8, rpe: 7}]},
  {id: 'train-snippet-vault', title: 'Code Snippet Vault', heading: 'Saved Engineering Snippets', accent: '#1d4ed8', typeName: 'SnippetDoc', fields: ['docId', 'title', 'language', 'usageCount', 'pinned'], itemLabel: 'Save Snippet', actionLabel: 'Copy Selected', filterLabel: 'Pinned Only', metricName: 'Total Reuses', seed: [{docId: 'SN-1', title: 'Debounce hook TS', language: 'typescript', usageCount: 19, pinned: 1}, {docId: 'SN-2', title: 'Postgres upsert CTE', language: 'sql', usageCount: 11, pinned: 0}]},
  {id: 'train-podcast-queue', title: 'Podcast Queue Player', heading: 'Up Next Episodes', accent: '#9333ea', typeName: 'PodcastEpisode', fields: ['epId', 'episodeTitle', 'showName', 'minutes', 'played'], itemLabel: 'Queue Episode', actionLabel: 'Mark Played', filterLabel: 'Unplayed Queue', metricName: 'Queue Minutes', seed: [{epId: 'P-1', episodeTitle: 'Compilers in Practice', showName: 'Systems FM', minutes: 48, played: 0}, {epId: 'P-2', episodeTitle: 'Zero-Copy Parsing', showName: 'Bytecode Weekly', minutes: 35, played: 0}]},
  {id: 'train-issue-triage', title: 'Bug Triage Console', heading: 'Incoming Issue Queue', accent: '#b91c1c', typeName: 'IssueTicket', fields: ['ticketId', 'summary', 'severity', 'upvotes', 'triaged'], itemLabel: 'File Bug', actionLabel: 'Escalate P0', filterLabel: 'Untriaged Bugs', metricName: 'Severity Score', seed: [{ticketId: 'BUG-41', summary: 'Memory leak in worker pool', severity: 5, upvotes: 22, triaged: 0}, {ticketId: 'BUG-42', summary: 'Safari flex wrap glitch', severity: 2, upvotes: 6, triaged: 1}]},
  {id: 'train-flashcard-srs', title: 'Spaced Repetition Deck', heading: 'Active Study Flashcards', accent: '#0d9488', typeName: 'StudyCard', fields: ['cardId', 'prompt', 'easeFactor', 'intervalDays', 'due'], itemLabel: 'New Flashcard', actionLabel: 'Rate Good', filterLabel: 'Due Today', metricName: 'Cards Due', seed: [{cardId: 'FC-1', prompt: 'Tarjan SCC complexity', easeFactor: 250, intervalDays: 4, due: 1}, {cardId: 'FC-2', prompt: 'Z3 MaxSMT soft clauses', easeFactor: 230, intervalDays: 2, due: 1}]},
  {id: 'train-event-rsvp', title: 'Event RSVP Manager', heading: 'Guest Attendance Roster', accent: '#db2777', typeName: 'GuestRsvp', fields: ['guestId', 'fullName', 'partySize', 'dietary', 'confirmed'], itemLabel: 'Add Guest', actionLabel: 'Confirm RSVP', filterLabel: 'Confirmed Guests', metricName: 'Total Headcount', seed: [{guestId: 'G-1', fullName: 'Elena Rostova', partySize: 2, dietary: 'vegan', confirmed: 1}, {guestId: 'G-2', fullName: 'Marcus Vance', partySize: 3, dietary: 'none', confirmed: 0}]},
  {id: 'train-weather-station', title: 'Weather Telemetry Grid', heading: 'Regional Sensor Readings', accent: '#0369a1', typeName: 'SensorReading', fields: ['stationId', 'location', 'tempC', 'humidityPct', 'windKph'], itemLabel: 'Log Sensor', actionLabel: 'Refresh Alerts', filterLabel: 'High Wind', metricName: 'Average Temp', seed: [{stationId: 'W-1', location: 'Pacific Ridge', tempC: 16, humidityPct: 74, windKph: 28}, {stationId: 'W-2', location: 'Valley Floor', tempC: 24, humidityPct: 45, windKph: 11}]},
  {id: 'train-bookmark-desk', title: 'Research Bookmark Desk', heading: 'Reading List Archive', accent: '#ca8a04', typeName: 'BookmarkRec', fields: ['bmId', 'headline', 'domain', 'readMin', 'starred'], itemLabel: 'Save Link', actionLabel: 'Archive Read', filterLabel: 'Starred Links', metricName: 'Reading Time', seed: [{bmId: 'B-1', headline: 'Modular Decompilation Survey', domain: 'arxiv.org', readMin: 18, starred: 1}, {bmId: 'B-2', headline: 'WebAssembly GC Spec', domain: 'w3.org', readMin: 12, starred: 0}]},
  {id: 'train-budget-envelopes', title: 'Envelope Budget Planner', heading: 'Monthly Spending Envelopes', accent: '#15803d', typeName: 'BudgetBucket', fields: ['bucketId', 'category', 'limitUsd', 'spentUsd', 'locked'], itemLabel: 'New Envelope', actionLabel: 'Rollover Surplus', filterLabel: 'Over 80% Used', metricName: 'Remaining Budget', seed: [{bucketId: 'BG-1', category: 'Groceries', limitUsd: 600, spentUsd: 420, locked: 0}, {bucketId: 'BG-2', category: 'Cloud Hosting', limitUsd: 250, spentUsd: 215, locked: 1}]},
  {id: 'train-poll-studio', title: 'Team Poll Studio', heading: 'Live Consensus Voting', accent: '#6d28d9', typeName: 'PollChoice', fields: ['optId', 'label', 'votes', 'weight', 'open'], itemLabel: 'Add Option', actionLabel: 'Cast Vote', filterLabel: 'Leading Choices', metricName: 'Total Votes', seed: [{optId: 'O-1', label: 'Ship v2 on Thursday', votes: 14, weight: 1, open: 1}, {optId: 'O-2', label: 'Hold for load test', votes: 9, weight: 1, open: 1}]},
  {id: 'train-pomodoro-focus', title: 'Focus Session Timer', heading: 'Deep Work Blocks', accent: '#ea580c', typeName: 'FocusBlock', fields: ['blockId', 'taskName', 'durationMin', 'interruptions', 'completed'], itemLabel: 'Queue Block', actionLabel: 'Complete Block', filterLabel: 'Zero Interruptions', metricName: 'Focused Minutes', seed: [{blockId: 'F-1', taskName: 'Draft RFC architecture', durationMin: 50, interruptions: 0, completed: 1}, {blockId: 'F-2', taskName: 'Review PR #418', durationMin: 25, interruptions: 1, completed: 0}]},
  {id: 'train-warehouse-sku', title: 'Warehouse Inventory Hub', heading: 'Bin Stock Levels', accent: '#334155', typeName: 'StockSku', fields: ['skuCode', 'itemName', 'onHand', 'reorderPoint', 'unitCost'], itemLabel: 'Receive Stock', actionLabel: 'Flag Reorder', filterLabel: 'Low Stock Only', metricName: 'Inventory Value', seed: [{skuCode: 'SKU-88', itemName: 'Brushless Servo 24V', onHand: 14, reorderPoint: 20, unitCost: 45}, {skuCode: 'SKU-89', itemName: 'Carbon Bearing Pack', onHand: 62, reorderPoint: 25, unitCost: 12}]},
  {id: 'train-color-palette', title: 'Design Palette Studio', heading: 'Accessible Color Tokens', accent: '#be185d', typeName: 'ColorToken', fields: ['tokenId', 'tokenName', 'hexCode', 'contrastRatio', 'approved'], itemLabel: 'Add Swatch', actionLabel: 'Check WCAG AA', filterLabel: 'AA Passing Only', metricName: 'Mean Contrast', seed: [{tokenId: 'C-1', tokenName: 'surface-ink', hexCode: '#1e293b', contrastRatio: 126, approved: 1}, {tokenId: 'C-2', tokenName: 'accent-coral', hexCode: '#f43f5e', contrastRatio: 48, approved: 1}]},
  {id: 'train-unit-converter', title: 'Engineering Unit Desk', heading: 'Saved Formula Conversions', accent: '#0e7490', typeName: 'ConversionEntry', fields: ['convId', 'metricLabel', 'inputVal', 'factor', 'verified'], itemLabel: 'Add Conversion', actionLabel: 'Batch Convert', filterLabel: 'Verified Formulas', metricName: 'Converted Sum', seed: [{convId: 'U-1', metricLabel: 'kPa to PSI', inputVal: 250, factor: 145, verified: 1}, {convId: 'U-2', metricLabel: 'Nm to ft-lb', inputVal: 90, factor: 738, verified: 1}]},
  {id: 'train-meeting-actions', title: 'Meeting Action Tracker', heading: 'Follow-Up Deliverables', accent: '#4338ca', typeName: 'ActionItem', fields: ['actionId', 'deliverable', 'owner', 'dueDays', 'done'], itemLabel: 'Add Action', actionLabel: 'Mark Complete', filterLabel: 'Due Within 3 Days', metricName: 'Open Actions', seed: [{actionId: 'A-1', deliverable: 'Publish Q3 latency report', owner: 'Priya', dueDays: 2, done: 0}, {actionId: 'A-2', deliverable: 'Rotate staging certs', owner: 'Noah', dueDays: 5, done: 0}]},
  {id: 'train-beat-sequencer', title: 'Step Beat Sequencer', heading: 'Pattern Track Lanes', accent: '#c026d3', typeName: 'TrackLane', fields: ['laneId', 'instrument', 'bpm', 'gainPct', 'muted'], itemLabel: 'Add Track', actionLabel: 'Toggle Mute', filterLabel: 'Active Lanes', metricName: 'Active Energy', seed: [{laneId: 'K-1', instrument: 'Analog Kick 808', bpm: 124, gainPct: 85, muted: 0}, {laneId: 'K-2', instrument: 'Crisp Hi-Hat', bpm: 124, gainPct: 60, muted: 0}]},
  {id: 'train-blog-editor', title: 'Markdown Blog Studio', heading: 'Article Draft Pipeline', accent: '#1e40af', typeName: 'ArticleDraft', fields: ['slug', 'headline', 'wordCount', 'readScore', 'published'], itemLabel: 'New Draft', actionLabel: 'Publish Selected', filterLabel: 'Ready to Publish', metricName: 'Total Words', seed: [{slug: 'wasm-sandbox', headline: 'Sandboxing JS with Bubblewrap', wordCount: 1420, readScore: 92, published: 0}, {slug: 'source-maps-v3', headline: 'Aligning Token Streams for Maps', wordCount: 1850, readScore: 95, published: 1}]},
];

function generateAppSources(spec) {
  const [f0, f1, f2, f3, f4] = spec.fields;
  const T = spec.typeName;
  const camel = T[0].toLowerCase() + T.slice(1);

  const typesTs = `export interface ${T} {
  ${f0}: string;
  ${f1}: string;
  ${f2}: number;
  ${f3}: number | string;
  ${f4}: number | string;
}

export interface WorkspaceSummary {
  totalCount: number;
  primaryMetric: number;
  filteredCount: number;
  activeFilter: boolean;
}
`;

  const logicTs = `import type { ${T}, WorkspaceSummary } from './types';

export function computeItemScore(entry: ${T}): number {
  const base = Number(entry.${f2}) || 0;
  const weight = typeof entry.${f3} === 'number' ? entry.${f3} : 1;
  return Math.round(base * (weight > 0 ? weight : 1));
}

export function matchesPriorityFilter(entry: ${T}, activeOnly: boolean): boolean {
  if (!activeOnly) return true;
  if (typeof entry.${f4} === 'number') return entry.${f4} > 0;
  return String(entry.${f4} || '').length > 0 && String(entry.${f4}) !== 'done';
}

export function formatRecordRow(entry: ${T}): string {
  const score = computeItemScore(entry);
  return \`\${entry.${f0}} — \${entry.${f1}} [\${entry.${f2}} | \${entry.${f3}} | \${entry.${f4}}] (score \${score})\`;
}

export function summarizeWorkspace(entries: ${T}[], activeOnly: boolean): WorkspaceSummary {
  const visible = entries.filter((item) => matchesPriorityFilter(item, activeOnly));
  const scores = visible.map(computeItemScore);
  const primaryMetric = scores.reduce((acc, v) => acc + v, 0);
  return {
    totalCount: entries.length,
    primaryMetric,
    filteredCount: visible.length,
    activeFilter: activeOnly,
  };
}

export function createEntryFromForm(label: string, numericVal: number, seq: number): ${T} {
  const cleanLabel = String(label || '').trim();
  if (!cleanLabel) throw new Error('Missing required label for ${spec.title}');
  return {
    ${f0}: \`NEW-\${seq}\`,
    ${f1}: cleanLabel,
    ${f2}: Math.max(1, Number(numericVal) || 1),
    ${f3}: 1,
    ${f4}: 1,
  };
}
`;

  const uiTs = `import type { ${T} } from './types';
import { formatRecordRow, matchesPriorityFilter, summarizeWorkspace } from './logic';

export function renderMetricBadge(summaryEl: HTMLElement | null, entries: ${T}[], activeOnly: boolean): void {
  if (!summaryEl) return;
  const stats = summarizeWorkspace(entries, activeOnly);
  summaryEl.textContent = \`\${stats.filteredCount}/\${stats.totalCount} items · ${spec.metricName}: \${stats.primaryMetric}\`;
}

export function renderEntryList(listEl: HTMLElement | null, entries: ${T}[], activeOnly: boolean, onSelect: (id: string) => void): void {
  if (!listEl) return;
  listEl.innerHTML = '';
  const visible = entries.filter((item) => matchesPriorityFilter(item, activeOnly));
  for (const item of visible) {
    const li = document.createElement('li');
    li.className = 'record-row';
    li.setAttribute('data-item-id', item.${f0});
    const span = document.createElement('span');
    span.textContent = formatRecordRow(item);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'row-action-btn';
    btn.textContent = '${spec.actionLabel}';
    btn.onclick = () => onSelect(item.${f0});
    li.appendChild(span);
    li.appendChild(btn);
    listEl.appendChild(li);
  }
}
`;

  const mainTs = `import type { ${T} } from './types';
import { createEntryFromForm } from './logic';
import { renderEntryList, renderMetricBadge } from './ui';

const state: { entries: ${T}[]; filterOnly: boolean; nextSeq: number } = {
  entries: ${JSON.stringify(spec.seed)},
  filterOnly: false,
  nextSeq: ${spec.seed.length + 1},
};

export function refreshDashboard(): void {
  const listEl = document.getElementById('items-list');
  const summaryEl = document.getElementById('metric-summary');
  renderMetricBadge(summaryEl, state.entries, state.filterOnly);
  renderEntryList(listEl, state.entries, state.filterOnly, handleSelectItem);
}

export function handleSelectItem(targetId: string): void {
  for (const item of state.entries) {
    if (item.${f0} === targetId) {
      item.${f2} = Number(item.${f2}) + 1;
    }
  }
  refreshDashboard();
}

export function handleAddSubmit(event: Event): void {
  event.preventDefault();
  const titleInput = document.querySelector('#entry-title-input') as HTMLInputElement | null;
  const valInput = document.querySelector('#entry-value-input') as HTMLInputElement | null;
  const next = createEntryFromForm(titleInput?.value || '${spec.itemLabel}', Number(valInput?.value || 5), state.nextSeq++);
  state.entries.push(next);
  if (titleInput) titleInput.value = '';
  refreshDashboard();
}

export function handleToggleFilter(): void {
  state.filterOnly = !state.filterOnly;
  refreshDashboard();
}

export function handleResetWorkspace(): void {
  state.filterOnly = false;
  refreshDashboard();
}

export function bootApp(): void {
  const form = document.querySelector('#create-entry-form');
  if (form) form.addEventListener('submit', handleAddSubmit);
  const filterBtn = document.getElementById('filter-toggle-btn');
  if (filterBtn) filterBtn.addEventListener('click', handleToggleFilter);
  const resetBtn = document.querySelector('[data-testid="reset-workspace-btn"]');
  if (resetBtn) resetBtn.addEventListener('click', handleResetWorkspace);
  refreshDashboard();
}

bootApp();
`;

  const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${spec.title}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 0; padding: 18px 22px; background: #f8fafc; color: #0f172a; }
    header { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid ${spec.accent}; padding-bottom: 10px; margin-bottom: 14px; }
    h1 { margin: 0; font-size: 20px; color: ${spec.accent}; }
    #metric-summary { font-weight: 600; font-size: 13px; background: #e2e8f0; padding: 5px 10px; border-radius: 999px; }
    form { display: flex; gap: 8px; margin-bottom: 14px; }
    input { padding: 7px 10px; border: 1px solid #cbd5e1; border-radius: 6px; font-size: 13px; flex: 1; }
    button { padding: 7px 12px; border: none; border-radius: 6px; background: ${spec.accent}; color: #fff; font-weight: 600; cursor: pointer; font-size: 12.5px; }
    button.secondary { background: #475569; }
    ul { list-style: none; padding: 0; margin: 0; display: grid; gap: 8px; }
    li.record-row { background: #fff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 9px 12px; display: flex; justify-content: space-between; align-items: center; font-size: 13px; }
    .toolbar { display: flex; gap: 8px; margin-bottom: 12px; }
  </style>
</head>
<body>
  <header>
    <h1>${spec.heading}</h1>
    <div id="metric-summary">Loading...</div>
  </header>
  <form id="create-entry-form">
    <input id="entry-title-input" placeholder="Enter ${camel} description" aria-label="${spec.itemLabel} title" />
    <input id="entry-value-input" type="number" value="5" aria-label="${spec.metricName} value" style="max-width:90px" />
    <button id="add-entry-btn" type="submit" aria-label="${spec.itemLabel}">${spec.itemLabel}</button>
  </form>
  <div class="toolbar">
    <button id="filter-toggle-btn" class="secondary" type="button" aria-label="${spec.filterLabel}">${spec.filterLabel}</button>
    <button data-testid="reset-workspace-btn" class="secondary" type="button" aria-label="Reset Workspace">Reset View</button>
  </div>
  <ul id="items-list"></ul>
  <script type="module" src="./app.min.js"></script>
</body>
</html>`;

  return {typesTs, logicTs, uiTs, mainTs, indexHtml};
}

function lineColAt(code, offset) {
  let line = 1, col = 0;
  for (let i = 0; i < offset && i < code.length; i++) {
    if (code.charCodeAt(i) === 10) { line++; col = 0; } else col++;
  }
  return {line, col};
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
        fns.push({
          name: decl.id.name,
          startLine: decl.loc.start.line,
          endLine: decl.loc.end.line,
          source: code.slice(decl.start, decl.end),
          authoredPath: `src/${name}`,
        });
      }
    }
    byFile.set(`src/${name}`, fns);
  }
  return byFile;
}

function alignCompiledToAuthored(compiledCode, mapJson, authoredByFile, repoId, assetName) {
  const trace = new TraceMap(mapJson);
  const ast = babelParse(compiledCode, {sourceType: 'unambiguous', errorRecovery: true});
  const pairs = [];

  for (const stmt of ast.program.body) {
    let fnNode = null, emittedName = null, spanNode = stmt;
    if (stmt.type === 'FunctionDeclaration' && stmt.id?.name) {
      fnNode = stmt; emittedName = stmt.id.name;
    } else if (stmt.type === 'VariableDeclaration') {
      for (const d of stmt.declarations) {
        if (d.id?.type === 'Identifier' && (d.init?.type === 'FunctionExpression' || d.init?.type === 'ArrowFunctionExpression')) {
          fnNode = d.init; emittedName = d.id.name; spanNode = d; break;
        }
      }
    }
    if (!fnNode || !emittedName) continue;
    const lc = lineColAt(compiledCode, spanNode.start);
    const orig = originalPositionFor(trace, {line: lc.line, column: lc.col});
    if (!orig?.source || orig.line == null) continue;
    const normSrc = orig.source.replace(/^\.\//, '').replace(/^.*?src\//, 'src/');
    const fns = authoredByFile.get(normSrc) || [];
    const hit = fns.find(f => orig.line >= f.startLine && orig.line <= f.endLine);
    if (!hit) continue;
    pairs.push({
      unitKind: 'function',
      language: 'ts',
      authoredPath: hit.authoredPath,
      suggestedName: hit.name,
      source: hit.source,
      compiled: [{asset: assetName, start: spanNode.start, end: spanNode.end, code: compiledCode.slice(spanNode.start, spanNode.end)}],
      repo: repoId,
      split: 'train',
      wave: 'sourcemedic-v2-web-apps',
      profile: 'native-production',
    });
  }
  return pairs;
}

async function main() {
  fs.mkdirSync(OUT_ROOT, {recursive: true});
  const browser = await chromium.launch({
    executablePath: CHROME_PATH,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  const manifestApps = [];
  try {
    for (const spec of APP_SPECS) {
      const appDir = path.join(OUT_ROOT, spec.id);
      const srcDir = path.join(appDir, 'source/src');
      const capDir = path.join(appDir, 'capture/native');
      fs.mkdirSync(srcDir, {recursive: true});
      fs.mkdirSync(capDir, {recursive: true});

      const {typesTs, logicTs, uiTs, mainTs, indexHtml} = generateAppSources(spec);
      fs.writeFileSync(path.join(srcDir, 'types.ts'), typesTs);
      fs.writeFileSync(path.join(srcDir, 'logic.ts'), logicTs);
      fs.writeFileSync(path.join(srcDir, 'ui.ts'), uiTs);
      fs.writeFileSync(path.join(srcDir, 'main.ts'), mainTs);
      fs.writeFileSync(path.join(capDir, 'index.html'), indexHtml);

      // Build real minified production bundle + external source map via esbuild
      await esbuild.build({
        entryPoints: [path.join(srcDir, 'main.ts')],
        bundle: true,
        minify: true,
        sourcemap: 'external',
        format: 'esm',
        target: 'es2020',
        outfile: path.join(capDir, 'app.min.js'),
      });

      const compiledCode = fs.readFileSync(path.join(capDir, 'app.min.js'), 'utf8');
      const mapJson = JSON.parse(fs.readFileSync(path.join(capDir, 'app.min.js.map'), 'utf8'));
      const authoredByFile = extractAuthoredFunctions(srcDir);
      const pairs = alignCompiledToAuthored(compiledCode, mapJson, authoredByFile, spec.id, 'app.min.js');
      fs.writeFileSync(
        path.join(appDir, 'pairs-native.jsonl'),
        pairs.map(p => JSON.stringify(p)).join('\n') + '\n',
      );

      // Serve locally and capture real 640x400 screenshot + rendered DOM via headless Chrome
      const srv = http.createServer((req, res) => {
        const p = req.url === '/' || req.url === '/index.html' ? 'index.html' : req.url.replace(/^\/+/, '');
        const full = path.join(capDir, p);
        if (!fs.existsSync(full)) { res.writeHead(404); res.end(); return; }
        const ct = p.endsWith('.html') ? 'text/html' : p.endsWith('.js') ? 'application/javascript' : 'application/octet-stream';
        res.writeHead(200, {'Content-Type': ct});
        res.end(fs.readFileSync(full));
      });
      await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
      const port = srv.address().port;

      const page = await browser.newPage({viewport: {width: 640, height: 400}});
      await page.goto(`http://127.0.0.1:${port}/`, {waitUntil: 'networkidle'});
      await page.waitForSelector('#items-list li');
      const shotPath = path.join(appDir, 'screenshot.png');
      await page.screenshot({path: shotPath, type: 'png'});
      const renderedHtml = await page.content();
      const visibleText = await page.evaluate(() => document.body.innerText);
      fs.writeFileSync(path.join(appDir, 'rendered.html'), renderedHtml);
      fs.writeFileSync(path.join(appDir, 'ref_dom.json'), JSON.stringify({text: visibleText.slice(0, 600)}, null, 2));
      await page.close();
      await new Promise(resolve => srv.close(resolve));

      manifestApps.push({
        id: spec.id,
        title: spec.title,
        type_name: spec.typeName,
        pairs: pairs.length,
        screenshot: shotPath,
        bundle_bytes: compiledCode.length,
      });
    }
  } finally {
    await browser.close();
  }

  fs.writeFileSync(path.join(OUT_ROOT, 'manifest.json'), JSON.stringify({total_apps: manifestApps.length, apps: manifestApps}, null, 2));
  console.log(JSON.stringify({ok: true, apps: manifestApps.length, total_pairs: manifestApps.reduce((a, b) => a + b.pairs, 0)}));
}

main().catch(err => { console.error(err); process.exit(1); });
