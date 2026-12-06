"""Unit tests for Best-of-N verifier-guided selection and compiled-only quality ranking (Workstream B)."""
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import source_reconstruction as sr  # noqa: E402


class BestOfNSelectionTest(unittest.TestCase):
    def test_best_of_n_picks_passing_restructured_candidate_over_structure_copy(self):
        unit = {'compiled_units': [{'code': 'function f(a){return a?1:2}', 'primary': True}]}
        calls = []

        def sample(messages, *, temperature=0.0, num_samples=1):
            calls.append((temperature, num_samples))
            return [
                {'raw': 'fail_cand', 'tokens': 10},
                {'raw': 'copy_cand', 'tokens': 10},
                {'raw': 'clean_cand', 'tokens': 12},
            ]

        def verify(u, raw, *, seed=11, feedback=True):
            if raw == 'init_fail' or raw == 'fail_cand':
                return {'eligible': True, 'accepted': False, 'failedAt': 'behavior', 'feedback': {'failed_stage': 'behavior'}}
            if raw == 'copy_cand':
                return {'eligible': True, 'accepted': True, 'restoration': {'formattingOnly': False, 'renameCoverage': 0.8, 'eliminatedMangledCoverage': 0.8}, 'compiledStructure': 0.99}
            if raw == 'clean_cand':
                return {'eligible': True, 'accepted': True, 'restoration': {'formattingOnly': False, 'renameCoverage': 0.8, 'eliminatedMangledCoverage': 0.8}, 'compiledStructure': 0.65}
            raise AssertionError(raw)

        res = sr.restore_checked(unit, sample, verify, max_attempts=3, initial_response={'raw': 'init_fail', 'tokens': 5},
                                 repair_mode='single_turn', best_of_n=3, bon_temperature=0.4)
        self.assertTrue(res['accepted'])
        self.assertEqual(res['raw'], 'clean_cand')
        self.assertEqual(calls, [(0.4, 3)])
        self.assertEqual(res['attempts'][1]['candidates_tried'], 3)

    def test_candidate_quality_penalizes_formatting_only_and_high_compiled_structure(self):
        fmt = sr._candidate_quality({'restoration': {'formattingOnly': True, 'renameCoverage': 0.0}, 'compiledStructure': 1.0})
        copy = sr._candidate_quality({'restoration': {'formattingOnly': False, 'renameCoverage': 0.9}, 'compiledStructure': 0.98})
        clean = sr._candidate_quality({'restoration': {'formattingOnly': False, 'renameCoverage': 0.9}, 'compiledStructure': 0.65})
        self.assertGreater(clean, copy)
        self.assertGreater(copy, fmt)


if __name__ == '__main__':
    unittest.main()
