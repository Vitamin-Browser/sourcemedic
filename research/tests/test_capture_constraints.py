"""A CSP must preserve legal original programs while rejecting actual capture."""
import json
from pathlib import Path
import subprocess
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'src'))
from z3_maxsmt_solver import build_constraints_from_extraction, solve_maxsmt_assignment


def extract(code):
    result = subprocess.run(['node', '--input-type=module', '-e',
        "import {extractJsBindings} from './src/ast_rename_engine.mjs';"
        "console.log(JSON.stringify(extractJsBindings(JSON.parse(process.argv[1]),{includeAll:true}).bindings));",
        json.dumps(code)], cwd=ROOT, text=True, capture_output=True, check=True)
    return json.loads(result.stdout)


class CaptureConstraints(unittest.TestCase):
    def test_existing_shadowed_names_can_remain_pinned(self):
        bindings = extract('const x=1;function f(){const x=2;return x}console.log(x,f())')
        xs = [b for b in bindings if b['name'] == 'x']
        self.assertEqual(len(xs), 2)
        symbols, edges = build_constraints_from_extraction(js_bindings=bindings,
            pinned_v1={b['key']: b['name'] for b in bindings})
        solved = solve_maxsmt_assignment(symbols=symbols, pairwise_neq=edges,
            allow_auto_suffix_fallback=False, allow_keep_original=True)
        self.assertTrue(solved['sat'], solved)
        self.assertEqual([solved['assignment'][b['key']] for b in xs], ['x', 'x'])

    def test_actual_capture_remains_forbidden(self):
        bindings = extract('const a=1;function f(){const b=2;return a+b}console.log(f())')
        pair = [b for b in bindings if b['name'] in ('a', 'b')]
        symbols, edges = build_constraints_from_extraction(js_bindings=bindings,
            candidate_map={b['key']: [{'name': 'amount', 'weight': 1.}] for b in pair},
            pinned_v1={b['key']: b['name'] for b in bindings if b not in pair})
        solved = solve_maxsmt_assignment(symbols=symbols, pairwise_neq=edges,
            allow_auto_suffix_fallback=False, allow_keep_original=False)
        self.assertFalse(solved['sat'], solved)
        self.assertTrue(solved['conflict_keys'])

    def test_capture_graph_has_no_twelve_scope_cutoff(self):
        code = 'const a=1;function f(){const b=2;return ' + '(()=>{' * 18 + 'return a+b' + '})()' * 18 + '}console.log(f())'
        # Valid return propagation through nested closures.
        code = 'const a=1;function f(){const b=2;' + 'return (()=>{' * 18 + 'return a+b;' + '})();' * 18 + '}console.log(f())'
        bindings = extract(code)
        outer = next(b for b in bindings if b['name'] == 'a')
        inner = next(b for b in bindings if b['name'] == 'b')
        self.assertIn(inner['key'], outer['capture_conflicts'])


if __name__ == '__main__': unittest.main()
