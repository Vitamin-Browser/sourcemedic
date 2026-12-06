"""Generate a standalone, strictly blinded HTML review UI for a packet directory.

Reads ONLY `packets.jsonl` (never `key.private.json`) and writes a self-contained `review.html`
that lets a human reviewer rate all anonymous candidates (A/B/C/D), auto-saves progress in
`localStorage`, and exports a valid JSONL ratings file compatible with `review_packets.py score`.

  python research/benchmarks/source_project/build_review_html.py \
    --packets .local/review-packets-t5-v1 \
    --output .local/review-packets-t5-v1/review.html \
    --title "SourceMedic Blinded Review (T5 vs T3a)"
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

HTML_TEMPLATE = r"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>__TITLE__</title>
<style>
  :root {
    --bg: #0f1218;
    --panel: #171c26;
    --panel2: #1e2533;
    --border: #2c364a;
    --text: #e6edf7;
    --muted: #93a1b8;
    --accent: #58a6ff;
    --good: #3fb950;
    --warn: #d29922;
    --bad: #f85149;
    --code-bg: #0b0e14;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font: 14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  header {
    position: sticky;
    top: 0;
    z-index: 20;
    background: rgba(15, 18, 24, 0.96);
    backdrop-filter: blur(8px);
    border-bottom: 1px solid var(--border);
    padding: 10px 18px;
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
    align-items: center;
    justify-content: space-between;
  }
  .brand { font-weight: 700; font-size: 15px; display: flex; align-items: center; gap: 10px; }
  .badge {
    font-size: 11px;
    font-weight: 600;
    padding: 2px 8px;
    border-radius: 999px;
    background: #1f2d42;
    color: var(--accent);
    border: 1px solid #30496d;
  }
  .controls { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  input[type="text"], select {
    background: var(--panel2);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 5px 9px;
    font-size: 13px;
  }
  button {
    background: var(--panel2);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 6px 11px;
    font-size: 13px;
    cursor: pointer;
    font-weight: 500;
  }
  button:hover { border-color: var(--accent); }
  button.primary { background: #1f6feb; border-color: #388bfd; color: #fff; }
  button.primary:hover { background: #2d7ff9; }
  button.good { background: #238636; border-color: #2ea043; color: #fff; }
  .progress-wrap {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12px;
    color: var(--muted);
  }
  .bar {
    width: 120px;
    height: 8px;
    border-radius: 999px;
    background: var(--panel2);
    overflow: hidden;
    border: 1px solid var(--border);
  }
  .bar > div { height: 100%; background: var(--good); transition: width 0.2s; }
  main { padding: 14px 18px 40px; max-width: 1700px; margin: 0 auto; }
  .compiled-box {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 10px;
    margin-bottom: 14px;
    overflow: hidden;
  }
  .compiled-head {
    padding: 8px 14px;
    background: var(--panel2);
    border-bottom: 1px solid var(--border);
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 13px;
    font-weight: 600;
  }
  .compiled-head .meta { color: var(--muted); font-weight: 400; font-size: 12px; }
  pre.code {
    margin: 0;
    padding: 12px 14px;
    background: var(--code-bg);
    color: #dbe6f6;
    font: 12.5px/1.5 ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    overflow: auto;
    max-height: 260px;
    white-space: pre;
    tab-size: 2;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 14px;
  }
  @media (max-width: 1080px) { .grid { grid-template-columns: 1fr; } }
  .card {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 10px;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .card.complete { border-color: #2b5c37; }
  .card-head {
    padding: 8px 12px;
    background: var(--panel2);
    border-bottom: 1px solid var(--border);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .cand-label {
    font-weight: 700;
    font-size: 14px;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .quick-row { display: flex; gap: 4px; align-items: center; font-size: 11px; color: var(--muted); }
  .quick-row button { padding: 2px 7px; font-size: 11px; }
  .card pre.code { max-height: 360px; flex: 1; }
  .unusable {
    padding: 20px 14px;
    color: var(--warn);
    background: #1b1610;
    font-style: italic;
    border-bottom: 1px solid var(--border);
  }
  .rubric {
    padding: 10px 12px;
    border-top: 1px solid var(--border);
    background: #131822;
    display: grid;
    gap: 6px;
  }
  .dim-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 12px;
  }
  .dim-name { color: var(--text); font-weight: 500; }
  .dim-help { color: var(--muted); font-size: 11px; }
  .pills { display: flex; gap: 4px; }
  .pill {
    width: 28px;
    height: 24px;
    padding: 0;
    font-size: 12px;
    border-radius: 5px;
    background: var(--panel2);
    color: var(--muted);
    border: 1px solid var(--border);
  }
  .pill.active {
    background: var(--accent);
    color: #08111e;
    border-color: var(--accent);
    font-weight: 700;
  }
  .mislead {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-top: 4px;
    padding-top: 6px;
    border-top: 1px dashed var(--border);
    font-size: 12px;
  }
  .mislead label { display: flex; align-items: center; gap: 6px; cursor: pointer; }
  .mislead.flagged { color: var(--bad); font-weight: 600; }
  .packet-strip {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-bottom: 12px;
  }
  .pdot {
    width: 28px;
    height: 24px;
    font-size: 11px;
    padding: 0;
    border-radius: 5px;
    background: var(--panel);
    color: var(--muted);
  }
  .pdot.done { background: #1c3a25; color: #7ee787; border-color: #2ea043; }
  .pdot.current { outline: 2px solid var(--accent); color: #fff; font-weight: 700; }
  .rubric-legend {
    font-size: 12px;
    color: var(--muted);
    margin-bottom: 10px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 8px 12px;
  }
  .rubric-legend b { color: var(--text); }
</style>
</head>
<body>
<header>
  <div class="brand">
    <span>__TITLE__</span>
    <span class="badge">BLINDED — NO KEYS EMBEDDED</span>
  </div>
  <div class="controls">
    <label style="font-size:12px;color:var(--muted)">Rater:
      <input id="raterName" type="text" value="human-1" size="12" />
    </label>
    <div class="progress-wrap">
      <div class="bar"><div id="progBar" style="width:0%"></div></div>
      <span id="progText">0 / 0</span>
    </div>
    <button id="prevBtn" title="Left Arrow">← Prev</button>
    <button id="nextBtn" title="Right Arrow">Next →</button>
    <button id="nextUnratedBtn">Next Unrated</button>
    <button id="exportBtn" class="good">Export JSONL</button>
  </div>
</header>

<main>
  <div class="rubric-legend">
    <b>Rubric (1 = poor/opaque … 5 = clean/idiomatic):</b>
    <b>Semantic fit</b> (names/structure match what code does) ·
    <b>Consistency</b> (conventional, consistent naming) ·
    <b>Control flow</b> (clear control flow, no copied obfuscation) ·
    <b>Interface</b> (clear params, return, external refs) ·
    <b>Editability</b> (comfortable fixing a bug here) ·
    <b>Misleading name</b> (check if any name falsely describes what code does).
    Shortcuts: <code>←</code> / <code>→</code> navigate packets; "All 1–5" fills all 5 dims for a candidate.
  </div>

  <div id="strip" class="packet-strip"></div>

  <section class="compiled-box">
    <div class="compiled-head">
      <span id="packetTitle">Packet</span>
      <span id="packetMeta" class="meta"></span>
    </div>
    <pre id="compiledCode" class="code"></pre>
    <div id="contextBox" style="display:none;border-top:1px solid var(--border);background:#121722;padding:8px 14px;font-size:12px;">
      <details>
        <summary id="contextSummary" style="cursor:pointer;color:var(--accent);font-weight:600;"></summary>
        <div id="extBindings" style="margin:8px 0;color:var(--muted);"></div>
        <pre id="supportCode" class="code" style="max-height:200px;margin-top:6px;border:1px solid var(--border);border-radius:6px;"></pre>
      </details>
    </div>
  </section>

  <section id="candGrid" class="grid"></section>
</main>

<script>
const PACKETS = __PACKETS_JSON__;
const DIMS = [
  ["semantic_fit", "Semantic fit", "Names & structure match what the code does"],
  ["consistency", "Consistency", "Names used consistently & conventionally"],
  ["control_flow", "Control flow", "Clear control flow (penalize copied obfuscation)"],
  ["interface", "Interface", "Parameters, return value & external refs clear"],
  ["editability", "Editability", "Comfortable making a bug fix here"],
];
const STORAGE_KEY = "sourcemedic_blind_review::" + (PACKETS[0]?.packet || "empty") + "::" + PACKETS.length;

let state = { idx: 0, rater: "human-1", ratings: {} };
try {
  const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
  if (saved && typeof saved === "object") {
    state = { ...state, ...saved };
  }
} catch {}

const raterInput = document.getElementById("raterName");
raterInput.value = state.rater || "human-1";
raterInput.addEventListener("input", () => {
  state.rater = raterInput.value.trim() || "human-1";
  save();
});

function save() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch {}
}

function getCandRating(packetId, label, isNull) {
  if (!state.ratings[packetId]) state.ratings[packetId] = {};
  if (!state.ratings[packetId][label]) {
    state.ratings[packetId][label] = isNull
      ? { semantic_fit: 1, consistency: 1, control_flow: 1, interface: 1, editability: 1, misleading_name: 0 }
      : { semantic_fit: null, consistency: null, control_flow: null, interface: null, editability: null, misleading_name: 0 };
  }
  return state.ratings[packetId][label];
}

function isCandComplete(packetId, cand) {
  const r = state.ratings[packetId]?.[cand.label];
  if (!r) return cand.source === null;
  return DIMS.every(([k]) => Number.isInteger(r[k]) && r[k] >= 1 && r[k] <= 5);
}

function isPacketComplete(pkt) {
  return pkt.candidates.every(c => isCandComplete(pkt.packet, c));
}

function updateProgress() {
  let done = 0;
  for (const pkt of PACKETS) if (isPacketComplete(pkt)) done++;
  document.getElementById("progText").textContent = `${done} / ${PACKETS.length}`;
  document.getElementById("progBar").style.width = `${PACKETS.length ? (done / PACKETS.length) * 100 : 0}%`;

  const strip = document.getElementById("strip");
  strip.innerHTML = "";
  PACKETS.forEach((pkt, i) => {
    const b = document.createElement("button");
    b.className = "pdot" + (isPacketComplete(pkt) ? " done" : "") + (i === state.idx ? " current" : "");
    b.textContent = String(i + 1);
    b.title = pkt.packet;
    b.onclick = () => { state.idx = i; save(); render(); };
    strip.appendChild(b);
  });
}

function render() {
  const pkt = PACKETS[state.idx];
  if (!pkt) return;
  document.getElementById("packetTitle").textContent = `Packet ${state.idx + 1} of ${PACKETS.length} — ${pkt.packet}`;
  document.getElementById("packetMeta").textContent = `Language: ${pkt.language} · ${pkt.candidates.length} anonymous candidates`;
  document.getElementById("compiledCode").textContent = pkt.compiled_input || "";
  const ctxBox = document.getElementById("contextBox");
  const mc = pkt.model_context || null;
  if (mc && ((mc.external_bindings && mc.external_bindings.length) || (mc.support_units && mc.support_units.length))) {
    ctxBox.style.display = "block";
    const eb = mc.external_bindings || [];
    const su = mc.support_units || [];
    document.getElementById("contextSummary").textContent =
      `Model Context (${mc.contract || "linked"}): ${eb.length} external binding(s) locked verbatim · ${su.length} read-only support unit(s)`;
    document.getElementById("extBindings").innerHTML = eb.length
      ? `<b>External bindings (must keep exact emitted names):</b> <code>${eb.join(", ")}</code>`
      : `<b>External bindings:</b> none`;
    const spEl = document.getElementById("supportCode");
    if (su.length) {
      spEl.style.display = "block";
      spEl.textContent = su.join("\n\n// --- support unit ---\n");
    } else {
      spEl.style.display = "none";
    }
  } else {
    ctxBox.style.display = "none";
  }

  const grid = document.getElementById("candGrid");
  grid.innerHTML = "";

  for (const cand of pkt.candidates) {
    const isNull = cand.source === null;
    const r = getCandRating(pkt.packet, cand.label, isNull);
    const complete = isCandComplete(pkt.packet, cand);

    const card = document.createElement("div");
    card.className = "card" + (complete ? " complete" : "");

    const head = document.createElement("div");
    head.className = "card-head";
    const lbl = document.createElement("div");
    lbl.className = "cand-label";
    lbl.innerHTML = `Candidate ${cand.label} ${complete ? '<span class="badge" style="color:#7ee787;border-color:#2ea043;background:#162d1e">Rated</span>' : ''}`;
    head.appendChild(lbl);

    const qrow = document.createElement("div");
    qrow.className = "quick-row";
    qrow.innerHTML = `<span>All:</span>`;
    for (let v = 1; v <= 5; v++) {
      const qb = document.createElement("button");
      qb.textContent = String(v);
      qb.title = `Set all 5 dimensions for Candidate ${cand.label} to ${v}`;
      qb.onclick = () => {
        for (const [k] of DIMS) r[k] = v;
        save();
        render();
      };
      qrow.appendChild(qb);
    }
    head.appendChild(qrow);
    card.appendChild(head);

    if (isNull) {
      const u = document.createElement("div");
      u.className = "unusable";
      u.textContent = cand.note || "No usable output (auto-scored 1 across dimensions).";
      card.appendChild(u);
    } else {
      const pre = document.createElement("pre");
      pre.className = "code";
      pre.textContent = cand.source;
      card.appendChild(pre);
    }

    const rub = document.createElement("div");
    rub.className = "rubric";
    for (const [key, title, help] of DIMS) {
      const row = document.createElement("div");
      row.className = "dim-row";
      const left = document.createElement("div");
      left.innerHTML = `<span class="dim-name">${title}</span> <span class="dim-help" title="${help}">(?)</span>`;
      const pills = document.createElement("div");
      pills.className = "pills";
      for (let v = 1; v <= 5; v++) {
        const pb = document.createElement("button");
        pb.className = "pill" + (r[key] === v ? " active" : "");
        pb.textContent = String(v);
        pb.onclick = () => { r[key] = v; save(); render(); };
        pills.appendChild(pb);
      }
      row.appendChild(left);
      row.appendChild(pills);
      rub.appendChild(row);
    }

    const ml = document.createElement("div");
    ml.className = "mislead" + (r.misleading_name ? " flagged" : "");
    const mlLabel = document.createElement("label");
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = Boolean(r.misleading_name);
    cb.onchange = () => { r.misleading_name = cb.checked ? 1 : 0; save(); render(); };
    mlLabel.appendChild(cb);
    mlLabel.appendChild(document.createTextNode(" Misleading name (asserts something the code does not do)"));
    ml.appendChild(mlLabel);
    rub.appendChild(ml);

    card.appendChild(rub);
    grid.appendChild(card);
  }

  updateProgress();
}

document.getElementById("prevBtn").onclick = () => {
  state.idx = (state.idx - 1 + PACKETS.length) % PACKETS.length;
  save(); render();
};
document.getElementById("nextBtn").onclick = () => {
  state.idx = (state.idx + 1) % PACKETS.length;
  save(); render();
};
document.getElementById("nextUnratedBtn").onclick = () => {
  for (let offset = 1; offset <= PACKETS.length; offset++) {
    const i = (state.idx + offset) % PACKETS.length;
    if (!isPacketComplete(PACKETS[i])) { state.idx = i; save(); render(); return; }
  }
  alert("All packets are rated!");
};

document.getElementById("exportBtn").onclick = () => {
  const rater = (state.rater || "human-1").trim();
  const lines = [];
  let incomplete = 0;
  for (const pkt of PACKETS) {
    if (!isPacketComplete(pkt)) { incomplete++; continue; }
    const outRatings = {};
    for (const cand of pkt.candidates) {
      const r = getCandRating(pkt.packet, cand.label, cand.source === null);
      outRatings[cand.label] = {
        semantic_fit: r.semantic_fit,
        consistency: r.consistency,
        control_flow: r.control_flow,
        interface: r.interface,
        editability: r.editability,
        misleading_name: r.misleading_name ? 1 : 0,
      };
    }
    lines.push(JSON.stringify({ packet: pkt.packet, rater, kind: "human", ratings: outRatings }));
  }
  if (!lines.length) {
    alert("Rate at least one complete packet before exporting.");
    return;
  }
  if (incomplete > 0 && !confirm(`${incomplete} packet(s) are still incomplete. Export the ${lines.length} completed packet(s) anyway?`)) {
    return;
  }
  const blob = new Blob([lines.join("\n") + "\n"], { type: "application/x-ndjson" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `ratings-${rater}.jsonl`;
  a.click();
  URL.revokeObjectURL(a.href);
};

document.addEventListener("keydown", (e) => {
  if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA")) return;
  if (e.key === "ArrowLeft") document.getElementById("prevBtn").click();
  else if (e.key === "ArrowRight") document.getElementById("nextBtn").click();
});

render();
</script>
</body>
</html>
"""


