from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'benchmarks/source_project'))
import rl_reward as rr  # noqa: E402


def check(**kw):
    return {'accepted': False, 'failedAt': 'behavior', 'restored': False, 'restoration': None, **kw}


class RewardTest(unittest.TestCase):
    def test_a_restoration_beats_everything_a_failing_or_copying_answer_can_earn(self):
        restored = rr.reward(check(accepted=True, failedAt=None, restored=True, restoration={'renameCoverage': 0.8, 'formattingOnly': False}), {'unitNameF1': 1, 'paramF1': 1, 'declaredSubtokenF1': 1})
        copied = rr.reward(check(accepted=True, failedAt=None, restoration={'renameCoverage': 0, 'formattingOnly': True}))
        behavior_fail = rr.reward(check(failedAt='behavior'))
        self.assertAlmostEqual(restored, 1.15)
        self.assertGreater(restored, copied)
        self.assertGreater(copied, behavior_fail)
        self.assertLessEqual(copied, 0.30 + 1e-9)

    def test_partial_renames_earn_partial_credit_and_no_name_bonus_unless_restored(self):
        half = rr.reward(check(accepted=True, failedAt=None, restored=False, restoration={'renameCoverage': 0.25, 'formattingOnly': False}), {'declaredSubtokenF1': 1.0})
        self.assertAlmostEqual(half, 0.30 + 0.70 * 0.5)
        nothing_to_rename = rr.reward(check(accepted=True, failedAt=None, restored=False, restoration={'renameCoverage': None, 'formattingOnly': False}))
        self.assertAlmostEqual(nothing_to_rename, 1.0)

    def test_stage_progress_is_monotone(self):
        values = [rr.reward(check(failedAt=s)) for s in rr.STAGES]
        self.assertEqual(values, sorted(values))
        self.assertEqual(values[0], 0.0)
        self.assertAlmostEqual(values[-1], 0.25)

    def test_unusable_verdicts_have_no_reward(self):
        self.assertIsNone(rr.reward({'error': 'worker_failure'}))
        self.assertIsNone(rr.reward({'ineligible': 'jsx_runtime_unmodeled'}))
        self.assertIsNone(rr.reward(None))


