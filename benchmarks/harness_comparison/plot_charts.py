#!/usr/bin/env python3
"""Generate publication-grade README charts from the harness comparison & normalized-33 results."""
from __future__ import annotations

from collections import Counter
import json
from pathlib import Path
import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np

REPO = Path(__file__).resolve().parents[2]
COMP_PATH = REPO / "benchmarks/results/harness-comparison-v0-base-inkling-mini.json"
NORM_PATH = REPO / "benchmarks/results/normalized-v0-r2-33.json"
OUT_DIR = REPO / "docs/assets"
OUT_DIR.mkdir(parents=True, exist_ok=True)

# Clean, modern styling that reads well on both light and dark GitHub themes
plt.rcParams.update({
    "font.family": "DejaVu Sans",
    "font.size": 10,
    "axes.titlesize": 12,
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
C_SM_LIGHT = "#14b8a6" # Lighter teal (SourceMedic secondary)
C_PI = "#d97706"       # Warm amber (pi)
C_OC = "#64748b"       # Cool slate (opencode)
C_NORM = "#3b82f6"     # Clean blue (Layer-1 normalized)

comp = json.loads(COMP_PATH.read_text(encoding="utf-8"))
norm = json.loads(NORM_PATH.read_text(encoding="utf-8"))

sm_ov = comp["summary"]["sourcemedic"]["overall"]
pi_ov = comp["summary"]["pi"]["overall"]
oc_ov = comp["summary"]["opencode"]["overall"]


def plot_harness_comparison() -> None:
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(13.2, 5.2), dpi=220, gridspec_kw={"width_ratios": [1.18, 1.0]})
    fig.suptitle(
        "Agentic Harness Comparison — Identical Base Inkling-2-Mini Model (Tinker)",
        fontsize=14,
        fontweight="bold",
        y=0.98,
        color="#0f172a",
    )
    fig.text(
        0.5,
        0.922,
        "4 web apps × 3 compiler profiles (12 scripts, 888 grounded bindings) · same JS + page HTML input · independent byte-level grader",
        ha="center",
        fontsize=9.5,
        color="#475569",
    )

    # --- Panel A: Overall Metrics ---
    metrics = [
        "Valid Map\n(Structural)",
        "Byte-Exact Map\n(0 Mismatches)",
        "Grounded\nRenamed",
        "Verified\nSubtoken F1",
    ]
    sm_vals = [
        sm_ov["structural_valid_rate"] * 100,
        sm_ov["strict_valid_rate"] * 100,
        sm_ov["rename_coverage"] * 100,
        sm_ov["micro_verified_subtoken_f1"] * 100,
    ]
    pi_vals = [
        pi_ov["structural_valid_rate"] * 100,
        pi_ov["strict_valid_rate"] * 100,
        pi_ov["rename_coverage"] * 100,
        pi_ov["micro_verified_subtoken_f1"] * 100,
    ]
    oc_vals = [
        oc_ov["structural_valid_rate"] * 100,
        oc_ov["strict_valid_rate"] * 100,
        oc_ov["rename_coverage"] * 100,
        oc_ov["micro_verified_subtoken_f1"] * 100,
    ]

    x = np.arange(len(metrics))
    w = 0.25
    b1 = ax1.bar(x - w, sm_vals, w, label="SourceMedic (ours)", color=C_SM, zorder=3, edgecolor="none")
    b2 = ax1.bar(x, pi_vals, w, label="pi (coding agent)", color=C_PI, zorder=3, edgecolor="none")
    b3 = ax1.bar(x + w, oc_vals, w, label="opencode (coding agent)", color=C_OC, zorder=3, edgecolor="none")

    # Show pi's unverified raw F1 (4.0%) as a faint hatched marker on the Verified F1 column
    pi_raw_f1 = pi_ov["micro_subtoken_f1"] * 100
    ax1.bar(
        [x[3]],
        [pi_raw_f1],
        w,
        color="none",
        edgecolor=C_PI,
        hatch="///",
        linewidth=1.1,
        zorder=2,
        label="pi unverified F1 (map failed strict check)",
    )

    for bars, col in ((b1, C_SM), (b2, "#b45309"), (b3, "#475569")):
        for idx, bar in enumerate(bars):
            v = bar.get_height()
            if col == "#b45309" and idx == 3:
                ax1.text(
                    bar.get_x() + bar.get_width() / 2 + 0.02,
                    pi_raw_f1 + 2.0,
                    f"0%\n({pi_raw_f1:.1f}%)",
                    ha="center",
                    va="bottom",
                    fontsize=7.2,
                    color="#b45309",
                    fontweight="bold",
                )
                continue
            label = f"{v:.0f}%" if v in (0, 100) else f"{v:.1f}%"
            ax1.text(
                bar.get_x() + bar.get_width() / 2,
                v + 1.5,
                label,
                ha="center",
                va="bottom",
                fontsize=8.2,
                color=col,
                fontweight="bold",
            )

    ax1.set_title("Overall Performance (12 Scripts)", pad=10)
    ax1.set_xticks(x)
    ax1.set_xticklabels(metrics, fontsize=9)
    ax1.set_ylabel("Percentage (%)")
    ax1.set_ylim(0, 116)
    ax1.yaxis.grid(True, zorder=0)
    ax1.spines["top"].set_visible(False)
    ax1.spines["right"].set_visible(False)
    ax1.legend(loc="upper right", frameon=True, facecolor="#f8fafc", edgecolor="#e2e8f0", fontsize=8.0)

    # --- Panel B: Verified Subtoken F1 & Rename Coverage by Compiler Profile ---
    profiles = ["minified", "compiled", "obfuscated"]
    plabels = ["Minified\n(Terser)", "Compiled\n(esbuild + Terser)", "Obfuscated\n(js-obfuscator)"]
    sm_ren = [comp["summary"]["sourcemedic"]["by_profile"][p]["rename_coverage"] * 100 for p in profiles]
    sm_f1 = [comp["summary"]["sourcemedic"]["by_profile"][p]["micro_verified_subtoken_f1"] * 100 for p in profiles]
    pi_f1 = [comp["summary"]["pi"]["by_profile"][p]["micro_subtoken_f1"] * 100 for p in profiles]
    oc_f1 = [comp["summary"]["opencode"]["by_profile"][p]["micro_subtoken_f1"] * 100 for p in profiles]

    x2 = np.arange(len(profiles))
    w2 = 0.21
    r1 = ax2.bar(x2 - 1.5 * w2, sm_ren, w2, label="SourceMedic: Grounded Renamed", color=C_SM_LIGHT, zorder=3)
    r2 = ax2.bar(x2 - 0.5 * w2, sm_f1, w2, label="SourceMedic: Verified F1", color=C_SM, zorder=3)
    r3 = ax2.bar(x2 + 0.5 * w2, pi_f1, w2, label="pi: Raw F1 (0% verified)", color=C_PI, alpha=0.85, zorder=3)
    r4 = ax2.bar(x2 + 1.5 * w2, oc_f1, w2, label="opencode: Raw F1", color=C_OC, alpha=0.85, zorder=3)

    for bars, col in ((r1, "#0d9488"), (r2, C_SM), (r3, "#b45309"), (r4, "#475569")):
        for bar in bars:
            v = bar.get_height()
            txt = f"{v:.1f}%" if v > 0 else "0%"
            ax2.text(
                bar.get_x() + bar.get_width() / 2,
                v + 1.4,
                txt,
                ha="center",
                va="bottom",
                fontsize=7.8,
                color=col,
                fontweight="bold",
            )

    ax2.set_title("Recovery Across Compiler Profiles", pad=10)
    ax2.set_xticks(x2)
    ax2.set_xticklabels(plabels, fontsize=9)
    ax2.set_ylabel("Percentage (%)")
    ax2.set_ylim(0, 90)
    ax2.yaxis.grid(True, zorder=0)
    ax2.spines["top"].set_visible(False)
    ax2.spines["right"].set_visible(False)
    ax2.legend(loc="upper center", ncol=2, frameon=True, facecolor="#f8fafc", edgecolor="#e2e8f0", fontsize=7.8)

    fig.tight_layout(rect=[0, 0.02, 1, 0.89])
    out = OUT_DIR / "harness-comparison.png"
    fig.savefig(out, dpi=220)
    plt.close(fig)
    print(f"Wrote {out}")


def plot_verification_and_coverage() -> None:
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(13.2, 4.6), dpi=220, gridspec_kw={"width_ratios": [1.05, 1.15]})
    fig.suptitle(
        "SourceMedic Verification Ratchet & Byte-Exact Map Coverage",
        fontsize=14,
        fontweight="bold",
        y=0.98,
        color="#0f172a",
    )

    # --- Panel A: 5-Tier Verification Ratchet across 145 units ---
    tiers = Counter()
    repairs = 0
    for r in comp["rows"]:
        if r["harness"] != "sourcemedic":
            continue
        repairs += r.get("repair_calls") or 0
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
            fontsize=8.8,
            fontweight="bold",
            color="#1e293b",
        )

    ax1.set_yticks(y)
    ax1.set_yticklabels(labels, fontsize=9)
    ax1.set_xlim(0, 118)
    ax1.set_xlabel("Share of Restored Function Units (%)")
    ax1.set_title(f"5-Tier Verification Breakdown ({total_u} Units, {repairs} Repair Turns)", pad=10)
    ax1.xaxis.grid(True, zorder=0)
    ax1.spines["top"].set_visible(False)
    ax1.spines["right"].set_visible(False)

    proven_tested_pct = (tiers["proven"] + tiers["tested"]) / total_u * 100
    ax1.text(
        0.97,
        0.12,
        f"95.9% proven + tested ({tiers['proven'] + tiers['tested']}/{total_u})\n12/12 whole-file rename checks passed\n0 unverified rewrites shipped",
        transform=ax1.transAxes,
        ha="right",
        va="bottom",
        fontsize=8.4,
        bbox=dict(boxstyle="round,pad=0.45", facecolor="#f0fdfa", edgecolor="#99f6e4", linewidth=1.0),
        color="#134e4a",
    )

    # --- Panel B: Byte-Exact Map Coverage (Tokens & Identifiers) ---
    profiles = ["minified", "compiled", "obfuscated"]
    plabels = ["Minified\n(Terser)", "Compiled\n(esbuild+Terser)", "Obfuscated*\n(js-obfuscator)"]

    rec_tok = [comp["summary"]["sourcemedic"]["by_profile"][p]["mean_token_coverage"] * 100 for p in profiles]
    rec_id = [comp["summary"]["sourcemedic"]["by_profile"][p]["mean_identifier_coverage"] * 100 for p in profiles]
    norm_tok = [norm["summary"]["sourcemedic-normalized"]["by_profile"][p]["mean_token_coverage"] * 100 for p in profiles]
    norm_id = [norm["summary"]["sourcemedic-normalized"]["by_profile"][p]["mean_identifier_coverage"] * 100 for p in profiles]

    x = np.arange(len(profiles))
    w = 0.205
    g1 = ax2.bar(x - 1.5 * w, rec_tok, w, label="Recovered: Tokens (base Inkling-2-Mini)", color=C_SM, zorder=3)
    g2 = ax2.bar(x - 0.5 * w, rec_id, w, label="Recovered: Identifiers (base Inkling-2-Mini)", color=C_SM_LIGHT, zorder=3)
    g3 = ax2.bar(x + 0.5 * w, norm_tok, w, label="Normalized: Tokens (0 LLM, 33 scripts)", color=C_NORM, zorder=3)
    g4 = ax2.bar(x + 1.5 * w, norm_id, w, label="Normalized: Identifiers (0 LLM, 33 scripts)", color="#93c5fd", zorder=3)

    for b_idx, (bars, col) in enumerate(((g1, C_SM), (g2, "#0d9488"), (g3, "#1d4ed8"), (g4, "#2563eb"))):
        for bar in bars:
            v = bar.get_height()
            dy = 1.6 if b_idx % 2 == 0 else 5.2
            ax2.text(
                bar.get_x() + bar.get_width() / 2,
                v + dy,
                f"{v:.1f}%",
                ha="center",
                va="bottom",
                fontsize=7.3,
                color=col,
                fontweight="bold",
            )

    ax2.set_title("Byte-Exact Source Map Coverage (100% Strict Valid)", pad=10)
    ax2.set_xticks(x)
    ax2.set_xticklabels(plabels, fontsize=9)
    ax2.set_ylabel("Shipped Coverage (%)")
    ax2.set_ylim(0, 138)
    ax2.set_yticks([0, 20, 40, 60, 80, 100])
    ax2.yaxis.grid(True, zorder=0)
    ax2.spines["top"].set_visible(False)
    ax2.spines["right"].set_visible(False)
    ax2.legend(loc="upper center", ncol=2, frameon=True, facecolor="#f8fafc", edgecolor="#e2e8f0", fontsize=7.4)

    fig.text(
        0.5,
        0.012,
        "*On obfuscated scripts, unmapped bytes are removed string-array/decoder scaffolding (100% of grounded app bindings remain mapped in normalized mode; 83.2% in recovered mode).",
        ha="center",
        fontsize=8.0,
        color="#64748b",
        style="italic",
    )

    fig.tight_layout(rect=[0, 0.04, 1, 0.92])
    out = OUT_DIR / "verification-and-coverage.png"
    fig.savefig(out, dpi=220)
    plt.close(fig)
    print(f"Wrote {out}")


if __name__ == "__main__":
    plot_harness_comparison()
    plot_verification_and_coverage()