def _load_compiled_context_index(cases_root: Path | None) -> dict[str, dict]:
    """Index model-visible compiled context (`external_bindings` + non-primary support units) by `primaryCode`.

    Never reads `key.private.json` or `authoredSource`, keeping the HTML viewer 100% blinded.
    """
    if not cases_root or not cases_root.exists():
        return {}
    by_primary: dict[str, dict] = {}
    for cases_file in sorted(cases_root.glob("oss-*/cases.jsonl")):
        try:
            for line in cases_file.read_text().split("\n"):
                if not line.strip():
                    continue
                c = json.loads(line)
                primary = (c.get("oracle") or {}).get("primaryCode")
                if not primary or primary in by_primary:
                    continue
                contract = c.get("contract") or "linked"
                u = (c.get("user") or {}).get(contract) or (c.get("user") or {}).get("linked") or (c.get("user") or {}).get("local") or {}
                ext = list(u.get("external_bindings") or [])
                support = [cu.get("code", "") for cu in (u.get("compiled_units") or []) if not cu.get("primary") and cu.get("code")]
                by_primary[primary] = {"contract": contract, "external_bindings": ext, "support_units": support}
        except Exception:
            continue
    return by_primary


def build_html(packets_dir: Path, output_html: Path, title: str, cases_root: Path | None = None) -> int:
    packets_path = packets_dir / "packets.jsonl"
    packets = [json.loads(line) for line in packets_path.read_text().split("\n") if line.strip()]
    ctx_idx = _load_compiled_context_index(cases_root)
    if ctx_idx:
        for p in packets:
            mc = ctx_idx.get(p.get("compiled_input", ""))
            if mc:
                p["model_context"] = mc
    # Escape </script> defensively so code literals inside candidates can never break the script tag.
    packets_json = json.dumps(packets, ensure_ascii=False).replace("</", "<\\/")
    html = HTML_TEMPLATE.replace("__TITLE__", title).replace("__PACKETS_JSON__", packets_json)
    output_html.parent.mkdir(parents=True, exist_ok=True)
    output_html.write_text(html)
    return len(packets)


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--packets", type=Path, required=True, help="Packet directory containing packets.jsonl")
    p.add_argument("--output", type=Path, default=None, help="Output HTML path (default: <packets>/review.html)")
    p.add_argument("--cases-root", type=Path, default=None, help="Optional directory containing oss-*/cases.jsonl to attach model-visible external_bindings and support units (still 100%% blinded)")
    p.add_argument("--title", default="SourceMedic Blinded Code Readability Review")
    args = p.parse_args()
    out = args.output or (args.packets / "review.html")
    n = build_html(args.packets, out, args.title, cases_root=args.cases_root)
    print(json.dumps({"packets": n, "html": str(out), "bytes": out.stat().st_size}))


if __name__ == "__main__":
    main()
