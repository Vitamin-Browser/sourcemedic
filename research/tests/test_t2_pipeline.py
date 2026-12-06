import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
sys.path.insert(0, str(ROOT / 'benchmarks/source_project'))
sys.path.insert(0, str(ROOT))
import build_t2_extras as extras  # noqa: E402
import calibrate_confidence as cal  # noqa: E402
import assemble_t2_dataset as mix  # noqa: E402
import review_packets as review  # noqa: E402
import report_t2 as t2report  # noqa: E402
from assemble_source_project_dataset import SYSTEM_V3  # noqa: E402
from source_reconstruction import restore_checked  # noqa: E402


def row(i, family='a/b', contract='linked'):
    user = {'unit_kind': 'function', 'requested_language': 'js', 'compiled_units': [{'asset': 'asset-1.js', 'kind': 'primary_function_carrier', 'code': f'function f{i}(e){{return e+{i}}}', 'primary': True, 'declaration_kind': None, 'emission_order': 0}],
            'public_imports': [], 'context_kind': 'c', 'execution_mode': 'sloppy', 'compiled_contract': {'declared_parameter_count': 1}, 'external_bindings': []}
    target = {'unit_kind': 'function', 'language': 'js', 'path': 'recovered/unit.js', 'suggested_name': 'addOffset', 'source': f'function addOffset(value) {{ return value + {i}; }}'}
    prov = {'origin': 'o', 'upstream': family, 'project_id': 1, 'revision': 'r', 'source_file': f's{i}.js', 'source_sha256': 'x', 'source_start': 0, 'source_end': 10, 'compiled_sha256': 'c', 'map_sha256': 'm', 'license': 'MIT', 'wave': 'w'}
    return {'id': f'row{i}', 'family': family, 'task_contract': contract, 'profile': 'native-production', 'language': 'js', 'user': user, 'target': target, 'provenance': prov}


class ExtrasTest(unittest.TestCase):
    def test_repair_prompt_matches_the_inference_time_repair_prompt(self):
        r = row(1)
        failed = json.dumps({**r['target'], 'source': 'function addOffset(value) { return value - 1; }'})
        feedback = {'failed_stage': 'behavior', 'reason': 'value_or_side_effect_mismatch', 'counterexamples': [{'args': [1], 'expected': 2, 'actual': 0}]}
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            (d / 'rows-x.jsonl').write_text(json.dumps(r) + '\n')
            (d / 't.jsonl').write_text(json.dumps({'id': 'row1', 'eligible': True, 'accepted': True}) + '\n')
            answers = [{'kind': 'greedy', 'raw': failed, 'tokens': 40, 'accepted': False, 'failed_at': 'behavior', 'reason': 'value_or_side_effect_mismatch', 'feedback': feedback, 'restored': False}]
            (d / 'm.jsonl').write_text(json.dumps({'id': 'row1', 'prepared': True, 'family': 'a/b', 'answers': answers}) + '\n')
            subprocess.run([sys.executable, str(ROOT / 'scripts/build_t2_extras.py'), '--rows', str(d), '--teachers', str(d / 't.jsonl'), '--mined', str(d / 'm.jsonl'), '--output', str(d / 'out.jsonl')], check=True, capture_output=True)
            records = [json.loads(l) for l in (d / 'out.jsonl').read_text().splitlines()]
        kinds = sorted(x['kind'] for x in records)
        self.assertEqual(kinds, ['hard', 'repair'])
        repair = next(x for x in records if x['kind'] == 'repair')
        sent = {}

        def sample(messages):
            sent['messages'] = messages
            return {'raw': failed}
        # Inference-time repair: the second request must have exactly this shape.
        verify_calls = []

        def verify(unit, raw, seed=11, feedback=True):
            verify_calls.append(raw)
            return {'eligible': True, 'accepted': False, 'feedback': feedback_value}
        feedback_value = feedback
        restore_checked(r['user'], sample, verify, max_attempts=2, initial_response={'raw': failed}, system=SYSTEM_V3, repair_mode='single_turn')
        expected = json.loads(sent['messages'][1]['content'])
        got = json.loads(repair['messages'][1]['content'])
        self.assertEqual(set(got), set(expected))
        self.assertEqual(got['required_action'], expected['required_action'])
        self.assertEqual(repair['messages'][0]['content'], SYSTEM_V3)
        self.assertEqual(json.loads(repair['messages'][2]['content']), r['target'])
        self.assertTrue(repair['validation']['behavior_verified'])

    def test_normalized_rejects_extra_or_missing_keys(self):
        self.assertIsNone(extras.normalized('{"source": "x"}'))
        self.assertIsNone(extras.normalized('not json'))
        ok = {'unit_kind': 'function', 'language': 'js', 'path': 'p', 'suggested_name': 'n', 'source': 's'}
        self.assertEqual(extras.normalized(json.dumps(ok)), ok)