class StructureRewardTest(unittest.TestCase):
    RESTORED = dict(accepted=True, failedAt=None, restored=True, restoration={'renameCoverage': 0.8, 'formattingOnly': False})
    NAMES = {'unitNameF1': 0.5, 'paramF1': 0.5, 'declaredSubtokenF1': 0.5}

    def test_default_weight_reproduces_the_earlier_reward_exactly(self):
        base = rr.reward(check(**self.RESTORED), self.NAMES)
        self.assertEqual(rr.reward(check(**self.RESTORED), self.NAMES, {'vsAuthored': 0.1, 'vsCompiled': 0.9}), base)
        self.assertEqual(rr.reward(check(**self.RESTORED), self.NAMES, {'vsAuthored': 0.1}, 0.0), base)

    def test_structure_credit_is_only_for_restored_units_and_rewards_authored_structure(self):
        copy_structure = rr.reward(check(**self.RESTORED), self.NAMES, {'vsAuthored': 0.5, 'vsCompiled': 0.9}, 0.4)
        authored_structure = rr.reward(check(**self.RESTORED), self.NAMES, {'vsAuthored': 0.9, 'vsCompiled': 0.4}, 0.4)
        self.assertAlmostEqual(authored_structure - copy_structure, 0.4 * 0.4)
        not_restored = rr.reward(check(accepted=True, failedAt=None, restored=False, restoration={'renameCoverage': 0.3, 'formattingOnly': False}), None, {'vsAuthored': 1.0}, 0.4)
        self.assertAlmostEqual(not_restored, 0.30 + 0.70 * 0.3 / 0.5)
        self.assertEqual(rr.reward(check(failedAt='behavior'), None, {'vsAuthored': 1.0}, 0.4), 0.25 * 6 / 6)

    def test_missing_structure_counts_as_zero_and_never_breaks_the_reward(self):
        self.assertEqual(rr.structure_score(None), 0.0)
        self.assertEqual(rr.structure_score({'vsAuthored': None}), 0.0)
        self.assertAlmostEqual(rr.reward(check(**self.RESTORED), self.NAMES, None, 0.4), rr.reward(check(**self.RESTORED), self.NAMES))

    def test_structure_copy_penalty_penalizes_compiled_copy_but_not_identical_authored_structure(self):
        # Row where compiled == authored structurally: no false penalty.
        native = rr.reward(check(**self.RESTORED), self.NAMES, {'vsAuthored': 0.96, 'vsCompiled': 0.96}, structure_weight=0.5, structure_copy_penalty=2.0)
        self.assertAlmostEqual(native, 1.0 + 0.15 * 0.5 + 0.5 * 0.96)
        # Row where compiled != authored: copying compiled structure loses bonus and incurs penalty, yet stays above formattingOnly (0.30).
        copied = rr.reward(check(**self.RESTORED), self.NAMES, {'vsAuthored': 0.65, 'vsCompiled': 0.98}, structure_weight=0.5, structure_copy_penalty=2.0)
        restructured = rr.reward(check(**self.RESTORED), self.NAMES, {'vsAuthored': 0.94, 'vsCompiled': 0.66}, structure_weight=0.5, structure_copy_penalty=2.0)
        self.assertGreater(restructured - copied, 0.8)
        self.assertGreaterEqual(copied, 0.35)
        self.assertGreater(copied, 0.30)
        # Default structure_copy_penalty=0 matches T3d exactly.
        self.assertEqual(
            rr.reward(check(**self.RESTORED), self.NAMES, {'vsAuthored': 0.65, 'vsCompiled': 0.98}, structure_weight=0.5, structure_copy_penalty=0.0),
            rr.reward(check(**self.RESTORED), self.NAMES, {'vsAuthored': 0.65, 'vsCompiled': 0.98}, structure_weight=0.5),
        )

    def test_generic_name_penalty_penalizes_vague_placeholders_only_when_name_agreement_is_low(self):
        vague = rr.reward(check(**self.RESTORED), {'unitNameF1': 0.0, 'paramF1': 0.0, 'declaredSubtokenF1': 0.1, 'genericRate': 0.85},
                          name_weight=0.30, generic_name_penalty=0.5)
        clean = rr.reward(check(**self.RESTORED), {'unitNameF1': 0.0, 'paramF1': 0.0, 'declaredSubtokenF1': 0.1, 'genericRate': 0.1},
                          name_weight=0.30, generic_name_penalty=0.5)
        self.assertLess(vague, clean)
        # When authored source itself matches (name_score >= 0.5), no generic penalty applies.
        matched = rr.reward(check(**self.RESTORED), {'unitNameF1': 0.8, 'paramF1': 0.8, 'declaredSubtokenF1': 0.8, 'genericRate': 0.85},
                            name_weight=0.30, generic_name_penalty=0.5)
        self.assertAlmostEqual(matched, 1.0 + 0.30 * 0.8)


class AdvantageTest(unittest.TestCase):
    def test_groups_without_signal_are_dropped(self):
        self.assertIsNone(rr.advantages([1.0, 1.0, 1.0]))
        self.assertIsNone(rr.advantages([0.5, None, None]))

    def test_advantages_are_centred_and_unusable_entries_stay_none(self):
        adv = rr.advantages([1.0, 0.0, None, 0.5])
        self.assertAlmostEqual(sum(a for a in adv if a is not None), 0.0)
        self.assertIsNone(adv[2])
        self.assertGreater(adv[0], 0)
        self.assertLess(adv[1], 0)


class HelperTest(unittest.TestCase):
    def test_chunks_respect_the_token_budget(self):
        chunks = rr.split_chunks([5, 5, 5, 20, 1], lambda x: x, 10)
        self.assertEqual(chunks, [[5, 5], [5], [20], [1]])
        self.assertEqual(sum(len(c) for c in chunks), 5)

    def test_weighted_order_is_deterministic_and_prefers_heavy_items(self):
        items = list(range(200))
        a = rr.weighted_order(items, lambda i: 10.0 if i < 20 else 1.0, 7)
        self.assertEqual(a, rr.weighted_order(items, lambda i: 10.0 if i < 20 else 1.0, 7))
        self.assertEqual(sorted(a), items)
        self.assertGreater(sum(i < 20 for i in a[:40]), 10)


if __name__ == '__main__':
    unittest.main()
