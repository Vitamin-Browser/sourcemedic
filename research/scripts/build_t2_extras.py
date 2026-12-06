"""Turn failure-mining output into T2 training examples (plan 6.3-6.5): verified repair and verified self-generated targets.

Inputs: row directories (adapted teachers), teacher-verify jsonl (behavior verdict of each teacher), mined jsonl
(mine_failures.py output: verdicts for sampled answers on the SELECTION pools). Outputs `extras.jsonl` records:

  kind 'repair'         failed answer + compiled-evidence feedback -> a verified correct target
                        (the behavior-verified adapted teacher; otherwise a verified self-generated answer)
  kind 'verified_self'  row whose teacher is NOT behavior-verified or was rejected, but the checkpoint produced a
                        verified, restored, non-formatting answer: that answer becomes the target
  kind 'hard'           row whose teacher is behavior-verified but the checkpoint's greedy answer failed or at most
                        half the samples were accepted (hard-row replay; assembled as an ordinary source task)

Everything is derived from selection-pool verdicts; the sealed pool, development sets and held-out data are not read.
Repair prompts mirror research/source_reconstruction.restore_checked(repair_mode='single_turn') exactly.
"""
import argparse
import collections
import hashlib
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'research/scripts'))
from assemble_source_project_dataset import SYSTEM_V3, drop_duplicate_imports, load_rows, sha  # noqa: E402
from assemble_oss_reconstruction import weighted  # noqa: E402

REPAIR_ACTION = 'Repair the entire primary unit; preserve its interface and effects. Return a different, corrected source object.'
REPAIRABLE = {'behavior', 'linkage', 'typecheck', 'syntax', 'schema'}


def normalized(raw):
    """A model answer as a canonical target object, or None when it is not exactly one valid unit object."""
    try:
        value = json.loads(raw)
    except Exception:
        return None
    keys = {'unit_kind', 'language', 'path', 'suggested_name', 'source'}
    return value if isinstance(value, dict) and set(value) == keys else None


def record(kind, row, messages, target, extra):
    text, weights = weighted(target)
    provenance = row['provenance']
    return {'id': 'oss-source-v3-' + kind + '-' + sha((row['id'] + messages[1]['content'] + text).encode())[:20], 'split': 'train', 'family': row['family'], 'source_kind': 'oss-authored-source-reconstruction-v2',
            'task_type': 'function', 'task_contract': row['task_contract'], 'kind': kind, 'messages': messages + [{'role': 'assistant', 'content': text}], 'loss_weights': weights, 'example_weight': 1.0,
            'provenance': {'origin': provenance['origin'], 'upstream': provenance['upstream'], 'project_id': provenance['project_id'], 'revision': provenance['revision'], 'split': 'train', 'wave': provenance['wave'],
                           'source_file': provenance['source_file'], 'source_sha256': provenance['source_sha256'], 'source_start': provenance['source_start'], 'source_end': provenance['source_end'],
                           'compiled_sha256': provenance['compiled_sha256'], 'map_sha256': provenance['map_sha256'], 'license': provenance['license'], 'compiler_profile': row['profile'], 'row_id': row['id']},
            'validation': {'supported_context': row['task_contract'], **extra, 'behavior_verified': True, 'selection_pools': [11, 97], 'sealed_pool_used': False, 'rl_eligible': False, 'full_project_recovery_claim': False}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--rows', type=Path, nargs='+', required=True)
    parser.add_argument('--teachers', type=Path, required=True)
    parser.add_argument('--mined', type=Path, nargs='+', required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--max-repair-per-row', type=int, default=2)
    parser.add_argument('--max-raw-chars', type=int, default=6000)
    args = parser.parse_args()
    rows = {r['id']: r for d in args.rows for r in load_rows(d)}
    teachers = {r['id']: r for r in map(json.loads, filter(None, args.teachers.read_text().split('\n')))}
    out, stats = [], collections.Counter()
    for path in args.mined:
        for line in filter(None, path.read_text().split('\n')):
            m = json.loads(line)
            row = rows.get(m['id'])
            if not row or not m.get('prepared'):
                continue
            teacher_ok = bool(teachers.get(m['id'], {}).get('accepted'))
            answers = m['answers']
            good = [a for a in answers if a['accepted'] and a.get('restored') and not a.get('formatting_only')]
            greedy = next(a for a in answers if a['kind'] == 'greedy')
            accepted_fraction = sum(a['accepted'] for a in answers) / len(answers)
            user = drop_duplicate_imports(row['user'])
            base = [{'role': 'system', 'content': SYSTEM_V3}, {'role': 'user', 'content': json.dumps(user, separators=(',', ':'))}]
            stats['rows_mined'] += 1
            # (a) verified repair trajectories
            target = row['target'] if teacher_ok else (normalized(max(good, key=lambda a: a.get('rename_coverage') or 0)['raw']) if good else None)
            if target is not None:
                seen, taken = set(), 0
                for answer in answers:
                    if answer['accepted'] or answer.get('failed_at') not in REPAIRABLE or not answer.get('feedback') or len(answer['raw']) > args.max_raw_chars or answer.get('ineligible'):
                        continue
                    signature = (answer['failed_at'], answer.get('reason'), sha(answer['raw'].encode())[:8])
                    if signature in seen or json.dumps(answer['raw']) == json.dumps(json.dumps(target, separators=(',', ':'))):
                        continue
                    seen.add(signature)
                    request = {**user, 'previous_failed_proposal': answer['raw'], 'verification_feedback': answer['feedback'], 'required_action': REPAIR_ACTION}
                    out.append(record('repair', row, [base[0], {'role': 'user', 'content': json.dumps(request, separators=(',', ':'))}], target,
                                      {'repair_of': {'failed_at': answer['failed_at'], 'reason': answer.get('reason')}, 'target_origin': 'verified_teacher' if teacher_ok else 'verified_self'}))
                    stats['repair_' + ('teacher' if teacher_ok else 'self')] += 1
                    taken += 1
                    if taken >= args.max_repair_per_row:
                        break
            # (b) verified self-generated targets where the teacher cannot be used
            if not teacher_ok and good:
                best = max(good, key=lambda a: (a.get('rename_coverage') or 0, -a['tokens']))
                target_self = normalized(best['raw'])
                if target_self is not None:
                    out.append(record('verified_self', row, base, target_self, {'target_origin': 'verified_self', 'teacher': 'checkpoint answer accepted on both selection pools; teacher missing or rejected'}))
                    stats['verified_self'] += 1
            # (c) hard rows (teacher verified, checkpoint weak)
            if teacher_ok and (not greedy['accepted'] or accepted_fraction <= 0.5):
                out.append(record('hard', row, base, row['target'], {'target_origin': 'verified_teacher', 'accepted_fraction': round(accepted_fraction, 2)}))
                stats['hard'] += 1
    args.output.write_text(''.join(json.dumps(r, separators=(',', ':')) + '\n' for r in out))
    print(json.dumps({'examples': len(out), 'stats': dict(stats), 'by_kind_family': {f'{k}': dict(collections.Counter(r['family'] for r in out if r['kind'] == k)) for k in ('repair', 'verified_self', 'hard')}}, indent=2))


if __name__ == '__main__':
    main()
