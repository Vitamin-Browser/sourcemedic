#!/usr/bin/env python3
"""Unit tests for research/scripts/r64_seen_ledger.py."""
from __future__ import annotations

import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import r64_seen_ledger as r64  # noqa: E402


class TestR64SeenLedger(unittest.TestCase):
    def test_prompt_normalization_and_hashes(self) -> None:
        r1 = {"messages": [{"role": "system", "content": "sys"}, {"role": "user", "content": "hello  \r\nworld\n\n"}]}
        r2 = {"prompt_messages": [{"role": "user", "content": [{"type": "text", "text": "  hello\nworld"}]}]}
        self.assertEqual(r64.compute_prompt_hash(r1), r64.compute_prompt_hash(r2))
        self.assertNotEqual(r64.compute_composite_hash({**r1, "repo": "a"}), r64.compute_composite_hash({**r1, "repo": "b"}))

    def test_record_and_filter_unseen_and_dedup(self) -> None:
        ledger = r64.empty_ledger()
        seen_row = {
            "repo": "foo-lib",
            "asset": "foo.min.js",
            "cluster_id": "cluster_0",
            "compiler_variant": "terser_mangle_props",
            "messages": [{"role": "user", "content": "## Module src/a.js\nfunction a(){}"}],
        }
        r64.record_seen([seen_row], ledger, wave="v32-test", source_file="v32/train.jsonl")

        # Exact prompt duplicate without repo metadata (like SFT train.jsonl)
        sft_dup = {"messages": [{"role": "user", "content": "## Module src/a.js\nfunction a(){}   \n"}]}
        # Same item key even if prompt slightly changed
        key_dup = {
            "repo": "foo-lib",
            "asset": "foo.min.js",
            "cluster_id": "cluster_0",
            "compiler_variant": "terser_mangle_props",
            "messages": [{"role": "user", "content": "## Module src/a.js\n// reformatted"}],
        }
        # Different cluster in same repo -> MUST be kept!
        fresh_same_repo = {
            "repo": "foo-lib",
            "asset": "foo.min.js",
            "cluster_id": "cluster_1",
            "compiler_variant": "terser_mangle_props",
            "messages": [{"role": "user", "content": "## Module src/b.js\nfunction b(){}"}],
        }
        # Eval contaminated repo (both exact and hyphen/underscore alias)
        eval_bad_1 = {
            "repo": "louislam__uptime-kuma",
            "cluster_id": "cluster_0",
            "messages": [{"role": "user", "content": "## Module src/u.js\nfunction u(){}"}],
        }
        eval_bad_2 = {
            "repo": "tanstack__virtual-core",
            "cluster_id": "cluster_0",
            "messages": [{"role": "user", "content": "## Module src/v.js\nfunction v(){}"}],
        }
        eval_forbidden = r64.load_eval_forbidden()

        kept, stats = r64.filter_unseen(
            [sft_dup, key_dup, fresh_same_repo, fresh_same_repo, eval_bad_1, eval_bad_2],
            ledger,
            eval_forbidden,
            return_stats=True,
        )
        self.assertEqual(len(kept), 1)
        self.assertEqual(kept[0]["cluster_id"], "cluster_1")
        self.assertEqual(stats["seen_in_ledger"], 2)
        self.assertEqual(stats["eval_contaminated"], 2)
        self.assertEqual(stats["within_batch_dupes"], 1)

    def test_save_load_and_cli_audit(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            td_path = Path(td)
            ledger_p = td_path / "ledger.json"
            data_p = td_path / "cand.jsonl"

            ledger = r64.empty_ledger()
            row_a = {"repo": "fresh-pkg-alpha", "cluster_id": "c0", "messages": [{"role": "user", "content": "## Module src/alpha.js\nconst x=1;"}]}
            row_b = {"repo": "fresh-pkg-beta", "cluster_id": "c0", "messages": [{"role": "user", "content": "## Module src/beta.js\nconst y=2;"}]}
            r64.record_seen([row_a], ledger, wave="v32-test")
            r64.save_ledger(ledger, ledger_p)

            loaded = r64.load_ledger(ledger_p)
            self.assertEqual(len(loaded["prompt_hashes"]), 1)

            data_p.write_text(json.dumps(row_b) + "\n", encoding="utf-8")
            rc_clean = r64.main(["--ledger", str(ledger_p), "audit", "--fail-on-overlap", str(data_p)])
            self.assertEqual(rc_clean, 0)

            data_p.write_text(json.dumps(row_a) + "\n" + json.dumps(row_b) + "\n", encoding="utf-8")
            rc_dirty = r64.main(["--ledger", str(ledger_p), "audit", "--fail-on-overlap", str(data_p)])
            self.assertEqual(rc_dirty, 1)


if __name__ == "__main__":
    unittest.main()
