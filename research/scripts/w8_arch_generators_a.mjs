/**
 * Wave 8 Architecture Generators — Part 1 (Arch A through Arch D):
 *   - Arch A (`jsx_vdom_hooks`):          JSX Virtual-DOM + Hooks-style State/Effect Components (.jsx)
 *   - Arch B (`reactive_signals_proxy`):  Reactive Signals / Proxy Store UI (.js)
 *   - Arch C (`web_components_elements`): Web Components / Custom Elements (HTMLElement + Shadow/Light DOM) (.js)
 *   - Arch D (`ts_enum_private_engine`):  TypeScript enum + #private class-field domain engines (.ts)
 */

export function camelPrefix(slug) {
  const parts = slug.split('_').filter(Boolean);
  return parts.slice(0, 2).map((w, i) => (i === 0 ? w : w[0].toUpperCase() + w.slice(1))).join('');
}

export function pascalPrefix(slug) {
  const c = camelPrefix(slug);
  return c[0].toUpperCase() + c.slice(1);
}

export function palette(theme) {
  const dark = Boolean(theme.dark);
  return {
    dark,
    bg: theme.bg,
    surface: theme.surface,
    surfaceAlt: dark ? '#0b1424' : '#f1f5f9',
    border: dark ? '#26354d' : '#cbd5e1',
    ink: theme.ink,
    muted: dark ? '#94a3b8' : '#475569',
    accent: theme.accent,
    accent2: theme.accent2 || theme.accent,
    ok: dark ? '#34d399' : '#15803d',
    warn: dark ? '#fbbf24' : '#b45309',
    bad: dark ? '#f87171' : '#b91c1c',
  };
}

export function escHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function seedObjectsLiteral(spec) {
  const ps = spec.props;
  const lines = spec.rows.map((row) => {
    const kvs = ps.map((k, idx) => `${k}: ${JSON.stringify(row[idx])}`);
    return `  { ${kvs.join(', ')} }`;
  });
  return `[\n${lines.join(',\n')}\n]`;
}

