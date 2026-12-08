/**
 * 12 genuinely distinct, non-cookie-cutter interactive browser web app generators
 * for the v7 multimodal hard-profile corpus (84 apps across 12 architectures).
 *
 * Every generator returns:
 *   {
 *     isMultiModule: boolean,
 *     entryFile: string,           // e.g. 'main.js' or 'app.js'
 *     files: Record<string,string>,// source JS modules (clean ESM or single-file JS)
 *     indexHtml: string,           // full HTML+CSS pointing to `./app.min.js`
 *     readySelector: string,       // CSS selector verified by Headless Chromium
 *   }
 */

function camelPrefix(slug) {
  const parts = slug.split('_').filter(Boolean);
  return parts.slice(0, 2).map((w, i) => (i === 0 ? w : w[0].toUpperCase() + w.slice(1))).join('');
}

function pascalPrefix(slug) {
  const c = camelPrefix(slug);
  return c[0].toUpperCase() + c.slice(1);
}

function makeSeedObjects(spec) {
  const [p0, p1, p2, p3, p4, p5, p6, p7] = spec.props;
  return spec.rows.map((r) => ({
    [p0]: r[0],
    [p1]: r[1],
    [p2]: r[2],
    [p3]: r[3],
    [p4]: r[4],
    [p5]: r[5],
    [p6]: r[6],
    [p7]: r[7],
  }));
}

function seedLiteral(rows) {
  return '[\n' + rows.map((obj) => {
    const entries = Object.entries(obj).map(([k, v]) => `${k}: ${JSON.stringify(v)}`);
    return `  { ${entries.join(', ')} }`;
  }).join(',\n') + '\n]';
}