class CalibrationTest(unittest.TestCase):
    def test_isotonic_is_monotone_and_auroc_sane(self):
        rng = np.random.default_rng(0)
        s = rng.normal(size=300)
        y = (rng.random(300) < 1 / (1 + np.exp(-2 * s))).astype(int)
        f = cal.isotonic(s, y)
        grid = f(np.linspace(-3, 3, 50))
        self.assertTrue(np.all(np.diff(grid) >= -1e-12))
        self.assertGreater(cal.auroc(s, y), 0.7)
        self.assertLess(cal.ece(f(s), y), 0.1)

    def test_logistic_recovers_signal(self):
        rng = np.random.default_rng(1)
        X = rng.normal(size=(400, 6))
        y = (X[:, 0] + 0.3 * rng.normal(size=400) > 0).astype(int)
        model = cal.fit_logistic(X, y)
        self.assertGreater(cal.auroc(cal.score(model, X), y), 0.9)


class MixTest(unittest.TestCase):
    def test_pick_is_family_balanced_and_deterministic(self):
        records = [{'id': f'{f}{i}', 'family': f} for f in 'abc' for i in range(20)]
        a, b = mix.pick(records, 9, 'k'), mix.pick(records, 9, 'k')
        self.assertEqual([r['id'] for r in a], [r['id'] for r in b])
        self.assertEqual({r['family']: sum(x['family'] == r['family'] for x in a) for r in a}, {'a': 3, 'b': 3, 'c': 3})

    def test_mixes_sum_to_one(self):
        for shares in mix.MIXES.values():
            self.assertAlmostEqual(sum(shares.values()), 1.0)


class ReviewTest(unittest.TestCase):
    def test_weighted_kappa_perfect_and_opposed(self):
        self.assertAlmostEqual(review.weighted_kappa([1, 2, 3, 4, 5, 3], [1, 2, 3, 4, 5, 3]), 1.0)
        self.assertLess(review.weighted_kappa([1, 1, 5, 5], [5, 5, 1, 1]), 0)


