#!/usr/bin/env python3
"""Generate publication-grade README charts from Wide Bench (42-case 3-harness + 272-case normalized)."""
from __future__ import annotations

from collections import Counter
import json
from pathlib import Path
import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np

REPO = Path(__file__).resolve().parents[2]
WIDE_PATH = REPO / "benchmarks/results/wide-bench-v1-base-inkling-mini.json"
NORM_PATH = REPO / "benchmarks/results/wide-bench-normalized-272.json"
OUT_DIR = REPO / "docs/assets"
OUT_DIR.mkdir(parents=True, exist_ok=True)

plt.rcParams.update({
    "font.family": "DejaVu Sans",
    "font.size": 10,
    "axes.titlesize": 11.8,
    "axes.titleweight": "bold",
    "axes.edgecolor": "#cbd5e1",
    "axes.linewidth": 0.9,
    "axes.facecolor": "#ffffff",
    "figure.facecolor": "#ffffff",
    "xtick.color": "#334155",
    "ytick.color": "#334155",
    "text.color": "#0f172a",
    "grid.color": "#e2e8f0",
    "grid.linestyle": "--",
    "grid.linewidth": 0.7,
})

C_SM = "#0f766e"       # Deep teal (SourceMedic)
C_SM_LIGHT = "#14b8a6" # Lighter teal
C_OC = "#475569"       # Slate (opencode)
C_PI = "#d97706"       # Warm amber (pi)
C_NORM = "#2563eb"     # Clean blue (Layer-1 normalized)

wide = json.loads(WIDE_PATH.read_text(encoding="utf-8"))
norm = json.loads(NORM_PATH.read_text(encoding="utf-8"))

sm_ov = wide["summary"]["sourcemedic"]["overall"]
oc_ov = wide["summary"]["opencode"]["overall"]
pi_ov = wide["summary"]["pi"]["overall"]


