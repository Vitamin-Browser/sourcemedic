"""Small reporting tools of the T3 round: raw-vs-resolved pairing, paired review delta, v6 sign test."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SP = Path(__file__).resolve().parents[1] / 'benchmarks/source_project'
sys.path.insert(0, str(SP))
import report_v6  # noqa: E402

PY = sys.executable


def write_jsonl(path, rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text('\n'.join(json.dumps(r) for r in rows) + '\n')


def result(i, passed, restored=False, tokens=10):
    return {'id': i, 'family': 'f', 'profile': 'obfuscated-control-flow', 'tokens': tokens, 'grade': {'passed': passed, 'restored': restored}}


class RawVsResolvedTest(unittest.TestCase):
    def test_pairs_are_counted_once_per_case_and_gold_control_drops_a_pair_for_every_model(self):
        root = Path(tempfile.mkdtemp())
        pairs = root / 'pairs.json'
        pairs.write_text(json.dumps({'a-sr1': 'a', 'b-sr1': 'b', 'c-sr1': 'c', 'd-sr1': 'd'}))
        # model m1: a raw-only, b resolved-only, c both, d (twin fails gold control)
        write_jsonl(root / 'raw' / 'm1-linked' / 'results.jsonl', [result('a', True, True), result('b', False), result('c', True), result('d', True)])
        write_jsonl(root / 'res' / 'm1-linked' / 'results.jsonl', [result('a-sr1', False), result('b-sr1', True, True), result('c-sr1', True), result('d-sr1', False)])
        # model m2 lacks the result for case c: the pair is dropped for m2 only
        write_jsonl(root / 'raw' / 'm2-linked' / 'results.jsonl', [result('a', False), result('b', False), result('d', True)])
        write_jsonl(root / 'res' / 'm2-linked' / 'results.jsonl', [result('a-sr1', True), result('b-sr1', True), result('c-sr1', True), result('d-sr1', True)])
        gold = root / 'gold.json'
        gold.write_text(json.dumps({'d-sr1': {'passed': False}, 'a-sr1': {'passed': True}}))
        out = root / 'out.json'
        subprocess.run([PY, str(SP / 'report_sr_pairs.py'), '--root', str(root), '--models', 'm1', 'm2', '--pair', f'raw:res:linked:{pairs}', '--gold-control', str(gold), '--output', str(out)], check=True, capture_output=True)
        report = json.loads(out.read_text())['models']
        self.assertEqual({k: report['m1'][k] for k in ('pairs', 'raw_passed', 'sr_passed', 'raw_only', 'sr_only', 'raw_restored', 'sr_restored')},
                         {'pairs': 3, 'raw_passed': 2, 'sr_passed': 2, 'raw_only': 1, 'sr_only': 1, 'raw_restored': 1, 'sr_restored': 1})
        self.assertEqual((report['m2']['pairs'], report['m2']['raw_passed'], report['m2']['sr_passed'], report['m2']['sr_only']), (2, 0, 2, 2))


class ReviewDeltaTest(unittest.TestCase):
    def test_paired_delta_uses_only_packets_where_both_arms_appear_and_hides_ids(self):
        d = Path(tempfile.mkdtemp())
        key = {'p1': {'labels': {'A': {'origin': 'x'}, 'B': {'origin': 'y'}, 'C': {'origin': 'control:compiled'}}}, 'p2': {'labels': {'A': {'origin': 'x'}, 'B': {'origin': 'control:compiled'}}}}
        (d / 'key.private.json').write_text(json.dumps(key))
        score = lambda n, m=0: {'semantic_fit': n, 'consistency': n, 'control_flow': n, 'interface': n, 'editability': n, 'misleading_name': m}
        write_jsonl(d / 'r.jsonl', [{'packet': 'p1', 'rater': 'r1', 'kind': 'model-assisted', 'ratings': {'A': score(4, 1), 'B': score(2), 'C': score(1)}},
                                    {'packet': 'p2', 'rater': 'r1', 'kind': 'model-assisted', 'ratings': {'A': score(5), 'B': score(1)}}])
        out = d / 'out.json'
        subprocess.run([PY, str(SP / 'review_pair_delta.py'), '--packets', str(d), '--ratings', str(d / 'r.jsonl'), '--arm', 'x', '--reference', 'y', '--output', str(out)], check=True, capture_output=True)
        result_ = json.loads(out.read_text())
        self.assertEqual(result_['packets'], 1)
        self.assertEqual(result_['mean_overall_delta'], 2.0)
        self.assertEqual(result_['misleading_name_flags'], {'arm': 1, 'reference': 0})
        self.assertNotIn('p1', out.read_text())


class SignTestTest(unittest.TestCase):
    def test_exact_two_sided_sign_test(self):
        self.assertEqual(report_v6.sign_p(0, 0), 1.0)
        self.assertAlmostEqual(report_v6.sign_p(10, 2), 0.0386, places=3)
        self.assertEqual(report_v6.sign_p(5, 5), 1.0)


if __name__ == '__main__':
    unittest.main()
