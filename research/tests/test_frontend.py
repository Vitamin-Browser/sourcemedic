"""The Python wrapper of the inference-time front-end must never raise and never make a prompt worse than not using it."""
import os
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'benchmarks/source_project')]
import frontend  # noqa: E402

NODE = '/tmp/sourcemedic-supported-node/node-v24.15.0-linux-x64/bin/node'
PLAIN = {'unit_kind': 'function', 'requested_language': 'js', 'compiled_units': [{'asset': 'a.js', 'kind': 'primary_function_carrier', 'primary': True, 'declaration_kind': None, 'emission_order': 0,
                                                                                  'code': 'function f(a){return a+1}'}], 'public_imports': [], 'context_kind': 'x', 'execution_mode': 'sloppy',
         'compiled_contract': {'declared_parameter_count': 1}, 'external_bindings': []}


class FrontendTest(unittest.TestCase):
    def test_missing_node_returns_the_original_prompt(self):
        user, info = frontend.resolve_prompt(PLAIN, node='/nonexistent/node')
        self.assertIs(user, PLAIN)
        self.assertFalse(info['applied'])
        self.assertTrue(info['reason'].startswith('frontend_unavailable'))

    @unittest.skipUnless(os.path.exists(NODE), 'supported node not installed')
    def test_prompt_without_machinery_is_returned_unchanged(self):
        user, info = frontend.resolve_prompt(PLAIN, node=NODE)
        self.assertEqual(user, PLAIN)
        self.assertFalse(info['applied'])
        self.assertEqual(info['reason'], 'no_string_array_machinery')
        self.assertNotIn('user', info)


if __name__ == '__main__':
    unittest.main()
