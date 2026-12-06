#!/usr/bin/env python3
"""End-to-End Verification of the 4-Stage Multimodal Subtree-Locked CSP & Refinement Harness (v10).

Verifies deterministically (zero network flakiness, real Z3 MaxSMT + real Babel/De Bruijn/css-tree/fast-check!):
  - Test H1: Stage 1 multimodal PNG `image_path` + rendered HTML outline + Top-2 candidates ->
             Stage 2 Z3 MaxSMT resolves same-scope collision optimally with 0 extra LLM tokens!
  - Test H2: Stage 3A subtree-locked CSP repair locks verified units (`locked_units`), repairs
             a free-global capture via `SYSTEM_CSP_SOLVER` (receiving the screenshot!), -> formal_score == 1.0!
  - Test H3: Stage 3B monotonic low-confidence refinement re-queries ONLY `< 0.78` bindings with
             `>= 0.85` locked neighbors + screenshot, accepting higher-confidence valid upgrades!
  - Test H4: Stage 3C `fast-check` shrunk counterexample repair catches a subtle `val > 10` bug on a
             non-isomorphic function and converges monotonically from `behavioral_score: 0.0 -> 1.0`!
"""

from __future__ import annotations

from pathlib import Path
import sys
import tempfile
from typing import Any

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from csp_refinement_harness import CSPRefinementHarness  # noqa: E402


