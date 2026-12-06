#!/usr/bin/env python3
"""Generate a standalone interactive HTML viewer for whole-module global bundle recovery.

Displays:
  - Recovered project file tree (`src/modules/*.ts`) with modularity & unit counts
  - Per-module TypeScript domain interfaces (`LatentTypeRegistry`)
  - Emitted -> Restored symbol table mapping & layer badges
  - Bidirectional belief-propagation trace (bottom_up / top_down / lateral)
  - Full reconstructed module source code + optional per-module human rating export
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path


HTML_TEMPLATE = r"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>SourceMedic — Global Module Recovery Explorer</title>
<style>
  :root {
    --bg: #0f1117; --panel: #161922; --panel2: #1d2130; --border: #2c3246;
    --text: #e6e9f2; --muted: #939bb4; --accent: #7aa2f7; --green: #9ece6a;
    --amber: #e0af68; --purple: #bb9af7; --cyan: #7dcfff; --red: #f7768e;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); display: flex; flex-direction: column; height: 100vh; }
  header { padding: 12px 18px; background: var(--panel); border-bottom: 1px solid var(--border); display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
  header h1 { margin: 0; font-size: 16px; font-weight: 600; color: var(--accent); }
  .stats { display: flex; gap: 10px; flex-wrap: wrap; font-size: 12px; }
  .pill { background: var(--panel2); border: 1px solid var(--border); border-radius: 999px; padding: 3px 10px; color: var(--muted); }
  .pill strong { color: var(--text); }
  .pill.green strong { color: var(--green); }
  .pill.purple strong { color: var(--purple); }
  .pill.cyan strong { color: var(--cyan); }
  main { display: grid; grid-template-columns: 300px 1fr; flex: 1; min-height: 0; }
  aside { border-right: 1px solid var(--border); background: var(--panel); overflow-y: auto; padding: 12px; }
  aside h2 { font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); margin: 10px 6px 6px; }
  .mod-item { padding: 8px 10px; border-radius: 6px; cursor: pointer; margin-bottom: 4px; border: 1px solid transparent; }
  .mod-item:hover { background: var(--panel2); }
  .mod-item.active { background: #23293d; border-color: var(--accent); }
  .mod-path { font-family: ui-monospace, SFMono-Regular, monospace; font-size: 12.5px; color: var(--text); word-break: break-all; }
  .mod-meta { font-size: 11px; color: var(--muted); margin-top: 2px; display: flex; gap: 8px; flex-wrap: wrap; }
  .content { overflow-y: auto; padding: 18px 22px; }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 8px; padding: 14px 16px; margin-bottom: 16px; }
  .card h3 { margin: 0 0 10px; font-size: 14px; color: var(--accent); display: flex; align-items: center; justify-content: space-between; }
  .badge { font-size: 11px; padding: 2px 7px; border-radius: 4px; background: var(--panel2); border: 1px solid var(--border); color: var(--cyan); font-family: ui-monospace, monospace; }
  pre { margin: 0; background: #0b0d13; border: 1px solid var(--border); border-radius: 6px; padding: 12px; overflow-x: auto; font-size: 12.5px; line-height: 1.5; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #dbe2f5; }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--border); }
  th { color: var(--muted); font-weight: 500; font-size: 11px; text-transform: uppercase; }
  .mono { font-family: ui-monospace, SFMono-Regular, monospace; }
  .tabs { display: flex; gap: 8px; margin-bottom: 14px; }
  .tab { background: var(--panel2); border: 1px solid var(--border); color: var(--muted); padding: 6px 12px; border-radius: 6px; cursor: pointer; font-size: 12.5px; }
  .tab.active { color: var(--text); border-color: var(--accent); background: #23293d; }
  .dir-bottom_up { color: var(--green); }
  .dir-top_down { color: var(--amber); }
  .dir-lateral { color: var(--purple); }
  .rating-bar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .rating-bar select, .rating-bar input, .rating-bar button { background: var(--panel2); color: var(--text); border: 1px solid var(--border); border-radius: 5px; padding: 5px 8px; font-size: 12px; }
  .rating-bar button { cursor: pointer; border-color: var(--accent); color: var(--accent); }
  .rating-bar button:hover { background: #23293d; }
</style>
</head>
<body>
<header>
  <div>
    <h1 id="title">SourceMedic — Global Module Recovery</h1>
  </div>
  <div class="stats" id="topStats"></div>
  <div class="rating-bar">
    <button id="exportBtn" title="Download module ratings JSONL">Export Ratings JSONL</button>
  </div>
</header>
<main>
  <aside>
    <h2>Recovered Modules</h2>
    <div id="moduleList"></div>
    <h2>Global Views</h2>
    <div class="mod-item" id="navTypes"><div class="mod-path">Latent Domain Structs</div><div class="mod-meta" id="typesCountMeta"></div></div>
    <div class="mod-item" id="navTrace"><div class="mod-path">Propagation Trace</div><div class="mod-meta" id="traceCountMeta"></div></div>
  </aside>
  <section class="content" id="mainView"></section>
</main>
<script>
const REPORT = __REPORT_JSON__;
const STORAGE_KEY = 'sourcemedic_module_review_v1:' + (REPORT.title || 'bundle');
let ratings = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
let activeView = { kind: 'module', index: 0 };

function esc(s) {
  return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

function renderHeader() {
  document.getElementById('title').textContent = REPORT.title || 'SourceMedic — Global Module Recovery';
  const s = REPORT.summary || {};
  const prop = s.propagations_by_direction || {};
  const pills = [
    ['Modules', (REPORT.modules || []).length, ''],
    ['Units', s.total ?? 0, ''],
    ['Broken', s.broken ?? 0, 'green'],
    ['Modularity Q', s.partition_modularity ?? 'n/a', 'cyan'],
    ['Latent Types', s.latent_types ?? 0, 'purple'],
    ['Propagations', `↑${prop.bottom_up ?? 0} ↓${prop.top_down ?? 0} ↔${prop.lateral ?? 0}`, ''],
  ];
  if (s.partition_metrics) {
    pills.push(['ARI', s.partition_metrics.ari, 'green']);
    pills.push(['V-Measure', s.partition_metrics.v_measure, 'cyan']);
  }
  document.getElementById('topStats').innerHTML = pills
    .map(([k, v, cls]) => `<span class="pill ${cls}">${esc(k)}: <strong>${esc(v)}</strong></span>`).join('');
  const typeCount = Object.keys((REPORT.type_registry || {}).types || {}).length;
  document.getElementById('typesCountMeta').textContent = `${typeCount} clustered structs`;
  document.getElementById('traceCountMeta').textContent = `${(REPORT.trace || []).length} worklist steps`;
}

function renderSidebar() {
  const list = document.getElementById('moduleList');
  list.innerHTML = (REPORT.modules || []).map((m, i) => {
    const isActive = activeView.kind === 'module' && activeView.index === i;
    const rated = ratings[m.id]?.cohesion ? ` · ★${ratings[m.id].cohesion}` : '';
    return `<div class="mod-item ${isActive ? 'active' : ''}" data-idx="${i}">
      <div class="mod-path">${esc(m.path)}</div>
      <div class="mod-meta"><span>${m.unit_count} units</span><span>${(m.exports || []).length} exports</span><span>${(m.interfaces || []).length} types${rated}</span></div>
    </div>`;
  }).join('');
  list.querySelectorAll('.mod-item').forEach(el => {
    el.onclick = () => { activeView = { kind: 'module', index: Number(el.dataset.idx) }; render(); };
  });
  document.getElementById('navTypes').className = 'mod-item' + (activeView.kind === 'types' ? ' active' : '');
  document.getElementById('navTrace').className = 'mod-item' + (activeView.kind === 'trace' ? ' active' : '');
  document.getElementById('navTypes').onclick = () => { activeView = { kind: 'types' }; render(); };
  document.getElementById('navTrace').onclick = () => { activeView = { kind: 'trace' }; render(); };
}

function renderModule(m) {
  const r = ratings[m.id] || { cohesion: '', naming: '', note: '' };
  const exportsHtml = (m.exports || []).length
    ? (m.exports || []).map(e => `<span class="badge">${esc(e)}</span>`).join(' ')
    : '<span style="color:var(--muted)">internal module</span>';
  const unitsRows = (m.units || []).map(u => `<tr>
    <td class="mono">${esc(u.emitted)}</td>
    <td class="mono" style="color:var(--green)">${esc(u.restored)}</td>
    <td>L${u.achieved_layer ?? 0}</td>
    <td>${u.visits ?? 0}</td>
    <td style="color:var(--muted)">${esc(u.summary || '')}</td>
  </tr>`).join('');
  const ifaceHtml = (m.interfaces || []).length
    ? `<div class="card"><h3>Recovered Domain Interfaces (${m.interfaces.length})</h3><pre>${esc(m.interfaces.map(x => x.code).join('\n\n'))}</pre></div>`
    : '';
  return `
    <div class="card">
      <h3><span>${esc(m.path)}</span><span class="badge">${esc(m.id)} · ${m.unit_count} units</span></h3>
      ${m.summary ? `<p style="margin:0 0 10px;color:var(--muted)">${esc(m.summary)}</p>` : ''}
      <div style="margin-bottom:10px">Exports: ${exportsHtml}</div>
      <div class="rating-bar">
        <label>Partition cohesion: <select id="rCohesion">${['','1','2','3','4','5'].map(v=>`<option value="${v}" ${r.cohesion===v?'selected':''}>${v||'—'}</option>`).join('')}</select></label>
        <label>Global naming: <select id="rNaming">${['','1','2','3','4','5'].map(v=>`<option value="${v}" ${r.naming===v?'selected':''}>${v||'—'}</option>`).join('')}</select></label>
        <input id="rNote" placeholder="Notes on module boundary / naming..." value="${esc(r.note)}" style="flex:1;min-width:200px" />
      </div>
    </div>
    ${ifaceHtml}
    <div class="card">
      <h3>Module Units & Symbol Table</h3>
      <table><thead><tr><th>Emitted</th><th>Restored</th><th>Layer</th><th>Visits</th><th>Summary</th></tr></thead><tbody>${unitsRows}</tbody></table>
    </div>
    <div class="card">
      <h3>Reconstructed Module Source</h3>
      <pre>${esc(m.code || '')}</pre>
    </div>`;
}

function renderTypes() {
  const types = Object.values((REPORT.type_registry || {}).types || {});
  if (!types.length) return '<div class="card"><h3>Latent Domain Structs</h3><p>No multi-field shared structs detected.</p></div>';
  return types.map(t => `<div class="card">
    <h3><span>${esc(t.name || t.id)}</span><span class="badge">${t.unitIds.length} units · ${t.fields.length} fields</span></h3>
    ${t.summary ? `<p style="color:var(--muted);margin:0 0 8px">${esc(t.summary)}</p>` : ''}
    <pre>${esc(`interface ${t.name || t.id} {\n${t.fields.map(f => `  ${f}: unknown;`).join('\n')}\n}`)}</pre>
  </div>`).join('');
}

function renderTrace() {
  const rows = (REPORT.trace || []).map(s => `<tr>
    <td>${s.step}</td>
    <td class="mono">${esc(s.emitted)}</td>
    <td class="mono" style="color:var(--green)">${esc(s.restored)}</td>
    <td>${s.visit}</td>
    <td>${s.priority}</td>
    <td>${s.info_gain ? '✓' : '·'}</td>
    <td class="mono"><span class="dir-bottom_up">↑${s.propagated?.bottom_up ?? 0}</span> <span class="dir-top_down">↓${s.propagated?.top_down ?? 0}</span> <span class="dir-lateral">↔${s.propagated?.lateral ?? 0}</span></td>
  </tr>`).join('');
  return `<div class="card"><h3>Bidirectional Belief Propagation Trace</h3>
    <table><thead><tr><th>Step</th><th>Emitted</th><th>Restored</th><th>Visit</th><th>Priority</th><th>Gain</th><th>Propagated (↑BU ↓TD ↔Lat)</th></tr></thead><tbody>${rows}</tbody></table>
  </div>`;
}

function bindRatingInputs(modId) {
  const save = () => {
    ratings[modId] = {
      module_id: modId,
      cohesion: document.getElementById('rCohesion').value,
      naming: document.getElementById('rNaming').value,
      note: document.getElementById('rNote').value,
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(ratings));
    renderSidebar();
  };
  ['rCohesion','rNaming','rNote'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('change', save);
  });
}

function render() {
  renderSidebar();
  const main = document.getElementById('mainView');
  if (activeView.kind === 'module') {
    const m = (REPORT.modules || [])[activeView.index];
    main.innerHTML = m ? renderModule(m) : '<div class="card">No modules.</div>';
    if (m) bindRatingInputs(m.id);
  } else if (activeView.kind === 'types') {
    main.innerHTML = renderTypes();
  } else {
    main.innerHTML = renderTrace();
  }
}

document.getElementById('exportBtn').onclick = () => {
  const lines = Object.values(ratings).filter(r => r.cohesion || r.naming || r.note).map(r => JSON.stringify(r));
  const blob = new Blob([lines.join('\n') + (lines.length ? '\n' : '')], { type: 'application/x-ndjson' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'ratings-modules.jsonl';
  a.click();
};

renderHeader();
render();
</script>
</body>
</html>
"""


def build_module_review_html(report: dict, out_path: Path, *, title: str | None = None) -> Path:
    payload = dict(report)
    if title:
        payload["title"] = title
    encoded = json.dumps(payload, ensure_ascii=False).replace("</", "<\\/")
    html = HTML_TEMPLATE.replace("__REPORT_JSON__", encoded)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(html, encoding="utf-8")
    return out_path


def main() -> None:
    parser = argparse.ArgumentParser(description="Build standalone HTML explorer for global module recovery JSON.")
    parser.add_argument("--input", required=True, type=Path, help="JSON output from propagateBundleGlobally / Wave 4 benchmark")
    parser.add_argument("--out", required=True, type=Path, help="Output HTML path")
    parser.add_argument("--title", default=None, help="Optional page title")
    args = parser.parse_args()
    report = json.loads(args.input.read_text(encoding="utf-8"))
    out = build_module_review_html(report, args.out, title=args.title)
    print(f"Wrote {out} ({out.stat().st_size:,} bytes)")


if __name__ == "__main__":
    main()