// =============================================================================
// ARCH A: JSX Virtual-DOM + Hooks-style State/Effect Components (.jsx)
// 4 modules: vdom.jsx, hooks.js, domain_model.js, main.jsx
// =============================================================================
export function genJsxVdomHooks(spec) {
  const P = pascalPrefix(spec.slug);
  const [p0, p1, p2, p3, p4, p5, p6, p7, p8, p9, p10, p11] = spec.props;
  const [d0, d1, d2, d3] = spec.derivedProps;
  const [l0, l1, l2, l3, l4, l5, l6, l7, l8, l9, l10, l11] = spec.labels;
  const [uA, uB, uC, uD] = spec.units;
  const pal = palette(spec.theme);

  const vdomJsx = `export const Fragment = Symbol('Fragment');

export function h(nodeTag, nodeAttrs, ...rawChildren) {
  const flatChildren = [];
  for (const child of rawChildren) {
    if (Array.isArray(child)) {
      for (const nested of child) {
        if (nested !== null && nested !== undefined && nested !== false && nested !== true) {
          flatChildren.push(nested);
        }
      }
    } else if (child !== null && child !== undefined && child !== false && child !== true) {
      flatChildren.push(child);
    }
  }
  return {
    vnodeTag: nodeTag,
    vnodeAttrs: nodeAttrs || {},
    vnodeKids: flatChildren,
  };
}

export function applyElementProps(domEl, attrBag) {
  for (const [attrKey, attrVal] of Object.entries(attrBag || {})) {
    if (attrKey === 'key' || attrVal === undefined || attrVal === null) continue;
    if (attrKey.startsWith('on') && typeof attrVal === 'function') {
      domEl.addEventListener(attrKey.slice(2).toLowerCase(), attrVal);
    } else if (attrKey === 'className') {
      domEl.className = String(attrVal);
    } else if (attrKey === 'value') {
      domEl.value = String(attrVal);
    } else if (attrKey === 'checked') {
      domEl.checked = Boolean(attrVal);
    } else if (attrKey === 'disabled') {
      domEl.disabled = Boolean(attrVal);
    } else if (attrVal !== false) {
      domEl.setAttribute(attrKey, attrVal === true ? '' : String(attrVal));
    }
  }
}

export function materializeVNode(vnode) {
  if (typeof vnode === 'string' || typeof vnode === 'number') {
    return document.createTextNode(String(vnode));
  }
  if (vnode.vnodeTag === Fragment) {
    const frag = document.createDocumentFragment();
    for (const kid of vnode.vnodeKids) {
      frag.appendChild(materializeVNode(kid));
    }
    return frag;
  }
  if (typeof vnode.vnodeTag === 'function') {
    const rendered = vnode.vnodeTag({ ...vnode.vnodeAttrs, children: vnode.vnodeKids });
    return materializeVNode(rendered);
  }
  const el = document.createElement(vnode.vnodeTag);
  applyElementProps(el, vnode.vnodeAttrs);
  for (const kid of vnode.vnodeKids) {
    el.appendChild(materializeVNode(kid));
  }
  return el;
}

export function commitVTree(hostEl, rootTree) {
  if (!hostEl) return;
  hostEl.innerHTML = '';
  hostEl.appendChild(materializeVNode(rootTree));
}
`;

  const hooksJs = `export function createHookRuntime(renderCallback) {
  const hookSlots = [];
  const effectCleanups = [];
  let cursorIndex = 0;
  let pendingEffects = [];

  function beginRender() {
    cursorIndex = 0;
    pendingEffects = [];
  }

  function flushEffects() {
    const queued = pendingEffects.slice();
    pendingEffects = [];
    for (const task of queued) {
      const prevCleanup = effectCleanups[task.slotIdx];
      if (typeof prevCleanup === 'function') prevCleanup();
      const nextCleanup = task.effectFn();
      effectCleanups[task.slotIdx] = typeof nextCleanup === 'function' ? nextCleanup : null;
    }
  }

  function useState(initialVal) {
    const idx = cursorIndex++;
    if (hookSlots[idx] === undefined) {
      hookSlots[idx] = typeof initialVal === 'function' ? initialVal() : initialVal;
    }
    const setState = (updater) => {
      const nextVal = typeof updater === 'function' ? updater(hookSlots[idx]) : updater;
      if (nextVal !== hookSlots[idx]) {
        hookSlots[idx] = nextVal;
        renderCallback();
      }
    };
    return [hookSlots[idx], setState];
  }

  function useMemo(factoryFn, depList) {
    const idx = cursorIndex++;
    const prev = hookSlots[idx];
    const unchanged = prev && depList.length === prev.memoDeps.length
      && depList.every((d, i) => Object.is(d, prev.memoDeps[i]));
    if (unchanged) return prev.memoValue;
    const computed = factoryFn();
    hookSlots[idx] = { memoValue: computed, memoDeps: depList.slice() };
    return computed;
  }

  function useEffect(effectFn, depList) {
    const idx = cursorIndex++;
    const prev = hookSlots[idx];
    const changed = !prev || depList.length !== prev.effectDeps.length
      || depList.some((d, i) => !Object.is(d, prev.effectDeps[i]));
    if (changed) {
      hookSlots[idx] = { effectDeps: depList.slice() };
      pendingEffects.push({ slotIdx: idx, effectFn });
    }
  }

  return {
    beginRender,
    flushEffects,
    useState,
    useMemo,
    useEffect,
  };
}
`;

  const domainModelJs = `export const SEED_${spec.slug.toUpperCase()} = ${seedObjectsLiteral(spec)};

export const GROUP_CATALOG = ${JSON.stringify(spec.groups)};

export function enrich${P}Item(rawRec) {
  const numA = Number(rawRec.${p3}) || 0;
  const numB = Number(rawRec.${p4}) || 0;
  const numC = Number(rawRec.${p5}) || 0;
  const numD = Number(rawRec.${p6}) || 0;
  const calcPrimary = Number((numA * 0.42 + numB * 0.65 + (rawRec.${p7} ? 14 : -9)).toFixed(2));
  const calcRatio = Number((numC / Math.max(1, Math.abs(numD) + 1)).toFixed(2));
  const calcDensity = Number(((Math.abs(numA) + Math.abs(numB) + numC) / 3).toFixed(1));
  const gradeTag = !rawRec.${p7} ? 'Attention' : calcDensity > 90 ? 'Elevated' : 'Nominal';
  return {
    ${p0}: rawRec.${p0},
    ${p1}: rawRec.${p1},
    ${p2}: rawRec.${p2},
    ${p3}: numA,
    ${p4}: numB,
    ${p5}: numC,
    ${p6}: numD,
    ${p7}: Boolean(rawRec.${p7}),
    ${p8}: rawRec.${p8},
    ${p9}: rawRec.${p9},
    ${p10}: rawRec.${p10},
    ${p11}: rawRec.${p11},
    ${d0}: calcPrimary,
    ${d1}: calcRatio,
    ${d2}: calcDensity,
    ${d3}: gradeTag,
  };
}

export function filterAndSort${P}Items(items, activeGroup, searchQuery, sortMode, flaggedOnly) {
  const needle = String(searchQuery || '').trim().toLowerCase();
  const filtered = items.filter((item) => {
    if (activeGroup !== 'ALL' && item.${p2} !== activeGroup) return false;
    if (flaggedOnly && item.${p7}) return false;
    if (!needle) return true;
    const hay = (item.${p0} + ' ' + item.${p1} + ' ' + item.${p8} + ' ' + item.${p9} + ' ' + item.${p10}).toLowerCase();
    return hay.includes(needle);
  });
  return filtered.slice().sort((left, right) => {
    if (sortMode === 'metricA') return right.${p3} - left.${p3};
    if (sortMode === 'metricB') return right.${p4} - left.${p4};
    return right.${d0} - left.${d0};
  });
}

export function summarize${P}Fleet(enrichedItems) {
  const totalCount = enrichedItems.length;
  const readyCount = enrichedItems.filter((it) => it.${p7}).length;
  const attentionCount = enrichedItems.filter((it) => it.${d3} === 'Attention').length;
  const avgPrimary = totalCount
    ? Number((enrichedItems.reduce((acc, it) => acc + it.${d0}, 0) / totalCount).toFixed(1))
    : 0;
  const sumMetricC = Number(enrichedItems.reduce((acc, it) => acc + it.${p5}, 0).toFixed(1));
  return {
    fleetTotal: totalCount,
    fleetReady: readyCount,
    fleetAttention: attentionCount,
    fleetAvgScore: avgPrimary,
    fleetAggregateC: sumMetricC,
  };
}

export function synthesize${P}Record(seqNum, activeGroup) {
  const grp = activeGroup !== 'ALL' ? activeGroup : GROUP_CATALOG[seqNum % GROUP_CATALOG.length];
  return enrich${P}Item({
    ${p0}: '${spec.rows[0][0].split('-')[0]}-' + String(800 + seqNum),
    ${p1}: 'Bench ${spec.noun} #' + seqNum,
    ${p2}: grp,
    ${p3}: Number((${spec.rows[0][3]} * (0.9 + (seqNum % 4) * 0.06)).toFixed(1)),
    ${p4}: Number((${spec.rows[0][4]} * (0.88 + (seqNum % 3) * 0.08)).toFixed(1)),
    ${p5}: Math.round(${spec.rows[0][5]} + seqNum * 7),
    ${p6}: Number((${spec.rows[0][6]} + seqNum * 3).toFixed(1)),
    ${p7}: seqNum % 2 === 0,
    ${p8}: ${JSON.stringify(spec.rows[0][8])},
    ${p9}: 'NEW-BAY-' + seqNum,
    ${p10}: 'Added interactively via JSX workbench',
    ${p11}: 'LIVE-' + seqNum,
  });
}
`;

  const mainJsx = `/** @jsx h */
/** @jsxFrag Fragment */
import { h, Fragment, commitVTree } from './vdom.jsx';
import { createHookRuntime } from './hooks.js';
import {
  SEED_${spec.slug.toUpperCase()},
  GROUP_CATALOG,
  enrich${P}Item,
  filterAndSort${P}Items,
  summarize${P}Fleet,
  synthesize${P}Record,
} from './domain_model.js';

const runtime = createHookRuntime(render${P}Root);

function MetricBanner({ summary }) {
  return (
    <section className="kpi-strip">
      <div className="kpi-card">
        <span className="kpi-label">Active ${escHtml(spec.noun)}s</span>
        <strong className="kpi-val">{summary.fleetTotal}</strong>
      </div>
      <div className="kpi-card">
        <span className="kpi-label">${escHtml(l7)} Clear</span>
        <strong className="kpi-val ok">{summary.fleetReady}</strong>
      </div>
      <div className="kpi-card">
        <span className="kpi-label">Attention Flags</span>
        <strong className="kpi-val warn">{summary.fleetAttention}</strong>
      </div>
      <div className="kpi-card">
        <span className="kpi-label">Mean Index</span>
        <strong className="kpi-val accent">{summary.fleetAvgScore}</strong>
      </div>
      <div className="kpi-card">
        <span className="kpi-label">Total ${escHtml(l5)}</span>
        <strong className="kpi-val">{summary.fleetAggregateC} ${escHtml(uC)}</strong>
      </div>
    </section>
  );
}

function EntityCard({ record, isSelected, onSelect, onToggleFlag }) {
  const badgeClass = record.${d3} === 'Attention' ? 'badge bad' : record.${d3} === 'Elevated' ? 'badge warn' : 'badge ok';
  return (
    <article className={isSelected ? 'entity-card active' : 'entity-card'} onClick={() => onSelect(record.${p0})}>
      <div className="card-top">
        <div>
          <span className="code-pill">{record.${p0}}</span>
          <h3 className="card-title">{record.${p1}}</h3>
        </div>
        <span className={badgeClass}>{record.${d3}}</span>
      </div>
      <div className="card-metrics">
        <span><strong>{record.${p3}}</strong> ${escHtml(uA)}</span>
        <span><strong>{record.${p4}}</strong> ${escHtml(uB)}</span>
        <span><strong>{record.${p5}}</strong> ${escHtml(uC)}</span>
        <span><strong>{record.${p6}}</strong> ${escHtml(uD)}</span>
      </div>
      <div className="card-foot">
        <span className="meta-chip">{record.${p2}} · {record.${p9}}</span>
        <button
          type="button"
          className="mini-btn"
          onClick={(ev) => {
            ev.stopPropagation();
            onToggleFlag(record.${p0});
          }}
        >
          {record.${p7} ? '${escHtml(l7)}: Yes' : 'Mark ${escHtml(l7)}'}
        </button>
      </div>
    </article>
  );
}

function InspectorPanel({ record }) {
  if (!record) {
    return <aside className="inspector-box"><p className="muted">Select a ${escHtml(spec.noun.toLowerCase())} card to inspect details.</p></aside>;
  }
  return (
    <aside className="inspector-box">
      <div className="insp-header">
        <span className="code-pill">{record.${p0}}</span>
        <h2>{record.${p1}}</h2>
        <p className="muted">{record.${p2}} · {record.${p9}} · {record.${p11}}</p>
      </div>
      <dl className="insp-grid">
        <div><dt>${escHtml(l3)}</dt><dd>{record.${p3}} ${escHtml(uA)}</dd></div>
        <div><dt>${escHtml(l4)}</dt><dd>{record.${p4}} ${escHtml(uB)}</dd></div>
        <div><dt>${escHtml(l5)}</dt><dd>{record.${p5}} ${escHtml(uC)}</dd></div>
        <div><dt>${escHtml(l6)}</dt><dd>{record.${p6}} ${escHtml(uD)}</dd></div>
        <div><dt>${escHtml(l8)}</dt><dd>{record.${p8}}</dd></div>
        <div><dt>${escHtml(l7)}</dt><dd>{record.${p7} ? 'Verified' : 'Pending'}</dd></div>
        <div><dt>Composite Index</dt><dd>{record.${d0}}</dd></div>
        <div><dt>Density Ratio</dt><dd>{record.${d1}} / {record.${d2}}</dd></div>
      </dl>
      <div className="note-panel">
        <strong>${escHtml(l10)}</strong>
        <p>{record.${p10}}</p>
      </div>
    </aside>
  );
}

function ${P}ConsoleApp() {
  const [records, setRecords] = runtime.useState(() => SEED_${spec.slug.toUpperCase()}.map(enrich${P}Item));
  const [activeGroup, setActiveGroup] = runtime.useState('ALL');
  const [searchText, setSearchText] = runtime.useState('');
  const [sortMode, setSortMode] = runtime.useState('score');
  const [flaggedOnly, setFlaggedOnly] = runtime.useState(false);
  const [selectedCode, setSelectedCode] = runtime.useState(SEED_${spec.slug.toUpperCase()}[0].${p0});
  const [addedCount, setAddedCount] = runtime.useState(1);

  const visibleRecords = runtime.useMemo(
    () => filterAndSort${P}Items(records, activeGroup, searchText, sortMode, flaggedOnly),
    [records, activeGroup, searchText, sortMode, flaggedOnly],
  );
  const fleetSummary = runtime.useMemo(() => summarize${P}Fleet(visibleRecords), [visibleRecords]);
  const selectedRec = visibleRecords.find((r) => r.${p0} === selectedCode) || visibleRecords[0] || null;

  runtime.useEffect(() => {
    document.title = '${escHtml(spec.title)} (' + fleetSummary.fleetTotal + ')';
  }, [fleetSummary.fleetTotal]);

  function handleToggleFlag(targetCode) {
    setRecords((prev) => prev.map((item) => (
      item.${p0} === targetCode ? enrich${P}Item({ ...item, ${p7}: !item.${p7} }) : item
    )));
  }

  function handleAddRecord() {
    const fresh = synthesize${P}Record(addedCount, activeGroup);
    setAddedCount((n) => n + 1);
    setRecords((prev) => [fresh, ...prev]);
    setSelectedCode(fresh.${p0});
  }

  return (
    <div className="app-frame" id="w8-ready-root">
      <header className="top-bar">
        <div>
          <span className="arch-kicker">JSX VDOM + HOOKS WORKBENCH</span>
          <h1>${escHtml(spec.heading)}</h1>
          <p className="subtitle">${escHtml(spec.subtitle)}</p>
        </div>
        <div className="top-actions">
          <button type="button" className="primary-btn" id="btn-add-record" onClick={handleAddRecord}>
            + Log ${escHtml(spec.noun)}
          </button>
          <button
            type="button"
            className={flaggedOnly ? 'toggle-btn on' : 'toggle-btn'}
            onClick={() => setFlaggedOnly((v) => !v)}
          >
            {flaggedOnly ? 'Showing Flagged Only' : 'Filter Attention'}
          </button>
        </div>
      </header>

      <MetricBanner summary={fleetSummary} />

      <section className="filter-bar">
        <div className="chip-row">
          <button type="button" className={activeGroup === 'ALL' ? 'chip on' : 'chip'} onClick={() => setActiveGroup('ALL')}>
            All Zones
          </button>
          {GROUP_CATALOG.map((grp) => (
            <button
              type="button"
              key={grp}
              className={activeGroup === grp ? 'chip on' : 'chip'}
              onClick={() => setActiveGroup(grp)}
            >
              {grp}
            </button>
          ))}
        </div>
        <div className="search-controls">
          <input
            type="text"
            className="search-box"
            placeholder="Search ${escHtml(l0)}, ${escHtml(l1)}, ${escHtml(l8)}..."
            value={searchText}
            onInput={(ev) => setSearchText(ev.target.value)}
          />
          <select className="sort-select" value={sortMode} onChange={(ev) => setSortMode(ev.target.value)}>
            <option value="score">Sort: Composite Index</option>
            <option value="metricA">Sort: ${escHtml(l3)}</option>
            <option value="metricB">Sort: ${escHtml(l4)}</option>
          </select>
        </div>
      </section>

      <main className="main-split">
        <section className="card-grid">
          {visibleRecords.map((rec) => (
            <EntityCard
              key={rec.${p0}}
              record={rec}
              isSelected={Boolean(selectedRec && selectedRec.${p0} === rec.${p0})}
              onSelect={setSelectedCode}
              onToggleFlag={handleToggleFlag}
            />
          ))}
        </section>
        <InspectorPanel record={selectedRec} />
      </main>
    </div>
  );
}

function render${P}Root() {
  const host = document.getElementById('app-root');
  if (!host) return;
  runtime.beginRender();
  commitVTree(host, <${P}ConsoleApp />);
  runtime.flushEffects();
}

render${P}Root();
`;

  const indexHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escHtml(spec.title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: Inter, system-ui, -apple-system, sans-serif; background: ${pal.bg}; color: ${pal.ink}; }
    .app-frame { max-width: 1240px; margin: 0 auto; padding: 20px 24px 28px; }
    .top-bar { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; border-bottom: 1px solid ${pal.border}; padding-bottom: 14px; margin-bottom: 16px; }
    .arch-kicker { font-size: 11px; letter-spacing: 0.1em; font-weight: 700; color: ${pal.accent}; }
    h1 { margin: 4px 0 4px; font-size: 24px; }
    .subtitle { margin: 0; color: ${pal.muted}; font-size: 13px; }
    .top-actions { display: flex; gap: 10px; }
    .primary-btn { background: ${pal.accent}; color: #fff; border: 0; padding: 9px 15px; border-radius: 8px; font-weight: 600; cursor: pointer; }
    .toggle-btn { background: ${pal.surface}; color: ${pal.ink}; border: 1px solid ${pal.border}; padding: 9px 14px; border-radius: 8px; cursor: pointer; }
    .toggle-btn.on { border-color: ${pal.warn}; color: ${pal.warn}; }
    .kpi-strip { display: grid; grid-template-columns: repeat(5, 1fr); gap: 12px; margin-bottom: 16px; }
    .kpi-card { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 10px; padding: 12px 14px; }
    .kpi-label { display: block; font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: ${pal.muted}; }
    .kpi-val { display: block; margin-top: 4px; font-size: 22px; font-weight: 700; }
    .kpi-val.ok { color: ${pal.ok}; }
    .kpi-val.warn { color: ${pal.warn}; }
    .kpi-val.accent { color: ${pal.accent}; }
    .filter-bar { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 16px; flex-wrap: wrap; }
    .chip-row { display: flex; gap: 8px; flex-wrap: wrap; }
    .chip { background: ${pal.surface}; color: ${pal.ink}; border: 1px solid ${pal.border}; border-radius: 999px; padding: 6px 13px; font-size: 12px; cursor: pointer; }
    .chip.on { background: ${pal.accent}; color: #fff; border-color: ${pal.accent}; }
    .search-controls { display: flex; gap: 8px; }
    .search-box, .sort-select { background: ${pal.surface}; color: ${pal.ink}; border: 1px solid ${pal.border}; border-radius: 8px; padding: 7px 11px; font-size: 13px; }
    .main-split { display: grid; grid-template-columns: 1.65fr 1fr; gap: 18px; align-items: start; }
    .card-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 12px; }
    .entity-card { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 10px; padding: 14px; cursor: pointer; transition: border-color 0.15s; }
    .entity-card.active { border-color: ${pal.accent}; box-shadow: 0 0 0 2px ${pal.accent}33; }
    .card-top { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; margin-bottom: 10px; }
    .code-pill { display: inline-block; font-family: ui-monospace, monospace; font-size: 11px; background: ${pal.surfaceAlt}; border: 1px solid ${pal.border}; padding: 2px 7px; border-radius: 5px; color: ${pal.accent}; }
    .card-title { margin: 5px 0 0; font-size: 15px; }
    .badge { font-size: 11px; font-weight: 700; padding: 3px 8px; border-radius: 999px; }
    .badge.ok { background: ${pal.ok}22; color: ${pal.ok}; }
    .badge.warn { background: ${pal.warn}22; color: ${pal.warn}; }
    .badge.bad { background: ${pal.bad}22; color: ${pal.bad}; }
    .card-metrics { display: grid; grid-template-columns: repeat(2, 1fr); gap: 6px; font-size: 12px; color: ${pal.muted}; margin-bottom: 10px; }
    .card-metrics strong { color: ${pal.ink}; font-size: 13px; }
    .card-foot { display: flex; justify-content: space-between; align-items: center; border-top: 1px solid ${pal.border}; padding-top: 8px; }
    .meta-chip { font-size: 11px; color: ${pal.muted}; }
    .mini-btn { background: ${pal.surfaceAlt}; color: ${pal.ink}; border: 1px solid ${pal.border}; padding: 4px 9px; border-radius: 6px; font-size: 11px; cursor: pointer; }
    .inspector-box { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 12px; padding: 18px; }
    .insp-header h2 { margin: 8px 0 4px; font-size: 19px; }
    .muted { color: ${pal.muted}; font-size: 12px; margin: 0; }
    .insp-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 10px; margin: 16px 0; }
    .insp-grid dt { font-size: 11px; color: ${pal.muted}; text-transform: uppercase; }
    .insp-grid dd { margin: 2px 0 0; font-size: 14px; font-weight: 600; }
    .note-panel { background: ${pal.surfaceAlt}; border-left: 3px solid ${pal.accent}; padding: 10px 12px; border-radius: 6px; font-size: 13px; }
    .note-panel p { margin: 4px 0 0; color: ${pal.muted}; }
  </style>
</head>
<body>
  <div id="app-root"></div>
  <script src="./app.bundle.js"></script>
</body>
</html>
`;

  return {
    entryFile: 'main.jsx',
    files: {
      'vdom.jsx': vdomJsx,
      'hooks.js': hooksJs,
      'domain_model.js': domainModelJs,
      'main.jsx': mainJsx,
    },
    indexHtml,
    readySelector: '#w8-ready-root .entity-card',
  };
}

// =============================================================================
// ARCH B: Reactive Signals / Proxy Store UI (.js)
// 4 modules: signals.js, proxy_store.js, selectors.js, main.js
// =============================================================================
export function genReactiveSignalsProxy(spec) {
  const P = pascalPrefix(spec.slug);
  const [p0, p1, p2, p3, p4, p5, p6, p7, p8, p9, p10, p11] = spec.props;
  const [d0, d1, d2, d3] = spec.derivedProps;
  const [l0, l1, l2, l3, l4, l5, l6, l7, l8, l9, l10, l11] = spec.labels;
  const [uA, uB, uC, uD] = spec.units;
  const pal = palette(spec.theme);

  const signalsJs = `let activeSubscriber = null;
let batchDepth = 0;
const queuedSubscribers = new Set();

export function flushScheduledEffects() {
  if (batchDepth > 0) return;
  const toRun = Array.from(queuedSubscribers);
  queuedSubscribers.clear();
  for (const runner of toRun) {
    runner();
  }
}

export function batchUpdates(fn) {
  batchDepth += 1;
  try {
    fn();
  } finally {
    batchDepth -= 1;
    if (batchDepth === 0) flushScheduledEffects();
  }
}

export function createSignal(initialValue) {
  let currentValue = initialValue;
  const listeners = new Set();

  function readSignal() {
    if (activeSubscriber) listeners.add(activeSubscriber);
    return currentValue;
  }

  function writeSignal(nextValue) {
    const resolved = typeof nextValue === 'function' ? nextValue(currentValue) : nextValue;
    if (Object.is(resolved, currentValue)) return;
    currentValue = resolved;
    for (const sub of listeners) {
      if (batchDepth > 0) queuedSubscribers.add(sub);
      else sub();
    }
  }

  return [readSignal, writeSignal];
}

export function createEffect(effectBody) {
  const runner = () => {
    const previous = activeSubscriber;
    activeSubscriber = runner;
    try {
      effectBody();
    } finally {
      activeSubscriber = previous;
    }
  };
  runner();
  return runner;
}

export function createComputed(computeFn) {
  const [readMemo, writeMemo] = createSignal(undefined);
  createEffect(() => {
    writeMemo(computeFn());
  });
  return readMemo;
}
`;

  const proxyStoreJs = `import { createSignal } from './signals.js';

export const BASELINE_${spec.slug.toUpperCase()} = ${seedObjectsLiteral(spec)};

export function createReactiveProxyStore(initialState) {
  const signalMap = new Map();
  const historyEntries = [];

  function ensureKeySignal(propKey, fallbackVal) {
    if (!signalMap.has(propKey)) {
      signalMap.set(propKey, createSignal(fallbackVal));
    }
    return signalMap.get(propKey);
  }

  const stateProxy = new Proxy(initialState, {
    get(targetObj, propKey) {
      if (typeof propKey === 'symbol') return targetObj[propKey];
      const [readKey] = ensureKeySignal(propKey, targetObj[propKey]);
      return readKey();
    },
    set(targetObj, propKey, nextVal) {
      if (typeof propKey === 'symbol') {
        targetObj[propKey] = nextVal;
        return true;
      }
      const prevVal = targetObj[propKey];
      targetObj[propKey] = nextVal;
      const [, writeKey] = ensureKeySignal(propKey, prevVal);
      writeKey(nextVal);
      historyEntries.unshift({
        mutationSeq: historyEntries.length + 1,
        prevSnapshot: typeof prevVal === 'object' ? 'collection' : String(prevVal),
        nextSnapshot: typeof nextVal === 'object' ? 'collection' : String(nextVal),
      });
      if (historyEntries.length > 16) historyEntries.pop();
      return true;
    },
  });

  function readAuditTrail() {
    return historyEntries.slice(0, 6);
  }

  return { stateProxy, readAuditTrail };
}
`;

  const selectorsJs = `export function evaluate${P}Row(item, gainScale, thresholdLimit) {
  const scaledA = Number((item.${p3} * gainScale).toFixed(2));
  const scaledB = Number((item.${p4} * (0.85 + gainScale * 0.15)).toFixed(2));
  const compositeVal = Number((scaledA * 0.55 + scaledB * 0.45 + item.${p5} * 0.12).toFixed(2));
  const marginDelta = Number((compositeVal - thresholdLimit).toFixed(2));
  const healthLabel = !item.${p7} ? 'Alert' : marginDelta > 0 ? 'Peak' : 'Balanced';
  return {
    ${p0}: item.${p0},
    ${p1}: item.${p1},
    ${p2}: item.${p2},
    ${p3}: scaledA,
    ${p4}: scaledB,
    ${p5}: item.${p5},
    ${p6}: item.${p6},
    ${p7}: item.${p7},
    ${p8}: item.${p8},
    ${p9}: item.${p9},
    ${p10}: item.${p10},
    ${p11}: item.${p11},
    ${d0}: compositeVal,
    ${d1}: marginDelta,
    ${d2}: Number((item.${p5} / Math.max(1, Math.abs(item.${p6}) + 1)).toFixed(2)),
    ${d3}: healthLabel,
  };
}

export function compute${P}BoardStats(evaluatedRows) {
  const count = evaluatedRows.length;
  const peakCount = evaluatedRows.filter((r) => r.${d3} === 'Peak').length;
  const alertCount = evaluatedRows.filter((r) => r.${d3} === 'Alert').length;
  const meanComposite = count
    ? Number((evaluatedRows.reduce((s, r) => s + r.${d0}, 0) / count).toFixed(2))
    : 0;
  const maxMetricA = count ? Math.max(...evaluatedRows.map((r) => r.${p3})) : 0;
  return {
    visibleRows: count,
    peakChannels: peakCount,
    alertChannels: alertCount,
    meanIndex: meanComposite,
    ceilingValue: maxMetricA,
  };
}
`;

  const mainJs = `import { batchUpdates, createComputed, createEffect } from './signals.js';
import { BASELINE_${spec.slug.toUpperCase()}, createReactiveProxyStore } from './proxy_store.js';
import { evaluate${P}Row, compute${P}BoardStats } from './selectors.js';

const { stateProxy, readAuditTrail } = createReactiveProxyStore({
  activeItems: BASELINE_${spec.slug.toUpperCase()}.slice(),
  selectedGroup: 'ALL',
  gainMultiplier: 1.0,
  alertThreshold: 60,
  focusedCode: BASELINE_${spec.slug.toUpperCase()}[0].${p0},
  pulseCounter: 0,
});

const derivedRows = createComputed(() => {
  const grp = stateProxy.selectedGroup;
  const gain = stateProxy.gainMultiplier;
  const thresh = stateProxy.alertThreshold;
  return stateProxy.activeItems
    .filter((row) => grp === 'ALL' || row.${p2} === grp)
    .map((row) => evaluate${P}Row(row, gain, thresh));
});

const boardMetrics = createComputed(() => compute${P}BoardStats(derivedRows()));

const focusedRecord = createComputed(() => {
  const rows = derivedRows();
  return rows.find((r) => r.${p0} === stateProxy.focusedCode) || rows[0] || null;
});

function bindStaticControls() {
  const gainSlider = document.getElementById('gain-slider');
  const threshSlider = document.getElementById('thresh-slider');
  const groupSelect = document.getElementById('group-filter');
  const boostBtn = document.getElementById('btn-boost-pulse');
  const resetBtn = document.getElementById('btn-reset-store');

  gainSlider?.addEventListener('input', (ev) => {
    stateProxy.gainMultiplier = Number(ev.target.value);
  });
  threshSlider?.addEventListener('input', (ev) => {
    stateProxy.alertThreshold = Number(ev.target.value);
  });
  groupSelect?.addEventListener('change', (ev) => {
    stateProxy.selectedGroup = ev.target.value;
  });
  boostBtn?.addEventListener('click', () => {
    batchUpdates(() => {
      stateProxy.pulseCounter = stateProxy.pulseCounter + 1;
      stateProxy.activeItems = stateProxy.activeItems.map((it) => ({
        ...it,
        ${p3}: Number((it.${p3} * 1.04).toFixed(2)),
      }));
    });
  });
  resetBtn?.addEventListener('click', () => {
    batchUpdates(() => {
      stateProxy.activeItems = BASELINE_${spec.slug.toUpperCase()}.slice();
      stateProxy.selectedGroup = 'ALL';
      stateProxy.gainMultiplier = 1.0;
      stateProxy.alertThreshold = 60;
      stateProxy.pulseCounter = 0;
    });
    if (gainSlider) gainSlider.value = '1';
    if (threshSlider) threshSlider.value = '60';
    if (groupSelect) groupSelect.value = 'ALL';
  });
}

function renderReactiveTable(rows, focused) {
  const tbody = document.getElementById('signal-tbody');
  if (!tbody) return;
  tbody.innerHTML = '';
  for (const row of rows) {
    const tr = document.createElement('tr');
    if (focused && focused.${p0} === row.${p0}) tr.className = 'selected-row';
    const badgeCls = row.${d3} === 'Alert' ? 'pill bad' : row.${d3} === 'Peak' ? 'pill warn' : 'pill ok';
    tr.innerHTML = \`
      <td class="mono">\${row.${p0}}</td>
      <td><strong>\${row.${p1}}</strong><div class="sub-cell">\${row.${p2}} · \${row.${p9}}</div></td>
      <td class="num">\${row.${p3}} ${escHtml(uA)}</td>
      <td class="num">\${row.${p4}} ${escHtml(uB)}</td>
      <td class="num">\${row.${p5}} ${escHtml(uC)}</td>
      <td class="num">\${row.${d0}}</td>
      <td><span class="\${badgeCls}">\${row.${d3}}</span></td>
    \`;
    tr.addEventListener('click', () => {
      stateProxy.focusedCode = row.${p0};
    });
    tbody.appendChild(tr);
  }
}

function renderFocusTelemetry(rec, trail) {
  const box = document.getElementById('focus-drawer');
  if (!box || !rec) return;
  const barPct = Math.max(8, Math.min(100, Math.round(Math.abs(rec.${d0}) % 100)));
  box.innerHTML = \`
    <div class="drawer-head">
      <span class="mono">\${rec.${p0}}</span>
      <h2>\${rec.${p1}}</h2>
      <p class="muted">\${rec.${p8}} · \${rec.${p9}} · \${rec.${p11}}</p>
    </div>
    <div class="meter-track"><div class="meter-fill" style="width:\${barPct}%"></div></div>
    <dl class="stat-pairs">
      <div><dt>${escHtml(l3)}</dt><dd>\${rec.${p3}} ${escHtml(uA)}</dd></div>
      <div><dt>${escHtml(l4)}</dt><dd>\${rec.${p4}} ${escHtml(uB)}</dd></div>
      <div><dt>${escHtml(l5)}</dt><dd>\${rec.${p5}} ${escHtml(uC)}</dd></div>
      <div><dt>${escHtml(l6)}</dt><dd>\${rec.${p6}} ${escHtml(uD)}</dd></div>
      <div><dt>Composite</dt><dd>\${rec.${d0}}</dd></div>
      <div><dt>Margin Delta</dt><dd>\${rec.${d1}}</dd></div>
    </dl>
    <p class="memo-box">\${rec.${p10}}</p>
    <div class="trail-box">
      <strong>Signal Mutation Journal (\${trail.length})</strong>
      <ul>\${trail.map((t) => \`<li>#\${t.mutationSeq}: \${t.prevSnapshot} -> \${t.nextSnapshot}</li>\`).join('') || '<li>Initial reactive baseline synchronized</li>'}</ul>
    </div>
  \`;
}

function mountReactiveSubscriptions() {
  createEffect(() => {
    const stats = boardMetrics();
    const setTxt = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = String(val); };
    setTxt('kpi-visible', stats.visibleRows);
    setTxt('kpi-peak', stats.peakChannels);
    setTxt('kpi-alert', stats.alertChannels);
    setTxt('kpi-mean', stats.meanIndex);
    setTxt('kpi-ceiling', stats.ceilingValue + ' ${escHtml(uA)}');
    setTxt('gain-readout', stateProxy.gainMultiplier.toFixed(2) + 'x');
    setTxt('thresh-readout', String(stateProxy.alertThreshold));
    setTxt('pulse-readout', 'Pulses: ' + stateProxy.pulseCounter);
  });

  createEffect(() => {
    renderReactiveTable(derivedRows(), focusedRecord());
  });

  createEffect(() => {
    renderFocusTelemetry(focusedRecord(), readAuditTrail());
  });
}

bindStaticControls();
mountReactiveSubscriptions();
`;

  const indexHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escHtml(spec.title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: Inter, system-ui, sans-serif; background: ${pal.bg}; color: ${pal.ink}; }
    .shell { max-width: 1240px; margin: 0 auto; padding: 18px 24px 28px; }
    .hdr { display: flex; justify-content: space-between; align-items: center; gap: 16px; border-bottom: 1px solid ${pal.border}; padding-bottom: 12px; margin-bottom: 14px; }
    .kicker { font-size: 11px; font-weight: 700; letter-spacing: 0.1em; color: ${pal.accent}; }
    h1 { margin: 3px 0; font-size: 23px; }
    .muted { color: ${pal.muted}; font-size: 13px; margin: 0; }
    .hdr-btns { display: flex; gap: 8px; align-items: center; }
    button { border: 1px solid ${pal.border}; background: ${pal.surface}; color: ${pal.ink}; padding: 8px 13px; border-radius: 8px; cursor: pointer; font-weight: 600; }
    button.primary { background: ${pal.accent}; color: #fff; border-color: ${pal.accent}; }
    .kpi-grid { display: grid; grid-template-columns: repeat(5, 1fr); gap: 10px; margin-bottom: 14px; }
    .kpi { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 10px; padding: 11px 14px; }
    .kpi span { font-size: 11px; text-transform: uppercase; color: ${pal.muted}; display: block; }
    .kpi strong { font-size: 21px; display: block; margin-top: 3px; }
    .controls-bar { display: flex; gap: 18px; align-items: center; background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 10px; padding: 10px 16px; margin-bottom: 14px; flex-wrap: wrap; }
    .ctrl { display: flex; align-items: center; gap: 8px; font-size: 13px; }
    select { background: ${pal.surfaceAlt}; color: ${pal.ink}; border: 1px solid ${pal.border}; border-radius: 6px; padding: 5px 10px; }
    .workspace { display: grid; grid-template-columns: 1.75fr 1fr; gap: 16px; align-items: start; }
    .table-card, .drawer-card { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 12px; overflow: hidden; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th { text-align: left; padding: 10px 12px; font-size: 11px; text-transform: uppercase; color: ${pal.muted}; border-bottom: 1px solid ${pal.border}; background: ${pal.surfaceAlt}; }
    td { padding: 10px 12px; border-bottom: 1px solid ${pal.border}; cursor: pointer; }
    tr.selected-row { background: ${pal.accent}18; }
    .mono { font-family: ui-monospace, monospace; font-size: 12px; color: ${pal.accent}; }
    .num { font-variant-numeric: tabular-nums; font-weight: 600; }
    .sub-cell { font-size: 11px; color: ${pal.muted}; }
    .pill { font-size: 11px; font-weight: 700; padding: 3px 8px; border-radius: 999px; }
    .pill.ok { background: ${pal.ok}22; color: ${pal.ok}; }
    .pill.warn { background: ${pal.warn}22; color: ${pal.warn}; }
    .pill.bad { background: ${pal.bad}22; color: ${pal.bad}; }
    .drawer-card { padding: 16px; }
    .drawer-head h2 { margin: 5px 0 3px; font-size: 18px; }
    .meter-track { height: 8px; background: ${pal.surfaceAlt}; border-radius: 999px; margin: 12px 0; overflow: hidden; }
    .meter-fill { height: 100%; background: linear-gradient(90deg, ${pal.accent}, ${pal.accent2}); }
    .stat-pairs { display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; margin: 10px 0 12px; }
    .stat-pairs dt { font-size: 11px; color: ${pal.muted}; text-transform: uppercase; }
    .stat-pairs dd { margin: 2px 0 0; font-size: 14px; font-weight: 700; }
    .memo-box { background: ${pal.surfaceAlt}; border-left: 3px solid ${pal.accent}; padding: 9px 11px; border-radius: 6px; font-size: 12px; color: ${pal.muted}; }
    .trail-box { margin-top: 12px; font-size: 12px; }
    .trail-box ul { margin: 6px 0 0; padding-left: 18px; color: ${pal.muted}; }
  </style>
</head>
<body>
  <div class="shell" id="w8-ready-root">
    <header class="hdr">
      <div>
        <span class="kicker">REACTIVE SIGNALS + PROXY STORE</span>
        <h1>${escHtml(spec.heading)}</h1>
        <p class="muted">${escHtml(spec.subtitle)}</p>
      </div>
      <div class="hdr-btns">
        <span class="mono" id="pulse-readout">Pulses: 0</span>
        <button type="button" class="primary" id="btn-boost-pulse">Pulse +4%</button>
        <button type="button" id="btn-reset-store">Reset Store</button>
      </div>
    </header>
    <section class="kpi-grid">
      <div class="kpi"><span>Visible ${escHtml(spec.noun)}s</span><strong id="kpi-visible">0</strong></div>
      <div class="kpi"><span>Peak Band</span><strong id="kpi-peak">0</strong></div>
      <div class="kpi"><span>Alert Flags</span><strong id="kpi-alert">0</strong></div>
      <div class="kpi"><span>Mean Composite</span><strong id="kpi-mean">0</strong></div>
      <div class="kpi"><span>Max ${escHtml(l3)}</span><strong id="kpi-ceiling">0</strong></div>
    </section>
    <section class="controls-bar">
      <label class="ctrl">Group
        <select id="group-filter">
          <option value="ALL">All Regimes</option>
          ${spec.groups.map((g) => `<option value="${escHtml(g)}">${escHtml(g)}</option>`).join('')}
        </select>
      </label>
      <label class="ctrl">Gain Scale <input id="gain-slider" type="range" min="0.7" max="1.5" step="0.05" value="1" /><strong id="gain-readout">1.00x</strong></label>
      <label class="ctrl">Alert Threshold <input id="thresh-slider" type="range" min="20" max="200" step="5" value="60" /><strong id="thresh-readout">60</strong></label>
    </section>
    <main class="workspace">
      <div class="table-card">
        <table>
          <thead><tr><th>${escHtml(l0)}</th><th>${escHtml(l1)}</th><th>${escHtml(l3)}</th><th>${escHtml(l4)}</th><th>${escHtml(l5)}</th><th>Composite</th><th>State</th></tr></thead>
          <tbody id="signal-tbody"></tbody>
        </table>
      </div>
      <aside class="drawer-card" id="focus-drawer"></aside>
    </main>
  </div>
  <script src="./app.bundle.js"></script>
</body>
</html>
`;

  return {
    entryFile: 'main.js',
    files: {
      'signals.js': signalsJs,
      'proxy_store.js': proxyStoreJs,
      'selectors.js': selectorsJs,
      'main.js': mainJs,
    },
    indexHtml,
    readySelector: '#signal-tbody tr',
  };
}

// =============================================================================
// ARCH C: Web Components / Custom Elements (HTMLElement + Shadow/Light DOM) (.js)
// 4 modules: registry.js, card_element.js, board_element.js, main.js
// =============================================================================
export function genWebComponentsElements(spec) {
  const P = pascalPrefix(spec.slug);
  const tagBase = `w8-${spec.slug.replace(/_/g, '-').slice(0, 20)}`;
  const [p0, p1, p2, p3, p4, p5, p6, p7, p8, p9, p10, p11] = spec.props;
  const [d0, d1, d2, d3] = spec.derivedProps;
  const [l0, l1, l2, l3, l4, l5, l6, l7, l8, l9, l10, l11] = spec.labels;
  const [uA, uB, uC, uD] = spec.units;
  const pal = palette(spec.theme);

  const registryJs = `export const INITIAL_BENCH_${spec.slug.toUpperCase()} = ${seedObjectsLiteral(spec)};

export const STAGE_GROUPS = ${JSON.stringify(spec.groups)};

export function enrich${P}BenchItem(rec) {
  const scorePrimary = Number((rec.${p3} * 0.35 + rec.${p4} * 0.8 + rec.${p5} * 0.25).toFixed(2));
  const spreadMetric = Number((Math.abs(rec.${p6}) * 1.4 + rec.${p4} * 0.2).toFixed(2));
  const ratioVal = Number((rec.${p3} / Math.max(1, Math.abs(rec.${p4}) + 1)).toFixed(2));
  const gradeStr = !rec.${p7} ? 'Adjust' : scorePrimary > 120 ? 'High-Spec' : 'Ready';
  return {
    ${p0}: rec.${p0},
    ${p1}: rec.${p1},
    ${p2}: rec.${p2},
    ${p3}: rec.${p3},
    ${p4}: rec.${p4},
    ${p5}: rec.${p5},
    ${p6}: rec.${p6},
    ${p7}: rec.${p7},
    ${p8}: rec.${p8},
    ${p9}: rec.${p9},
    ${p10}: rec.${p10},
    ${p11}: rec.${p11},
    ${d0}: scorePrimary,
    ${d1}: spreadMetric,
    ${d2}: ratioVal,
    ${d3}: gradeStr,
  };
}

export function filter${P}BenchItems(items, activeStage, onlyAdjust) {
  return items.filter((it) => {
    if (activeStage !== 'ALL' && it.${p2} !== activeStage) return false;
    if (onlyAdjust && it.${p7}) return false;
    return true;
  });
}

export function format${P}InspectorMarkup(activeRec) {
  if (!activeRec) return '<p class="muted">No matching records.</p>';
  return \`
    <span class="code-tag">\${activeRec.${p0}}</span>
    <h2>\${activeRec.${p1}}</h2>
    <p class="muted">\${activeRec.${p8}} · \${activeRec.${p9}} · \${activeRec.${p11}}</p>
    <dl class="detail-list">
      <div><dt>${escHtml(l3)}</dt><dd>\${activeRec.${p3}} ${escHtml(uA)}</dd></div>
      <div><dt>${escHtml(l4)}</dt><dd>\${activeRec.${p4}} ${escHtml(uB)}</dd></div>
      <div><dt>${escHtml(l5)}</dt><dd>\${activeRec.${p5}} ${escHtml(uC)}</dd></div>
      <div><dt>${escHtml(l6)}</dt><dd>\${activeRec.${p6}} ${escHtml(uD)}</dd></div>
      <div><dt>Bench Score</dt><dd>\${activeRec.${d0}}</dd></div>
      <div><dt>Spread / Ratio</dt><dd>\${activeRec.${d1}} · \${activeRec.${d2}}</dd></div>
    </dl>
    <div class="note-card"><strong>${escHtml(l10)}</strong><p>\${activeRec.${p10}}</p></div>
  \`;
}

export function summarize${P}Bench(items) {
  const ready = items.filter((x) => x.${p7}).length;
  const adjust = items.filter((x) => !x.${p7}).length;
  const meanScore = items.length
    ? Number((items.reduce((acc, x) => acc + x.${d0}, 0) / items.length).toFixed(1))
    : 0;
  return {
    totalUnits: items.length,
    verifiedUnits: ready,
    adjustUnits: adjust,
    meanBenchScore: meanScore,
  };
}
`;

  const cardElementJs = `export const CARD_TAG = '${tagBase}-card';

export class ${P}CardElement extends HTMLElement {
  static get observedAttributes() {
    return ['selected', 'grade'];
  }

  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this.boundRecord = null;
  }

  bindBenchRecord(rec, isSelected) {
    this.boundRecord = rec;
    if (isSelected) this.setAttribute('selected', 'true');
    else this.removeAttribute('selected');
    this.setAttribute('grade', rec.${d3});
    this.renderShadowCard();
  }

  attributeChangedCallback() {
    if (this.boundRecord) this.renderShadowCard();
  }

  connectedCallback() {
    if (this.boundRecord) this.renderShadowCard();
  }

  renderShadowCard() {
    const rec = this.boundRecord;
    if (!rec || !this.shadowRoot) return;
    const isSel = this.getAttribute('selected') === 'true';
    const toneColor = rec.${d3} === 'Adjust' ? '${pal.bad}' : rec.${d3} === 'High-Spec' ? '${pal.warn}' : '${pal.ok}';
    this.shadowRoot.innerHTML = \`
      <style>
        :host { display: block; }
        .wc-card {
          background: ${pal.surface};
          border: 1.5px solid \${isSel ? '${pal.accent}' : '${pal.border}'};
          border-radius: 11px;
          padding: 13px 14px;
          color: ${pal.ink};
          cursor: pointer;
          box-shadow: \${isSel ? '0 0 0 2px ${pal.accent}33' : 'none'};
        }
        .wc-top { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; }
        .wc-code { font-family: ui-monospace, monospace; font-size: 11px; color: ${pal.accent}; background: ${pal.surfaceAlt}; padding: 2px 7px; border-radius: 5px; }
        .wc-grade { font-size: 11px; font-weight: 700; padding: 2px 8px; border-radius: 999px; color: \${toneColor}; background: \${toneColor}22; }
        h3 { margin: 6px 0 8px; font-size: 15px; }
        .wc-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 6px; font-size: 12px; color: ${pal.muted}; }
        .wc-grid strong { color: ${pal.ink}; }
        .wc-foot { margin-top: 10px; padding-top: 8px; border-top: 1px solid ${pal.border}; display: flex; justify-content: space-between; align-items: center; font-size: 11px; color: ${pal.muted}; }
        button { background: ${pal.surfaceAlt}; color: ${pal.ink}; border: 1px solid ${pal.border}; border-radius: 6px; padding: 4px 8px; font-size: 11px; cursor: pointer; }
      </style>
      <div class="wc-card">
        <div class="wc-top">
          <span class="wc-code">\${rec.${p0}}</span>
          <span class="wc-grade">\${rec.${d3}}</span>
        </div>
        <h3>\${rec.${p1}}</h3>
        <div class="wc-grid">
          <span>${escHtml(l3)}: <strong>\${rec.${p3}} ${escHtml(uA)}</strong></span>
          <span>${escHtml(l4)}: <strong>\${rec.${p4}} ${escHtml(uB)}</strong></span>
          <span>${escHtml(l5)}: <strong>\${rec.${p5}} ${escHtml(uC)}</strong></span>
          <span>${escHtml(l6)}: <strong>\${rec.${p6}} ${escHtml(uD)}</strong></span>
        </div>
        <div class="wc-foot">
          <span>\${rec.${p2}} · \${rec.${p9}}</span>
          <button type="button" class="toggle-act">\${rec.${p7} ? 'Verified' : 'Verify'}</button>
        </div>
      </div>
    \`;
    this.shadowRoot.querySelector('.wc-card')?.addEventListener('click', () => {
      this.dispatchEvent(new CustomEvent('w8-card-select', {
        bubbles: true,
        composed: true,
        detail: { itemKey: rec.${p0} },
      }));
    });
    this.shadowRoot.querySelector('.toggle-act')?.addEventListener('click', (ev) => {
      ev.stopPropagation();
      this.dispatchEvent(new CustomEvent('w8-card-verify', {
        bubbles: true,
        composed: true,
        detail: { itemKey: rec.${p0} },
      }));
    });
  }
}

export function register${P}CardElement() {
  if (!customElements.get(CARD_TAG)) {
    customElements.define(CARD_TAG, ${P}CardElement);
  }
}
`;

  const boardElementJs = `import { INITIAL_BENCH_${spec.slug.toUpperCase()}, STAGE_GROUPS, enrich${P}BenchItem, filter${P}BenchItems, format${P}InspectorMarkup, summarize${P}Bench } from './registry.js';
import { CARD_TAG } from './card_element.js';

export const BOARD_TAG = '${tagBase}-board';

export function build${P}StageButtons(activeStage) {
  const allBtn = \`<button type="button" data-stage="ALL" class="\${activeStage === 'ALL' ? 'tab on' : 'tab'}">All Groups</button>\`;
  const stageBtns = STAGE_GROUPS.map((g) => \`<button type="button" data-stage="\${g}" class="\${activeStage === g ? 'tab on' : 'tab'}">\${g}</button>\`).join('');
  return allBtn + stageBtns;
}

export class ${P}BoardElement extends HTMLElement {
  constructor() {
    super();
    this.benchItems = INITIAL_BENCH_${spec.slug.toUpperCase()}.map(enrich${P}BenchItem);
    this.activeStage = 'ALL';
    this.selectedItemCode = this.benchItems[0].${p0};
    this.inspectOnlyAdjust = false;
  }

  connectedCallback() {
    this.addEventListener('w8-card-select', (ev) => {
      const key = ev.detail && ev.detail.itemKey;
      if (key) {
        this.selectedItemCode = key;
        this.renderBoardDom();
      }
    });
    this.addEventListener('w8-card-verify', (ev) => {
      const key = ev.detail && ev.detail.itemKey;
      if (key) {
        this.benchItems = this.benchItems.map((it) => (
          it.${p0} === key ? enrich${P}BenchItem({ ...it, ${p7}: !it.${p7} }) : it
        ));
        this.renderBoardDom();
      }
    });
    this.renderBoardDom();
  }

  getFilteredItems() {
    return filter${P}BenchItems(this.benchItems, this.activeStage, this.inspectOnlyAdjust);
  }

  renderBoardDom() {
    const visible = this.getFilteredItems();
    const summary = summarize${P}Bench(visible);
    const activeRec = visible.find((r) => r.${p0} === this.selectedItemCode) || visible[0] || null;
    const stageButtonsHtml = build${P}StageButtons(this.activeStage);
    const inspectorHtml = format${P}InspectorMarkup(activeRec);

    this.innerHTML = \`
      <div class="wc-shell" id="w8-ready-root">
        <header class="wc-hdr">
          <div>
            <span class="kicker">WEB COMPONENTS · CUSTOM ELEMENTS + SHADOW DOM</span>
            <h1>${escHtml(spec.heading)}</h1>
            <p class="muted">${escHtml(spec.subtitle)}</p>
          </div>
          <div class="wc-actions">
            <button type="button" id="btn-toggle-adjust">\${this.inspectOnlyAdjust ? 'Show All Items' : 'Only Adjust Queue'}</button>
            <button type="button" class="primary" id="btn-calibrate-all">Verify Visible</button>
          </div>
        </header>
        <section class="wc-kpis">
          <div class="kpi-tile"><span>Total ${escHtml(spec.noun)}s</span><strong>\${summary.totalUnits}</strong></div>
          <div class="kpi-tile"><span>${escHtml(l7)} Ready</span><strong class="ok">\${summary.verifiedUnits}</strong></div>
          <div class="kpi-tile"><span>Adjust Queue</span><strong class="warn">\${summary.adjustUnits}</strong></div>
          <div class="kpi-tile"><span>Mean Bench Score</span><strong class="accent">\${summary.meanBenchScore}</strong></div>
        </section>
        <nav class="stage-tabs" id="stage-tabs">\${stageButtonsHtml}</nav>
        <main class="wc-main">
          <section class="wc-cards-host" id="cards-host"></section>
          <aside class="wc-inspector">\${inspectorHtml}</aside>
        </main>
      </div>
    \`;

    const host = this.querySelector('#cards-host');
    if (host) {
      for (const item of visible) {
        const cardEl = document.createElement(CARD_TAG);
        cardEl.bindBenchRecord(item, Boolean(activeRec && activeRec.${p0} === item.${p0}));
        host.appendChild(cardEl);
      }
    }

    this.querySelector('#btn-toggle-adjust')?.addEventListener('click', () => {
      this.inspectOnlyAdjust = !this.inspectOnlyAdjust;
      this.renderBoardDom();
    });
    this.querySelector('#btn-calibrate-all')?.addEventListener('click', () => {
      const visibleSet = new Set(visible.map((x) => x.${p0}));
      this.benchItems = this.benchItems.map((it) => (
        visibleSet.has(it.${p0}) ? enrich${P}BenchItem({ ...it, ${p7}: true }) : it
      ));
      this.renderBoardDom();
    });
    this.querySelectorAll('#stage-tabs button').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.activeStage = btn.getAttribute('data-stage') || 'ALL';
        this.renderBoardDom();
      });
    });
  }
}

export function register${P}BoardElement() {
  if (!customElements.get(BOARD_TAG)) {
    customElements.define(BOARD_TAG, ${P}BoardElement);
  }
}
`;

  const mainJs = `import { register${P}CardElement } from './card_element.js';
import { BOARD_TAG, register${P}BoardElement } from './board_element.js';

function bootstrap${P}Workbench() {
  register${P}CardElement();
  register${P}BoardElement();
  const mountNode = document.getElementById('wc-mount');
  if (!mountNode) return;
  mountNode.innerHTML = '';
  const board = document.createElement(BOARD_TAG);
  mountNode.appendChild(board);
}

bootstrap${P}Workbench();
`;

  const indexHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escHtml(spec.title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: Inter, system-ui, sans-serif; background: ${pal.bg}; color: ${pal.ink}; }
    .wc-shell { max-width: 1240px; margin: 0 auto; padding: 18px 24px 28px; }
    .wc-hdr { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; border-bottom: 1px solid ${pal.border}; padding-bottom: 12px; margin-bottom: 14px; }
    .kicker { font-size: 11px; letter-spacing: 0.1em; font-weight: 700; color: ${pal.accent}; }
    h1 { margin: 3px 0; font-size: 23px; }
    .muted { margin: 0; color: ${pal.muted}; font-size: 13px; }
    .wc-actions { display: flex; gap: 8px; }
    button { background: ${pal.surface}; color: ${pal.ink}; border: 1px solid ${pal.border}; padding: 8px 13px; border-radius: 8px; cursor: pointer; font-weight: 600; }
    button.primary { background: ${pal.accent}; color: #fff; border-color: ${pal.accent}; }
    .wc-kpis { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin-bottom: 14px; }
    .kpi-tile { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 10px; padding: 12px 14px; }
    .kpi-tile span { display: block; font-size: 11px; text-transform: uppercase; color: ${pal.muted}; }
    .kpi-tile strong { display: block; margin-top: 4px; font-size: 22px; }
    .kpi-tile strong.ok { color: ${pal.ok}; }
    .kpi-tile strong.warn { color: ${pal.warn}; }
    .kpi-tile strong.accent { color: ${pal.accent}; }
    .stage-tabs { display: flex; gap: 8px; margin-bottom: 14px; }
    .tab { border-radius: 999px; padding: 6px 14px; font-size: 12px; }
    .tab.on { background: ${pal.accent}; color: #fff; border-color: ${pal.accent}; }
    .wc-main { display: grid; grid-template-columns: 1.7fr 1fr; gap: 18px; align-items: start; }
    .wc-cards-host { display: grid; grid-template-columns: repeat(2, 1fr); gap: 12px; }
    .wc-inspector { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 12px; padding: 18px; }
    .code-tag { font-family: ui-monospace, monospace; font-size: 11px; color: ${pal.accent}; background: ${pal.surfaceAlt}; padding: 3px 8px; border-radius: 5px; }
    .wc-inspector h2 { margin: 8px 0 4px; font-size: 19px; }
    .detail-list { display: grid; grid-template-columns: repeat(2, 1fr); gap: 10px; margin: 14px 0; }
    .detail-list dt { font-size: 11px; color: ${pal.muted}; text-transform: uppercase; }
    .detail-list dd { margin: 2px 0 0; font-size: 14px; font-weight: 700; }
    .note-card { background: ${pal.surfaceAlt}; border-left: 3px solid ${pal.accent2}; padding: 10px 12px; border-radius: 6px; font-size: 13px; }
    .note-card p { margin: 4px 0 0; color: ${pal.muted}; }
  </style>
</head>
<body>
  <div id="wc-mount"></div>
  <script src="./app.bundle.js"></script>
</body>
</html>
`;

  return {
    entryFile: 'main.js',
    files: {
      'registry.js': registryJs,
      'card_element.js': cardElementJs,
      'board_element.js': boardElementJs,
      'main.js': mainJs,
    },
    indexHtml,
    readySelector: `#w8-ready-root ${tagBase}-card`,
  };
}

// =============================================================================
// ARCH D: TypeScript enum + #private class-field domain engines (.ts)
// 4 modules: types.ts, engine.ts, analytics.ts, main.ts
// =============================================================================
export function genTsEnumPrivateEngine(spec) {
  const P = pascalPrefix(spec.slug);
  const [p0, p1, p2, p3, p4, p5, p6, p7, p8, p9, p10, p11] = spec.props;
  const [d0, d1, d2, d3] = spec.derivedProps;
  const [l0, l1, l2, l3, l4, l5, l6, l7, l8, l9, l10, l11] = spec.labels;
  const [uA, uB, uC, uD] = spec.units;
  const pal = palette(spec.theme);

  const typesTs = `export enum ${P}StatusTier {
  Nominal = 'Nominal',
  Advisory = 'Advisory',
  Critical = 'Critical',
}

export enum ${P}SortOrder {
  PrimaryDesc = 'PrimaryDesc',
  MetricADesc = 'MetricADesc',
  MetricBDesc = 'MetricBDesc',
}

export interface ${P}RawEntry {
  ${p0}: string;
  ${p1}: string;
  ${p2}: string;
  ${p3}: number;
  ${p4}: number;
  ${p5}: number;
  ${p6}: number;
  ${p7}: boolean;
  ${p8}: string;
  ${p9}: string;
  ${p10}: string;
  ${p11}: string;
}

export interface ${P}ComputedEntry extends ${P}RawEntry {
  ${d0}: number;
  ${d1}: number;
  ${d2}: number;
  ${d3}: ${P}StatusTier;
}

export interface ${P}EngineSnapshot {
  entries: ${P}ComputedEntry[];
  activeGroupFilter: string;
  activeSortOrder: ${P}SortOrder;
  selectedEntryKey: string;
  revisionCount: number;
  auditEvents: string[];
}
`;

  const analyticsTs = `import { ${P}RawEntry, ${P}ComputedEntry, ${P}StatusTier, ${P}SortOrder } from './types.ts';

export function evaluate${P}Metrics(raw: ${P}RawEntry, safetyBias: number): ${P}ComputedEntry {
  const primaryVal = Number((raw.${p3} * 0.48 + raw.${p4} * 1.15 * safetyBias).toFixed(2));
  const secondaryVal = Number((raw.${p5} * 0.65 + Math.abs(raw.${p6}) * 0.42).toFixed(2));
  const ratioIndex = Number((primaryVal / Math.max(1, secondaryVal + 1)).toFixed(2));
  let tier: ${P}StatusTier = ${P}StatusTier.Nominal;
  if (!raw.${p7}) {
    tier = ${P}StatusTier.Critical;
  } else if (primaryVal > 220 || ratioIndex > 2.4) {
    tier = ${P}StatusTier.Advisory;
  }
  return {
    ${p0}: raw.${p0},
    ${p1}: raw.${p1},
    ${p2}: raw.${p2},
    ${p3}: raw.${p3},
    ${p4}: raw.${p4},
    ${p5}: raw.${p5},
    ${p6}: raw.${p6},
    ${p7}: raw.${p7},
    ${p8}: raw.${p8},
    ${p9}: raw.${p9},
    ${p10}: raw.${p10},
    ${p11}: raw.${p11},
    ${d0}: primaryVal,
    ${d1}: secondaryVal,
    ${d2}: ratioIndex,
    ${d3}: tier,
  };
}

export function sort${P}Collection<T extends ${P}ComputedEntry>(list: T[], order: ${P}SortOrder): T[] {
  return list.slice().sort((a, b) => {
    if (order === ${P}SortOrder.MetricADesc) return b.${p3} - a.${p3};
    if (order === ${P}SortOrder.MetricBDesc) return b.${p4} - a.${p4};
    return b.${d0} - a.${d0};
  });
}

export function format${P}RowCells(row: ${P}ComputedEntry): string {
  const tierCls = row.${d3} === ${P}StatusTier.Critical ? 'tag crit' : row.${d3} === ${P}StatusTier.Advisory ? 'tag adv' : 'tag nom';
  return \`
    <td class="mono">\${row.${p0}}</td>
    <td><strong>\${row.${p1}}</strong><div class="sub">\${row.${p2}} · \${row.${p9}}</div></td>
    <td class="num">\${row.${p3}} ${escHtml(uA)}</td>
    <td class="num">\${row.${p4}} ${escHtml(uB)}</td>
    <td class="num">\${row.${p5}} ${escHtml(uC)}</td>
    <td class="num">\${row.${d0}}</td>
    <td><span class="\${tierCls}">\${row.${d3}}</span></td>
  \`;
}

export function format${P}DetailHtml(selected: ${P}ComputedEntry, auditEvents: string[]): string {
  return \`
    <div class="det-head">
      <span class="mono">\${selected.${p0}}</span>
      <h2>\${selected.${p1}}</h2>
      <p class="muted">\${selected.${p8}} · \${selected.${p9}} · \${selected.${p11}}</p>
    </div>
    <dl class="det-grid">
      <div><dt>${escHtml(l3)}</dt><dd>\${selected.${p3}} ${escHtml(uA)}</dd></div>
      <div><dt>${escHtml(l4)}</dt><dd>\${selected.${p4}} ${escHtml(uB)}</dd></div>
      <div><dt>${escHtml(l5)}</dt><dd>\${selected.${p5}} ${escHtml(uC)}</dd></div>
      <div><dt>${escHtml(l6)}</dt><dd>\${selected.${p6}} ${escHtml(uD)}</dd></div>
      <div><dt>Primary Index</dt><dd>\${selected.${d0}}</dd></div>
      <div><dt>Secondary / Ratio</dt><dd>\${selected.${d1}} · \${selected.${d2}}</dd></div>
    </dl>
    <p class="memo">\${selected.${p10}}</p>
    <button type="button" id="btn-flip-clearance" class="action-btn">Toggle ${escHtml(l7)} (\${selected.${p7} ? 'OK' : 'HOLD'})</button>
    <div class="audit-list">
      <strong>Private Engine Audit Trail</strong>
      <ul>\${auditEvents.map((ev) => \`<li>\${ev}</li>\`).join('')}</ul>
    </div>
  \`;
}

export function summarize${P}Telemetry(entries: ${P}ComputedEntry[]) {
  const criticalCount = entries.filter((e) => e.${d3} === ${P}StatusTier.Critical).length;
  const advisoryCount = entries.filter((e) => e.${d3} === ${P}StatusTier.Advisory).length;
  const nominalCount = entries.filter((e) => e.${d3} === ${P}StatusTier.Nominal).length;
  const meanPrimary = entries.length
    ? Number((entries.reduce((acc, e) => acc + e.${d0}, 0) / entries.length).toFixed(1))
    : 0;
  return {
    totalRows: entries.length,
    criticalCount,
    advisoryCount,
    nominalCount,
    meanPrimary,
  };
}
`;

  const engineTs = `import { ${P}RawEntry, ${P}ComputedEntry, ${P}EngineSnapshot, ${P}SortOrder } from './types.ts';
import { evaluate${P}Metrics, sort${P}Collection } from './analytics.ts';

export class ${P}DomainEngine {
  #records: ${P}RawEntry[];
  #activeGroup: string;
  #sortOrder: ${P}SortOrder;
  #selectedKey: string;
  #safetyBias: number;
  #revisionSeq: number;
  #auditLog: string[];

  constructor(seedEntries: ${P}RawEntry[]) {
    this.#records = seedEntries.map((r) => ({ ...r }));
    this.#activeGroup = 'ALL';
    this.#sortOrder = ${P}SortOrder.PrimaryDesc;
    this.#selectedKey = seedEntries[0] ? seedEntries[0].${p0} : '';
    this.#safetyBias = 1.0;
    this.#revisionSeq = 1;
    this.#auditLog = ['Engine initialized with ' + seedEntries.length + ' verified baseline records'];
  }

  #recordAudit(messageText: string): void {
    this.#revisionSeq += 1;
    this.#auditLog.unshift('Rev ' + this.#revisionSeq + ' · ' + messageText);
    if (this.#auditLog.length > 8) this.#auditLog.pop();
  }

  #computeFiltered(): ${P}ComputedEntry[] {
    const subset = this.#activeGroup === 'ALL'
      ? this.#records
      : this.#records.filter((r) => r.${p2} === this.#activeGroup);
    const evaluated = subset.map((r) => evaluate${P}Metrics(r, this.#safetyBias));
    return sort${P}Collection(evaluated, this.#sortOrder);
  }

  getSnapshot(): ${P}EngineSnapshot {
    return {
      entries: this.#computeFiltered(),
      activeGroupFilter: this.#activeGroup,
      activeSortOrder: this.#sortOrder,
      selectedEntryKey: this.#selectedKey,
      revisionCount: this.#revisionSeq,
      auditEvents: this.#auditLog.slice(),
    };
  }

  setGroupFilter(groupName: string): void {
    this.#activeGroup = groupName;
    this.#recordAudit('Filtered regime -> ' + groupName);
  }

  setSortOrder(nextOrder: ${P}SortOrder): void {
    this.#sortOrder = nextOrder;
    this.#recordAudit('Changed sort order -> ' + nextOrder);
  }

  selectEntry(entryKey: string): void {
    this.#selectedKey = entryKey;
  }

  toggleClearance(entryKey: string): void {
    this.#records = this.#records.map((rec) => (
      rec.${p0} === entryKey ? { ...rec, ${p7}: !rec.${p7} } : rec
    ));
    this.#recordAudit('Toggled clearance flag on ' + entryKey);
  }

  stepSafetyBias(delta: number): void {
    this.#safetyBias = Number(Math.max(0.6, Math.min(1.8, this.#safetyBias + delta)).toFixed(2));
    this.#recordAudit('Adjusted safety bias to ' + this.#safetyBias + 'x');
  }
}
`;

  const mainTs = `import { ${P}RawEntry, ${P}SortOrder } from './types.ts';
import { ${P}DomainEngine } from './engine.ts';
import { summarize${P}Telemetry, format${P}RowCells, format${P}DetailHtml } from './analytics.ts';

const SEED_RECORDS: ${P}RawEntry[] = ${seedObjectsLiteral(spec)};

const domainEngine = new ${P}DomainEngine(SEED_RECORDS);

function update${P}KpiBar(stats: ReturnType<typeof summarize${P}Telemetry>, revCount: number): void {
  const setTxt = (id: string, val: string | number) => {
    const el = document.getElementById(id);
    if (el) el.textContent = String(val);
  };
  setTxt('ts-kpi-total', stats.totalRows);
  setTxt('ts-kpi-nominal', stats.nominalCount);
  setTxt('ts-kpi-advisory', stats.advisoryCount);
  setTxt('ts-kpi-critical', stats.criticalCount);
  setTxt('ts-kpi-mean', stats.meanPrimary);
  setTxt('ts-rev-badge', 'REV #' + revCount);
}

function renderEngineView(): void {
  const snap = domainEngine.getSnapshot();
  const stats = summarize${P}Telemetry(snap.entries);
  const selected = snap.entries.find((e) => e.${p0} === snap.selectedEntryKey) || snap.entries[0] || null;
  update${P}KpiBar(stats, snap.revisionCount);

  const tbody = document.getElementById('ts-tbody');
  if (tbody) {
    tbody.innerHTML = '';
    for (const row of snap.entries) {
      const tr = document.createElement('tr');
      if (selected && selected.${p0} === row.${p0}) tr.className = 'active-row';
      tr.innerHTML = format${P}RowCells(row);
      tr.addEventListener('click', () => {
        domainEngine.selectEntry(row.${p0});
        renderEngineView();
      });
      tbody.appendChild(tr);
    }
  }

  const detail = document.getElementById('ts-detail-panel');
  if (detail && selected) {
    detail.innerHTML = format${P}DetailHtml(selected, snap.auditEvents);
    document.getElementById('btn-flip-clearance')?.addEventListener('click', () => {
      domainEngine.toggleClearance(selected.${p0});
      renderEngineView();
    });
  }
}

function wire${P}Controls(): void {
  document.getElementById('ts-group-select')?.addEventListener('change', (ev) => {
    const sel = ev.target as HTMLSelectElement;
    domainEngine.setGroupFilter(sel.value);
    renderEngineView();
  });
  document.getElementById('ts-sort-select')?.addEventListener('change', (ev) => {
    const sel = ev.target as HTMLSelectElement;
    domainEngine.setSortOrder(sel.value as ${P}SortOrder);
    renderEngineView();
  });
  document.getElementById('btn-bias-up')?.addEventListener('click', () => {
    domainEngine.stepSafetyBias(0.1);
    renderEngineView();
  });
  document.getElementById('btn-bias-down')?.addEventListener('click', () => {
    domainEngine.stepSafetyBias(-0.1);
    renderEngineView();
  });
  renderEngineView();
}

wire${P}Controls();
`;

  const indexHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escHtml(spec.title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: Inter, system-ui, sans-serif; background: ${pal.bg}; color: ${pal.ink}; }
    .ts-wrap { max-width: 1240px; margin: 0 auto; padding: 18px 24px 28px; }
    .ts-top { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; border-bottom: 1px solid ${pal.border}; padding-bottom: 12px; margin-bottom: 14px; }
    .kicker { font-size: 11px; font-weight: 700; letter-spacing: 0.1em; color: ${pal.accent}; }
    h1 { margin: 3px 0; font-size: 23px; }
    .muted { margin: 0; font-size: 13px; color: ${pal.muted}; }
    .top-ctrls { display: flex; gap: 8px; align-items: center; }
    .rev-pill { font-family: ui-monospace, monospace; font-size: 12px; background: ${pal.surface}; border: 1px solid ${pal.border}; padding: 6px 10px; border-radius: 6px; color: ${pal.accent}; }
    button { background: ${pal.surface}; color: ${pal.ink}; border: 1px solid ${pal.border}; padding: 8px 12px; border-radius: 8px; cursor: pointer; font-weight: 600; }
    .action-btn { width: 100%; background: ${pal.accent}; color: #fff; border-color: ${pal.accent}; margin-top: 8px; }
    .kpi-row { display: grid; grid-template-columns: repeat(5, 1fr); gap: 10px; margin-bottom: 14px; }
    .kpi { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 10px; padding: 11px 14px; }
    .kpi span { display: block; font-size: 11px; text-transform: uppercase; color: ${pal.muted}; }
    .kpi strong { display: block; font-size: 21px; margin-top: 3px; }
    .toolbar { display: flex; gap: 12px; margin-bottom: 14px; }
    select { background: ${pal.surface}; color: ${pal.ink}; border: 1px solid ${pal.border}; border-radius: 8px; padding: 7px 12px; font-size: 13px; }
    .split { display: grid; grid-template-columns: 1.75fr 1fr; gap: 16px; align-items: start; }
    .panel { background: ${pal.surface}; border: 1px solid ${pal.border}; border-radius: 12px; overflow: hidden; }
    .panel.pad { padding: 16px; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th { text-align: left; padding: 10px 12px; font-size: 11px; text-transform: uppercase; color: ${pal.muted}; background: ${pal.surfaceAlt}; border-bottom: 1px solid ${pal.border}; }
    td { padding: 10px 12px; border-bottom: 1px solid ${pal.border}; cursor: pointer; }
    tr.active-row { background: ${pal.accent}1a; }
    .mono { font-family: ui-monospace, monospace; font-size: 12px; color: ${pal.accent}; }
    .num { font-variant-numeric: tabular-nums; font-weight: 600; }
    .sub { font-size: 11px; color: ${pal.muted}; }
    .tag { font-size: 11px; font-weight: 700; padding: 3px 8px; border-radius: 999px; }
    .tag.nom { background: ${pal.ok}22; color: ${pal.ok}; }
    .tag.adv { background: ${pal.warn}22; color: ${pal.warn}; }
    .tag.crit { background: ${pal.bad}22; color: ${pal.bad}; }
    .det-head h2 { margin: 6px 0 3px; font-size: 18px; }
    .det-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 9px; margin: 12px 0; }
    .det-grid dt { font-size: 11px; text-transform: uppercase; color: ${pal.muted}; }
    .det-grid dd { margin: 2px 0 0; font-size: 14px; font-weight: 700; }
    .memo { background: ${pal.surfaceAlt}; border-left: 3px solid ${pal.accent}; padding: 9px 11px; border-radius: 6px; font-size: 12px; color: ${pal.muted}; }
    .audit-list { margin-top: 12px; font-size: 12px; }
    .audit-list ul { margin: 6px 0 0; padding-left: 18px; color: ${pal.muted}; }
  </style>
</head>
<body>
  <div class="ts-wrap" id="w8-ready-root">
    <header class="ts-top">
      <div>
        <span class="kicker">TYPESCRIPT ENUM + #PRIVATE CLASS ENGINE</span>
        <h1>${escHtml(spec.heading)}</h1>
        <p class="muted">${escHtml(spec.subtitle)}</p>
      </div>
      <div class="top-ctrls">
        <span class="rev-pill" id="ts-rev-badge">REV #1</span>
        <button type="button" id="btn-bias-down">Bias -0.1x</button>
        <button type="button" id="btn-bias-up">Bias +0.1x</button>
      </div>
    </header>
    <section class="kpi-row">
      <div class="kpi"><span>Total ${escHtml(spec.noun)}s</span><strong id="ts-kpi-total">0</strong></div>
      <div class="kpi"><span>Nominal</span><strong id="ts-kpi-nominal" style="color:${pal.ok}">0</strong></div>
      <div class="kpi"><span>Advisory</span><strong id="ts-kpi-advisory" style="color:${pal.warn}">0</strong></div>
      <div class="kpi"><span>Critical</span><strong id="ts-kpi-critical" style="color:${pal.bad}">0</strong></div>
      <div class="kpi"><span>Mean Index</span><strong id="ts-kpi-mean" style="color:${pal.accent}">0</strong></div>
    </section>
    <div class="toolbar">
      <select id="ts-group-select">
        <option value="ALL">All Regimes</option>
        ${spec.groups.map((g) => `<option value="${escHtml(g)}">${escHtml(g)}</option>`).join('')}
      </select>
      <select id="ts-sort-select">
        <option value="PrimaryDesc">Sort: Primary Index</option>
        <option value="MetricADesc">Sort: ${escHtml(l3)}</option>
        <option value="MetricBDesc">Sort: ${escHtml(l4)}</option>
      </select>
    </div>
    <main class="split">
      <section class="panel">
        <table>
          <thead><tr><th>${escHtml(l0)}</th><th>${escHtml(l1)}</th><th>${escHtml(l3)}</th><th>${escHtml(l4)}</th><th>${escHtml(l5)}</th><th>Primary</th><th>Tier</th></tr></thead>
          <tbody id="ts-tbody"></tbody>
        </table>
      </section>
      <aside class="panel pad" id="ts-detail-panel"></aside>
    </main>
  </div>
  <script src="./app.bundle.js"></script>
</body>
</html>
`;

  return {
    entryFile: 'main.ts',
    files: {
      'types.ts': typesTs,
      'analytics.ts': analyticsTs,
      'engine.ts': engineTs,
      'main.ts': mainTs,
    },
    indexHtml,
    readySelector: '#ts-tbody tr',
  };
}