def plot_wide_comparison() -> None:
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(14.4, 5.4), dpi=220, gridspec_kw={"width_ratios": [1.38, 1.0]})
    fig.suptitle(
        "Wide Bench Harness Comparison — Identical Base Inkling-2-Mini Model (Tinker)",
        fontsize=14,
        fontweight="bold",
        y=0.975,
        color="#0f172a",
    )
    fig.text(
        0.5,
        0.918,
        "42 stratified assets (20 web apps × 14 compiler/obfuscation profiles · 2,589 bindings · 215 mangled props) · upgraded ./tools/ for pi & opencode",
        ha="center",
        fontsize=9.2,
        color="#475569",
    )

    # --- Panel A: Overall Metrics ---
    metrics = [
        "Byte-Exact\nValid Map",
        "Grounded\nRenamed",
        "Verified\nSubtoken F1",
        "Exact\nMatch",
        "Mangled\nProp F1",
    ]
    sm_vals = [
        sm_ov["strict_valid_rate"] * 100,
        sm_ov["rename_coverage"] * 100,
        sm_ov["micro_verified_subtoken_f1"] * 100,
        sm_ov["exact_match"] * 100,
        sm_ov["micro_prop_subtoken_f1"] * 100,
    ]
    oc_vals = [
        oc_ov["strict_valid_rate"] * 100,
        oc_ov["rename_coverage"] * 100,
        oc_ov["micro_verified_subtoken_f1"] * 100,
        oc_ov["exact_match"] * 100,
        oc_ov["micro_prop_subtoken_f1"] * 100,
    ]
    pi_vals = [
        pi_ov["strict_valid_rate"] * 100,
        pi_ov["rename_coverage"] * 100,
        pi_ov["micro_verified_subtoken_f1"] * 100,
        pi_ov["exact_match"] * 100,
        pi_ov["micro_prop_subtoken_f1"] * 100,
    ]

    x = np.arange(len(metrics))
    w = 0.26
    b1 = ax1.bar(x - w, sm_vals, w, label="SourceMedic (ours)", color=C_SM, zorder=3)
    b2 = ax1.bar(x, oc_vals, w, label="opencode (tooled + isolated)", color=C_OC, zorder=3)
    b3 = ax1.bar(x + w, pi_vals, w, label="pi (tooled)", color=C_PI, zorder=3)

    for bars, col in ((b1, C_SM), (b2, "#334155"), (b3, "#b45309")):
        for bar in bars:
            v = bar.get_height()
            lbl = f"{v:.0f}%" if v == 100 else f"{v:.1f}%"
            ax1.text(
                bar.get_x() + bar.get_width() / 2,
                v + 1.5,
                lbl,
                ha="center",
                va="bottom",
                fontsize=7.1,
                color=col,
                fontweight="bold",
            )

    ax1.set_title("Overall Recovery & Reliability (42 Assets)", pad=10)
    ax1.set_xticks(x)
    ax1.set_xticklabels(metrics, fontsize=8.8)
    ax1.set_ylabel("Percentage (%)")
    ax1.set_ylim(0, 118)
    ax1.yaxis.grid(True, zorder=0)
    ax1.spines["top"].set_visible(False)
    ax1.spines["right"].set_visible(False)
    ax1.legend(loc="upper right", frameon=True, facecolor="#f8fafc", edgecolor="#e2e8f0", fontsize=8.0)

    # --- Panel B: Mean Prompt Tokens vs Verified Subtoken F1 (Efficiency Frontier) + Split Callout ---
    splits = ["v0", "dev-unseen", "v2-archetypes"]
    split_labels = ["v0 Core\n(17 assets)", "Dev Unseen\n(13 assets)", "v2 Multimodal\n(12 assets + UI)"]
    sm_tok = [wide["summary"]["sourcemedic"]["by_split"][s]["mean_prompt_tokens"] / 1000 for s in splits]
    oc_tok = [wide["summary"]["opencode"]["by_split"][s]["mean_prompt_tokens"] / 1000 for s in splits]
    pi_tok = [wide["summary"]["pi"]["by_split"][s]["mean_prompt_tokens"] / 1000 for s in splits]

    x2 = np.arange(len(splits))
    w2 = 0.25
    t1 = ax2.bar(x2 - w2, sm_tok, w2, label="SourceMedic", color=C_SM, zorder=3)
    t2 = ax2.bar(x2, oc_tok, w2, label="opencode", color=C_OC, zorder=3)
    t3 = ax2.bar(x2 + w2, pi_tok, w2, label="pi", color=C_PI, zorder=3)

    for bars, col in ((t1, C_SM), (t2, "#334155"), (t3, "#b45309")):
        for bar in bars:
            v = bar.get_height()
            ax2.text(
                bar.get_x() + bar.get_width() / 2,
                v + 8,
                f"{v:.0f}k",
                ha="center",
                va="bottom",
                fontsize=7.1,
                color=col,
                fontweight="bold",
            )

    ax2.set_title("Mean Prompt Tokens per Asset (Lower = Cheaper)", pad=10)
    ax2.set_xticks(x2)
    ax2.set_xticklabels(split_labels, fontsize=8.8)
    ax2.set_ylabel("Prompt Tokens (thousands)")
    ax2.set_ylim(0, 480)
    ax2.yaxis.grid(True, zorder=0)
    ax2.spines["top"].set_visible(False)
    ax2.spines["right"].set_visible(False)

    ax2.text(
        0.97,
        0.94,
        f"Overall avg prompt tokens:\nSourceMedic: {sm_ov['mean_prompt_tokens']/1000:.1f}k  (4.8× less than opencode)\npi: {pi_ov['mean_prompt_tokens']/1000:.1f}k · opencode: {oc_ov['mean_prompt_tokens']/1000:.1f}k",
        transform=ax2.transAxes,
        ha="right",
        va="top",
        fontsize=7.9,
        bbox=dict(boxstyle="round,pad=0.45", facecolor="#f0fdfa", edgecolor="#99f6e4", linewidth=1.0),
        color="#134e4a",
    )

    fig.tight_layout(rect=[0, 0.02, 1, 0.89])
    out = OUT_DIR / "harness-comparison.png"
    fig.savefig(out, dpi=220)
    plt.close(fig)
    print(f"Wrote {out}")


