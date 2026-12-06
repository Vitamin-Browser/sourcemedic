"""Collision resolution, name confidence and CSP request options."""
import math
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
from csp_refinement_harness import name_confidence, select_refinement_targets  # noqa: E402
from guided_inference import extract_symbol_logprobs  # noqa: E402
from heal_service import BadRequestError, resolve_csp_options, validate_csp_overrides, validate_heal_request  # noqa: E402
from z3_maxsmt_solver import candidate_cost, solve_maxsmt_assignment  # noqa: E402


class NameLogprobs(unittest.TestCase):
    TOKENS = ['{"', 'bindings', '":{"', 's0:a', '":"', 'user', 'Email', '","', 's1:b', '":"', 'x', '"}}']
    LPS = [-0.1, -0.1, -0.1, -0.1, -0.1, -0.5, -1.0, -0.2, -0.1, -0.1, -2.0, -0.1]

    def test_sums_every_token_of_the_name(self):
        out = extract_symbol_logprobs(self.TOKENS, self.LPS)
        self.assertEqual(out['s0:a'], {'logp': -1.5, 'tokens': 2, 'first': -0.5})
        self.assertEqual(out['s1:b']['logp'], -2.0)

    def test_missing_logprob_leaves_the_name_unknown(self):
        lps = list(self.LPS)
        lps[6] = None
        self.assertNotIn('s0:a', extract_symbol_logprobs(self.TOKENS, lps))
        self.assertEqual(extract_symbol_logprobs(self.TOKENS, None), {})

    def test_confidence_is_joint_probability_or_none(self):
        sample = {'name_logprobs': {'s0:a': {'logp': -1.5}}, 'confidences': {'s1:b': 0.4}}
        self.assertAlmostEqual(name_confidence(sample, 's0:a'), math.exp(-1.5))
        self.assertEqual(name_confidence(sample, 's1:b'), 0.4)
        self.assertIsNone(name_confidence(sample, 's2:c'))


class RefinementTargets(unittest.TestCase):
    def test_rank_based_selection_includes_unknown(self):
        bindings = [{'key': k} for k in ('a', 'b', 'c', 'd', 'e', 'p')]
        names = {k: k.upper() for k in ('a', 'b', 'c', 'd', 'e', 'p')}
        confs = {'a': 0.9, 'b': 0.2, 'c': 0.6, 'd': 0.95, 'p': 1.0}
        targets, settled = select_refinement_targets(bindings, names, confs, {'e'}, {'p': 'P'}, fraction=0.25, limit=10)
        self.assertEqual([b['key'] for b in targets], ['e', 'b'])
        self.assertEqual(set(settled), {'a', 'd', 'p'})

    def test_limit_and_zero_fraction(self):
        bindings = [{'key': k} for k in 'abc']
        names = {k: k for k in 'abc'}
        targets, _ = select_refinement_targets(bindings, names, {'a': .1, 'b': .2, 'c': .3}, set(), {}, fraction=0, limit=5)
        self.assertEqual(targets, [])


class Solver(unittest.TestCase):
    SYMS = [{'key': 's1:a', 'candidates': [{'name': 'total', 'weight': 0.9}, {'name': 'sum', 'weight': 0.89}]},
            {'key': 's1:b', 'candidates': [{'name': 'total', 'weight': 0.88}]}]

    def test_z3_beats_greedy_when_alternatives_exist(self):
        z3 = solve_maxsmt_assignment(symbols=self.SYMS, pairwise_neq=[('s1:a', 's1:b')], solver='z3')
        greedy = solve_maxsmt_assignment(symbols=self.SYMS, pairwise_neq=[('s1:a', 's1:b')], solver='greedy')
        self.assertEqual(z3['assignment'], {'s1:a': 'sum', 's1:b': 'total'})
        self.assertEqual((z3['coupled_symbols'], z3['greedy_differences']), (2, 2))
        self.assertEqual(greedy['assignment'], {'s1:a': 'total', 's1:b': 'total2'})
        self.assertEqual([f['key'] for f in greedy['used_fallbacks']], ['s1:b'])

    def test_objective_is_joint_likelihood(self):
        syms = [{'key': 'a', 'candidates': [{'name': 'n', 'weight': 0.99}]},
                {'key': 'b', 'candidates': [{'name': 'n', 'weight': 0.6}, {'name': 'm', 'weight': 0.02}]}]
        result = solve_maxsmt_assignment(symbols=syms, pairwise_neq=[('a', 'b')],
                                         allow_auto_suffix_fallback=False, allow_keep_original=False)
        self.assertEqual(result['assignment'], {'a': 'n', 'b': 'm'})
        self.assertEqual(candidate_cost(1.0), 0)
        self.assertEqual(candidate_cost(0.5), 693)

    def test_greedy_reports_unassignable_symbols(self):
        syms = [{'key': 'a', 'candidates': ['n']}, {'key': 'b', 'candidates': ['n']}]
        result = solve_maxsmt_assignment(symbols=syms, pairwise_neq=[('a', 'b')], solver='greedy',
                                         allow_auto_suffix_fallback=False, allow_keep_original=False)
        self.assertFalse(result['sat'])
        self.assertEqual(result['conflict_keys'], ['a', 'b'])


class Options(unittest.TestCase):
    def test_presets_and_overrides(self):
        self.assertEqual(resolve_csp_options({'use_csp': False}),
                         {'use_csp': False, 'solver': 'z3', 'z3_topk': 1, 'csp_rounds': 0, 'refine': False,
                          'auto_escalate': False})
        full = resolve_csp_options({'use_csp': True, 'z3_topk': 9, 'refine': False, 'solver': 'greedy'})
        self.assertEqual((full['z3_topk'], full['refine'], full['solver'], full['csp_rounds']), (3, False, 'greedy', 2))

    def test_operator_overrides_win(self):
        options = resolve_csp_options({'use_csp': False, 'z3_topk': 1}, {'use_csp': True, 'z3_topk': 3})
        self.assertEqual((options['use_csp'], options['csp_rounds'], options['z3_topk'], options['refine']), (True, 2, 3, True))
        self.assertEqual(options['operator_overrides'], ['use_csp', 'z3_topk'])
        self.assertNotIn('operator_overrides', resolve_csp_options({}))
        with self.assertRaises(ValueError):
            validate_csp_overrides({'solver': 'sat'})
        with self.assertRaises(ValueError):
            validate_csp_overrides({'code': 'x'})

    def test_validation(self):
        with self.assertRaises(BadRequestError):
            validate_heal_request({'code': 'x', 'solver': 'sat'})
        with self.assertRaises(BadRequestError):
            validate_heal_request({'code': 'x', 'refine': 1})
        validate_heal_request({'code': 'x', 'solver': 'greedy', 'refine': True, 'auto_escalate': False})


if __name__ == '__main__':
    unittest.main()