function palette(theme) {
  const dark = Boolean(theme.dark);
  return {
    dark,
    bg: theme.bg,
    surface: theme.surface,
    surfaceAlt: dark ? '#0d1522' : '#f1f5f9',
    border: dark ? '#2a374b' : '#cbd5e1',
    ink: theme.ink,
    muted: dark ? '#94a3b8' : '#475569',
    accent: theme.accent,
    ok: dark ? '#34d399' : '#15803d',
    warn: dark ? '#fbbf24' : '#b45309',
    bad: dark ? '#f87171' : '#b91c1c',
  };
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ============================================================================
// ARCH 1: herbarium_catalog (4-file ESM: data.js, calc.js, render.js, main.js)
// Split master-detail archive, copy-through enriched records, <dl> inspector,
// localStorage scalar filter persistence, namespace imports.
// ============================================================================
function genHerbariumCatalog(spec) {
  const P = pascalPrefix(spec.slug);
  const [p0, p1, p2, p3, p4, p5, p6, p7] = spec.props;
  const [l0, l1, l2, l3, l4, l5, l6, l7] = spec.labels;
  const [uA, uB, uC] = spec.units;
  const pal = palette(spec.theme);
  const seed = makeSeedObjects(spec);
  const storeKey = `v7_${spec.slug}_group`;

  const dataJs = `export const INITIAL_${spec.slug.toUpperCase()} = ${seedLiteral(seed)};

export const GROUP_OPTIONS = ${JSON.stringify(spec.groups)};

export function create${P}Record(codeTxt, titleTxt, groupVal, metricA, metricB, metricC, tagTxt, noteTxt) {
  const cleanCode = String(codeTxt || '').trim() || 'NEW-01';
  const cleanTitle = String(titleTxt || '').trim() || 'Untitled ${spec.noun}';
  const safeA = Number(metricA) || 0;
  const safeB = Number(metricB) || 0;
  const safeC = Number(metricC) || 1;
  return {
    ${p0}: cleanCode,
    ${p1}: cleanTitle,
    ${p2}: groupVal || GROUP_OPTIONS[0],
    ${p3}: safeA,
    ${p4}: safeB,
    ${p5}: safeC,
    ${p6}: String(tagTxt || 'Unassigned').trim(),
    ${p7}: String(noteTxt || 'Cataloged in bench session').trim(),
  };
}
`;

  const calcJs = `export function enrich${P}Record(rec) {
  const ratioVal = rec.${p5} !== 0 ? Math.round((rec.${p3} / Math.abs(rec.${p5})) * 10) / 10 : 0;
  const indexVal = Math.round((rec.${p3} * 0.45 + rec.${p4} * 1.25 + rec.${p5} * 0.35) * 10) / 10;
  const tierLabel = indexVal > 500 ? 'Priority' : indexVal > 120 ? 'Standard' : 'Compact';
  return {
    ${p0}: rec.${p0},
    ${p1}: rec.${p1},
    ${p2}: rec.${p2},
    ${p3}: rec.${p3},
    ${p4}: rec.${p4},
    ${p5}: rec.${p5},
    ${p6}: rec.${p6},
    ${p7}: rec.${p7},
    derivedRatio: ratioVal,
    compositeIdx: indexVal,
    tierBadge: tierLabel,
  };
}

export function filter${P}Archive(records, queryText, groupFilter, sortField) {
  const needle = String(queryText || '').trim().toLowerCase();
  const matched = [];
  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    if (groupFilter && groupFilter !== 'all' && rec.${p2} !== groupFilter) {
      continue;
    }
    if (needle) {
      const hay = (rec.${p0} + ' ' + rec.${p1} + ' ' + rec.${p6} + ' ' + rec.${p7}).toLowerCase();
      if (hay.indexOf(needle) === -1) {
        continue;
      }
    }
    matched.push(enrich${P}Record(rec));
  }
  matched.sort((left, right) => {
    if (sortField === 'metricB') return right.${p4} - left.${p4};
    if (sortField === 'index') return right.compositeIdx - left.compositeIdx;
    return right.${p3} - left.${p3};
  });
  return matched;
}

export function summarize${P}Subset(enriched) {
  let sumA = 0;
  let sumB = 0;
  let peakRec = null;
  for (let i = 0; i < enriched.length; i += 1) {
    const item = enriched[i];
    sumA += item.${p3};
    sumB += item.${p4};
    if (!peakRec || item.compositeIdx > peakRec.compositeIdx) {
      peakRec = item;
    }
  }
  const n = enriched.length || 1;
  return {
    visibleCount: enriched.length,
    meanMetricA: Math.round((sumA / n) * 10) / 10,
    meanMetricB: Math.round((sumB / n) * 10) / 10,
    topCode: peakRec ? peakRec.${p0} : 'none',
  };
}
`;

  const renderJs = `export function render${P}List(listEl, enriched, activeCode, onChoose) {
  if (!listEl) return;
  listEl.innerHTML = '';
  for (let i = 0; i < enriched.length; i += 1) {
    const row = enriched[i];
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = row.${p0} === activeCode ? 'item-row active' : 'item-row';
    btn.setAttribute('data-code', row.${p0});
    btn.innerHTML =
      '<div class="row-top"><span class="code">' + row.${p0} + '</span><span class="badge">' + row.${p2} + '</span></div>' +
      '<div class="row-title">' + row.${p1} + '</div>' +
      '<div class="row-meta">' + row.${p3} + ' ${uA} · ' + row.${p4} + ' ${uB} · ' + row.tierBadge + '</div>';
    btn.addEventListener('click', () => onChoose(row.${p0}));
    listEl.appendChild(btn);
  }
}

export function render${P}Inspector(detailEl, record) {
  if (!detailEl) return;
  if (!record) {
    detailEl.innerHTML = '<p class="empty">Select a ${spec.noun.toLowerCase()} to inspect details.</p>';
    return;
  }
  detailEl.innerHTML = \`
    <div class="detail-head">
      <h2>\${record.${p1}}</h2>
      <span class="tier-pill">\${record.tierBadge}</span>
    </div>
    <dl class="meta-dl">
      <dt>${l0}</dt><dd>\${record.${p0}}</dd>
      <dt>${l2}</dt><dd>\${record.${p2}}</dd>
      <dt>${l3}</dt><dd>\${record.${p3}} ${uA}</dd>
      <dt>${l4}</dt><dd>\${record.${p4}} ${uB}</dd>
      <dt>${l5}</dt><dd>\${record.${p5}} ${uC}</dd>
      <dt>${l6}</dt><dd>\${record.${p6}}</dd>
      <dt>Index / Ratio</dt><dd>\${record.compositeIdx} (ratio \${record.derivedRatio})</dd>
      <dt>${l7}</dt><dd>\${record.${p7}}</dd>
    </dl>
  \`;
}

export function render${P}Banner(bannerEl, summary) {
  if (!bannerEl) return;
  bannerEl.textContent =
    String(summary.visibleCount) + ' records · Avg ${l3}: ' + String(summary.meanMetricA) +
    ' ${uA} · Avg ${l4}: ' + String(summary.meanMetricB) + ' ${uB} · Peak: ' + summary.topCode;
}
`;

  const mainJs = `import * as dataMod from './data.js';
import * as calcMod from './calc.js';
import * as renderMod from './render.js';

const STORAGE_KEY = '${storeKey}';

const appState = {
  records: dataMod.INITIAL_${spec.slug.toUpperCase()}.slice(),
  queryText: '',
  groupFilter: 'all',
  sortField: 'metricA',
  activeCode: dataMod.INITIAL_${spec.slug.toUpperCase()}[0].${p0},
};

function loadSavedGroup() {
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved && (saved === 'all' || dataMod.GROUP_OPTIONS.includes(saved))) {
      appState.groupFilter = saved;
    }
  } catch (err) {
    void err;
  }
}

function saveActiveGroup(nextGroup) {
  try {
    window.localStorage.setItem(STORAGE_KEY, nextGroup);
  } catch (err) {
    void err;
  }
}

function refresh${P}View() {
  const enriched = calcMod.filter${P}Archive(appState.records, appState.queryText, appState.groupFilter, appState.sortField);
  if (enriched.length && !enriched.some((r) => r.${p0} === appState.activeCode)) {
    appState.activeCode = enriched[0].${p0};
  }
  const selected = enriched.find((r) => r.${p0} === appState.activeCode) || null;
  const summary = calcMod.summarize${P}Subset(enriched);
  renderMod.render${P}List(document.getElementById('archive-list'), enriched, appState.activeCode, handleSelect${P});
  renderMod.render${P}Inspector(document.getElementById('detail-pane'), selected);
  renderMod.render${P}Banner(document.getElementById('summary-strip'), summary);
}

function handleSelect${P}(codeVal) {
  appState.activeCode = codeVal;
  refresh${P}View();
}

function handleFilterInput() {
  const qEl = document.getElementById('search-box');
  const gEl = document.getElementById('group-select');
  const sEl = document.getElementById('sort-select');
  appState.queryText = qEl ? qEl.value : '';
  appState.groupFilter = gEl ? gEl.value : 'all';
  appState.sortField = sEl ? sEl.value : 'metricA';
  saveActiveGroup(appState.groupFilter);
  refresh${P}View();
}

function handleAdd${P}(ev) {
  ev.preventDefault();
  const titleEl = document.getElementById('add-title');
  const mAEl = document.getElementById('add-metric-a');
  const mBEl = document.getElementById('add-metric-b');
  const seq = appState.records.length + 1;
  const rec = dataMod.create${P}Record(
    '${spec.slug.slice(0, 2).toUpperCase()}-' + String(900 + seq),
    titleEl ? titleEl.value : '',
    appState.groupFilter === 'all' ? dataMod.GROUP_OPTIONS[0] : appState.groupFilter,
    mAEl ? mAEl.value : 100,
    mBEl ? mBEl.value : 20,
    seq + 1,
    'Field Entry',
    'Logged interactively',
  );
  appState.records.push(rec);
  appState.activeCode = rec.${p0};
  if (titleEl) titleEl.value = '';
  refresh${P}View();
}

function boot${P}Archive() {
  loadSavedGroup();
  const gEl = document.getElementById('group-select');
  if (gEl) {
    gEl.value = appState.groupFilter;
    gEl.addEventListener('change', handleFilterInput);
  }
  const qEl = document.getElementById('search-box');
  if (qEl) qEl.addEventListener('input', handleFilterInput);
  const sEl = document.getElementById('sort-select');
  if (sEl) sEl.addEventListener('change', handleFilterInput);
  const fEl = document.getElementById('quick-add-form');
  if (fEl) fEl.addEventListener('submit', handleAdd${P});
  refresh${P}View();
}

boot${P}Archive();
`;

  const groupOptsHtml = spec.groups.map((g) => `<option value="${esc(g)}">${esc(g)}</option>`).join('');
  const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${esc(spec.title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 10px 12px; font-family: system-ui, -apple-system, sans-serif; background: ${pal.bg}; color: ${pal.ink}; font-size: 12px; }
    header { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid ${pal.accent}; padding-bottom: 5px; margin-bottom: 8px; }
    h1 { margin: 0; font-size: 15px; color: ${pal.accent}; }
    #summary-strip { font-size: 10.5px; color: ${pal.muted}; font-weight: 600; }
    .toolbar { display: flex; gap: 6px; margin-bottom: 8px; align-items: center; }
    input, select { padding: 4px 7px; border: 1px solid ${pal.border}; border-radius: 5px; background: ${pal.surface}; color: ${pal.ink}; font-size: 11px; }
    #search-box { flex: 1; }
    button { padding: 4px 8px; border-radius: 5px; border: 1px solid ${pal.accent}; background: ${pal.accent}; color: #fff; font-size: 11px; font-weight: 600; cursor: pointer; }
    .split { display: grid; grid-template-columns: 1.05fr 1fr; gap: 8px; height: 268px; }
    #archive-list { overflow-y: auto; display: flex; flex-direction: column; gap: 5px; }
    .item-row { text-align: left; background: ${pal.surface}; color: ${pal.ink}; border: 1px solid ${pal.border}; border-left: 3px solid transparent; padding: 6px 8px; border-radius: 6px; }
    .item-row.active { border-left-color: ${pal.accent}; background: ${pal.surfaceAlt}; }
    .row-top { display: flex; justify-content: space-between; font-size: 10px; color: ${pal.muted}; }
    .row-title { font-weight: 700; font-size: 11.5px; margin: 2px 0; }
    .row-meta { font-size: 10px; color: ${pal.muted}; }
    .badge, .tier-pill { font-size: 9.5px; padding: 1px 6px; border-radius: 999px; background: ${pal.accent}; color: #fff; font-weight: 600; }
    #detail-pane { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 7px; padding: 9px 11px; overflow-y: auto; }
    .detail-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; border-bottom: 1px solid ${pal.border}; padding-bottom: 4px; }
    .detail-head h2 { margin: 0; font-size: 13px; }
    .meta-dl { display: grid; grid-template-columns: 92px 1fr; gap: 4px 8px; margin: 0; font-size: 11px; }
    .meta-dl dt { color: ${pal.muted}; font-weight: 600; }
    .meta-dl dd { margin: 0; }
    #quick-add-form { display: flex; gap: 5px; margin-top: 7px; }
  </style>
</head>
<body>
  <header>
    <h1>${esc(spec.heading)}</h1>
    <div id="summary-strip">Loading...</div>
  </header>
  <div class="toolbar">
    <input id="search-box" type="search" placeholder="Filter ${esc(spec.noun.toLowerCase())}s..." aria-label="Search ${esc(spec.noun)}" />
    <select id="group-select" aria-label="Filter ${esc(l2)}">
      <option value="all">All ${esc(l2)}</option>
      ${groupOptsHtml}
    </select>
    <select id="sort-select" aria-label="Sort Records">
      <option value="metricA">Sort: ${esc(l3)}</option>
      <option value="metricB">Sort: ${esc(l4)}</option>
      <option value="index">Sort: Index</option>
    </select>
  </div>
  <main class="split">
    <section id="archive-list"></section>
    <aside id="detail-pane"></aside>
  </main>
  <form id="quick-add-form">
    <input id="add-title" type="text" placeholder="Add ${esc(spec.noun.toLowerCase())} ${esc(l1.toLowerCase())}..." style="flex:1" />
    <input id="add-metric-a" type="number" value="150" style="width:68px" aria-label="${esc(l3)}" />
    <input id="add-metric-b" type="number" value="18" style="width:60px" aria-label="${esc(l4)}" />
    <button type="submit">Log ${esc(spec.noun)}</button>
  </form>
  <script src="./app.min.js"></script>
</body>
</html>`;

  return {
    isMultiModule: true,
    entryFile: 'main.js',
    files: { 'data.js': dataJs, 'calc.js': calcJs, 'render.js': renderJs, 'main.js': mainJs },
    indexHtml,
    readySelector: '.meta-dl dd',
  };
}

// ============================================================================
// ARCH 2: dl_search_inspector (4-file ESM: catalog.js, filter.js, detail.js, app.js)
// URLSearchParams filtering, multi-declarator arrow helpers, <table> + <dl> drawer.
// ============================================================================
function genDlSearchInspector(spec) {
  const P = pascalPrefix(spec.slug);
  const [p0, p1, p2, p3, p4, p5, p6, p7] = spec.props;
  const [l0, l1, l2, l3, l4, l5, l6, l7] = spec.labels;
  const [uA, uB, uC] = spec.units;
  const pal = palette(spec.theme);
  const seed = makeSeedObjects(spec);

  const catalogJs = `export const SEED_LEDGER = ${seedLiteral(seed)};

export const CATEGORY_LIST = ${JSON.stringify(spec.groups)};

export function build${P}Entry(seqNum, titleTxt, groupTxt, valA, valB, valC, tagTxt) {
  return {
    ${p0}: '${spec.slug.slice(0, 2).toUpperCase()}-' + String(500 + seqNum),
    ${p1}: String(titleTxt || '${spec.noun} #' + String(seqNum)).trim(),
    ${p2}: groupTxt || CATEGORY_LIST[0],
    ${p3}: Number(valA) || 0,
    ${p4}: Number(valB) || 0,
    ${p5}: Number(valC) || 0,
    ${p6}: String(tagTxt || 'Field').trim(),
    ${p7}: 'Added from bench log',
  };
}
`;

  // Multi-declarator arrow helpers — matches modern minified patterns & service/src commit 9927558!
  const filterJs = `export const normalizeText = (raw) => String(raw || '').trim().toLowerCase(),
  matches${P}Filter = (row, qText, grpVal, minA) => {
    if (grpVal !== 'all' && row.${p2} !== grpVal) return false;
    if (row.${p3} < minA) return false;
    if (!qText) return true;
    const blob = (row.${p0} + ' ' + row.${p1} + ' ' + row.${p6} + ' ' + row.${p7}).toLowerCase();
    return blob.includes(qText);
  },
  score${P}Row = (row) => {
    const spread = Math.round((row.${p3} * 1.4 + row.${p4} * 0.9 - row.${p5} * 0.25) * 10) / 10;
    const grade = spread >= 80 ? 'Prime' : spread >= 30 ? 'Nominal' : 'Watch';
    return {
      ${p0}: row.${p0},
      ${p1}: row.${p1},
      ${p2}: row.${p2},
      ${p3}: row.${p3},
      ${p4}: row.${p4},
      ${p5}: row.${p5},
      ${p6}: row.${p6},
      ${p7}: row.${p7},
      qualityIdx: spread,
      gradeTag: grade,
    };
  };

export function query${P}Ledger(rows, queryStr, grpVal, minValA, sortKey) {
  const qNorm = normalizeText(queryStr);
  const out = rows
    .filter((r) => matches${P}Filter(r, qNorm, grpVal, minValA))
    .map((r) => score${P}Row(r));
  out.sort((a, b) => {
    if (sortKey === 'quality') return b.qualityIdx - a.qualityIdx;
    if (sortKey === 'valB') return b.${p4} - a.${p4};
    return a.${p0}.localeCompare(b.${p0});
  });
  return out;
}

export function read${P}UrlParams(searchStr) {
  const params = new URLSearchParams(searchStr || '');
  return {
    qParam: params.get('q') || '',
    groupParam: params.get('group') || 'all',
    minParam: Number(params.get('min') || 0) || 0,
  };
}
`;

  const detailJs = `export function render${P}Table(tbodyEl, rows, selectedId, onPick) {
  if (!tbodyEl) return;
  tbodyEl.innerHTML = '';
  for (const r of rows) {
    const tr = document.createElement('tr');
    tr.className = r.${p0} === selectedId ? 'picked' : '';
    tr.innerHTML =
      '<td><strong>' + r.${p0} + '</strong></td>' +
      '<td>' + r.${p1} + '</td>' +
      '<td>' + r.${p2} + '</td>' +
      '<td class="num">' + r.${p3} + ' ${uA}</td>' +
      '<td class="num">' + r.${p4} + ' ${uB}</td>' +
      '<td><span class="pill">' + r.gradeTag + '</span></td>';
    tr.addEventListener('click', () => onPick(r.${p0}));
    tbodyEl.appendChild(tr);
  }
}

export function render${P}Drawer(drawerEl, item) {
  if (!drawerEl) return;
  if (!item) {
    drawerEl.innerHTML = '<div class="muted">No matching ${spec.noun.toLowerCase()}s.</div>';
    return;
  }
  drawerEl.innerHTML = \`
    <h3>\${item.${p0}} — \${item.${p1}}</h3>
    <dl class="spec-dl">
      <dt>${l2}</dt><dd>\${item.${p2}}</dd>
      <dt>${l3}</dt><dd>\${item.${p3}} ${uA}</dd>
      <dt>${l4}</dt><dd>\${item.${p4}} ${uB}</dd>
      <dt>${l5}</dt><dd>\${item.${p5}} ${uC}</dd>
      <dt>${l6}</dt><dd>\${item.${p6}}</dd>
      <dt>Quality Index</dt><dd>\${item.qualityIdx} (\${item.gradeTag})</dd>
      <dt>${l7}</dt><dd>\${item.${p7}}</dd>
    </dl>
  \`;
}

export function render${P}Totals(kpiEl, rows) {
  if (!kpiEl) return;
  const totalA = rows.reduce((acc, r) => acc + r.${p3}, 0);
  const avgB = rows.length ? Math.round((rows.reduce((acc, r) => acc + r.${p4}, 0) / rows.length) * 10) / 10 : 0;
  kpiEl.textContent = rows.length + ' shown · Sum ${l3}: ' + Math.round(totalA * 10) / 10 + ' ${uA} · Mean ${l4}: ' + avgB + ' ${uB}';
}
`;

  const appJs = `import { SEED_LEDGER, CATEGORY_LIST, build${P}Entry } from './catalog.js';
import { query${P}Ledger, read${P}UrlParams } from './filter.js';
import { render${P}Table, render${P}Drawer, render${P}Totals } from './detail.js';

const ledgerState = {
  rows: SEED_LEDGER.slice(),
  qText: '',
  grpVal: 'all',
  minValA: 0,
  sortKey: 'quality',
  selectedId: SEED_LEDGER[0].${p0},
};

function sync${P}Screen() {
  const filtered = query${P}Ledger(ledgerState.rows, ledgerState.qText, ledgerState.grpVal, ledgerState.minValA, ledgerState.sortKey);
  if (filtered.length && !filtered.some((r) => r.${p0} === ledgerState.selectedId)) {
    ledgerState.selectedId = filtered[0].${p0};
  }
  const active = filtered.find((r) => r.${p0} === ledgerState.selectedId) || null;
  render${P}Table(document.getElementById('ledger-tbody'), filtered, ledgerState.selectedId, handleRowSelect);
  render${P}Drawer(document.getElementById('inspector-drawer'), active);
  render${P}Totals(document.getElementById('ledger-kpis'), filtered);
}

function handleRowSelect(entryCode) {
  ledgerState.selectedId = entryCode;
  sync${P}Screen();
}

function handleControlsChange() {
  const qEl = document.getElementById('q-input');
  const gEl = document.getElementById('cat-select');
  const sEl = document.getElementById('order-select');
  ledgerState.qText = qEl ? qEl.value : '';
  ledgerState.grpVal = gEl ? gEl.value : 'all';
  ledgerState.sortKey = sEl ? sEl.value : 'quality';
  sync${P}Screen();
}

function handleQuickLog(ev) {
  ev.preventDefault();
  const nameEl = document.getElementById('new-name');
  const numEl = document.getElementById('new-a');
  const entry = build${P}Entry(
    ledgerState.rows.length + 1,
    nameEl ? nameEl.value : '',
    ledgerState.grpVal === 'all' ? CATEGORY_LIST[0] : ledgerState.grpVal,
    numEl ? numEl.value : 10,
    15,
    5,
    'Bench',
  );
  ledgerState.rows.push(entry);
  ledgerState.selectedId = entry.${p0};
  if (nameEl) nameEl.value = '';
  sync${P}Screen();
}

function init${P}App() {
  const urlInit = read${P}UrlParams(window.location.search);
  ledgerState.qText = urlInit.qParam;
  ledgerState.grpVal = urlInit.groupParam;
  ledgerState.minValA = urlInit.minParam;
  const qEl = document.getElementById('q-input');
  if (qEl) { qEl.value = ledgerState.qText; qEl.addEventListener('input', handleControlsChange); }
  const gEl = document.getElementById('cat-select');
  if (gEl) { gEl.value = ledgerState.grpVal; gEl.addEventListener('change', handleControlsChange); }
  const sEl = document.getElementById('order-select');
  if (sEl) sEl.addEventListener('change', handleControlsChange);
  const fEl = document.getElementById('new-entry-form');
  if (fEl) fEl.addEventListener('submit', handleQuickLog);
  sync${P}Screen();
}

init${P}App();
`;

  const opts = spec.groups.map((g) => `<option value="${esc(g)}">${esc(g)}</option>`).join('');
  const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${esc(spec.title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 10px 12px; font-family: system-ui, sans-serif; background: ${pal.bg}; color: ${pal.ink}; font-size: 11.5px; }
    header { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 7px; border-bottom: 2px solid ${pal.accent}; padding-bottom: 4px; }
    h1 { margin: 0; font-size: 15px; color: ${pal.accent}; }
    #ledger-kpis { font-size: 10.5px; color: ${pal.muted}; font-weight: 600; }
    .bar { display: flex; gap: 6px; margin-bottom: 8px; }
    input, select { padding: 4px 7px; border: 1px solid ${pal.border}; border-radius: 5px; background: ${pal.surface}; color: ${pal.ink}; font-size: 11px; }
    button { padding: 4px 9px; border: none; border-radius: 5px; background: ${pal.accent}; color: #fff; font-weight: 600; font-size: 11px; cursor: pointer; }
    .grid { display: grid; grid-template-columns: 1.45fr 1fr; gap: 8px; height: 266px; }
    .tbl-wrap { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 7px; overflow: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 11px; }
    th { text-align: left; padding: 5px 6px; background: ${pal.surfaceAlt}; color: ${pal.muted}; border-bottom: 1px solid ${pal.border}; font-size: 10px; }
    td { padding: 5px 6px; border-bottom: 1px solid ${pal.border}; cursor: pointer; }
    tr.picked { background: ${pal.surfaceAlt}; outline: 1px solid ${pal.accent}; }
    .num { text-align: right; font-variant-numeric: tabular-nums; }
    .pill { font-size: 9.5px; padding: 1px 5px; border-radius: 999px; background: ${pal.accent}; color: #fff; }
    #inspector-drawer { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 7px; padding: 9px; overflow: auto; }
    #inspector-drawer h3 { margin: 0 0 6px; font-size: 12.5px; color: ${pal.accent}; }
    .spec-dl { display: grid; grid-template-columns: 80px 1fr; gap: 4px 6px; margin: 0; font-size: 11px; }
    .spec-dl dt { color: ${pal.muted}; font-weight: 600; }
    .spec-dl dd { margin: 0; }
    #new-entry-form { display: flex; gap: 5px; margin-top: 7px; }
  </style>
</head>
<body>
  <header>
    <h1>${esc(spec.heading)}</h1>
    <div id="ledger-kpis">Loading...</div>
  </header>
  <div class="bar">
    <input id="q-input" type="search" placeholder="Search ${esc(spec.noun.toLowerCase())}s..." style="flex:1" />
    <select id="cat-select"><option value="all">All ${esc(l2)}</option>${opts}</select>
    <select id="order-select">
      <option value="quality">By Quality</option>
      <option value="valB">By ${esc(l4)}</option>
      <option value="code">By ${esc(l0)}</option>
    </select>
  </div>
  <main class="grid">
    <div class="tbl-wrap">
      <table>
        <thead><tr><th>${esc(l0)}</th><th>${esc(l1)}</th><th>${esc(l2)}</th><th class="num">${esc(l3)}</th><th class="num">${esc(l4)}</th><th>Grade</th></tr></thead>
        <tbody id="ledger-tbody"></tbody>
      </table>
    </div>
    <aside id="inspector-drawer"></aside>
  </main>
  <form id="new-entry-form">
    <input id="new-name" type="text" placeholder="Log new ${esc(spec.noun.toLowerCase())}..." style="flex:1" />
    <input id="new-a" type="number" value="18" style="width:65px" />
    <button type="submit">Add Entry</button>
  </form>
  <script src="./app.min.js"></script>
</body>
</html>`;

  return {
    isMultiModule: true,
    entryFile: 'app.js',
    files: { 'catalog.js': catalogJs, 'filter.js': filterJs, 'detail.js': detailJs, 'app.js': appJs },
    indexHtml,
    readySelector: '#ledger-tbody tr',
  };
}

// ============================================================================
// ARCH 3: class_telemetry_store (4-file ESM: records.js, store.js, view.js, index.js)
// ES6 class with internal `this.*` fields, alert thresholding, sort toggling, namespace imports.
// ============================================================================
function genClassTelemetryStore(spec) {
  const P = pascalPrefix(spec.slug);
  const [p0, p1, p2, p3, p4, p5, p6, p7] = spec.props;
  const [l0, l1, l2, l3, l4, l5, l6, l7] = spec.labels;
  const [uA, uB, uC] = spec.units;
  const pal = palette(spec.theme);
  const seed = makeSeedObjects(spec);

  const recordsJs = `export const TELEMETRY_SEED = ${seedLiteral(seed)};

export const ZONE_LIST = ${JSON.stringify(spec.groups)};

export function computeAlertLevel(rec, warnLimit) {
  if (rec.${p3} >= warnLimit * 1.35) return 'critical';
  if (rec.${p3} >= warnLimit) return 'elevated';
  return 'nominal';
}
`;

  const storeJs = `import * as recMod from './records.js';

export class ${P}TelemetryStore {
  constructor(initialRows) {
    this.entries = initialRows.map((r) => ({
      ${p0}: r.${p0},
      ${p1}: r.${p1},
      ${p2}: r.${p2},
      ${p3}: r.${p3},
      ${p4}: r.${p4},
      ${p5}: r.${p5},
      ${p6}: r.${p6},
      ${p7}: r.${p7},
      mutedFlag: false,
    }));
    this.zoneFilter = 'all';
    this.sortDesc = true;
    this.warnLimit = this.computeDefaultLimit();
  }

  computeDefaultLimit() {
    let total = 0;
    for (let i = 0; i < this.entries.length; i += 1) {
      total += this.entries[i].${p3};
    }
    return Math.round((total / Math.max(1, this.entries.length)) * 1.15 * 10) / 10;
  }

  toggleMute(codeId) {
    for (let i = 0; i < this.entries.length; i += 1) {
      if (this.entries[i].${p0} === codeId) {
        this.entries[i].mutedFlag = !this.entries[i].mutedFlag;
      }
    }
  }

  setZone(zoneVal) {
    this.zoneFilter = zoneVal;
  }

  setWarnLimit(nextLim) {
    this.warnLimit = Number(nextLim) || this.warnLimit;
  }

  flipOrder() {
    this.sortDesc = !this.sortDesc;
  }

  getSnapshot() {
    const out = [];
    let alertTotal = 0;
    for (let i = 0; i < this.entries.length; i += 1) {
      const e = this.entries[i];
      if (this.zoneFilter !== 'all' && e.${p2} !== this.zoneFilter) continue;
      const lvl = recMod.computeAlertLevel(e, this.warnLimit);
      if (lvl !== 'nominal' && !e.mutedFlag) alertTotal += 1;
      out.push({
        ${p0}: e.${p0},
        ${p1}: e.${p1},
        ${p2}: e.${p2},
        ${p3}: e.${p3},
        ${p4}: e.${p4},
        ${p5}: e.${p5},
        ${p6}: e.${p6},
        ${p7}: e.${p7},
        alertState: lvl,
        mutedFlag: e.mutedFlag,
      });
    }
    out.sort((a, b) => (this.sortDesc ? b.${p3} - a.${p3} : a.${p3} - b.${p3}));
    return { rows: out, activeAlerts: alertTotal, thresholdVal: this.warnLimit };
  }
}
`;

  const viewJs = `export function render${P}Header(el, snap) {
  if (!el) return;
  el.textContent =
    snap.rows.length + ' channels · Alerts: ' + snap.activeAlerts +
    ' · Limit: ' + snap.thresholdVal + ' ${uA}';
}

export function render${P}Grid(tbodyEl, rows, onMute) {
  if (!tbodyEl) return;
  tbodyEl.innerHTML = '';
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    const tr = document.createElement('tr');
    tr.className = 'lvl-' + r.alertState + (r.mutedFlag ? ' muted-row' : '');
    tr.innerHTML =
      '<td><strong>' + r.${p0} + '</strong><div class="sub">' + r.${p6} + '</div></td>' +
      '<td>' + r.${p1} + '<div class="sub">' + r.${p7} + '</div></td>' +
      '<td>' + r.${p2} + '</td>' +
      '<td class="num">' + r.${p3} + ' ${uA}</td>' +
      '<td class="num">' + r.${p4} + ' ${uB}</td>' +
      '<td class="num">' + r.${p5} + ' ${uC}</td>' +
      '<td><span class="sev sev-' + r.alertState + '">' + r.alertState + '</span></td>' +
      '<td><button type="button" class="ack-btn">' + (r.mutedFlag ? 'Unmute' : 'Ack') + '</button></td>';
    const btn = tr.querySelector('.ack-btn');
    if (btn) btn.addEventListener('click', () => onMute(r.${p0}));
    tbodyEl.appendChild(tr);
  }
}
`;

  const indexJs = `import * as recMod from './records.js';
import * as storeMod from './store.js';
import * as viewMod from './view.js';

const telemetryStore = new storeMod.${P}TelemetryStore(recMod.TELEMETRY_SEED);

function paint${P}Console() {
  const snap = telemetryStore.getSnapshot();
  viewMod.render${P}Header(document.getElementById('console-status'), snap);
  viewMod.render${P}Grid(document.getElementById('telemetry-body'), snap.rows, handleAckChannel);
}

function handleAckChannel(codeId) {
  telemetryStore.toggleMute(codeId);
  paint${P}Console();
}

function handleZoneFilter() {
  const zEl = document.getElementById('zone-filter');
  telemetryStore.setZone(zEl ? zEl.value : 'all');
  paint${P}Console();
}

function handleThresholdSlide() {
  const limEl = document.getElementById('limit-input');
  if (limEl) telemetryStore.setWarnLimit(Number(limEl.value));
  paint${P}Console();
}

function handleFlipOrder() {
  telemetryStore.flipOrder();
  paint${P}Console();
}

function start${P}Monitor() {
  const limEl = document.getElementById('limit-input');
  if (limEl) {
    limEl.value = String(telemetryStore.warnLimit);
    limEl.addEventListener('change', handleThresholdSlide);
  }
  const zEl = document.getElementById('zone-filter');
  if (zEl) zEl.addEventListener('change', handleZoneFilter);
  const sEl = document.getElementById('flip-sort-btn');
  if (sEl) sEl.addEventListener('click', handleFlipOrder);
  paint${P}Console();
}

start${P}Monitor();
`;

  const opts = spec.groups.map((g) => `<option value="${esc(g)}">${esc(g)}</option>`).join('');
  const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${esc(spec.title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 10px 12px; font-family: system-ui, sans-serif; background: ${pal.bg}; color: ${pal.ink}; font-size: 11.5px; }
    header { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid ${pal.accent}; padding-bottom: 5px; margin-bottom: 8px; }
    h1 { margin: 0; font-size: 15px; color: ${pal.accent}; }
    #console-status { font-size: 10.5px; font-weight: 600; color: ${pal.muted}; }
    .ctrl { display: flex; gap: 7px; align-items: center; margin-bottom: 8px; }
    select, input { padding: 4px 7px; border-radius: 5px; border: 1px solid ${pal.border}; background: ${pal.surface}; color: ${pal.ink}; font-size: 11px; }
    button { padding: 4px 8px; border-radius: 5px; border: none; background: ${pal.accent}; color: #0b1120; font-weight: 700; font-size: 10.5px; cursor: pointer; }
    .panel { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 7px; overflow: hidden; }
    table { width: 100%; border-collapse: collapse; font-size: 11px; }
    th { text-align: left; padding: 6px; background: ${pal.surfaceAlt}; color: ${pal.muted}; font-size: 10px; border-bottom: 1px solid ${pal.border}; }
    td { padding: 5px 6px; border-bottom: 1px solid ${pal.border}; vertical-align: middle; }
    .sub { font-size: 9.5px; color: ${pal.muted}; }
    .num { text-align: right; font-variant-numeric: tabular-nums; }
    .sev { font-size: 9.5px; font-weight: 700; text-transform: uppercase; padding: 2px 6px; border-radius: 999px; }
    .sev-nominal { background: rgba(52,211,153,0.2); color: ${pal.ok}; }
    .sev-elevated { background: rgba(251,191,36,0.2); color: ${pal.warn}; }
    .sev-critical { background: rgba(248,113,113,0.25); color: ${pal.bad}; }
    .muted-row { opacity: 0.55; }
    .ack-btn { padding: 2px 6px; font-size: 10px; }
  </style>
</head>
<body>
  <header>
    <h1>${esc(spec.heading)}</h1>
    <div id="console-status">Initializing...</div>
  </header>
  <div class="ctrl">
    <select id="zone-filter" aria-label="Zone Filter"><option value="all">All ${esc(l2)}</option>${opts}</select>
    <label>Alert Threshold (${esc(uA)}): <input id="limit-input" type="number" step="0.5" style="width:74px" /></label>
    <button id="flip-sort-btn" type="button">Toggle Sort</button>
  </div>
  <main class="panel">
    <table>
      <thead><tr><th>${esc(l0)}</th><th>${esc(l1)}</th><th>${esc(l2)}</th><th class="num">${esc(l3)}</th><th class="num">${esc(l4)}</th><th class="num">${esc(l5)}</th><th>Alert</th><th>Action</th></tr></thead>
      <tbody id="telemetry-body"></tbody>
    </table>
  </main>
  <script src="./app.min.js"></script>
</body>
</html>`;

  return {
    isMultiModule: true,
    entryFile: 'index.js',
    files: { 'records.js': recordsJs, 'store.js': storeJs, 'view.js': viewJs, 'index.js': indexJs },
    indexHtml,
    readySelector: '#telemetry-body tr',
  };
}

// ============================================================================
// ARCH 4: svg_pipeline_charts (4-file ESM: dataset.js, metrics.js, charts.js, entry.js)
// Array filter/map/reduce pipelines, live SVG horizontal bar chart + KPI cards, named imports.
// ============================================================================
function genSvgPipelineCharts(spec) {
  const P = pascalPrefix(spec.slug);
  const [p0, p1, p2, p3, p4, p5, p6, p7] = spec.props;
  const [l0, l1, l2, l3, l4, l5, l6, l7] = spec.labels;
  const [uA, uB, uC] = spec.units;
  const pal = palette(spec.theme);
  const seed = makeSeedObjects(spec);

  const datasetJs = `export const STATION_SERIES = ${seedLiteral(seed)};

export const BASIN_GROUPS = ${JSON.stringify(spec.groups)};
`;

  const metricsJs = `export function build${P}Series(rows, groupPick, metricMode) {
  const subset = groupPick === 'all' ? rows.slice() : rows.filter((r) => r.${p2} === groupPick);
  const maxVal = subset.reduce((hi, r) => {
    const v = metricMode === 'b' ? r.${p4} : metricMode === 'c' ? r.${p5} : r.${p3};
    return Math.abs(v) > hi ? Math.abs(v) : hi;
  }, 1);
  return subset
    .map((r) => {
      const activeNum = metricMode === 'b' ? r.${p4} : metricMode === 'c' ? r.${p5} : r.${p3};
      const normPct = Math.max(8, Math.min(100, Math.round((Math.abs(activeNum) / maxVal) * 100)));
      return {
        ${p0}: r.${p0},
        ${p1}: r.${p1},
        ${p2}: r.${p2},
        ${p3}: r.${p3},
        ${p4}: r.${p4},
        ${p5}: r.${p5},
        ${p6}: r.${p6},
        ${p7}: r.${p7},
        plottedVal: activeNum,
        barPct: normPct,
      };
    })
    .sort((a, b) => b.plottedVal - a.plottedVal);
}

export function compute${P}Stats(series) {
  if (!series.length) {
    return { countVal: 0, meanVal: 0, maxVal: 0, minVal: 0 };
  }
  const sum = series.reduce((acc, s) => acc + s.plottedVal, 0);
  const hi = series.reduce((m, s) => (s.plottedVal > m ? s.plottedVal : m), series[0].plottedVal);
  const lo = series.reduce((m, s) => (s.plottedVal < m ? s.plottedVal : m), series[0].plottedVal);
  return {
    countVal: series.length,
    meanVal: Math.round((sum / series.length) * 10) / 10,
    maxVal: hi,
    minVal: lo,
  };
}
`;

  const chartsJs = `const SVG_NS = 'http://www.w3.org/2000/svg';

export function render${P}BarChart(svgEl, series, unitStr, onPick) {
  if (!svgEl) return;
  svgEl.innerHTML = '';
  const rowH = 34;
  for (let i = 0; i < series.length; i += 1) {
    const item = series[i];
    const yPos = 12 + i * rowH;
    const g = document.createElementNS(SVG_NS, 'g');
    g.style.cursor = 'pointer';
    g.addEventListener('click', () => onPick(item.${p0}));

    const lbl = document.createElementNS(SVG_NS, 'text');
    lbl.setAttribute('x', '6');
    lbl.setAttribute('y', String(yPos + 15));
    lbl.setAttribute('fill', '${pal.ink}');
    lbl.setAttribute('font-size', '11');
    lbl.textContent = item.${p1}.slice(0, 17);
    g.appendChild(lbl);

    const track = document.createElementNS(SVG_NS, 'rect');
    track.setAttribute('x', '132');
    track.setAttribute('y', String(yPos + 3));
    track.setAttribute('width', '210');
    track.setAttribute('height', '16');
    track.setAttribute('rx', '4');
    track.setAttribute('fill', '${pal.surfaceAlt}');
    g.appendChild(track);

    const bar = document.createElementNS(SVG_NS, 'rect');
    bar.setAttribute('x', '132');
    bar.setAttribute('y', String(yPos + 3));
    bar.setAttribute('width', String(Math.round((item.barPct / 100) * 210)));
    bar.setAttribute('height', '16');
    bar.setAttribute('rx', '4');
    bar.setAttribute('fill', '${pal.accent}');
    g.appendChild(bar);

    const num = document.createElementNS(SVG_NS, 'text');
    num.setAttribute('x', '348');
    num.setAttribute('y', String(yPos + 15));
    num.setAttribute('fill', '${pal.muted}');
    num.setAttribute('font-size', '10.5');
    num.textContent = String(item.plottedVal) + ' ' + unitStr;
    g.appendChild(num);

    svgEl.appendChild(g);
  }
}

export function render${P}Kpis(stripEl, stats, unitStr) {
  if (!stripEl) return;
  stripEl.innerHTML =
    '<div class="kpi"><span>Sites</span><strong>' + stats.countVal + '</strong></div>' +
    '<div class="kpi"><span>Mean</span><strong>' + stats.meanVal + ' ' + unitStr + '</strong></div>' +
    '<div class="kpi"><span>Peak</span><strong>' + stats.maxVal + ' ' + unitStr + '</strong></div>' +
    '<div class="kpi"><span>Low</span><strong>' + stats.minVal + ' ' + unitStr + '</strong></div>';
}

export function render${P}DetailCard(cardEl, item) {
  if (!cardEl || !item) return;
  cardEl.innerHTML =
    '<h3>' + item.${p0} + ' · ' + item.${p1} + '</h3>' +
    '<p class="grp">' + item.${p2} + ' · ' + item.${p6} + '</p>' +
    '<p>' + item.${p7} + '</p>' +
    '<div class="nums">${l3}: <b>' + item.${p3} + ' ${uA}</b> · ${l4}: <b>' + item.${p4} + ' ${uB}</b> · ${l5}: <b>' + item.${p5} + ' ${uC}</b></div>';
}
`;

  const entryJs = `import { STATION_SERIES } from './dataset.js';
import { build${P}Series, compute${P}Stats } from './metrics.js';
import { render${P}BarChart, render${P}Kpis, render${P}DetailCard } from './charts.js';

const chartState = {
  groupPick: 'all',
  metricMode: 'a',
  focusedId: STATION_SERIES[0].${p0},
};

function currentUnit() {
  if (chartState.metricMode === 'b') return '${uB}';
  if (chartState.metricMode === 'c') return '${uC}';
  return '${uA}';
}

function redraw${P}Dashboard() {
  const series = build${P}Series(STATION_SERIES, chartState.groupPick, chartState.metricMode);
  const stats = compute${P}Stats(series);
  const unitStr = currentUnit();
  const focus = series.find((s) => s.${p0} === chartState.focusedId) || series[0] || null;
  render${P}Kpis(document.getElementById('kpi-strip'), stats, unitStr);
  render${P}BarChart(document.getElementById('bar-svg'), series, unitStr, handleSelectBar);
  render${P}DetailCard(document.getElementById('focus-card'), focus);
}

function handleSelectBar(codeId) {
  chartState.focusedId = codeId;
  redraw${P}Dashboard();
}

function handleFilterSwitch() {
  const gEl = document.getElementById('basin-select');
  const mEl = document.getElementById('metric-select');
  chartState.groupPick = gEl ? gEl.value : 'all';
  chartState.metricMode = mEl ? mEl.value : 'a';
  redraw${P}Dashboard();
}

function mount${P}Charts() {
  const gEl = document.getElementById('basin-select');
  if (gEl) gEl.addEventListener('change', handleFilterSwitch);
  const mEl = document.getElementById('metric-select');
  if (mEl) mEl.addEventListener('change', handleFilterSwitch);
  redraw${P}Dashboard();
}

mount${P}Charts();
`;

  const opts = spec.groups.map((g) => `<option value="${esc(g)}">${esc(g)}</option>`).join('');
  const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${esc(spec.title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 10px 12px; font-family: system-ui, sans-serif; background: ${pal.bg}; color: ${pal.ink}; font-size: 11.5px; }
    header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 7px; border-bottom: 2px solid ${pal.accent}; padding-bottom: 4px; }
    h1 { margin: 0; font-size: 15px; color: ${pal.accent}; }
    .bar { display: flex; gap: 6px; }
    select { padding: 4px 7px; border-radius: 5px; border: 1px solid ${pal.border}; background: ${pal.surface}; color: ${pal.ink}; font-size: 11px; }
    #kpi-strip { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; margin-bottom: 8px; }
    .kpi { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 6px; padding: 6px 8px; display: flex; flex-direction: column; }
    .kpi span { font-size: 9.5px; color: ${pal.muted}; text-transform: uppercase; }
    .kpi strong { font-size: 14px; color: ${pal.accent}; }
    .body-grid { display: grid; grid-template-columns: 1.55fr 1fr; gap: 8px; }
    .svg-box { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 7px; padding: 6px; }
    #focus-card { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 7px; padding: 9px; }
    #focus-card h3 { margin: 0 0 4px; font-size: 13px; color: ${pal.accent}; }
    .grp { font-size: 10.5px; color: ${pal.muted}; margin: 0 0 6px; }
    .nums { margin-top: 8px; font-size: 10.5px; color: ${pal.muted}; line-height: 1.5; }
  </style>
</head>
<body>
  <header>
    <h1>${esc(spec.heading)}</h1>
    <div class="bar">
      <select id="basin-select"><option value="all">All ${esc(l2)}</option>${opts}</select>
      <select id="metric-select">
        <option value="a">${esc(l3)} (${esc(uA)})</option>
        <option value="b">${esc(l4)} (${esc(uB)})</option>
        <option value="c">${esc(l5)} (${esc(uC)})</option>
      </select>
    </div>
  </header>
  <section id="kpi-strip"></section>
  <main class="body-grid">
    <div class="svg-box"><svg id="bar-svg" viewBox="0 0 415 225" width="100%" height="225"></svg></div>
    <aside id="focus-card"></aside>
  </main>
  <script src="./app.min.js"></script>
</body>
</html>`;

  return {
    isMultiModule: true,
    entryFile: 'entry.js',
    files: { 'dataset.js': datasetJs, 'metrics.js': metricsJs, 'charts.js': chartsJs, 'entry.js': entryJs },
    indexHtml,
    readySelector: '#bar-svg rect',
  };
}

// ============================================================================
// ARCH 5: closure_roster_engine (4-file ESM: seed.js, engine.js, ui.js, main.js)
// Closure factory state engine, tag-pill filtering, localStorage scalar tag, namespace imports.
// ============================================================================
function genClosureRosterEngine(spec) {
  const P = pascalPrefix(spec.slug);
  const [p0, p1, p2, p3, p4, p5, p6, p7] = spec.props;
  const [l0, l1, l2, l3, l4, l5, l6, l7] = spec.labels;
  const [uA, uB, uC] = spec.units;
  const pal = palette(spec.theme);
  const seed = makeSeedObjects(spec);

  const seedJs = `export const ROSTER_SEED = ${seedLiteral(seed)};

export const TAG_GROUPS = ${JSON.stringify(spec.groups)};
`;

  const engineJs = `export function create${P}Engine(initialList) {
  const items = initialList.map((r) => ({
    ${p0}: r.${p0},
    ${p1}: r.${p1},
    ${p2}: r.${p2},
    ${p3}: r.${p3},
    ${p4}: r.${p4},
    ${p5}: r.${p5},
    ${p6}: r.${p6},
    ${p7}: r.${p7},
    pinnedFlag: false,
  }));
  let activeTag = 'all';
  let searchNeedle = '';

  function setTagFilter(tagVal) {
    activeTag = tagVal;
  }

  function setSearchNeedle(qStr) {
    searchNeedle = String(qStr || '').trim().toLowerCase();
  }

  function togglePinItem(codeId) {
    for (let i = 0; i < items.length; i += 1) {
      if (items[i].${p0} === codeId) {
        items[i].pinnedFlag = !items[i].pinnedFlag;
      }
    }
  }

  function getVisibleEntries() {
    const out = [];
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i];
      if (activeTag !== 'all' && it.${p2} !== activeTag) continue;
      if (searchNeedle && (it.${p0} + ' ' + it.${p1} + ' ' + it.${p6}).toLowerCase().indexOf(searchNeedle) === -1) continue;
      const totalSpan = Math.round((it.${p3} + it.${p4}) * 10) / 10;
      out.push({
        ${p0}: it.${p0},
        ${p1}: it.${p1},
        ${p2}: it.${p2},
        ${p3}: it.${p3},
        ${p4}: it.${p4},
        ${p5}: it.${p5},
        ${p6}: it.${p6},
        ${p7}: it.${p7},
        combinedMetric: totalSpan,
        pinnedFlag: it.pinnedFlag,
      });
    }
    out.sort((a, b) => (Number(b.pinnedFlag) - Number(a.pinnedFlag)) || (b.${p5} - a.${p5}));
    return out;
  }

  function getTagCounts() {
    const counts = new Map();
    for (let i = 0; i < items.length; i += 1) {
      const k = items[i].${p2};
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    return counts;
  }

  return { setTagFilter, setSearchNeedle, togglePinItem, getVisibleEntries, getTagCounts };
}
`;

  const uiJs = `export function render${P}TagBar(barEl, groups, countsMap, activeTag, onTag) {
  if (!barEl) return;
  barEl.innerHTML = '';
  const allBtn = document.createElement('button');
  allBtn.type = 'button';
  allBtn.className = activeTag === 'all' ? 'tag-pill on' : 'tag-pill';
  allBtn.textContent = 'All';
  allBtn.addEventListener('click', () => onTag('all'));
  barEl.appendChild(allBtn);
  for (let i = 0; i < groups.length; i += 1) {
    const g = groups[i];
    const b = document.createElement('button');
    b.type = 'button';
    b.className = activeTag === g ? 'tag-pill on' : 'tag-pill';
    b.textContent = g + ' (' + String(countsMap.get(g) || 0) + ')';
    b.addEventListener('click', () => onTag(g));
    barEl.appendChild(b);
  }
}

export function render${P}Roster(listEl, rows, onPin) {
  if (!listEl) return;
  listEl.innerHTML = '';
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    const card = document.createElement('article');
    card.className = r.pinnedFlag ? 'roster-card pinned' : 'roster-card';
    card.innerHTML =
      '<div class="rc-top"><strong>' + r.${p0} + '</strong><span>' + r.${p2} + ' · ' + r.${p6} + '</span></div>' +
      '<div class="rc-name">' + r.${p1} + '</div>' +
      '<div class="rc-nums">${l3}: ' + r.${p3} + ' ${uA} · ${l4}: ' + r.${p4} + ' ${uB} · ${l5}: ' + r.${p5} + ' ${uC}</div>' +
      '<div class="rc-foot"><span class="note">' + r.${p7} + '</span><button type="button" class="pin-btn">' + (r.pinnedFlag ? 'Pinned' : 'Pin') + '</button></div>';
    const btn = card.querySelector('.pin-btn');
    if (btn) btn.addEventListener('click', () => onPin(r.${p0}));
    listEl.appendChild(card);
  }
}

export function render${P}Stats(statEl, rows) {
  if (!statEl) return;
  const pinnedCnt = rows.filter((r) => r.pinnedFlag).length;
  const sumC = Math.round(rows.reduce((a, r) => a + r.${p5}, 0) * 10) / 10;
  statEl.textContent = rows.length + ' active · ' + pinnedCnt + ' pinned · Total ${l5}: ' + sumC + ' ${uC}';
}
`;

  const mainJs = `import * as seedMod from './seed.js';
import * as engMod from './engine.js';
import * as uiMod from './ui.js';

const engine = engMod.create${P}Engine(seedMod.ROSTER_SEED);
const PREF_KEY = 'v7_tag_${spec.slug}';
let currentTag = 'all';

function refresh${P}Board() {
  const rows = engine.getVisibleEntries();
  uiMod.render${P}TagBar(document.getElementById('tag-bar'), seedMod.TAG_GROUPS, engine.getTagCounts(), currentTag, handlePickTag);
  uiMod.render${P}Roster(document.getElementById('roster-grid'), rows, handleTogglePin);
  uiMod.render${P}Stats(document.getElementById('roster-stats'), rows);
}

function handlePickTag(nextTag) {
  currentTag = nextTag;
  engine.setTagFilter(nextTag);
  try { window.localStorage.setItem(PREF_KEY, nextTag); } catch (e) { void e; }
  refresh${P}Board();
}

function handleTogglePin(codeId) {
  engine.togglePinItem(codeId);
  refresh${P}Board();
}

function handleSearchChange() {
  const inp = document.getElementById('roster-search');
  engine.setSearchNeedle(inp ? inp.value : '');
  refresh${P}Board();
}

function boot${P}Roster() {
  try {
    const saved = window.localStorage.getItem(PREF_KEY);
    if (saved && (saved === 'all' || seedMod.TAG_GROUPS.includes(saved))) {
      currentTag = saved;
      engine.setTagFilter(saved);
    }
  } catch (e) { void e; }
  const inp = document.getElementById('roster-search');
  if (inp) inp.addEventListener('input', handleSearchChange);
  refresh${P}Board();
}

boot${P}Roster();
`;

  const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${esc(spec.title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 10px 12px; font-family: system-ui, sans-serif; background: ${pal.bg}; color: ${pal.ink}; font-size: 11.5px; }
    header { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid ${pal.accent}; padding-bottom: 5px; margin-bottom: 8px; }
    h1 { margin: 0; font-size: 15px; color: ${pal.accent}; }
    #roster-stats { font-size: 10.5px; color: ${pal.muted}; font-weight: 600; }
    .top-bar { display: flex; justify-content: space-between; gap: 8px; margin-bottom: 8px; align-items: center; }
    #tag-bar { display: flex; gap: 5px; flex-wrap: wrap; }
    .tag-pill { padding: 3px 8px; border-radius: 999px; border: 1px solid ${pal.border}; background: ${pal.surface}; color: ${pal.ink}; font-size: 10.5px; cursor: pointer; }
    .tag-pill.on { background: ${pal.accent}; color: #0f172a; border-color: ${pal.accent}; font-weight: 700; }
    #roster-search { padding: 4px 7px; border-radius: 5px; border: 1px solid ${pal.border}; background: ${pal.surface}; color: ${pal.ink}; font-size: 11px; width: 170px; }
    #roster-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 7px; }
    .roster-card { background: ${pal.surface}; border: 1px solid ${pal.border}; border-left: 3px solid ${pal.border}; border-radius: 6px; padding: 7px 9px; }
    .roster-card.pinned { border-left-color: ${pal.accent}; }
    .rc-top { display: flex; justify-content: space-between; font-size: 10px; color: ${pal.muted}; }
    .rc-name { font-weight: 700; font-size: 12px; margin: 2px 0; }
    .rc-nums { font-size: 10.5px; color: ${pal.ink}; margin-bottom: 4px; }
    .rc-foot { display: flex; justify-content: space-between; align-items: center; font-size: 10px; color: ${pal.muted}; }
    .pin-btn { padding: 2px 7px; border-radius: 4px; border: 1px solid ${pal.border}; background: ${pal.surfaceAlt}; color: ${pal.ink}; font-size: 10px; cursor: pointer; }
  </style>
</head>
<body>
  <header>
    <h1>${esc(spec.heading)}</h1>
    <div id="roster-stats">Loading...</div>
  </header>
  <div class="top-bar">
    <div id="tag-bar"></div>
    <input id="roster-search" type="search" placeholder="Find ${esc(spec.noun.toLowerCase())}..." />
  </div>
  <main id="roster-grid"></main>
  <script src="./app.min.js"></script>
</body>
</html>`;

  return {
    isMultiModule: true,
    entryFile: 'main.js',
    files: { 'seed.js': seedJs, 'engine.js': engineJs, 'ui.js': uiJs, 'main.js': mainJs },
    indexHtml,
    readySelector: '.roster-card',
  };
}

// ============================================================================
// ARCH 6: scientific_curve_sim (4-file ESM: presets.js, solver.js, plot.js, main.js)
// Range sliders, engineering formula solver, SVG polyline curve + preset switcher.
// ============================================================================
function genScientificCurveSim(spec) {
  const P = pascalPrefix(spec.slug);
  const [p0, p1, p2, p3, p4, p5, p6, p7] = spec.props;
  const [l0, l1, l2, l3, l4, l5, l6, l7] = spec.labels;
  const [uA, uB, uC] = spec.units;
  const pal = palette(spec.theme);
  const seed = makeSeedObjects(spec);

  const presetsJs = `export const PRESET_PROFILES = ${seedLiteral(seed)};

export function find${P}Preset(codeId) {
  return PRESET_PROFILES.find((p) => p.${p0} === codeId) || PRESET_PROFILES[0];
}
`;

  const solverJs = `export function solve${P}Curve(preset, scalePct, gainFactor) {
  const points = [];
  const scaleMul = scalePct / 100;
  const baseA = preset.${p3} * scaleMul;
  const baseB = preset.${p4} * gainFactor;
  const baseC = Math.max(1, preset.${p5});
  let peakY = 0;
  for (let step = 0; step <= 10; step += 1) {
    const tFrac = step / 10;
    const resp = Math.round((baseA * (0.4 + 0.6 * Math.sin(tFrac * 2.4 + 0.35)) + (baseB / Math.sqrt(baseC)) * tFrac) * 10) / 10;
    if (resp > peakY) peakY = resp;
    points.push({ stepIdx: step, tFrac, curveY: resp });
  }
  const effRatio = Math.round(((baseA + baseB) / Math.max(1, baseC)) * 100) / 100;
  return {
    ${p0}: preset.${p0},
    ${p1}: preset.${p1},
    ${p2}: preset.${p2},
    ${p3}: Math.round(baseA * 10) / 10,
    ${p4}: Math.round(baseB * 10) / 10,
    ${p5}: preset.${p5},
    ${p6}: preset.${p6},
    ${p7}: preset.${p7},
    peakCurve: peakY,
    effRatio,
    points,
  };
}

export function build${P}SvgCoords(points, peakVal) {
  const maxY = Math.max(1, peakVal * 1.12);
  return points.map((pt) => {
    const px = Math.round(28 + pt.tFrac * 340);
    const py = Math.round(168 - (pt.curveY / maxY) * 140);
    return { px, py, curveY: pt.curveY };
  });
}
`;

  const plotJs = `const SVG_NS = 'http://www.w3.org/2000/svg';

export function render${P}CurveSvg(svgEl, coords) {
  if (!svgEl) return;
  svgEl.innerHTML = '';
  for (let gy = 28; gy <= 168; gy += 35) {
    const gl = document.createElementNS(SVG_NS, 'line');
    gl.setAttribute('x1', '28');
    gl.setAttribute('y1', String(gy));
    gl.setAttribute('x2', '368');
    gl.setAttribute('y2', String(gy));
    gl.setAttribute('stroke', '${pal.border}');
    gl.setAttribute('stroke-dasharray', '3 3');
    svgEl.appendChild(gl);
  }
  const poly = document.createElementNS(SVG_NS, 'polyline');
  poly.setAttribute('fill', 'none');
  poly.setAttribute('stroke', '${pal.accent}');
  poly.setAttribute('stroke-width', '2.5');
  poly.setAttribute('points', coords.map((c) => c.px + ',' + c.py).join(' '));
  svgEl.appendChild(poly);
  for (let i = 0; i < coords.length; i += 2) {
    const dot = document.createElementNS(SVG_NS, 'circle');
    dot.setAttribute('cx', String(coords[i].px));
    dot.setAttribute('cy', String(coords[i].py));
    dot.setAttribute('r', '3.5');
    dot.setAttribute('fill', '${pal.accent}');
    svgEl.appendChild(dot);
  }
}

export function render${P}Readout(panelEl, solved) {
  if (!panelEl) return;
  panelEl.innerHTML =
    '<h3>' + solved.${p1} + '</h3>' +
    '<div class="tag">' + solved.${p0} + ' · ' + solved.${p2} + ' · ' + solved.${p6} + '</div>' +
    '<dl class="calc-dl">' +
      '<dt>${l3}</dt><dd>' + solved.${p3} + ' ${uA}</dd>' +
      '<dt>${l4}</dt><dd>' + solved.${p4} + ' ${uB}</dd>' +
      '<dt>${l5}</dt><dd>' + solved.${p5} + ' ${uC}</dd>' +
      '<dt>Peak Curve</dt><dd>' + solved.peakCurve + '</dd>' +
      '<dt>Ratio</dt><dd>' + solved.effRatio + '</dd>' +
      '<dt>${l7}</dt><dd>' + solved.${p7} + '</dd>' +
    '</dl>';
}
`;

  const mainJs = `import { PRESET_PROFILES, find${P}Preset } from './presets.js';
import { solve${P}Curve, build${P}SvgCoords } from './solver.js';
import { render${P}CurveSvg, render${P}Readout } from './plot.js';

const simState = {
  presetCode: PRESET_PROFILES[0].${p0},
  scalePct: 100,
  gainFactor: 1.0,
};

function update${P}Plot() {
  const preset = find${P}Preset(simState.presetCode);
  const solved = solve${P}Curve(preset, simState.scalePct, simState.gainFactor);
  const coords = build${P}SvgCoords(solved.points, solved.peakCurve);
  render${P}CurveSvg(document.getElementById('curve-svg'), coords);
  render${P}Readout(document.getElementById('readout-pane'), solved);
  const lbl = document.getElementById('slider-readout');
  if (lbl) lbl.textContent = 'Scale ' + simState.scalePct + '% · Gain ' + simState.gainFactor.toFixed(2) + 'x';
}

function handleSliderInput() {
  const sEl = document.getElementById('scale-slider');
  const gEl = document.getElementById('gain-slider');
  simState.scalePct = sEl ? Number(sEl.value) : 100;
  simState.gainFactor = gEl ? Number(gEl.value) : 1.0;
  update${P}Plot();
}

function handlePresetSelect() {
  const pEl = document.getElementById('preset-select');
  simState.presetCode = pEl ? pEl.value : PRESET_PROFILES[0].${p0};
  update${P}Plot();
}

function boot${P}Sim() {
  const pEl = document.getElementById('preset-select');
  if (pEl) {
    for (const pr of PRESET_PROFILES) {
      const opt = document.createElement('option');
      opt.value = pr.${p0};
      opt.textContent = pr.${p0} + ' — ' + pr.${p1};
      pEl.appendChild(opt);
    }
    pEl.addEventListener('change', handlePresetSelect);
  }
  const sEl = document.getElementById('scale-slider');
  if (sEl) sEl.addEventListener('input', handleSliderInput);
  const gEl = document.getElementById('gain-slider');
  if (gEl) gEl.addEventListener('input', handleSliderInput);
  update${P}Plot();
}

boot${P}Sim();
`;

  const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${esc(spec.title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 10px 12px; font-family: system-ui, sans-serif; background: ${pal.bg}; color: ${pal.ink}; font-size: 11.5px; }
    header { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid ${pal.accent}; padding-bottom: 5px; margin-bottom: 8px; }
    h1 { margin: 0; font-size: 15px; color: ${pal.accent}; }
    #slider-readout { font-size: 10.5px; font-weight: 600; color: ${pal.muted}; }
    .controls { display: flex; gap: 10px; align-items: center; margin-bottom: 8px; flex-wrap: wrap; }
    select { padding: 4px 7px; border-radius: 5px; border: 1px solid ${pal.border}; background: ${pal.surface}; color: ${pal.ink}; font-size: 11px; }
    label { font-size: 10.5px; display: flex; align-items: center; gap: 5px; }
    .main-grid { display: grid; grid-template-columns: 1.55fr 1fr; gap: 8px; }
    .plot-card { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 7px; padding: 8px; }
    #readout-pane { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 7px; padding: 9px; }
    #readout-pane h3 { margin: 0 0 3px; font-size: 13px; color: ${pal.accent}; }
    .tag { font-size: 10px; color: ${pal.muted}; margin-bottom: 7px; }
    .calc-dl { display: grid; grid-template-columns: 76px 1fr; gap: 4px 6px; margin: 0; font-size: 11px; }
    .calc-dl dt { color: ${pal.muted}; font-weight: 600; }
    .calc-dl dd { margin: 0; }
  </style>
</head>
<body>
  <header>
    <h1>${esc(spec.heading)}</h1>
    <div id="slider-readout">Scale 100%</div>
  </header>
  <div class="controls">
    <select id="preset-select" aria-label="Preset"></select>
    <label>Scale <input id="scale-slider" type="range" min="60" max="150" value="100" /></label>
    <label>Gain <input id="gain-slider" type="range" min="0.5" max="1.8" step="0.05" value="1.0" /></label>
  </div>
  <main class="main-grid">
    <div class="plot-card"><svg id="curve-svg" viewBox="0 0 390 190" width="100%" height="230"></svg></div>
    <aside id="readout-pane"></aside>
  </main>
  <script src="./app.min.js"></script>
</body>
</html>`;

  return {
    isMultiModule: true,
    entryFile: 'main.js',
    files: { 'presets.js': presetsJs, 'solver.js': solverJs, 'plot.js': plotJs, 'main.js': mainJs },
    indexHtml,
    readySelector: '#curve-svg polyline',
  };
}

// ============================================================================
// ARCH 7: audit_workbench (4-file ESM: items.js, rules.js, panel.js, boot.js)
// Pass/warn/fail grading rules, switch dispatcher, copy-through audit verdicts, namespace imports.
// ============================================================================
function genAuditWorkbench(spec) {
  const P = pascalPrefix(spec.slug);
  const [p0, p1, p2, p3, p4, p5, p6, p7] = spec.props;
  const [l0, l1, l2, l3, l4, l5, l6, l7] = spec.labels;
  const [uA, uB, uC] = spec.units;
  const pal = palette(spec.theme);
  const seed = makeSeedObjects(spec);

  const itemsJs = `export const AUDIT_ITEMS = ${seedLiteral(seed)};

export function cloneAuditRecords() {
  return AUDIT_ITEMS.map((r) => ({
    ${p0}: r.${p0},
    ${p1}: r.${p1},
    ${p2}: r.${p2},
    ${p3}: r.${p3},
    ${p4}: r.${p4},
    ${p5}: r.${p5},
    ${p6}: r.${p6},
    ${p7}: r.${p7},
    signedOff: false,
  }));
}
`;

  const rulesJs = `export function evaluate${P}Item(rec, strictMode) {
  const meanRef = strictMode ? 0.85 : 1.0;
  let verdict = 'pass';
  let marginPts = Math.round((rec.${p3} * 0.3 + rec.${p4} * 0.5) * 10) / 10;
  switch (rec.${p2}) {
    case '${spec.groups[0]}':
      if (rec.${p5} > 25 * meanRef) verdict = 'warn';
      if (rec.${p5} > 55 * meanRef) verdict = 'fail';
      break;
    case '${spec.groups[1]}':
      if (rec.${p4} > 18 * meanRef) verdict = 'warn';
      if (rec.${p4} > 45 * meanRef) verdict = 'fail';
      break;
    default:
      if (rec.${p3} > 220 * meanRef) verdict = 'warn';
      if (rec.${p3} > 400 * meanRef) verdict = 'fail';
      break;
  }
  return {
    ${p0}: rec.${p0},
    ${p1}: rec.${p1},
    ${p2}: rec.${p2},
    ${p3}: rec.${p3},
    ${p4}: rec.${p4},
    ${p5}: rec.${p5},
    ${p6}: rec.${p6},
    ${p7}: rec.${p7},
    signedOff: rec.signedOff,
    auditVerdict: verdict,
    marginPts,
  };
}

export function run${P}Audit(records, filterTab, strictMode) {
  const all = records.map((r) => evaluate${P}Item(r, strictMode));
  const counts = { passCount: 0, warnCount: 0, failCount: 0, signedCount: 0 };
  for (let i = 0; i < all.length; i += 1) {
    const it = all[i];
    if (it.auditVerdict === 'pass') counts.passCount += 1;
    else if (it.auditVerdict === 'warn') counts.warnCount += 1;
    else counts.failCount += 1;
    if (it.signedOff) counts.signedCount += 1;
  }
  const shown = filterTab === 'all' ? all : all.filter((x) => x.auditVerdict === filterTab);
  return { shown, counts };
}
`;

  const panelJs = `export function render${P}Counts(el, counts) {
  if (!el) return;
  el.textContent =
    'Pass: ' + counts.passCount + ' · Warn: ' + counts.warnCount +
    ' · Fail: ' + counts.failCount + ' · Signed: ' + counts.signedCount;
}

export function render${P}AuditList(hostEl, rows, onSign) {
  if (!hostEl) return;
  hostEl.innerHTML = '';
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    const rowEl = document.createElement('div');
    rowEl.className = 'audit-row v-' + r.auditVerdict;
    rowEl.innerHTML =
      '<div class="ar-left"><span class="v-tag">' + r.auditVerdict.toUpperCase() + '</span> ' +
      '<strong>' + r.${p0} + '</strong> ' + r.${p1} + ' <span class="muted">(' + r.${p2} + ' · ' + r.${p6} + ')</span>' +
      '<div class="ar-sub">${l3}: ' + r.${p3} + ' ${uA} · ${l4}: ' + r.${p4} + ' ${uB} · ${l5}: ' + r.${p5} + ' ${uC} — ' + r.${p7} + '</div></div>' +
      '<button type="button" class="sign-btn">' + (r.signedOff ? 'Verified' : 'Verify') + '</button>';
    const btn = rowEl.querySelector('.sign-btn');
    if (btn) btn.addEventListener('click', () => onSign(r.${p0}));
    hostEl.appendChild(rowEl);
  }
}
`;

  const bootJs = `import * as itemsMod from './items.js';
import * as rulesMod from './rules.js';
import * as panelMod from './panel.js';

const auditState = {
  records: itemsMod.cloneAuditRecords(),
  filterTab: 'all',
  strictMode: false,
};

function refresh${P}Workbench() {
  const res = rulesMod.run${P}Audit(auditState.records, auditState.filterTab, auditState.strictMode);
  panelMod.render${P}Counts(document.getElementById('audit-counts'), res.counts);
  panelMod.render${P}AuditList(document.getElementById('audit-list'), res.shown, handleSignOff);
}

function handleSignOff(codeId) {
  for (let i = 0; i < auditState.records.length; i += 1) {
    if (auditState.records[i].${p0} === codeId) {
      auditState.records[i].signedOff = !auditState.records[i].signedOff;
    }
  }
  refresh${P}Workbench();
}

function handleTabClick(tabVal) {
  auditState.filterTab = tabVal;
  refresh${P}Workbench();
}

function handleStrictToggle() {
  const cb = document.getElementById('strict-check');
  auditState.strictMode = Boolean(cb && cb.checked);
  refresh${P}Workbench();
}

function boot${P}Audit() {
  const tabs = ['all', 'pass', 'warn', 'fail'];
  for (let i = 0; i < tabs.length; i += 1) {
    const t = tabs[i];
    const btn = document.getElementById('tab-' + t);
    if (btn) btn.addEventListener('click', () => handleTabClick(t));
  }
  const cb = document.getElementById('strict-check');
  if (cb) cb.addEventListener('change', handleStrictToggle);
  refresh${P}Workbench();
}

boot${P}Audit();
`;

  const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${esc(spec.title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 10px 12px; font-family: system-ui, sans-serif; background: ${pal.bg}; color: ${pal.ink}; font-size: 11.5px; }
    header { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid ${pal.accent}; padding-bottom: 5px; margin-bottom: 8px; }
    h1 { margin: 0; font-size: 15px; color: ${pal.accent}; }
    #audit-counts { font-size: 10.5px; font-weight: 700; color: ${pal.muted}; }
    .tabs { display: flex; gap: 6px; align-items: center; margin-bottom: 8px; }
    button { padding: 4px 8px; border-radius: 5px; border: 1px solid ${pal.border}; background: ${pal.surface}; color: ${pal.ink}; font-size: 10.5px; font-weight: 600; cursor: pointer; }
    .strict-lbl { margin-left: auto; font-size: 10.5px; display: flex; align-items: center; gap: 4px; }
    #audit-list { display: flex; flex-direction: column; gap: 6px; }
    .audit-row { display: flex; justify-content: space-between; align-items: center; background: ${pal.surface}; border: 1px solid ${pal.border}; border-left: 4px solid ${pal.ok}; border-radius: 6px; padding: 6px 9px; }
    .audit-row.v-warn { border-left-color: ${pal.warn}; }
    .audit-row.v-fail { border-left-color: ${pal.bad}; }
    .v-tag { font-size: 9.5px; font-weight: 700; padding: 1px 5px; border-radius: 4px; background: ${pal.surfaceAlt}; }
    .ar-sub { font-size: 10px; color: ${pal.muted}; margin-top: 2px; }
    .muted { color: ${pal.muted}; font-size: 10.5px; }
    .sign-btn { background: ${pal.accent}; color: #fff; border-color: ${pal.accent}; }
  </style>
</head>
<body>
  <header>
    <h1>${esc(spec.heading)}</h1>
    <div id="audit-counts">Checking...</div>
  </header>
  <div class="tabs">
    <button id="tab-all" type="button">All</button>
    <button id="tab-pass" type="button">Pass</button>
    <button id="tab-warn" type="button">Warn</button>
    <button id="tab-fail" type="button">Fail</button>
    <label class="strict-lbl"><input id="strict-check" type="checkbox" /> Strict Limits</label>
  </div>
  <main id="audit-list"></main>
  <script src="./app.min.js"></script>
</body>
</html>`;

  return {
    isMultiModule: true,
    entryFile: 'boot.js',
    files: { 'items.js': itemsJs, 'rules.js': rulesJs, 'panel.js': panelJs, 'boot.js': bootJs },
    indexHtml,
    readySelector: '.audit-row',
  };
}

// ============================================================================
// ARCH 8: timed_event_scorer (4-file ESM: entries.js, planner.js, grid.js, main.js)
// Leaderboard scoring, handicap/penalty correction, <dl> breakdown, named imports.
// ============================================================================
function genTimedEventScorer(spec) {
  const P = pascalPrefix(spec.slug);
  const [p0, p1, p2, p3, p4, p5, p6, p7] = spec.props;
  const [l0, l1, l2, l3, l4, l5, l6, l7] = spec.labels;
  const [uA, uB, uC] = spec.units;
  const pal = palette(spec.theme);
  const seed = makeSeedObjects(spec);

  const entriesJs = `export const INITIAL_ENTRIES = ${seedLiteral(seed)};

export const DIVISION_NAMES = ${JSON.stringify(spec.groups)};
`;

  const plannerJs = `export function compute${P}Standing(entries, divFilter, bonusFactor) {
  const filtered = divFilter === 'all' ? entries.slice() : entries.filter((e) => e.${p2} === divFilter);
  const scored = filtered.map((e) => {
    const netPts = Math.round((e.${p4} * bonusFactor - e.${p3} * 0.4 + e.${p5} * 1.2) * 10) / 10;
    return {
      ${p0}: e.${p0},
      ${p1}: e.${p1},
      ${p2}: e.${p2},
      ${p3}: e.${p3},
      ${p4}: e.${p4},
      ${p5}: e.${p5},
      ${p6}: e.${p6},
      ${p7}: e.${p7},
      netScore: netPts,
      rankPos: 0,
    };
  });
  scored.sort((a, b) => b.netScore - a.netScore);
  for (let i = 0; i < scored.length; i += 1) {
    scored[i].rankPos = i + 1;
  }
  return scored;
}

export function format${P}Spread(leader, row) {
  const diff = Math.round((leader.netScore - row.netScore) * 10) / 10;
  return diff === 0 ? 'LEADER' : '-' + String(diff);
}
`;

  const gridJs = `import { format${P}Spread } from './planner.js';

export function render${P}Leaderboard(tbodyEl, ranked, activeCode, onSelect) {
  if (!tbodyEl) return;
  tbodyEl.innerHTML = '';
  const leader = ranked[0] || null;
  for (const r of ranked) {
    const tr = document.createElement('tr');
    tr.className = r.${p0} === activeCode ? 'sel' : '';
    const gap = leader ? format${P}Spread(leader, r) : '-';
    tr.innerHTML =
      '<td class="rk">#' + r.rankPos + '</td>' +
      '<td><strong>' + r.${p0} + '</strong> ' + r.${p1} + '</td>' +
      '<td>' + r.${p2} + '</td>' +
      '<td class="num">' + r.${p3} + ' ${uA}</td>' +
      '<td class="num">' + r.${p4} + ' ${uB}</td>' +
      '<td class="num"><b>' + r.netScore + '</b></td>' +
      '<td class="num gap">' + gap + '</td>';
    tr.addEventListener('click', () => onSelect(r.${p0}));
    tbodyEl.appendChild(tr);
  }
}

export function render${P}Breakdown(boxEl, row) {
  if (!boxEl || !row) return;
  boxEl.innerHTML = \`
    <h3>#\${row.rankPos} \${row.${p1}} (\${row.${p0}})</h3>
    <dl class="split-dl">
      <dt>${l2}</dt><dd>\${row.${p2}}</dd>
      <dt>${l3}</dt><dd>\${row.${p3}} ${uA}</dd>
      <dt>${l4}</dt><dd>\${row.${p4}} ${uB}</dd>
      <dt>${l5}</dt><dd>\${row.${p5}} ${uC}</dd>
      <dt>${l6}</dt><dd>\${row.${p6}}</dd>
      <dt>Corrected</dt><dd>\${row.netScore}</dd>
      <dt>${l7}</dt><dd>\${row.${p7}}</dd>
    </dl>
  \`;
}
`;

  const mainJs = `import { INITIAL_ENTRIES } from './entries.js';
import { compute${P}Standing } from './planner.js';
import { render${P}Leaderboard, render${P}Breakdown } from './grid.js';

const boardState = {
  entries: INITIAL_ENTRIES.slice(),
  divFilter: 'all',
  bonusFactor: 1.0,
  activeCode: INITIAL_ENTRIES[0].${p0},
};

function paint${P}Board() {
  const ranked = compute${P}Standing(boardState.entries, boardState.divFilter, boardState.bonusFactor);
  if (ranked.length && !ranked.some((r) => r.${p0} === boardState.activeCode)) {
    boardState.activeCode = ranked[0].${p0};
  }
  const active = ranked.find((r) => r.${p0} === boardState.activeCode) || null;
  render${P}Leaderboard(document.getElementById('rank-tbody'), ranked, boardState.activeCode, handlePickRow);
  render${P}Breakdown(document.getElementById('split-panel'), active);
  const sumEl = document.getElementById('event-summary');
  if (sumEl && ranked.length) {
    sumEl.textContent = ranked.length + ' ranked · Leader: ' + ranked[0].${p1} + ' (' + ranked[0].netScore + ')';
  }
}

function handlePickRow(codeId) {
  boardState.activeCode = codeId;
  paint${P}Board();
}

function handleControls() {
  const dEl = document.getElementById('div-select');
  const bEl = document.getElementById('bonus-range');
  boardState.divFilter = dEl ? dEl.value : 'all';
  boardState.bonusFactor = bEl ? Number(bEl.value) : 1.0;
  paint${P}Board();
}

function boot${P}Scorer() {
  const dEl = document.getElementById('div-select');
  if (dEl) dEl.addEventListener('change', handleControls);
  const bEl = document.getElementById('bonus-range');
  if (bEl) bEl.addEventListener('input', handleControls);
  paint${P}Board();
}

boot${P}Scorer();
`;

  const opts = spec.groups.map((g) => `<option value="${esc(g)}">${esc(g)}</option>`).join('');
  const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${esc(spec.title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 10px 12px; font-family: system-ui, sans-serif; background: ${pal.bg}; color: ${pal.ink}; font-size: 11.5px; }
    header { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid ${pal.accent}; padding-bottom: 5px; margin-bottom: 8px; }
    h1 { margin: 0; font-size: 15px; color: ${pal.accent}; }
    #event-summary { font-size: 10.5px; color: ${pal.muted}; font-weight: 600; }
    .bar { display: flex; gap: 8px; align-items: center; margin-bottom: 8px; }
    select { padding: 4px 7px; border-radius: 5px; border: 1px solid ${pal.border}; background: ${pal.surface}; color: ${pal.ink}; font-size: 11px; }
    .layout { display: grid; grid-template-columns: 1.55fr 1fr; gap: 8px; }
    .tbl-card { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 7px; overflow: hidden; }
    table { width: 100%; border-collapse: collapse; font-size: 11px; }
    th { text-align: left; padding: 5px 6px; background: ${pal.surfaceAlt}; color: ${pal.muted}; font-size: 10px; border-bottom: 1px solid ${pal.border}; }
    td { padding: 5px 6px; border-bottom: 1px solid ${pal.border}; cursor: pointer; }
    tr.sel { background: ${pal.surfaceAlt}; }
    .rk { font-weight: 700; color: ${pal.accent}; }
    .num { text-align: right; font-variant-numeric: tabular-nums; }
    .gap { color: ${pal.muted}; font-size: 10px; }
    #split-panel { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 7px; padding: 9px; }
    #split-panel h3 { margin: 0 0 6px; font-size: 12.5px; color: ${pal.accent}; }
    .split-dl { display: grid; grid-template-columns: 76px 1fr; gap: 4px 6px; margin: 0; font-size: 11px; }
    .split-dl dt { color: ${pal.muted}; font-weight: 600; }
    .split-dl dd { margin: 0; }
  </style>
</head>
<body>
  <header>
    <h1>${esc(spec.heading)}</h1>
    <div id="event-summary">Scoring...</div>
  </header>
  <div class="bar">
    <select id="div-select"><option value="all">All ${esc(l2)}</option>${opts}</select>
    <label>Weight Factor: <input id="bonus-range" type="range" min="0.7" max="1.4" step="0.05" value="1.0" /></label>
  </div>
  <main class="layout">
    <div class="tbl-card">
      <table>
        <thead><tr><th>Rk</th><th>${esc(l1)}</th><th>${esc(l2)}</th><th class="num">${esc(l3)}</th><th class="num">${esc(l4)}</th><th class="num">Net</th><th class="num">Gap</th></tr></thead>
        <tbody id="rank-tbody"></tbody>
      </table>
    </div>
    <aside id="split-panel"></aside>
  </main>
  <script src="./app.min.js"></script>
</body>
</html>`;

  return {
    isMultiModule: true,
    entryFile: 'main.js',
    files: { 'entries.js': entriesJs, 'planner.js': plannerJs, 'grid.js': gridJs, 'main.js': mainJs },
    indexHtml,
    readySelector: '#rank-tbody tr',
  };
}

// ============================================================================
// ARCH 9: batch_aging_logbook (4-file ESM: batches.js, stage.js, cards.js, main.js)
// Lifecycle stage cards, progress bars, advance-stage action, namespace imports.
// ============================================================================
function genBatchAgingLogbook(spec) {
  const P = pascalPrefix(spec.slug);
  const [p0, p1, p2, p3, p4, p5, p6, p7] = spec.props;
  const [l0, l1, l2, l3, l4, l5, l6, l7] = spec.labels;
  const [uA, uB, uC] = spec.units;
  const pal = palette(spec.theme);
  const seed = makeSeedObjects(spec);

  const batchesJs = `export const BATCH_SEED = ${seedLiteral(seed)};

export const STAGE_LABELS = ${JSON.stringify(spec.groups)};

export function make${P}Batch(seq, titleTxt, groupTxt, numA, numB, numC) {
  return {
    ${p0}: '${spec.slug.slice(0, 2).toUpperCase()}-' + String(80 + seq),
    ${p1}: String(titleTxt || 'Batch #' + String(seq)).trim(),
    ${p2}: groupTxt || STAGE_LABELS[0],
    ${p3}: Number(numA) || 20,
    ${p4}: Number(numB) || 10,
    ${p5}: Number(numC) || 5,
    ${p6}: 'Active',
    ${p7}: 'Logged on bench',
  };
}
`;

  const stageJs = `import * as batchMod from './batches.js';

export function compute${P}Progress(batch) {
  const denom = Math.max(1, Math.abs(batch.${p3}));
  const delta = Math.round((batch.${p3} - batch.${p4}) * 10) / 10;
  const pct = Math.max(10, Math.min(100, Math.round((Math.abs(batch.${p4}) / denom) * 100)));
  return {
    ${p0}: batch.${p0},
    ${p1}: batch.${p1},
    ${p2}: batch.${p2},
    ${p3}: batch.${p3},
    ${p4}: batch.${p4},
    ${p5}: batch.${p5},
    ${p6}: batch.${p6},
    ${p7}: batch.${p7},
    deltaVal: delta,
    progressPct: pct,
  };
}

export function advance${P}Stage(list, codeId) {
  const stages = batchMod.STAGE_LABELS;
  for (let i = 0; i < list.length; i += 1) {
    if (list[i].${p0} === codeId) {
      const idx = stages.indexOf(list[i].${p2});
      list[i].${p2} = stages[(idx + 1) % stages.length];
      list[i].${p4} = Math.round((list[i].${p4} + 2) * 10) / 10;
    }
  }
}
`;

  const cardsJs = `export function render${P}BatchCards(gridEl, enriched, onAdvance) {
  if (!gridEl) return;
  gridEl.innerHTML = '';
  for (let i = 0; i < enriched.length; i += 1) {
    const b = enriched[i];
    const el = document.createElement('article');
    el.className = 'batch-card';
    el.innerHTML =
      '<div class="bc-head"><strong>' + b.${p0} + '</strong><span class="st-pill">' + b.${p2} + '</span></div>' +
      '<div class="bc-title">' + b.${p1} + '</div>' +
      '<div class="meter"><div class="fill" style="width:' + b.progressPct + '%"></div></div>' +
      '<div class="bc-metrics">${l3}: ' + b.${p3} + ' ${uA} → ${l4}: ' + b.${p4} + ' ${uB} (Δ ' + b.deltaVal + ')</div>' +
      '<div class="bc-foot"><span>' + b.${p6} + ' · ' + b.${p7} + '</span><button type="button" class="adv-btn">Next →</button></div>';
    const btn = el.querySelector('.adv-btn');
    if (btn) btn.addEventListener('click', () => onAdvance(b.${p0}));
    gridEl.appendChild(el);
  }
}

export function render${P}Summary(el, enriched) {
  if (!el) return;
  const meanPct = enriched.length
    ? Math.round(enriched.reduce((acc, b) => acc + b.progressPct, 0) / enriched.length)
    : 0;
  el.textContent = enriched.length + ' batches · Mean Ratio: ' + meanPct + '%';
}
`;

  const mainJs = `import * as batchMod from './batches.js';
import * as stageMod from './stage.js';
import * as cardsMod from './cards.js';

const logState = {
  batches: batchMod.BATCH_SEED.slice(),
  stageFilter: 'all',
};

function redraw${P}Logbook() {
  const subset = logState.stageFilter === 'all'
    ? logState.batches
    : logState.batches.filter((b) => b.${p2} === logState.stageFilter);
  const enriched = subset.map((b) => stageMod.compute${P}Progress(b));
  cardsMod.render${P}BatchCards(document.getElementById('batch-grid'), enriched, handleAdvanceBatch);
  cardsMod.render${P}Summary(document.getElementById('log-summary'), enriched);
}

function handleAdvanceBatch(codeId) {
  stageMod.advance${P}Stage(logState.batches, codeId);
  redraw${P}Logbook();
}

function handleStageFilter() {
  const sel = document.getElementById('stage-select');
  logState.stageFilter = sel ? sel.value : 'all';
  redraw${P}Logbook();
}

function handleNewBatch(ev) {
  ev.preventDefault();
  const tEl = document.getElementById('batch-title');
  const aEl = document.getElementById('batch-a');
  const bEl = document.getElementById('batch-b');
  const rec = batchMod.make${P}Batch(
    logState.batches.length + 1,
    tEl ? tEl.value : '',
    logState.stageFilter === 'all' ? batchMod.STAGE_LABELS[0] : logState.stageFilter,
    aEl ? aEl.value : 30,
    bEl ? bEl.value : 12,
    8,
  );
  logState.batches.push(rec);
  if (tEl) tEl.value = '';
  redraw${P}Logbook();
}

function boot${P}Logbook() {
  const sel = document.getElementById('stage-select');
  if (sel) sel.addEventListener('change', handleStageFilter);
  const frm = document.getElementById('batch-form');
  if (frm) frm.addEventListener('submit', handleNewBatch);
  redraw${P}Logbook();
}

boot${P}Logbook();
`;

  const opts = spec.groups.map((g) => `<option value="${esc(g)}">${esc(g)}</option>`).join('');
  const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${esc(spec.title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 10px 12px; font-family: system-ui, sans-serif; background: ${pal.bg}; color: ${pal.ink}; font-size: 11.5px; }
    header { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid ${pal.accent}; padding-bottom: 5px; margin-bottom: 8px; }
    h1 { margin: 0; font-size: 15px; color: ${pal.accent}; }
    #log-summary { font-size: 10.5px; color: ${pal.muted}; font-weight: 600; }
    .bar { display: flex; gap: 6px; margin-bottom: 8px; }
    select, input { padding: 4px 7px; border-radius: 5px; border: 1px solid ${pal.border}; background: ${pal.surface}; color: ${pal.ink}; font-size: 11px; }
    button { padding: 4px 8px; border-radius: 5px; border: none; background: ${pal.accent}; color: #fff; font-weight: 600; font-size: 10.5px; cursor: pointer; }
    #batch-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 7px; }
    .batch-card { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 7px; padding: 7px 9px; }
    .bc-head { display: flex; justify-content: space-between; font-size: 10.5px; }
    .st-pill { font-size: 9.5px; padding: 1px 6px; border-radius: 999px; background: ${pal.accent}; color: #fff; font-weight: 600; }
    .bc-title { font-weight: 700; font-size: 12px; margin: 3px 0 5px; }
    .meter { height: 7px; background: ${pal.surfaceAlt}; border-radius: 999px; overflow: hidden; margin-bottom: 5px; }
    .fill { height: 100%; background: ${pal.accent}; }
    .bc-metrics { font-size: 10.5px; color: ${pal.ink}; margin-bottom: 4px; }
    .bc-foot { display: flex; justify-content: space-between; align-items: center; font-size: 9.5px; color: ${pal.muted}; }
    .adv-btn { padding: 2px 6px; font-size: 10px; }
  </style>
</head>
<body>
  <header>
    <h1>${esc(spec.heading)}</h1>
    <div id="log-summary">Loading...</div>
  </header>
  <div class="bar">
    <select id="stage-select"><option value="all">All ${esc(l2)}</option>${opts}</select>
    <form id="batch-form" style="display:flex;gap:5px;flex:1">
      <input id="batch-title" type="text" placeholder="New ${esc(spec.noun.toLowerCase())}..." style="flex:1" />
      <input id="batch-a" type="number" value="40" style="width:58px" />
      <input id="batch-b" type="number" value="18" style="width:58px" />
      <button type="submit">Start Batch</button>
    </form>
  </div>
  <main id="batch-grid"></main>
  <script src="./app.min.js"></script>
</body>
</html>`;

  return {
    isMultiModule: true,
    entryFile: 'main.js',
    files: { 'batches.js': batchesJs, 'stage.js': stageJs, 'cards.js': cardsJs, 'main.js': mainJs },
    indexHtml,
    readySelector: '.batch-card',
  };
}

// ============================================================================
// ARCH 10: weighted_matrix_scorer (4-file ESM: candidates.js, scoring.js, matrix.js, main.js)
// Multi-criteria weighted decision matrix with 3 sliders, rank badges, named imports.
// ============================================================================
function genWeightedMatrixScorer(spec) {
  const P = pascalPrefix(spec.slug);
  const [p0, p1, p2, p3, p4, p5, p6, p7] = spec.props;
  const [l0, l1, l2, l3, l4, l5, l6, l7] = spec.labels;
  const pal = palette(spec.theme);
  const seed = makeSeedObjects(spec);

  const candidatesJs = `export const MATRIX_CANDIDATES = ${seedLiteral(seed)};
`;

  const scoringJs = `export function evaluate${P}Matrix(items, groupFilter, wA, wB, wC) {
  const weightSum = Math.max(1, wA + wB + wC);
  const subset = groupFilter === 'all' ? items.slice() : items.filter((it) => it.${p2} === groupFilter);
  const ranked = subset.map((it) => {
    const weighted = Math.round(((it.${p3} * wA + it.${p4} * wB + it.${p5} * wC) / weightSum) * 10) / 10;
    return {
      ${p0}: it.${p0},
      ${p1}: it.${p1},
      ${p2}: it.${p2},
      ${p3}: it.${p3},
      ${p4}: it.${p4},
      ${p5}: it.${p5},
      ${p6}: it.${p6},
      ${p7}: it.${p7},
      weightedPts: weighted,
      rankNum: 0,
    };
  });
  ranked.sort((a, b) => b.weightedPts - a.weightedPts);
  for (let i = 0; i < ranked.length; i += 1) {
    ranked[i].rankNum = i + 1;
  }
  return ranked;
}

export function pick${P}WinnerSummary(ranked) {
  if (!ranked.length) return 'No candidates match filter.';
  const top = ranked[0];
  return 'Top Pick: ' + top.${p1} + ' (' + top.${p0} + ') · Score ' + top.weightedPts + ' · ' + top.${p7};
}
`;

  const matrixJs = `export function render${P}MatrixTable(tbodyEl, ranked) {
  if (!tbodyEl) return;
  tbodyEl.innerHTML = '';
  for (const row of ranked) {
    const tr = document.createElement('tr');
    tr.className = row.rankNum === 1 ? 'top-pick' : '';
    tr.innerHTML =
      '<td class="rk">#' + row.rankNum + '</td>' +
      '<td><strong>' + row.${p1} + '</strong><div class="sub">' + row.${p0} + ' · ' + row.${p6} + '</div></td>' +
      '<td>' + row.${p2} + '</td>' +
      '<td class="num">' + row.${p3} + '</td>' +
      '<td class="num">' + row.${p4} + '</td>' +
      '<td class="num">' + row.${p5} + '</td>' +
      '<td class="num score-cell">' + row.weightedPts + '</td>' +
      '<td class="note-cell">' + row.${p7} + '</td>';
    tbodyEl.appendChild(tr);
  }
}

export function render${P}WeightsLabel(el, wA, wB, wC) {
  if (!el) return;
  el.textContent = '${l3}:' + wA + ' · ${l4}:' + wB + ' · ${l5}:' + wC;
}
`;

  const mainJs = `import { MATRIX_CANDIDATES } from './candidates.js';
import { evaluate${P}Matrix, pick${P}WinnerSummary } from './scoring.js';
import { render${P}MatrixTable, render${P}WeightsLabel } from './matrix.js';

const matrixState = {
  groupFilter: 'all',
  wA: 4,
  wB: 3,
  wC: 3,
};

function recompute${P}Matrix() {
  const ranked = evaluate${P}Matrix(MATRIX_CANDIDATES, matrixState.groupFilter, matrixState.wA, matrixState.wB, matrixState.wC);
  render${P}MatrixTable(document.getElementById('matrix-tbody'), ranked);
  render${P}WeightsLabel(document.getElementById('weight-readout'), matrixState.wA, matrixState.wB, matrixState.wC);
  const winEl = document.getElementById('winner-banner');
  if (winEl) winEl.textContent = pick${P}WinnerSummary(ranked);
}

function handleGroupSelect() {
  const gEl = document.getElementById('grp-filter');
  matrixState.groupFilter = gEl ? gEl.value : 'all';
  recompute${P}Matrix();
}

function handleMatrixControls() {
  const aEl = document.getElementById('w-a');
  const bEl = document.getElementById('w-b');
  const cEl = document.getElementById('w-c');
  matrixState.wA = aEl ? Number(aEl.value) : 4;
  matrixState.wB = bEl ? Number(bEl.value) : 3;
  matrixState.wC = cEl ? Number(cEl.value) : 3;
  recompute${P}Matrix();
}

function handleResetWeights() {
  matrixState.wA = 4;
  matrixState.wB = 3;
  matrixState.wC = 3;
  const aEl = document.getElementById('w-a');
  const bEl = document.getElementById('w-b');
  const cEl = document.getElementById('w-c');
  if (aEl) aEl.value = '4';
  if (bEl) bEl.value = '3';
  if (cEl) cEl.value = '3';
  recompute${P}Matrix();
}

function boot${P}Matrix() {
  const gEl = document.getElementById('grp-filter');
  if (gEl) gEl.addEventListener('change', handleGroupSelect);
  const ids = ['w-a', 'w-b', 'w-c'];
  for (const id of ids) {
    const el = document.getElementById(id);
    if (el) el.addEventListener('input', handleMatrixControls);
  }
  const rst = document.getElementById('reset-w-btn');
  if (rst) rst.addEventListener('click', handleResetWeights);
  recompute${P}Matrix();
}

boot${P}Matrix();
`;

  const opts = spec.groups.map((g) => `<option value="${esc(g)}">${esc(g)}</option>`).join('');
  const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${esc(spec.title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 10px 12px; font-family: system-ui, sans-serif; background: ${pal.bg}; color: ${pal.ink}; font-size: 11.5px; }
    header { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid ${pal.accent}; padding-bottom: 5px; margin-bottom: 7px; }
    h1 { margin: 0; font-size: 15px; color: ${pal.accent}; }
    #weight-readout { font-size: 10.5px; color: ${pal.muted}; font-weight: 600; }
    .sliders { display: flex; gap: 8px; align-items: center; margin-bottom: 7px; flex-wrap: wrap; }
    select { padding: 3px 6px; border-radius: 5px; border: 1px solid ${pal.border}; background: ${pal.surface}; color: ${pal.ink}; font-size: 11px; }
    label { font-size: 10.5px; display: flex; align-items: center; gap: 4px; }
    #winner-banner { background: ${pal.surfaceAlt}; border: 1px solid ${pal.accent}; border-radius: 6px; padding: 5px 8px; font-weight: 700; font-size: 11px; margin-bottom: 7px; }
    .tbl-card { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 7px; overflow: hidden; }
    table { width: 100%; border-collapse: collapse; font-size: 11px; }
    th { text-align: left; padding: 5px 6px; background: ${pal.surfaceAlt}; color: ${pal.muted}; font-size: 10px; border-bottom: 1px solid ${pal.border}; }
    td { padding: 5px 6px; border-bottom: 1px solid ${pal.border}; }
    tr.top-pick { background: rgba(56,189,248,0.10); }
    .rk { font-weight: 700; color: ${pal.accent}; }
    .sub { font-size: 9.5px; color: ${pal.muted}; }
    .num { text-align: right; font-variant-numeric: tabular-nums; }
    .score-cell { font-weight: 800; color: ${pal.accent}; }
    .note-cell { font-size: 10px; color: ${pal.muted}; }
  </style>
</head>
<body>
  <header>
    <h1>${esc(spec.heading)}</h1>
    <div id="weight-readout">Weights</div>
  </header>
  <div class="sliders">
    <select id="grp-filter"><option value="all">All ${esc(l2)}</option>${opts}</select>
    <label>${esc(l3)} <input id="w-a" type="range" min="1" max="10" value="4" style="width:65px" /></label>
    <label>${esc(l4)} <input id="w-b" type="range" min="1" max="10" value="3" style="width:65px" /></label>
    <label>${esc(l5)} <input id="w-c" type="range" min="1" max="10" value="3" style="width:65px" /></label>
    <button id="reset-w-btn" type="button" style="padding:3px 7px;border-radius:5px;border:1px solid ${pal.border};background:${pal.surface};color:${pal.ink};font-size:10.5px;cursor:pointer">Reset</button>
  </div>
  <div id="winner-banner">Evaluating...</div>
  <main class="tbl-card">
    <table>
      <thead><tr><th>Rk</th><th>${esc(l1)}</th><th>${esc(l2)}</th><th class="num">${esc(l3)}</th><th class="num">${esc(l4)}</th><th class="num">${esc(l5)}</th><th class="num">Weighted</th><th>Note</th></tr></thead>
      <tbody id="matrix-tbody"></tbody>
    </table>
  </main>
  <script src="./app.min.js"></script>
</body>
</html>`;

  return {
    isMultiModule: true,
    entryFile: 'main.js',
    files: { 'candidates.js': candidatesJs, 'scoring.js': scoringJs, 'matrix.js': matrixJs, 'main.js': mainJs },
    indexHtml,
    readySelector: '#matrix-tbody tr',
  };
}

// ============================================================================
// ARCH 11: spatial_svg_plotter (Single-file vanilla JS: app.js)
// Interactive SVG coordinate scatter/radar grid, Euclidean nearest-neighbor, <dl> inspector.
// ============================================================================
function genSpatialSvgPlotter(spec) {
  const P = pascalPrefix(spec.slug);
  const [p0, p1, p2, p3, p4, p5, p6, p7] = spec.props;
  const [l0, l1, l2, l3, l4, l5, l6, l7] = spec.labels;
  const [uA, uB, uC] = spec.units;
  const pal = palette(spec.theme);
  const seed = makeSeedObjects(spec);

  const appJs = `(function () {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const STATIONS = ${seedLiteral(seed)};

  const plotState = {
    classFilter: 'all',
    maxRadius: 120,
    selectedCode: STATIONS[0].${p0},
  };

  function calc${P}Distance(a, b) {
    const dx = a.${p3} - b.${p3};
    const dy = a.${p4} - b.${p4};
    return Math.round(Math.hypot(dx, dy) * 10) / 10;
  }

  function findNearest${P}(target, pool) {
    let bestPeer = null;
    let bestDist = Infinity;
    for (let i = 0; i < pool.length; i += 1) {
      const cand = pool[i];
      if (cand.${p0} === target.${p0}) continue;
      const dist = calc${P}Distance(target, cand);
      if (dist < bestDist) {
        bestDist = dist;
        bestPeer = cand;
      }
    }
    return { peerCode: bestPeer ? bestPeer.${p0} : 'none', peerDist: bestPeer ? bestDist : 0 };
  }

  function filter${P}Points() {
    const out = [];
    for (let i = 0; i < STATIONS.length; i += 1) {
      const pt = STATIONS[i];
      if (plotState.classFilter !== 'all' && pt.${p2} !== plotState.classFilter) continue;
      const rad = Math.round(Math.hypot(pt.${p3}, pt.${p4}) * 10) / 10;
      if (rad > plotState.maxRadius) continue;
      out.push({
        ${p0}: pt.${p0},
        ${p1}: pt.${p1},
        ${p2}: pt.${p2},
        ${p3}: pt.${p3},
        ${p4}: pt.${p4},
        ${p5}: pt.${p5},
        ${p6}: pt.${p6},
        ${p7}: pt.${p7},
        radialDist: rad,
      });
    }
    return out;
  }

  function render${P}MapSvg(svgEl, points) {
    if (!svgEl) return;
    svgEl.innerHTML = '';
    for (let g = 40; g < 360; g += 80) {
      const vl = document.createElementNS(SVG_NS, 'line');
      vl.setAttribute('x1', String(g));
      vl.setAttribute('y1', '12');
      vl.setAttribute('x2', String(g));
      vl.setAttribute('y2', '238');
      vl.setAttribute('stroke', '${pal.border}');
      vl.setAttribute('stroke-opacity', '0.45');
      svgEl.appendChild(vl);
    }
    for (let gy = 40; gy < 230; gy += 60) {
      const hl = document.createElementNS(SVG_NS, 'line');
      hl.setAttribute('x1', '12');
      hl.setAttribute('y1', String(gy));
      hl.setAttribute('x2', '368');
      hl.setAttribute('y2', String(gy));
      hl.setAttribute('stroke', '${pal.border}');
      hl.setAttribute('stroke-opacity', '0.45');
      svgEl.appendChild(hl);
    }
    for (let i = 0; i < points.length; i += 1) {
      const pt = points[i];
      const cx = Math.round(24 + (pt.${p3} / 100) * 320);
      const cy = Math.round(226 - (pt.${p4} / 100) * 200);
      const active = pt.${p0} === plotState.selectedCode;
      const gNode = document.createElementNS(SVG_NS, 'g');
      gNode.style.cursor = 'pointer';
      gNode.addEventListener('click', () => select${P}Marker(pt.${p0}));

      const circ = document.createElementNS(SVG_NS, 'circle');
      circ.setAttribute('cx', String(cx));
      circ.setAttribute('cy', String(cy));
      circ.setAttribute('r', active ? '9' : '6.5');
      circ.setAttribute('fill', '${pal.accent}');
      circ.setAttribute('stroke', active ? '${pal.ink}' : '${pal.surface}');
      circ.setAttribute('stroke-width', active ? '2.5' : '1.5');
      gNode.appendChild(circ);

      const txt = document.createElementNS(SVG_NS, 'text');
      txt.setAttribute('x', String(cx + 10));
      txt.setAttribute('y', String(cy + 3));
      txt.setAttribute('fill', '${pal.ink}');
      txt.setAttribute('font-size', '10');
      txt.textContent = pt.${p0};
      gNode.appendChild(txt);
      svgEl.appendChild(gNode);
    }
  }

  function render${P}InfoPane(paneEl, selected, pool) {
    if (!paneEl) return;
    if (!selected) {
      paneEl.innerHTML = '<p>No ${spec.noun.toLowerCase()}s inside radius.</p>';
      return;
    }
    const nearest = findNearest${P}(selected, pool);
    paneEl.innerHTML = \`
      <h3>\${selected.${p0}} — \${selected.${p1}}</h3>
      <dl class="coord-dl">
        <dt>${l2}</dt><dd>\${selected.${p2}}</dd>
        <dt>${l3} / ${l4}</dt><dd>\${selected.${p3}} ${uA}, \${selected.${p4}} ${uB}</dd>
        <dt>${l5}</dt><dd>\${selected.${p5}} ${uC}</dd>
        <dt>${l6}</dt><dd>\${selected.${p6}}</dd>
        <dt>Radial Dist</dt><dd>\${selected.radialDist} ${uA}</dd>
        <dt>Nearest Peer</dt><dd>\${nearest.peerCode} (\${nearest.peerDist} ${uA})</dd>
        <dt>${l7}</dt><dd>\${selected.${p7}}</dd>
      </dl>
    \`;
  }

  function refresh${P}Plot() {
    const visible = filter${P}Points();
    if (visible.length && !visible.some((p) => p.${p0} === plotState.selectedCode)) {
      plotState.selectedCode = visible[0].${p0};
    }
    const selected = visible.find((p) => p.${p0} === plotState.selectedCode) || null;
    render${P}MapSvg(document.getElementById('spatial-svg'), visible);
    render${P}InfoPane(document.getElementById('coord-panel'), selected, visible);
    const statEl = document.getElementById('plot-status');
    if (statEl) statEl.textContent = visible.length + ' plotted · Max Radius: ' + plotState.maxRadius + ' ${uA}';
  }

  function select${P}Marker(codeId) {
    plotState.selectedCode = codeId;
    refresh${P}Plot();
  }

  function handlePlotFilter() {
    const cEl = document.getElementById('class-filter');
    const rEl = document.getElementById('radius-slider');
    plotState.classFilter = cEl ? cEl.value : 'all';
    plotState.maxRadius = rEl ? Number(rEl.value) : 120;
    refresh${P}Plot();
  }

  function boot${P}Plotter() {
    const cEl = document.getElementById('class-filter');
    if (cEl) cEl.addEventListener('change', handlePlotFilter);
    const rEl = document.getElementById('radius-slider');
    if (rEl) rEl.addEventListener('input', handlePlotFilter);
    refresh${P}Plot();
  }

  boot${P}Plotter();
})();
`;

  const opts = spec.groups.map((g) => `<option value="${esc(g)}">${esc(g)}</option>`).join('');
  const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${esc(spec.title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 10px 12px; font-family: system-ui, sans-serif; background: ${pal.bg}; color: ${pal.ink}; font-size: 11.5px; }
    header { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid ${pal.accent}; padding-bottom: 5px; margin-bottom: 8px; }
    h1 { margin: 0; font-size: 15px; color: ${pal.accent}; }
    #plot-status { font-size: 10.5px; color: ${pal.muted}; font-weight: 600; }
    .ctrl { display: flex; gap: 10px; align-items: center; margin-bottom: 8px; }
    select { padding: 4px 7px; border-radius: 5px; border: 1px solid ${pal.border}; background: ${pal.surface}; color: ${pal.ink}; font-size: 11px; }
    .grid { display: grid; grid-template-columns: 1.45fr 1fr; gap: 8px; }
    .map-box { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 7px; padding: 5px; }
    #coord-panel { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 7px; padding: 9px; }
    #coord-panel h3 { margin: 0 0 6px; font-size: 12.5px; color: ${pal.accent}; }
    .coord-dl { display: grid; grid-template-columns: 82px 1fr; gap: 4px 6px; margin: 0; font-size: 11px; }
    .coord-dl dt { color: ${pal.muted}; font-weight: 600; }
    .coord-dl dd { margin: 0; }
  </style>
</head>
<body>
  <header>
    <h1>${esc(spec.heading)}</h1>
    <div id="plot-status">Plotting...</div>
  </header>
  <div class="ctrl">
    <select id="class-filter"><option value="all">All ${esc(l2)}</option>${opts}</select>
    <label>Max Radius: <input id="radius-slider" type="range" min="45" max="130" value="120" /></label>
  </div>
  <main class="grid">
    <div class="map-box"><svg id="spatial-svg" viewBox="0 0 380 250" width="100%" height="250"></svg></div>
    <aside id="coord-panel"></aside>
  </main>
  <script src="./app.min.js"></script>
</body>
</html>`;

  return {
    isMultiModule: false,
    entryFile: 'app.js',
    files: { 'app.js': appJs },
    indexHtml,
    readySelector: '#spatial-svg circle',
  };
}

// ============================================================================
// ARCH 12: monolith_formulator (Single-file vanilla JS: app.js)
// Multi-declarator arrow helpers, switch mode dispatcher, URLSearchParams + localStorage,
// copy-through scaled formulation records, <table> + <dl> live summary.
// ============================================================================
function genMonolithFormulator(spec) {
  const P = pascalPrefix(spec.slug);
  const [p0, p1, p2, p3, p4, p5, p6, p7] = spec.props;
  const [l0, l1, l2, l3, l4, l5, l6, l7] = spec.labels;
  const [uA, uB, uC] = spec.units;
  const pal = palette(spec.theme);
  const seed = makeSeedObjects(spec);

  const appJs = `(function () {
  const BASE_ITEMS = ${seedLiteral(seed)};
  const PREF_STORAGE = 'v7_form_${spec.slug}';

  const formState = {
    modeKey: 'standard',
    groupPick: 'all',
    scaleFactor: 1.0,
    activeCode: BASE_ITEMS[0].${p0},
  };

  const scale${P}Row = (item, scaleNum, modeKey) => {
      let mult = scaleNum;
      switch (modeKey) {
        case 'concentrated':
          mult = scaleNum * 1.25;
          break;
        case 'delicate':
          mult = scaleNum * 0.8;
          break;
        default:
          mult = scaleNum;
          break;
      }
      const adjA = Math.round(item.${p3} * mult * 10) / 10;
      const adjB = Math.round(item.${p4} * (0.5 + 0.5 * mult) * 10) / 10;
      const balanceIdx = Math.round((adjA * 0.6 + adjB * 0.4 + item.${p5} * 0.25) * 10) / 10;
      return {
        ${p0}: item.${p0},
        ${p1}: item.${p1},
        ${p2}: item.${p2},
        ${p3}: adjA,
        ${p4}: adjB,
        ${p5}: item.${p5},
        ${p6}: item.${p6},
        ${p7}: item.${p7},
        balanceScore: balanceIdx,
      };
    },
    filter${P}Set = (items, groupPick, scaleNum, modeKey) => {
      const out = [];
      for (let i = 0; i < items.length; i += 1) {
        const raw = items[i];
        if (groupPick !== 'all' && raw.${p2} !== groupPick) continue;
        out.push(scale${P}Row(raw, scaleNum, modeKey));
      }
      return out.sort((a, b) => b.balanceScore - a.balanceScore);
    };

  function render${P}TableBody(tbodyEl, rows) {
    if (!tbodyEl) return;
    tbodyEl.innerHTML = '';
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i];
      const tr = document.createElement('tr');
      tr.className = r.${p0} === formState.activeCode ? 'focus-row' : '';
      tr.innerHTML =
        '<td><strong>' + r.${p0} + '</strong></td>' +
        '<td>' + r.${p1} + '</td>' +
        '<td>' + r.${p2} + '</td>' +
        '<td class="num">' + r.${p3} + ' ${uA}</td>' +
        '<td class="num">' + r.${p4} + ' ${uB}</td>' +
        '<td class="num"><b>' + r.balanceScore + '</b></td>';
      tr.addEventListener('click', () => pick${P}Item(r.${p0}));
      tbodyEl.appendChild(tr);
    }
  }

  function render${P}DetailDl(panelEl, item) {
    if (!panelEl || !item) return;
    panelEl.innerHTML = \`
      <h3>\${item.${p1}}</h3>
      <dl class="form-dl">
        <dt>${l0}</dt><dd>\${item.${p0}}</dd>
        <dt>${l2}</dt><dd>\${item.${p2}}</dd>
        <dt>Scaled ${l3}</dt><dd>\${item.${p3}} ${uA}</dd>
        <dt>Scaled ${l4}</dt><dd>\${item.${p4}} ${uB}</dd>
        <dt>${l5}</dt><dd>\${item.${p5}} ${uC}</dd>
        <dt>${l6}</dt><dd>\${item.${p6}}</dd>
        <dt>Balance</dt><dd>\${item.balanceScore}</dd>
        <dt>${l7}</dt><dd>\${item.${p7}}</dd>
      </dl>
    \`;
  }

  function sync${P}Formulator() {
    const rows = filter${P}Set(BASE_ITEMS, formState.groupPick, formState.scaleFactor, formState.modeKey);
    if (rows.length && !rows.some((r) => r.${p0} === formState.activeCode)) {
      formState.activeCode = rows[0].${p0};
    }
    const active = rows.find((r) => r.${p0} === formState.activeCode) || null;
    render${P}TableBody(document.getElementById('form-tbody'), rows);
    render${P}DetailDl(document.getElementById('form-detail'), active);
    const hdr = document.getElementById('form-status');
    if (hdr) {
      const sumA = Math.round(rows.reduce((a, r) => a + r.${p3}, 0) * 10) / 10;
      hdr.textContent = rows.length + ' items · Mode: ' + formState.modeKey + ' · Total ${l3}: ' + sumA + ' ${uA}';
    }
  }

  function pick${P}Item(codeId) {
    formState.activeCode = codeId;
    sync${P}Formulator();
  }

  function handleFormControls() {
    const gEl = document.getElementById('form-group');
    const mEl = document.getElementById('form-mode');
    const sEl = document.getElementById('form-scale');
    formState.groupPick = gEl ? gEl.value : 'all';
    formState.modeKey = mEl ? mEl.value : 'standard';
    formState.scaleFactor = sEl ? Number(sEl.value) : 1.0;
    try { window.localStorage.setItem(PREF_STORAGE, formState.modeKey); } catch (e) { void e; }
    sync${P}Formulator();
  }

  function boot${P}Formulator() {
    const qs = new URLSearchParams(window.location.search);
    if (qs.get('group')) formState.groupPick = qs.get('group');
    try {
      const savedMode = window.localStorage.getItem(PREF_STORAGE);
      if (savedMode) formState.modeKey = savedMode;
    } catch (e) { void e; }
    const gEl = document.getElementById('form-group');
    if (gEl) { gEl.value = formState.groupPick; gEl.addEventListener('change', handleFormControls); }
    const mEl = document.getElementById('form-mode');
    if (mEl) { mEl.value = formState.modeKey; mEl.addEventListener('change', handleFormControls); }
    const sEl = document.getElementById('form-scale');
    if (sEl) sEl.addEventListener('input', handleFormControls);
    sync${P}Formulator();
  }

  boot${P}Formulator();
})();
`;

  const opts = spec.groups.map((g) => `<option value="${esc(g)}">${esc(g)}</option>`).join('');
  const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${esc(spec.title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 10px 12px; font-family: system-ui, sans-serif; background: ${pal.bg}; color: ${pal.ink}; font-size: 11.5px; }
    header { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid ${pal.accent}; padding-bottom: 5px; margin-bottom: 8px; }
    h1 { margin: 0; font-size: 15px; color: ${pal.accent}; }
    #form-status { font-size: 10.5px; color: ${pal.muted}; font-weight: 600; }
    .ctrl { display: flex; gap: 8px; align-items: center; margin-bottom: 8px; }
    select { padding: 4px 7px; border-radius: 5px; border: 1px solid ${pal.border}; background: ${pal.surface}; color: ${pal.ink}; font-size: 11px; }
    .grid { display: grid; grid-template-columns: 1.45fr 1fr; gap: 8px; }
    .tbl-box { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 7px; overflow: hidden; }
    table { width: 100%; border-collapse: collapse; font-size: 11px; }
    th { text-align: left; padding: 5px 6px; background: ${pal.surfaceAlt}; color: ${pal.muted}; font-size: 10px; border-bottom: 1px solid ${pal.border}; }
    td { padding: 5px 6px; border-bottom: 1px solid ${pal.border}; cursor: pointer; }
    tr.focus-row { background: ${pal.surfaceAlt}; outline: 1px solid ${pal.accent}; }
    .num { text-align: right; font-variant-numeric: tabular-nums; }
    #form-detail { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 7px; padding: 9px; }
    #form-detail h3 { margin: 0 0 6px; font-size: 13px; color: ${pal.accent}; }
    .form-dl { display: grid; grid-template-columns: 84px 1fr; gap: 4px 6px; margin: 0; font-size: 11px; }
    .form-dl dt { color: ${pal.muted}; font-weight: 600; }
    .form-dl dd { margin: 0; }
  </style>
</head>
<body>
  <header>
    <h1>${esc(spec.heading)}</h1>
    <div id="form-status">Ready</div>
  </header>
  <div class="ctrl">
    <select id="form-group"><option value="all">All ${esc(l2)}</option>${opts}</select>
    <select id="form-mode">
      <option value="standard">Standard Profile</option>
      <option value="concentrated">Concentrated (+25%)</option>
      <option value="delicate">Delicate (-20%)</option>
    </select>
    <label>Batch Scale: <input id="form-scale" type="range" min="0.5" max="2.0" step="0.1" value="1.0" /></label>
  </div>
  <main class="grid">
    <div class="tbl-box">
      <table>
        <thead><tr><th>${esc(l0)}</th><th>${esc(l1)}</th><th>${esc(l2)}</th><th class="num">${esc(l3)}</th><th class="num">${esc(l4)}</th><th class="num">Bal</th></tr></thead>
        <tbody id="form-tbody"></tbody>
      </table>
    </div>
    <aside id="form-detail"></aside>
  </main>
  <script src="./app.min.js"></script>
</body>
</html>`;

  return {
    isMultiModule: false,
    entryFile: 'app.js',
    files: { 'app.js': appJs },
    indexHtml,
    readySelector: '#form-tbody tr',
  };
}

export const ARCH_GENERATORS = {
  herbarium_catalog: genHerbariumCatalog,
  dl_search_inspector: genDlSearchInspector,
  class_telemetry_store: genClassTelemetryStore,
  svg_pipeline_charts: genSvgPipelineCharts,
  closure_roster_engine: genClosureRosterEngine,
  scientific_curve_sim: genScientificCurveSim,
  audit_workbench: genAuditWorkbench,
  timed_event_scorer: genTimedEventScorer,
  batch_aging_logbook: genBatchAgingLogbook,
  weighted_matrix_scorer: genWeightedMatrixScorer,
  spatial_svg_plotter: genSpatialSvgPlotter,
  monolith_formulator: genMonolithFormulator,
};