def plot_profile_breakdown() -> None:
    profile_meta = [
        ("obf_self_defend", "Obf: Self-Defending"),
        ("swc_es5", "SWC (ES5 Downlevel)"),
        ("obf_mangled_sa", "Obf: Mangled String Array"),
        ("obf_extreme", "Obf: Extreme (RC4+CFF+Dead)"),
        ("esbuild_es2015", "esbuild (ES2015)"),
        ("obf_rc4_split", "Obf: RC4 + Split Strings"),
        ("closure_simple", "Closure (SIMPLE)"),
        ("webpack5_mangle_exports", "Webpack 5 (Mangled Exports)"),
        ("terser_mangle_props", "Terser (Mangle Props)"),
        ("obf_string_array", "Obf: String Array"),
        ("terser_mangle", "Terser (Mangle)"),
        ("obf_cff_deadcode", "Obf: CFF + Dead Code"),
        ("closure_advanced", "Closure (ADVANCED)"),
        ("js_confuser", "js-confuser (Medium)"),
    ]

    labels = [m[1] for m in profile_meta]
    keys = [m[0] for m in profile_meta]
    sm_f1 = [wide["summary"]["sourcemedic"]["by_profile"][k]["micro_verified_subtoken_f1"] * 100 for k in keys]
    oc_f1 = [wide["summary"]["opencode"]["by_profile"][k]["micro_verified_subtoken_f1"] * 100 for k in keys]
    pi_f1 = [wide["summary"]["pi"]["by_profile"][k]["micro_verified_subtoken_f1"] * 100 for k in keys]
    sm_ok = [wide["summary"]["sourcemedic"]["by_profile"][k]["strict_valid_rate"] * 100 for k in keys]
    oc_ok = [wide["summary"]["opencode"]["by_profile"][k]["strict_valid_rate"] * 100 for k in keys]
    pi_ok = [wide["summary"]["pi"]["by_profile"][k]["strict_valid_rate"] * 100 for k in keys]

    fig, ax = plt.subplots(figsize=(13.0, 7.6), dpi=220)
    fig.suptitle(
        "Wide Bench Verified Subtoken F1 Across All 14 Compiler & Obfuscation Profiles",
        fontsize=13.8,
        fontweight="bold",
        y=0.975,
        color="#0f172a",
    )
    fig.text(
        0.5,
        0.935,
        "Identical base Inkling-2-Mini model · 3 stratified web apps per profile (42 assets total) · SourceMedic achieves 100% strict-valid maps on all 14/14 profiles",
        ha="center",
        fontsize=9.1,
        color="#475569",
    )

    y = np.arange(len(keys))[::-1]
    h = 0.255
    b1 = ax.barh(y + h, sm_f1, height=h, label="SourceMedic (100% strict-valid)", color=C_SM, zorder=3)
    b2 = ax.barh(y, oc_f1, height=h, label="opencode (85.7% strict-valid)", color=C_OC, zorder=3)
    b3 = ax.barh(y - h, pi_f1, height=h, label="pi (71.4% strict-valid)", color=C_PI, zorder=3)

    for bars, col, oks in ((b1, C_SM, sm_ok), (b2, "#334155", oc_ok), (b3, "#b45309", pi_ok)):
        for bar, ok_pct in zip(bars, oks):
            v = bar.get_height() if False else bar.get_width()
            suffix = "" if ok_pct == 100 else f"  ({ok_pct:.0f}% valid)"
            txt = f"{v:.1f}%{suffix}" if v > 0 else (f"0%{suffix}" if suffix else "0% (valid)")
            ax.text(
                v + 0.8,
                bar.get_y() + bar.get_height() / 2,
                txt,
                va="center",
                ha="left",
                fontsize=7.3,
                color=col,
                fontweight="bold" if col == C_SM else "normal",
            )

    ax.set_yticks(y)
    ax.set_yticklabels(labels, fontsize=9.2)
    ax.set_xlabel("Verified Subtoken F1 (%)")
    ax.set_xlim(0, 68)
    ax.xaxis.grid(True, zorder=0)
    ax.spines["top"].set_visible(False)
    ax.spines["right"].set_visible(False)
    ax.legend(loc="lower right", frameon=True, facecolor="#f8fafc", edgecolor="#e2e8f0", fontsize=8.8)

    fig.tight_layout(rect=[0, 0.01, 1, 0.915])
    out = OUT_DIR / "wide-bench-profiles.png"
    fig.savefig(out, dpi=220)
    plt.close(fig)
    print(f"Wrote {out}")


