"""Unit tests for the learning-efficiency tools."""
import json
import os
import shutil
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "research/benchmarks/source_project"))
sys.path.insert(0, str(ROOT / "research/scripts"))

from frontier_curriculum import FrontierCurriculum  # noqa: E402
from build_rest_dpo_pairs import build_rest_and_dpo  # noqa: E402
from distill_repair_to_oneshot import harvest_repair_recoveries  # noqa: E402

NODE = os.environ.get("SOURCEMEDIC_NODE") or os.environ.get("NODE_BIN") or shutil.which("node") or "/usr/bin/node"


class LearningEfficiencyTests(unittest.TestCase):
    def test_idea1_prelift_training_row(self):
        script = (
            'import {preliftRow} from "./scripts/prelift_training_rows.mjs";'
            'const row = {id:"r1", split:"train", language:"tsx", user:{unit_kind:"function", language:"tsx", '
            'execution_mode:"sloppy", compiled_units:[{primary:true, code:"function f(x){return xe.jsx(btn,{disabled:!0,children:x})}"}]}, '
            'target:{language:"tsx", source:"function Render(label){const Btn=btn;return <Btn disabled>{label}</Btn>}"}};'
            'const out = preliftRow(row, {check:false, simplify:true, liftJsx:true});'
            'console.log(JSON.stringify({applied: out.applied, code: out.row.user.compiled_units[0].code}));'
        )
        res = subprocess.run([NODE, "-e", script], cwd=str(ROOT / "research"), capture_output=True, text=True, check=True)
        data = json.loads(res.stdout.strip().splitlines()[-1])
        self.assertTrue(data["applied"])
        self.assertIn("const Btn = btn;", data["code"])
        self.assertIn("<Btn disabled>{x}</Btn>", data["code"])

    def test_idea2_frontier_curriculum_prioritizes_active_frontier(self):
        pool = [{"id": f"r{i}"} for i in range(6)]
        cur = FrontierCurriculum(pool, lambda _: 1.0, seed=42)
        cur.update("r0", pass_rate=1.0, sp_rate=0.0)   # saturated easy -> 0.25x
        cur.update("r1", pass_rate=0.5, sp_rate=0.0)   # active frontier -> 3.0x
        cur.update("r2", pass_rate=1.0, sp_rate=0.5)   # passing via copy shortcut -> 2.6x
        cur.update("r3", pass_rate=0.0, sp_rate=0.0)   # hard unsolved -> 1.4x
        self.assertGreater(cur.effective_weight("r1"), cur.effective_weight("r0") * 10)
        self.assertGreater(cur.effective_weight("r2"), cur.effective_weight("r0") * 8)
        self.assertEqual(cur.summary()["frontier"], 1)
        self.assertEqual(cur.summary()["saturated"], 1)
        batch = cur.sample_batch(3)
        self.assertEqual(len({r["id"] for r in batch}), 3)

    def test_idea3_rest_and_dpo_pairs_refuse_dev_and_classify_shortcuts(self):
        groups = [
            {
                "id": "tr1",
                "family": "appA",
                "profile": "obfuscated-control-flow",
                "split": "train",
                "user": {"compiled_units": [{"primary": True, "code": "function f(a){return a}"}]},
                "candidates": [
                    {
                        "raw": '{"unit_kind":"function","language":"js","path":"a.js","suggested_name":"formatTotal","source":"function formatTotal(items){return items}"}',
                        "verdict": {
                            "eligible": True, "accepted": True, "restored": True,
                            "restoration": {"formattingOnly": False, "renameCoverage": 1.0},
                            "names": {"declaredSubtokenF1": 0.9, "genericRate": 0.0},
                            "structure": {"vsAuthored": 0.95, "vsCompiled": 0.65},
                        },
                    },
                    {
                        "raw": '{"unit_kind":"function","language":"js","path":"a.js","suggested_name":"tmp","source":"function tmp(val){return val}"}',
                        "verdict": {
                            "eligible": True, "accepted": True, "restored": True,
                            "restoration": {"formattingOnly": False, "renameCoverage": 1.0},
                            "names": {"declaredSubtokenF1": 0.1, "genericRate": 1.0},
                            "structure": {"vsAuthored": 0.60, "vsCompiled": 0.95},
                        },
                    },
                    {
                        "raw": '{"unit_kind":"function","language":"js","path":"a.js","suggested_name":"broken","source":"function broken(){return 0}"}',
                        "verdict": {"eligible": True, "accepted": False, "failedAt": "behavior"},
                    },
                ],
            }
        ]
        rest, dpo, stats = build_rest_and_dpo(groups)
        self.assertEqual(len(rest), 1)
        self.assertEqual(len(dpo), 2)
        cats = {p["category"] for p in dpo}
        self.assertIn("restructured_vs_structure_copy", cats)
        self.assertIn("pass_vs_behavior", cats)
        with self.assertRaises(ValueError):
            build_rest_and_dpo([{**groups[0], "split": "dev"}])

    def test_idea4_distill_repair_to_oneshot_guards_dev_and_extracts_recoveries(self):
        cases = {
            "c1": {"id": "c1", "family": "appA", "profile": "terser-dense", "split": "train", "contract": "linked", "user": {"linked": {"code": "x"}}},
            "c2": {"id": "c2", "family": "appB", "profile": "terser-dense", "split": "dev", "contract": "linked", "user": {"linked": {"code": "y"}}},
        }
        repairs = [
            {"id": "c1", "one_shot_passed": False, "repaired_passed": True, "attempts": 2, "final_raw": '{"source":"function ok(){}"}'},
            {"id": "c1_pass", "one_shot_passed": True, "repaired_passed": True, "attempts": 1},
        ]
        ex, counts = harvest_repair_recoveries(cases, repairs)
        self.assertEqual(len(ex), 1)
        self.assertEqual(counts["distilled"], 1)
        with self.assertRaises(ValueError):
            harvest_repair_recoveries(cases, [{"id": "c2", "one_shot_passed": False, "repaired_passed": True, "final_raw": "{}"}])
        ex_audit, counts_audit = harvest_repair_recoveries(cases, [{"id": "c2", "one_shot_passed": False, "repaired_passed": True}], allow_non_train_audit=True)
        self.assertEqual(len(ex_audit), 0)
        self.assertEqual(counts_audit["audit_non_train_recovered"], 1)


if __name__ == "__main__":
    unittest.main()