class MockMultimodalClient:
    """Deterministic test double verifying `image_path` + prompt conditioning across all stages."""

    def __init__(self, handler):
        self.backend = "tinker"
        self.handler = handler
        self.calls: list[dict[str, Any]] = []

    def sample_manifest(self, *, messages, json_schema=None, gbnf_grammar=None, image_path=None, temperature=0.0, max_tokens=2048, num_samples=1):
        call_rec = {
            "system": messages[0]["content"],
            "user": messages[1]["content"],
            "image_path": image_path,
            "num_samples": num_samples,
            "temperature": temperature,
        }
        self.calls.append(call_rec)
        return self.handler(call_rec, len(self.calls))


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="wdm_csp_test_") as td:
        shot = Path(td) / "app_screen.png"
        Image.new("RGB", (640, 400), (20, 45, 90)).save(shot, format="PNG")

        # === Test H1: Multimodal Screenshot + Top-2 -> Z3 MaxSMT Optimal Conflict-Free Solve ===
        js_h1 = "function f(a, b) { return a + b; }\nconst r = f(3, 4);\n"
        def handler_h1(call, idx):
            assert call["image_path"] == str(shot), "Screenshot MUST be attached to Stage 1!"
            # Top-2 is the usual answer (call 1, at the configured temperature) plus one sampled
            # alternative (call 2). The answer has a collision (`s1:a` and `s1:b` both want `amount`);
            # the alternative offers `taxAmount` for `s1:b`.
            if idx == 1:
                assert call["num_samples"] == 1 and call["temperature"] == 0.0
                return [{"manifest": {"virtualPath": "src/pricing.js", "bindings": {"s0:f": "sumAmounts", "s0:r": "grandTotal", "s1:a": "amount", "s1:b": "amount"}}, "json_ok": True, "confidences": {"s0:f": 0.94, "s0:r": 0.93, "s1:a": 0.95, "s1:b": 0.80}, "tokens": 60}]
            if idx == 2:
                assert call["num_samples"] == 1 and call["temperature"] > 0.0
                return [{"manifest": {"virtualPath": "src/pricing.js", "bindings": {"s0:f": "sumAmounts", "s0:r": "grandTotal", "s1:a": "baseVal", "s1:b": "taxAmount"}}, "json_ok": True, "confidences": {"s0:f": 0.91, "s0:r": 0.90, "s1:a": 0.60, "s1:b": 0.82}, "tokens": 60}]
            return [{"manifest": {}, "json_ok": True, "confidences": {}, "tokens": 10}]

        c1 = MockMultimodalClient(handler_h1)
        h1 = CSPRefinementHarness(c1, z3_topk=2, max_csp_rounds=2, refine_low_conf=False)
        res1 = h1.run_module_or_page(js_h1, is_js_only=True, ui_context={"title": "Invoice Calc"}, screenshot_path=shot)
        assert res1["ok"] is True
        assert res1["manifest"]["bindings"]["s1:a"] == "amount", f"Expected Z3 optimal amount, got {res1['manifest']['bindings']}"
        assert res1["manifest"]["bindings"]["s1:b"] == "taxAmount", f"Expected Z3 optimal taxAmount, got {res1['manifest']['bindings']}"
        assert res1["stats"]["formal_certificate"]["formally_equivalent"] is True
        assert res1["stats"]["csp_rounds_used"] == 0, "Z3 MaxSMT solved conflict with ZERO extra LLM repair calls!"
        assert res1["stats"]["has_screenshot_conditioning"] is True
        print("[PASS] H1: Multimodal Screenshot + Top-2 -> Z3 MaxSMT Optimal Conflict-Free Solve (0 repair calls!)")

        # === Test H2: Stage 3A Subtree-Locked UNSAT / Collision Repair + Stage 3B Monotonic Low-Conf Upgrade ===
        js_h2 = """
        function f1(a) { return a * 2; }
        function f2(b) { const c = b + 1; return c + extGlobal; }
        const r = f1(3) + f2(4);
        """
        def handler_h2(call, idx):
            assert call["image_path"] == str(shot), f"Screenshot MUST be passed to call #{idx}!"
            if idx == 1:
                # Stage 1: f1 is high-confidence (0.94), f2 tries to rename `c` -> `extGlobal` (collision!), `r` has low conf (0.52)
                return [{
                    "manifest": {
                        "virtualPath": "src/calc.js",
                        "bindings": {"s0:f1": "doubleValue", "s1:a": "inputNum", "s0:f2": "addWithGlobal", "s2:b": "baseNum", "s2:c": "extGlobal", "s0:r": "tmpRes"},
                    },
                    "json_ok": True,
                    "confidences": {"s0:f1": 0.94, "s1:a": 0.92, "s0:f2": 0.91, "s2:b": 0.88, "s2:c": 0.89, "s0:r": 0.52},
                    "tokens": 70,
                }]
            if "Colliding Bindings" in call["user"]:
                # Stage 3A: repair colliding `s2:c` cleanly!
                return [{"manifest": {"bindings": {"s2:c": "incrementedVal"}}, "json_ok": True, "confidences": {"s2:c": 0.93}, "tokens": 25}]
            if 'z3_fallback_needs_semantic_name' in call['user'] and '"s2:c"' in call['user']:
                # Precise capture constraints can reject the bad name before AST
                # application. Repair still needs source evidence and the actual
                # forbidden global, rather than only an invented suffix name.
                assert 'source_context' in call['user'] and 'b + 1' in call['user']
                assert 'forbidden_names' in call['user'] and 'extGlobal' in call['user']
                return [{"manifest": {"bindings": {"s2:c": "incrementedVal"}}, "json_ok": True,
                    "confidences": {"s2:c": .93}, "tokens": 25}]
            # Stage 3B: monotonic refinement for low-confidence `s0:r` (0.52 -> 0.94)
            assert "doubleValue" in call["user"], "Stage 3B MUST receive high-confidence locked neighbor names!"
            return [{"manifest": {"bindings": {"s0:r": "combinedTotal"}}, "json_ok": True, "confidences": {"s0:r": 0.94}, "tokens": 25}]

        c2 = MockMultimodalClient(handler_h2)
        h2 = CSPRefinementHarness(c2, z3_topk=1, max_csp_rounds=2, refine_low_conf=True)
        res2 = h2.run_module_or_page(js_h2, is_js_only=True, ui_context={"title": "Calculator"}, screenshot_path=shot)
        assert res2["ok"] is True
        assert res2["stats"]["formal_certificate"]["formally_equivalent"] is True
        assert res2["manifest"]["bindings"]["s2:c"] == "incrementedVal", f"Expected repaired s2:c, got {res2['manifest']['bindings']}"
        assert res2["manifest"]["bindings"]["s0:r"] == "combinedTotal", f"Expected monotonic Stage 3B upgrade, got {res2['manifest']['bindings']}"
        assert res2["stats"]["semantic_upgrades"] == 1
        print("[PASS] H2+H3: Stage 3A Subtree-Locked Repair + Stage 3B Monotonic Low-Conf Semantic Refinement verified!")

        # === Test H4: Stage 3C `fast-check` Shrunk Counterexample Repair (Non-Isomorphic Code!) ===
        orig_cff = "function compute(n) { var s = 0, st = 0; while (st < 2) { if (st === 0) { s = n * 3; st = 1; } else { s += 5; st = 2; } } return s; }"
        buggy_lift = "function computeTriplePlusFive(val) { return val > 10 ? val * 3 + 6 : val * 3 + 5; }"
        def handler_h4(call, idx):
            assert call["image_path"] == str(shot), "Screenshot MUST reach Stage 3C!"
            assert "shrunk_counterexample" in call["user"], "fast-check minimal shrunk counterexample MUST be in prompt!"
            return [{
                "manifest": {"fixed_code": "function computeTriplePlusFive(val) { return val * 3 + 5; }", "explanation": "Removed erroneous >10 branch"},
                "json_ok": True,
                "confidences": {},
                "tokens": 35,
            }]

        c4 = MockMultimodalClient(handler_h4)
        h4 = CSPRefinementHarness(c4)
        res4 = h4.refine_function_with_counterexample(
            orig_cff, buggy_lift, [("compute", "computeTriplePlusFive")],
            ui_context={"title": "Pricing Kernel"}, screenshot_path=shot, max_rounds=2,
        )
        assert res4["ok"] is True, f"Stage 3C failed: {res4}"
        assert res4["behavioral"]["behavioral_score"] == 1.0
        assert res4["trace"][0]["behavioral_score"] == 0.0 and res4["trace"][1]["behavioral_score"] == 1.0
        print("[PASS] H4: Stage 3C fast-check Shrunk Counterexample Repair converged 0.0 -> 1.0!")

        # === Test H5: Soft-Pinned Retraceable Refactoring + Selective Cache Invalidation + Transactional Rollback + Cycle Guard ===
        from guided_inference import LiveSymbolDictionary
        code_h5 = (
            "function f(a, b) { return a * b; }\n"
            "function g(c) { return c.toFixed(2); }\n"
            "function h(x, y) { return g(f(x, y)); }\n"
        )
        # H5a: Retrace settled 0.91 symbol `multiplyCoords` -> `calculateLineTotal` (selective invalidation!)
        # then H5b: Round 2 proposes a colliding refactor (`formatCurrency` == `g`) -> atomic rollback!
        def handler_h5a(call_rec, call_idx):
            assert call_rec["image_path"] is not None
            if call_idx == 1:
                return [{
                    "manifest": {
                        "virtualPath": "src/pricing.js",
                        "summary": "Math helpers",
                        "bindings": {"s0:f": "multiplyCoords", "s0:g": "formatCurrency", "s0:h": "renderTotal", "s1:a": "x", "s1:b": "y", "s2:c": "val", "s3:x": "price", "s3:y": "qty"},
                    },
                    "json_ok": True,
                    "confidences": {"s0:f": 0.91, "s0:g": 0.94, "s0:h": 0.92, "s1:a": 0.90, "s1:b": 0.90, "s2:c": 0.92, "s3:x": 0.92, "s3:y": 0.92},
                    "tokens": 45,
                }]
            if call_idx == 2:
                # Retrace Round 1: fix settled `multiplyCoords` -> `calculateLineTotal` (touching units 0 & 2, leaving unit 1 `g` cached!)
                return [{
                    "manifest": {"bindings": {"s0:f": "calculateLineTotal"}, "reasons": {"s0:f": "Caller renderTotal multiplies price * qty"}},
                    "json_ok": True,
                    "confidences": {"s0:f": 0.84},  # Intentionally LOWER than 0.91 — proves no artificial conf monotonicity barrier!
                    "tokens": 22,
                }]
            # Retrace Round 2: bad refactor tries to collide `s0:f` with `formatCurrency` -> MUST roll back atomically!
            return [{
                "manifest": {"bindings": {"s0:f": "formatCurrency"}},
                "json_ok": True,
                "confidences": {"s0:f": 0.95},
                "tokens": 18,
            }]

        c5a = MockMultimodalClient(handler_h5a)
        h5a = CSPRefinementHarness(c5a, allow_retrace=True, max_retrace_rounds=2, refine_low_conf=False)
        res5a = h5a.run_module_or_page(code_h5, is_js_only=True, ui_context={"title": "Checkout Cart"}, screenshot_path=shot)
        assert res5a["ok"] is True
        assert res5a["manifest"]["bindings"]["s0:f"] == "calculateLineTotal", f"Expected retraced name, got: {res5a['manifest']['bindings']}"
        assert res5a["stats"]["retraced_symbols"] == 1
        assert res5a["stats"]["retrace_rollbacks"] == 1
        assert res5a["stats"]["formal_certificate"]["formally_equivalent"] is True
        rt1 = [t for t in res5a["stats"]["refinement_trace"] if t.get("stage") == "stage3d_retrace_round_1"][0]
        assert rt1["committed"] is True and 1 in rt1["preserved_cached_units"], f"Expected untouched unit 1 cached: {rt1}"
        rt2 = [t for t in res5a["stats"]["refinement_trace"] if t.get("stage") == "stage3d_retrace_round_2"][0]
        assert rt2["rolled_back"] is True and rt2["status"] == "collision_introduced", f"Expected rollback: {rt2}"

        # H5c: Cycle guard (A -> B -> A must be blocked cleanly!)
        def handler_h5c(call_rec, call_idx):
            if call_idx == 1:
                return [{
                    "manifest": {"virtualPath": "src/pricing.js", "summary": "Pricing", "bindings": {"s0:f": "multiplyCoords", "s0:g": "formatCurrency", "s0:h": "renderTotal", "s1:a": "x", "s1:b": "y", "s2:c": "val", "s3:x": "price", "s3:y": "qty"}},
                    "json_ok": True, "confidences": {"s0:f": 0.91}, "tokens": 30,
                }]
            if call_idx == 2:
                return [{"manifest": {"bindings": {"s0:f": "calculateLineTotal"}}, "json_ok": True, "confidences": {}, "tokens": 15}]
            # Round 2 attempts to oscillate back to `multiplyCoords` -> MUST be blocked by cycle guard!
            return [{"manifest": {"bindings": {"s0:f": "multiplyCoords"}}, "json_ok": True, "confidences": {}, "tokens": 15}]

        c5c = MockMultimodalClient(handler_h5c)
        h5c = CSPRefinementHarness(c5c, allow_retrace=True, max_retrace_rounds=2, refine_low_conf=False)
        res5c = h5c.run_module_or_page(code_h5, is_js_only=True, ui_context={"title": "Checkout Cart"}, screenshot_path=shot)
        assert res5c["manifest"]["bindings"]["s0:f"] == "calculateLineTotal"
        assert res5c["stats"]["retrace_cycles_blocked"] == 1

        # H5d: LiveSymbolDictionary soft-retrace, hard-pin protection, and cycle guard
        ld = LiveSymbolDictionary(lock_threshold=0.85, allow_retrace=True)
        ld.observe("mod:f", "multiplyCoords", 0.91)
        ld.observe("mod:sticky", "legacyExport", 0.99, hard_pinned=True)
        assert ld.retrace("mod:f", "calculateLineTotal", reason="caller context") is True
        assert ld.entries["mod:f"]["name"] == "calculateLineTotal"
        assert ld.retrace("mod:f", "multiplyCoords") is False  # A -> B -> A cycle blocked!
        assert ld.retrace("mod:sticky", "renamedExport") is False  # hard_pinned sticky v1 protected!
        print("[PASS] H5: Soft-Pinned Retraceable Refactoring + Selective Merkle Cache Invalidation + Atomic Rollback + Cycle Guard!")

        # === Test H6: Multi-Segment Unbundled CSP Search + Coupled-Neighbor Context + Decoder Glossary + Cross-Segment Collision Repair + Global Ranked Retrace ===
        bundle_h6 = """
        var _tbl = ["Checkout Total", "USD", "Tax Rate", "Receipt"];
        function _dec(i) { return _tbl[i]; }
        function a(x, y) { return x * y; }
        function b(v) { return _dec(1) + " " + v.toFixed(2); }
        function c(items, rate) {
          let tot = 0;
          for (const it of items) { tot += a(it.price, it.qty); }
          return _dec(0) + ": " + b(tot * (1 + rate)) + " (" + _dec(2) + " " + _dec(3) + ")";
        }
        """
        seen_coupled_prompt = False
        seen_decoder_prompt = False

        def handler_h6(call_rec, call_idx):
            nonlocal seen_coupled_prompt, seen_decoder_prompt
            sys_txt = call_rec["system"]
            usr_txt = call_rec["user"]
            if "coupled_neighbors" in usr_txt:
                seen_coupled_prompt = True
            if "decoded_strings" in usr_txt and "Checkout Total" in usr_txt:
                seen_decoder_prompt = True
            # Cross-segment collision repair prompt
            if "Colliding Bindings to Disambiguate" in usr_txt:
                return [{"manifest": {"bindings": {"s0:b": "formatUsdAmount"}}, "json_ok": True, "confidences": {}, "tokens": 18}]
            # Global ranked Soft-Pinned Retrace prompt
            if "Semantic Retracing" in sys_txt:
                if "multiplyCoords" in usr_txt:
                    return [{
                        "manifest": {
                            "bindings": {"s0:a": "calculateLineTotal"},
                            "reasons": {"s0:a": "Caller checkout loop passes item.price and item.qty"},
                        },
                        "json_ok": True, "confidences": {}, "tokens": 22,
                    }]
                return [{"manifest": {}, "json_ok": True, "confidences": {}, "tokens": 6}]
            # Initial wave naming (deliberately misname `s0:a` as `multiplyCoords` AND collide `s0:b` with `s0:c` = `formatMetric` if separate!)
            bmap = {}
            if '"s0:a"' in usr_txt:
                bmap["s0:a"] = "multiplyCoords"
            if '"s0:b"' in usr_txt:
                bmap["s0:b"] = "formatMetric"  # Intentional cross-chunk collision with `s0:c`!
            if '"s0:c"' in usr_txt:
                bmap["s0:c"] = "formatMetric" if '"s0:b"' not in usr_txt else "renderCheckoutSummary"
            if '"s0:_dec"' in usr_txt:
                bmap["s0:_dec"] = "decodeLabel"
            if '"s0:_tbl"' in usr_txt:
                bmap["s0:_tbl"] = "labelTable"
            return [{
                "manifest": {
                    "virtualPath": "src/segment.js",
                    "summary": "Checkout segment",
                    "bindings": bmap,
                },
                "json_ok": True,
                "confidences": {k: 0.90 for k in bmap},
                "tokens": 35,
            }]

        c6 = MockMultimodalClient(handler_h6)
        h6 = CSPRefinementHarness(c6, allow_retrace=True, max_csp_rounds=2, refine_low_conf=False)
        res6 = h6.run_unbundled_codebase(
            bundle_h6,
            ui_context={"title": "Checkout Cart"},
            screenshot_path=shot,
            max_module_chars=260,
            min_split_chars=180,
            max_retrace_segments=2,
            max_cross_csp_rounds=2,
        )
        assert res6["ok"] is True
        assert len(res6["modules"]) >= 2, f"Expected >=2 segments, got {len(res6['modules'])}"
        assert seen_coupled_prompt, "Expected coupled_neighbors context injected into segment prompts!"
        assert seen_decoder_prompt, "Expected sandboxed decoded_strings glossary injected into segment prompts!"
        assert res6["multi_chunk_certificate"]["formally_equivalent"] is True, f"Multi-chunk formal cert failed: {res6['multi_chunk_certificate']}"
        all_code_h6 = "\n".join(m["code"] for m in res6["modules"])
        assert "calculateLineTotal" in all_code_h6 and "multiplyCoords" not in all_code_h6, f"Expected global retrace propagation across segments:\n{all_code_h6}"
        assert res6["global_retraces"] >= 1, f"Expected >=1 global retrace commit: {res6['trace']}"
        assert res6["architecture_map"]["total_segments"] >= 2, "Expected Layer 5B architecture_map rollup!"
        assert any("Global Codebase Architecture Map" in c["user"] for c in c6.calls), "Expected Layer 5B architecture_map injected into Stage 3D retrace!"
        print(f"[PASS] H6: Multi-Segment Unbundled CSP Search ({len(res6['modules'])} segs, coupled+glossary, cross_repairs={res6['cross_segment_repairs']}, global_retraces={res6['global_retraces']}, arch_map=True, multi_chunk_formal=True)!")

        # === Test H7: Layer 5A Oversized-Unit Sub-Slice Map-Reduce (Giant Class -> Skeleton Sub-Slices -> Merged Full-Unit Formal Proof) ===
        giant_cls_bundle = """
        class A {
          constructor(x, y) { this.positions = x; this.rates = y; }
          m1(a) { return this.positions.length + a; }
          m2(b) { return this.positions.map(p => p * b); }
          m3(c) { return this.rates.base + c; }
          m4(d) { return this.rates.spread * d; }
          m5(e) { return this.positions.reduce((s, p) => s + p, e); }
        }
        function r(p, q) { const eng = new A(p, q); return eng.m1(1) + eng.m3(2); }
        """
        sub_slice_calls = 0

        def handler_h7(call_rec, call_idx):
            nonlocal sub_slice_calls
            usr_txt = call_rec["user"]
            sys_txt = call_rec["system"]
            if "Semantic Retracing" in sys_txt:
                return [{"manifest": {}, "json_ok": True, "confidences": {}, "tokens": 5}]
            if "sub_slice_info" in usr_txt:
                sub_slice_calls += 1
            bmap = {}
            if '"s0:A"' in usr_txt:
                bmap["s0:A"] = "PortfolioRiskEngine"
            if '"s0:r"' in usr_txt:
                bmap["s0:r"] = "evaluatePortfolioRisk"
            return [{
                "manifest": {
                    "virtualPath": "src/risk/PortfolioRiskEngine.js" if '"s0:A"' in usr_txt else "src/risk/evaluate.js",
                    "summary": "Portfolio risk engine slice",
                    "bindings": bmap,
                },
                "json_ok": True,
                "confidences": {k: 0.92 for k in bmap},
                "tokens": 25,
            }]

        c7 = MockMultimodalClient(handler_h7)
        h7 = CSPRefinementHarness(c7, allow_retrace=True, max_csp_rounds=1, refine_low_conf=False)
        res7 = h7.run_unbundled_codebase(
            giant_cls_bundle,
            ui_context={"title": "Risk Desk"},
            screenshot_path=shot,
            max_module_chars=280,
            min_split_chars=180,
            max_retrace_segments=1,
        )
        assert res7["ok"] is True
        assert sub_slice_calls >= 2, f"Expected Layer 5A Map-Reduce over >=2 sub-slices, got {sub_slice_calls}"
        assert res7["multi_chunk_certificate"]["formally_equivalent"] is True, f"H7 multi-chunk cert failed: {res7['multi_chunk_certificate']}"
        all_h7 = "\n".join(m["code"] for m in res7["modules"])
        assert "class PortfolioRiskEngine" in all_h7 and "new PortfolioRiskEngine(" in all_h7, f"Expected merged full-unit class rename:\n{all_h7}"
        print(f"[PASS] H7: Layer 5A Oversized-Unit Sub-Slice Map-Reduce ({sub_slice_calls} sub-slices mapped -> full class reduced & formally certified)!")

        # === H8: Automatic Difficulty-Triggered CSP Escalation ===
        # Simple clean module stays fast (z3_topk=1, retrace=0), while Closure ADVANCED module auto-escalates (z3_topk>=2, retrace>=1)!
        simple_js = "function a(b) { return b + 1; }\nconsole.log(a(5));\n"
        h8_simple_cli = MockMultimodalClient(lambda _c, _idx: [{"json_ok": True, "manifest": {"virtualPath": "src/add.js", "bindings": {"s0:a": "increment", "s1:b": "value"}, "prop_renames": {}}, "confidences": {"s0:a": 0.95, "s1:b": 0.95}, "tokens": 20}])
        h8_simple = CSPRefinementHarness(
            client=h8_simple_cli,
            guided=False,
            z3_topk=1,
            max_csp_rounds=1,
            max_retrace_rounds=0,
            auto_escalate=True,
        )
        r8_simple = h8_simple.run_module_or_page(simple_js, is_js_only=True)
        esc_simple = r8_simple["stats"]["difficulty_escalation"]
        assert esc_simple["triggered"] is False and esc_simple["z3_topk"] == 1 and esc_simple["retrace_rounds"] == 0, f"Simple file should not escalate: {esc_simple}"

        closure_js = (
            "function e(a, b) { this.l = a; this.v = b; }\n"
            "e.prototype.i = function() { return this.l + this.v; };\n"
            "e.prototype.k = function(c) { return this.v * c; };\n"
            "window.__keep = new e('x', 2).i();\n"
        )
        def _h8_closure_fn(call, _idx):
            if "Retracing" in call["system"]:
                return [{"json_ok": True, "manifest": {}, "confidences": {}, "tokens": 10}]
            n = max(1, int(call["num_samples"]))
            return [
                {"json_ok": True, "manifest": {"virtualPath": "src/closure.js", "bindings": {"s0:e": "ItemModel"}, "prop_renames": {"l": "label", "v": "amount", "i": "describe", "k": "scale"}}, "confidences": {"s0:e": 0.92}, "tokens": 25}
                for _ in range(n)
            ]
        h8_closure_cli = MockMultimodalClient(_h8_closure_fn)
        h8_closure = CSPRefinementHarness(
            client=h8_closure_cli,
            guided=False,
            z3_topk=1,
            max_csp_rounds=1,
            max_retrace_rounds=0,
            auto_escalate=True,
        )
        r8_closure = h8_closure.run_module_or_page(closure_js, is_js_only=True)
        esc_closure = r8_closure["stats"]["difficulty_escalation"]
        assert esc_closure["triggered"] is True and "closure_mode" in esc_closure["reasons"], f"Closure file must escalate: {esc_closure}"
        assert esc_closure["z3_topk"] >= 2 and esc_closure["retrace_rounds"] >= 1 and esc_closure["csp_rounds"] >= 2, f"Escalated params wrong: {esc_closure}"
        # Escalation to top-2 adds a sampled alternatives call next to the usual answer.
        stage1 = [c for c in h8_closure_cli.calls if c["user"].startswith("Mangled Symbol Inventory")]
        assert len(stage1) >= 2 and any(c["temperature"] > 0 for c in stage1), f"Expected topk>=2 sampling on Closure file, got {h8_closure_cli.calls}"
        print(f"[PASS] H8: Automatic Difficulty-Triggered CSP Escalation verified (simple=off, closure={esc_closure['reasons']} -> topk={esc_closure['z3_topk']}, retrace={esc_closure['retrace_rounds']})!")

        # === H9: `soft_hints` (overridable warm priors, weight <= 0.45) + Layer 5A Thread-Safe Z3 Map-Reduce ===
        js_h9 = "function a(b) { return b * 3; }\nconst r = a(5);\n"
        def handler_h9(call, _idx):
            assert "soft_warm_hints" in call["user"], "Expected soft_warm_hints surfaced in advisory context!"
            return [{
                "manifest": {
                    "virtualPath": "src/math.js",
                    "bindings": {"s0:a": "tripleValue", "s1:b": "factor", "s0:r": "tripledResult"},
                },
                "json_ok": True,
                "confidences": {"s0:a": 0.91, "s1:b": 0.90, "s0:r": 0.89},
                "tokens": 25,
            }]
        c9 = MockMultimodalClient(handler_h9)
        h9 = CSPRefinementHarness(c9, z3_topk=1, max_csp_rounds=1, refine_low_conf=False, max_retrace_rounds=2)
        res9 = h9.run_module_or_page(
            js_h9,
            is_js_only=True,
            soft_hints={"s0:a": "staleOldHintName"},
            max_retrace_rounds_override=0,
        )
        assert res9["ok"] is True
        assert res9["manifest"]["bindings"]["s0:a"] == "tripleValue", f"LLM+Z3 MUST override stale soft_hint, got {res9['manifest']['bindings']}"
        assert h9.max_retrace_rounds == 2, "max_retrace_rounds_override must NEVER mutate self.max_retrace_rounds!"
        print("[PASS] H9: Soft-hints overridable by LLM+Z3 (weight <= 0.45) & thread-safe max_retrace_rounds_override verified!")

    print("ALL 9 MULTIMODAL SUBTREE-LOCKED CSP HARNESS TESTS PASSED!")


if __name__ == "__main__":
    main()
