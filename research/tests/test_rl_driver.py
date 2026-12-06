"""Offline checks of the RL driver: its episodes must be exactly the production prompts, and its pool must never contain non-train or unverified rows."""
import json
from pathlib import Path
import sys
import tempfile
import types
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'scripts'), str(ROOT), str(ROOT / 'benchmarks/source_project')]
import rl_source_project as rl  # noqa: E402
from assemble_source_project_dataset import SYSTEM_V3  # noqa: E402
from source_reconstruction import restore_checked  # noqa: E402

USER = {'unit_kind': 'function', 'requested_language': 'typescript', 'compiled_units': [{'kind': 'FunctionDeclaration', 'code': 'function a(b){return b+1}'}], 'public_imports': [], 'context_kind': 'local',
        'execution_mode': 'callable', 'compiled_contract': {}, 'external_bindings': []}


def row(i, split='train', profile='native-production', target='export function addOne(value: number) { return value + 1 }'):
    return {'id': i, 'split': split, 'family': 'o/p', 'profile': profile, 'task_contract': 'local', 'user': USER, 'language': 'typescript',
            'target': {'source': target},
            'provenance': {'source_file': 'f.ts', 'source_start': 1, 'source_end': 2, 'compiled_sha256': 'x'}}


class PromptParityTest(unittest.TestCase):
    def test_episodes_match_restore_checked_exactly(self):
        seen = []

        def sample(messages):
            seen.append(messages)
            return {'raw': '{"bad":1}'}

        feedback = {'error': 'x', 'hint': 'y'}
        verify = lambda unit, raw, seed=11, feedback=True: {'accepted': False, 'eligible': True, 'feedback': {'error': 'x', 'hint': 'y'}}
        restore_checked(USER, sample, verify, max_attempts=2, system=SYSTEM_V3, repair_mode='single_turn')
        self.assertEqual(seen[0], rl.one_shot_messages(USER))
        self.assertEqual(seen[1], rl.repair_messages(USER, '{"bad":1}', feedback))


class PoolTest(unittest.TestCase):
    def build(self, rows, verdicts, **overrides):
        tmp = Path(tempfile.mkdtemp())
        (tmp / 'rows-a.jsonl').write_text('\n'.join(json.dumps(r) for r in rows) + '\n')
        teachers = tmp / 'teachers.jsonl'
        teachers.write_text('\n'.join(json.dumps(v) for v in verdicts) + '\n')
        args = types.SimpleNamespace(rows=[tmp], teachers=[teachers], seen=None, mined=[], max_prompt_chars=28000, **overrides)
        return rl.load_pool(args)

    def test_only_verified_train_rows_enter_the_pool(self):
        rows = [row('a'), row('b', split='dev'), row('c'), row('d'), row('e', split='heldout')]
        verdicts = [{'id': 'a', 'eligible': True, 'accepted': True}, {'id': 'b', 'eligible': True, 'accepted': True}, {'id': 'c', 'eligible': True, 'accepted': False},
                    {'id': 'd', 'eligible': False, 'accepted': False}, {'id': 'e', 'eligible': True, 'accepted': True}]
        pool, by_family = self.build(rows, verdicts)
        self.assertEqual([r['id'] for r in pool], ['a'])
        self.assertEqual(by_family, {'o/p': 1})

    def test_duplicate_rows_collapse_and_a_resolved_twin_replaces_its_original(self):
        rows = [row('a', target='A'), row('a', target='A'), row('b', target='B'), row('b-sr1', target='B')]
        verdicts = [{'id': i, 'eligible': True, 'accepted': True} for i in ('a', 'b', 'b-sr1')]
        pool, _ = self.build(rows, verdicts)
        self.assertEqual(sorted(r['id'] for r in pool), ['a', 'b-sr1'])

    def test_rows_with_identical_prompt_and_target_collapse_across_profiles(self):
        rows = [row('native-1', profile='native-production'), row('terser-1', profile='terser-dense'), row('other', target='another target')]
        verdicts = [{'id': i, 'eligible': True, 'accepted': True} for i in ('native-1', 'terser-1', 'other')]
        pool, _ = self.build(rows, verdicts)
        self.assertEqual(sorted(r['id'] for r in pool), ['native-1', 'other'], 'the first listed row of a content duplicate wins')

    def test_oversized_prompts_are_skipped(self):
        pool, _ = self.build([row('a')], [{'id': 'a', 'eligible': True, 'accepted': True}], )
        self.assertEqual(len(pool), 1)
        tmp = Path(tempfile.mkdtemp())
        (tmp / 'rows-a.jsonl').write_text(json.dumps(row('a')) + '\n')
        (tmp / 't.jsonl').write_text(json.dumps({'id': 'a', 'eligible': True, 'accepted': True}) + '\n')
        small = types.SimpleNamespace(rows=[tmp], teachers=[tmp / 't.jsonl'], seen=None, mined=[], max_prompt_chars=50)
        self.assertEqual(rl.load_pool(small)[0], [])


if __name__ == '__main__':
    unittest.main()
