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

    def test_blind_lockbox_contamination_guard(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            td_path = Path(td)
            ledger_p = td_path / "ledger.json"
            forb_p = td_path / "blind_lockbox_v1_forbidden.json"
            r64.save_ledger(r64.empty_ledger(), ledger_p)

            lockbox_prompt_row = {
                "repo": "lockbox__acme__quantum-widget",
                "source_repo": "acme/quantum-widget",
                "task": "architect_v1",
                "messages": [{"role": "user", "content": "## Bundle Architecture\nModule m0: quantum widget core"}],
            }
            ph = r64.compute_prompt_hash(lockbox_prompt_row)
            ch = r64.compute_composite_hash(lockbox_prompt_row)

            forb_p.write_text(json.dumps({
                "schema_version": "sourcemedic.blind_lockbox_forbidden.v1",
                "lockbox_id": "blind-lockbox-v1",
                "repos": [
                    {
                        "suite": "deobf",
                        "full_name": "nebula-labs/prism-shader",
                        "slug": "nebula-labs__prism-shader",
                        "repo_name": "prism-shader",
                        "url": "https://github.com/nebula-labs/prism-shader",
                        "case_id": "lb-prism-shader--terser_mangle_props",
                    },
                    {
                        "suite": "architect",
                        "full_name": "acme/quantum-widget",
                        "slug": "acme__quantum-widget",
                        "repo_name": "quantum-widget",
                        "url": "https://github.com/acme/quantum-widget",
                    },
                ],
                "repo_tokens": ["nebula-labs/prism-shader", "prism-shader", "acme/quantum-widget", "quantum-widget"],
                "repo_urls": ["https://github.com/nebula-labs/prism-shader", "https://github.com/acme/quantum-widget"],
                "prompt_hashes": [ph],
                "composite_hashes": [ch],
            }), encoding="utf-8")

            eval_forb = r64.load_eval_forbidden(
                repo_root=td_path,
                include_blind_lockbox=True,
                blind_lockbox_forbidden_path=forb_p,
            )

            # 1. Catch repo name / slug collision
            bad_repo = {
                "repo": "w99arch__nebula-labs__prism-shader",
                "messages": [{"role": "user", "content": "## Module src/x.js\nconst a = 1;"}],
            }
            # 2. Catch GitHub URL collision even with obfuscated repo label
            bad_url = {
                "repo": "completely-different-alias",
                "repo_url": "https://github.com/nebula-labs/prism-shader.git",
                "messages": [{"role": "user", "content": "## Module src/y.js\nconst b = 2;"}],
            }
            # 3. Catch exact prompt hash collision even with stripped repo metadata
            bad_prompt = {
                "messages": [{"role": "user", "content": "## Bundle Architecture\nModule m0: quantum widget core  \n"}],
            }
            # 4. Clean unrelated row must pass
            clean_row = {
                "repo": "unrelated-org__clean-calendar-engine",
                "repo_url": "https://github.com/unrelated-org/clean-calendar-engine",
                "messages": [{"role": "user", "content": "## Module src/cal.js\nexport function nextMonth(){}"}],
            }

            kept, stats = r64.filter_unseen(
                [bad_repo, bad_url, bad_prompt, clean_row],
                r64.empty_ledger(),
                eval_forb,
                return_stats=True,
            )
            self.assertEqual(len(kept), 1)
            self.assertEqual(kept[0]["repo"], "unrelated-org__clean-calendar-engine")
            self.assertEqual(stats["eval_contaminated"], 3)

    def test_tracked_blind_lockbox_cli_audit_rejects_synthetic_collision(self) -> None:
        if not r64.BLIND_LOCKBOX_FORBIDDEN_PATH.is_file():
            self.skipTest("blind_lockbox_v1_forbidden.json not generated yet")
        forb = json.loads(r64.BLIND_LOCKBOX_FORBIDDEN_PATH.read_text(encoding="utf-8"))
        repos = forb.get("repos") or []
        self.assertGreaterEqual(len(repos), 70)
        sample_deobf = next(r for r in repos if r.get("suite") == "deobf")
        sample_arch = next(r for r in repos if r.get("suite") == "architect")

        with tempfile.TemporaryDirectory() as td:
            td_path = Path(td)
            ledger_p = td_path / "empty_ledger.json"
            r64.save_ledger(r64.empty_ledger(), ledger_p)

            # Synthetic collision on Deobf Lockbox repo
            f_deobf = td_path / "synth_deobf_collision.jsonl"
            f_deobf.write_text(json.dumps({
                "repo": sample_deobf["full_name"],
                "messages": [{"role": "user", "content": "synthetic training row colliding with lockbox deobf"}],
            }) + "\n", encoding="utf-8")
            self.assertEqual(r64.main(["--ledger", str(ledger_p), "audit", "--fail-on-overlap", str(f_deobf)]), 1)

            # Synthetic collision on Architect Lockbox URL
            f_arch = td_path / "synth_arch_collision.jsonl"
            f_arch.write_text(json.dumps({
                "repo": "disguised-alias",
                "repo_url": sample_arch["url"],
                "messages": [{"role": "user", "content": "synthetic training row colliding with lockbox arch URL"}],
            }) + "\n", encoding="utf-8")
            self.assertEqual(r64.main(["--ledger", str(ledger_p), "audit", "--fail-on-overlap", str(f_arch)]), 1)


if __name__ == "__main__":
    unittest.main()
