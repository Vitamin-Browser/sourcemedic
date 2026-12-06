"""T3 decision-rule code (report_t3.verdict and quality): every rule can fail alone, and an arm that meets all rules advances by the numbers."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'benchmarks/source_project'))
import report_t3 as t3  # noqa: E402

pair = lambda a, b: {'candidate_only': a, 'other_only': b, 'net': a - b}


def compare(**over):
    c = {'pooled_passed': pair(8, 2), 'pooled_restored': pair(8, 2), 'fresh_passed': pair(3, 1), 'stress_passed': pair(2, 1), 'per_app_net_restored': {'a': 2, 'b': -1},
         'failures': {'candidate': {'framing': 0, 'linkage': 1}, 'other': {'framing': 1, 'linkage': 1}}, 'tokens': {'ratio': 1.0}}
    c.update(over)
    return c


Q = {'passed_not_restored': 5, 'mean_rename_coverage_on_passing': 0.88}
REPAIR = {'candidate': {'system_passes': 120, 'false_accepts': 0, 'failed': 10, 'repaired': 6}, 'other': {'system_passes': 110, 'false_accepts': 0, 'failed': 40, 'repaired': 20}}


class VerdictTest(unittest.TestCase):
    def test_an_arm_meeting_every_numeric_rule_advances_by_the_numbers(self):
        v = t3.verdict(compare(), Q, Q, {'candidate': {**REPAIR['candidate'], 'repaired': 8}, 'other': REPAIR['other']})
        self.assertTrue(v['advance_by_numbers_single_run'], v)
        self.assertEqual(v['rule2_blinded_review'], 'pending')
        self.assertEqual(v['rule6_replication'], 'pending')

    def test_each_rule_can_fail_alone(self):
        ok_repair = {'candidate': {**REPAIR['candidate'], 'repaired': 8}, 'other': REPAIR['other']}
        self.assertFalse(t3.verdict(compare(pooled_passed=pair(5, 2)), Q, Q, ok_repair)['rule1_accuracy'])
        self.assertFalse(t3.verdict(compare(pooled_restored=pair(4, 2)), Q, Q, ok_repair)['rule1_accuracy'])
        self.assertFalse(t3.verdict(compare(), {**Q, 'passed_not_restored': 8}, Q, ok_repair)['rule2_numeric_no_copy_hack'])
        self.assertFalse(t3.verdict(compare(), {**Q, 'mean_rename_coverage_on_passing': 0.8}, Q, ok_repair)['rule2_numeric_no_copy_hack'])
        self.assertFalse(t3.verdict(compare(failures={'candidate': {'framing': 1, 'linkage': 0}, 'other': {'framing': 0, 'linkage': 0}}), Q, Q, ok_repair)['rule3_safety_pending_loss_inspection'])
        self.assertFalse(t3.verdict(compare(per_app_net_restored={'a': -3}), Q, Q, ok_repair)['rule3_safety_pending_loss_inspection'])
        self.assertFalse(t3.verdict(compare(fresh_passed=pair(1, 3)), Q, Q, ok_repair)['rule3_safety_pending_loss_inspection'])
        self.assertFalse(t3.verdict(compare(tokens={'ratio': 1.4}), Q, Q, ok_repair)['rule4_cost'])
        self.assertFalse(t3.verdict(compare(), Q, Q, {'candidate': {**REPAIR['candidate'], 'false_accepts': 1, 'repaired': 8}, 'other': REPAIR['other']})['rule5_repair'])

    def test_the_repair_fraction_clause_is_applied_as_written(self):
        # fewer one-shot failures left to repair: 6/10 < 20/40 is false, but 4/10 < 20/40 fails the pre-registered clause
        bad_rate = {'candidate': {**REPAIR['candidate'], 'repaired': 4}, 'other': REPAIR['other']}
        self.assertFalse(t3.verdict(compare(), Q, Q, bad_rate)['rule5_repair'])


if __name__ == '__main__':
    unittest.main()