def plot_verification_and_coverage() -> None:
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(13.6, 4.9), dpi=220, gridspec_kw={"width_ratios": [1.05, 1.18]})
    fig.suptitle(
        "SourceMedic Verification Ratchet (42 Recovered) & 272-Asset Normalized Coverage",
        fontsize=13.8,
        fontweight="bold",
        y=0.975,
        color="#0f172a",
    )

    # --- Panel A: 5-Tier Verification Ratchet across 501 units ---
    tiers = Counter()
    repairs = 0
    whole_ok = 0
    sm_n = 0
    vs = wide.get("verification_summary")
    if vs:
        sm_n = int(vs.get("sourcemedic_assets") or 0)
        repairs = int(vs.get("repair_calls") or 0)
        whole_ok = int(vs.get("whole_file_rename_passed") or 0)
        for k, v in (vs.get("units") or {}).items():
            tiers[k] += int(v)
    else:
        for r in wide.get("rows") or []:
            if r["harness"] != "sourcemedic":
                continue
            sm_n += 1
            repairs += r.get("repair_calls") or 0
            if (r.get("verification") or {}).get("rename_check") == "passed":
                whole_ok += 1
            for k, v in (r.get("verification") or {}).get("units", {}).items():
                tiers[k] += v

    total_u = sum(tiers.values())
    order = [
        ("proven", "Proven (AST / Canonical)", "#0f766e"),
        ("tested", "Tested (Bubblewrap Diff)", "#14b8a6"),
        ("partial", "Partial (Stmt Merge)", "#3b82f6"),
        ("names_only", "Names Only (Salvaged)", "#f59e0b"),
        ("original", "Original (Safe Fallback)", "#94a3b8"),
    ]
    labels = [o[1] for o in order]
    counts = [tiers[o[0]] for o in order]
    pcts = [c / total_u * 100 for c in counts]
    colors = [o[2] for o in order]

    y = np.arange(len(order))[::-1]
    bars = ax1.barh(y, pcts, height=0.58, color=colors, zorder=3)
    for bar, c, p in zip(bars, counts, pcts):
        ax1.text(
            bar.get_width() + 1.5,
            bar.get_y() + bar.get_height() / 2,
            f"{p:.1f}%  ({c}/{total_u})",
            va="center",
            ha="left",
            fontsize=8.6,
            fontweight="bold",
            color="#1e293b",
        )

    ax1.set_yticks(y)
    ax1.set_yticklabels(labels, fontsize=8.9)
    ax1.set_xlim(0, 114)
    ax1.set_xlabel("Share of Restored Function Units (%)")
    ax1.set_title(f"5-Tier Verification Breakdown ({total_u} Units, {repairs} Repairs)", pad=10)
    ax1.xaxis.grid(True, zorder=0)
    ax1.spines["top"].set_visible(False)
    ax1.spines["right"].set_visible(False)

    verified_ct = tiers["proven"] + tiers["tested"] + tiers["partial"]
    ax1.text(
        0.97,
        0.10,
        f"{verified_ct / total_u * 100:.1f}% proven/tested/partial ({verified_ct}/{total_u})\n{whole_ok}/{sm_n} whole-file rename checks passed\n0 unverified rewrites shipped",
        transform=ax1.transAxes,
        ha="right",
        va="bottom",
        fontsize=8.2,
        bbox=dict(boxstyle="round,pad=0.45", facecolor="#f0fdfa", edgecolor="#99f6e4", linewidth=1.0),
        color="#134e4a",
    )

    # --- Panel B: 272-Case Layer-1 Normalized Grounded-Binding & Token Coverage by Group ---
    bp = norm["summary"]["sourcemedic-normalized"]["by_profile"]
    groups = [
        ("Minifiers\n(Terser/esbuild/SWC)", ["terser_mangle", "terser_mangle_props", "esbuild_es2015", "swc_es5"]),
        ("Closure &\nWebpack 5", ["closure_simple", "closure_advanced", "webpack5_mangle_exports"]),
        ("js-obfuscator\n(6 Profiles*)", ["obf_string_array", "obf_mangled_sa", "obf_rc4_split", "obf_cff_deadcode", "obf_self_defend", "obf_extreme"]),
        ("js-confuser\n(20 Apps)", ["js_confuser"]),
    ]

    glabels = [g[0] for g in groups]
    tok_cov = []
    gr_cov = []
    for _, plist in groups:
        n_assets = sum(bp[p]["assets"] for p in plist)
        tok_cov.append(sum(bp[p]["mean_token_coverage"] * bp[p]["assets"] for p in plist) / n_assets * 100)
        tot_g = sum(bp[p]["grounded_bindings"] for p in plist)
        tot_m = sum(bp[p]["mapped_grounded_rate"] * bp[p]["grounded_bindings"] for p in plist)
        gr_cov.append((tot_m / tot_g) * 100 if tot_g else 0)

    x = np.arange(len(groups))
    w = 0.34
    g1 = ax2.bar(x - w / 2, gr_cov, w, label="Grounded App Bindings Mapped", color=C_SM, zorder=3)
    g2 = ax2.bar(x + w / 2, tok_cov, w, label="Raw Shipped Tokens Mapped", color=C_NORM, zorder=3)

    for bars, col in ((g1, C_SM), (g2, "#1d4ed8")):
        for bar in bars:
            v = bar.get_height()
            ax2.text(
                bar.get_x() + bar.get_width() / 2,
                v + 1.8,
                f"{v:.1f}%",
                ha="center",
                va="bottom",
                fontsize=8.2,
                color=col,
                fontweight="bold",
            )

    ax2.set_title("Layer-1 Normalized Map Coverage (272/272 Strict Valid, 0 LLM)", pad=10)
    ax2.set_xticks(x)
    ax2.set_xticklabels(glabels, fontsize=8.4)
    ax2.set_ylabel("Coverage (%)")
    ax2.set_ylim(0, 130)
    ax2.set_yticks([0, 20, 40, 60, 80, 100])
    ax2.yaxis.grid(True, zorder=0)
    ax2.spines["top"].set_visible(False)
    ax2.spines["right"].set_visible(False)
    ax2.legend(loc="upper center", ncol=2, frameon=True, facecolor="#f8fafc", edgecolor="#e2e8f0", fontsize=8.0)

    fig.text(
        0.5,
        0.012,
        "*On js-obfuscator bundles (120 assets), unmapped raw tokens are removed decoder/CFF/dead-code wrappers; 95.4% of real app bindings remain mapped (97.7% overall across 17,402 bindings).",
        ha="center",
        fontsize=7.9,
        color="#64748b",
        style="italic",
    )

    fig.tight_layout(rect=[0, 0.04, 1, 0.92])
    out = OUT_DIR / "verification-and-coverage.png"
    fig.savefig(out, dpi=220)
    plt.close(fig)
    print(f"Wrote {out}")


if __name__ == "__main__":
    plot_wide_comparison()
    plot_profile_breakdown()
    plot_verification_and_coverage()