class MixGuardTest(unittest.TestCase):
    def build(self, tmp, n_train=14, n_dev=4):
        rows = []
        for i in range(n_train + n_dev):
            r = row(i, family=f'fam{i % 4}/app')
            r['target']['source'] = 'function addOffset(value) {\n  // ' + 'padding to satisfy the completeness gate ' * 3 + f'\n  return value + {i};\n}}'
            r['split'] = 'train' if i < n_train else 'dev'
            r['authored_source_sha256'] = f'auth{i}'
            r['adaptation'] = {'renamedReferences': 0, 'renamedBindings': 0, 'replacedTypes': 0, 'verification': {'syntax': 'pass', 'linkage': 'pass', 'typecheck': 'pass'}, 'behaviorVerified': False}
            rows.append(r)
        (tmp / 'rows-x.jsonl').write_text(''.join(json.dumps(r) + '\n' for r in rows))
        (tmp / 't.jsonl').write_text(''.join(json.dumps({'id': r['id'], 'eligible': True, 'accepted': True}) + '\n' for r in rows))
        return rows

    def run_mix(self, tmp, n, extras_file=None):
        cmd = [sys.executable, str(ROOT / 'scripts/assemble_t2_dataset.py'), '--native-rows', str(tmp), '--teachers', str(tmp / 't.jsonl'), '--mix', 'ctl', '--n', str(n), '--output', str(tmp / 'out')]
        return subprocess.run(cmd, capture_output=True, text=True)

    def test_development_rows_never_enter_a_training_mix(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            rows = self.build(d)
            result = self.run_mix(d, 8)
            self.assertEqual(result.returncode, 0, result.stderr[-400:])
            chosen = [json.loads(l) for l in (d / 'out/train.jsonl').read_text().split('\n') if l]
            self.assertEqual(len(chosen), 8)
            self.assertTrue(all(c['split'] == 'train' for c in chosen))
            dev_files = {r['provenance']['source_file'] for r in rows if r['split'] == 'dev'}
            self.assertFalse(dev_files & {c['provenance']['source_file'] for c in chosen})

    def test_a_short_pool_breaks_the_matched_budget_loudly(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            self.build(d, n_train=3, n_dev=4)
            result = self.run_mix(d, 8)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('Matched budget broken', result.stderr)


class T2RulesTest(unittest.TestCase):
    def compare(self, **over):
        pair = lambda a, b: {'candidate_only': a, 'other_only': b, 'net': a - b}
        c = {'pooled_restored': pair(8, 2), 'pooled_passed': pair(4, 3), 'stress_passed': pair(3, 1), 'fresh_passed': pair(2, 2), 'per_app_net_restored': {'a': 1, 'b': -2},
             'failures': {'candidate': {'linkage': 2, 'framing': 0}, 'other': {'linkage': 3, 'framing': 0}}, 'tokens': {'ratio': 1.1}}
        c.update(over)
        return c

    def test_an_arm_that_meets_every_rule_advances_by_the_numbers(self):
        v = t2report.verdict(self.compare(), {'candidate': {'system_passes': 12, 'false_accepts': 0}, 'other': {'system_passes': 11}})
        self.assertTrue(v['advance_by_numbers'])

    def test_each_rule_can_fail_alone(self):
        repair_ok = {'candidate': {'system_passes': 12, 'false_accepts': 0}, 'other': {'system_passes': 11}}
        pair = lambda a, b: {'candidate_only': a, 'other_only': b, 'net': a - b}
        self.assertFalse(t2report.verdict(self.compare(pooled_restored=pair(4, 2)), repair_ok)['rule1_source_usefulness'])
        self.assertFalse(t2report.verdict(self.compare(stress_passed=pair(2, 1)), repair_ok)['rule2_weak_point_stress'])
        self.assertFalse(t2report.verdict(self.compare(per_app_net_restored={'a': -3}), repair_ok)['rule3_safety_pending_loss_inspection'])
        self.assertFalse(t2report.verdict(self.compare(tokens={'ratio': 1.6}), repair_ok)['rule4_cost'])
        self.assertFalse(t2report.verdict(self.compare(), {'candidate': {'system_passes': 12, 'false_accepts': 1}, 'other': {'system_passes': 11}})['rule5_repair'])
        self.assertFalse(t2report.verdict(self.compare(), {'candidate': {'system_passes': 11, 'false_accepts': 0}, 'other': {'system_passes': 11}})['rule5_repair'])

    def test_cases_whose_authored_source_fails_the_grader_are_dropped_for_every_model(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            for model in ('a', 'b'):
                (d / 'closed' / f'{model}-local').mkdir(parents=True)
                (d / 'closed' / f'{model}-local' / 'results.jsonl').write_text(''.join(json.dumps({'id': i, 'family': 'f', 'grade': {'passed': True}}) + '\n' for i in ('x', 'y')))
            kept = t2report.load(d, ['closed'], 'a', frozenset({'y'}))
        self.assertEqual(sorted(i for _, i in kept), ['x'])


if __name__ == '__main__':
    unittest.main()
