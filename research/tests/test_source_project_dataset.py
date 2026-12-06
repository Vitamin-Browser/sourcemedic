import copy
import json
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
sys.path.insert(0, str(ROOT / 'benchmarks/source_project'))
import assemble_source_project_dataset as assembler  # noqa: E402


def row(family, contract, index, imports=True):
    units = [{'asset': 'asset-1.js', 'kind': 'primary_function_carrier', 'code': f'function f{index}(a){{return g(a)+{index}}}', 'primary': True, 'declaration_kind': None, 'emission_order': 1 if imports else 0}]
    public = ['import{x as g}from"./c.js";']
    if imports:
        units.insert(0, {'asset': 'asset-1.js', 'kind': 'ImportDeclaration', 'code': public[0], 'primary': False, 'declaration_kind': None, 'emission_order': 0})
    source = f'function compute{index}(value) {{\n  const result = helper(value) + {index};\n  return result * 2; // keeps the body above the minimum size\n}}\n'
    return {'id': f'{family}-{contract}-{index}', 'split': 'train', 'family': family, 'task_contract': contract, 'profile': 'native-production', 'language': 'js',
        'user': {'unit_kind': 'function', 'requested_language': 'js', 'compiled_units': units, 'public_imports': public, 'context_kind': 'x', 'external_bindings': ['g']},
        'target': {'unit_kind': 'function', 'language': 'js', 'path': 'recovered/unit.js', 'suggested_name': f'compute{index}', 'source': source},
        'provenance': {'origin': 'o', 'upstream': family, 'project_id': '1', 'revision': 'r', 'wave': 'w', 'source_file': f'src/{index}.js', 'source_start': index, 'source_end': index + 9,
            'source_sha256': 's', 'compiled_sha256': 'c', 'map_sha256': 'm', 'license': 'MIT'}, 'authored_source_sha256': 'a',
        'adaptation': {'renamedReferences': 1, 'renamedBindings': 1, 'replacedTypes': 0, 'verification': {'syntax': 'pass', 'linkage': 'pass', 'typecheck': 'not_applicable'}}}


class AssemblerTests(unittest.TestCase):
    def test_system_prompt_is_the_evaluation_prompt(self):
        import run_linked
        self.assertEqual(assembler.SYSTEM_V3, run_linked.SYSTEM_LINKED)

    def test_duplicate_import_units_are_dropped_and_order_renumbered(self):
        records, _ = assembler.assemble([row('a/a', 'linked', i) for i in range(3)] + [row('b/b', 'local', i, imports=False) for i in range(3)])
        for record in records:
            user = json.loads(record['messages'][1]['content'])
            self.assertTrue(all(u['kind'] != 'ImportDeclaration' for u in user['compiled_units']))
            self.assertEqual([u['emission_order'] for u in user['compiled_units']], list(range(len(user['compiled_units']))))
            self.assertEqual(user['public_imports'], ['import{x as g}from"./c.js";'])

    def test_equal_family_mass_and_contract_split_with_fallback(self):
        rows = [row('a/a', 'linked', i) for i in range(4)] + [row('a/a', 'local', 10 + i) for i in range(4)] + [row('b/b', 'local', 20 + i) for i in range(2)]
        records, report = assembler.assemble(rows)
        mass = lambda f, c=None: sum(r['example_weight'] for r in records if r['family'] == f and (c is None or r['task_contract'] == c))
        self.assertAlmostEqual(mass('a/a'), mass('b/b'))
        self.assertAlmostEqual(mass('a/a', 'linked'), mass('a/a', 'local'))
        self.assertAlmostEqual(mass('b/b', 'local'), mass('b/b'))  # no linked rows: whole family mass on the contract it has
        self.assertAlmostEqual(sum(r['example_weight'] for r in records), len(records))
        self.assertEqual(report['repair_share'], 0.0)

    def test_conflicting_prompts_and_small_targets_are_filtered(self):
        a, b = row('a/a', 'local', 1), row('a/a', 'local', 1)
        b['target'] = dict(b['target'], source=b['target']['source'] + '// different')
        small = row('a/a', 'local', 2); small['target']['source'] = 'x'
        records, report = assembler.assemble([a, b, small])
        self.assertEqual(len(records), 1)
        self.assertEqual(report['filters'].get('conflicting_prompt_groups'), 1)
        self.assertEqual(report['filters'].get('target_below_minimum_size'), 1)

    def test_targets_carry_no_authored_path_and_behavior_is_not_claimed(self):
        records, _ = assembler.assemble([row('a/a', 'local', 1)])
        record = records[0]
        self.assertNotIn('src/1.js', record['messages'][2]['content'])
        self.assertFalse(record['validation']['behavior_verified'])
        self.assertFalse(record['validation']['rl_eligible'])


if __name__ == '__main__':
    unittest.main()
