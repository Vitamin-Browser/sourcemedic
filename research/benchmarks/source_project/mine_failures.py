"""Failure mining on TRAINING rows with a trained checkpoint (plan section 6.5, T2 data).

For each behavior-qualifiable training row, sample one greedy answer and K temperature answers from the
checkpoint with the exact training prompt, judge every answer with the verifier on the SELECTION pools
(11, 97), and keep the verdicts, rename coverage and token log-probabilities. Nothing here uses the sealed
pool, any development set or any held-out data. The output feeds (a) repair trajectories, (b) verified
self-generated positives, (c) hard-row reweighting and (d) the confidence calibration of experiment H5b.

  python mine_failures.py --rows DIR [DIR ...] --teachers FILE.jsonl --checkpoint URI --output FILE.jsonl
"""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
from pathlib import Path
import sys
import threading

ROOT = Path(__file__).resolve().parents[3]
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(ROOT / 'research/scripts'))
from assemble_source_project_dataset import SYSTEM_V3, drop_duplicate_imports, load_rows  # noqa: E402
from sampling import ConfidenceSampler, confidence_features  # noqa: E402
from verify_client import Worker  # noqa: E402


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--rows', type=Path, nargs='+', required=True)
    parser.add_argument('--teachers', type=Path, required=True, help='teacher-verify jsonl: rows with eligible=true are mined')
    parser.add_argument('--checkpoint', required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--k', type=int, default=4)
    parser.add_argument('--temperature', type=float, default=0.8)
    parser.add_argument('--workers', type=int, default=8)
    parser.add_argument('--limit', type=int, default=0)
    parser.add_argument('--max-tokens', type=int, default=4096)
    args = parser.parse_args()
    verdicts = {r['id']: r for r in map(json.loads, filter(None, args.teachers.read_text().split('\n'))) if r.get('eligible')}
    rows = [row for directory in args.rows for row in load_rows(directory) if row['id'] in verdicts and row['split'] == 'train']
    done = set()
    if args.output.exists():
        done = {json.loads(l)['id'] for l in args.output.read_text().split('\n') if l}
    rows = [r for r in rows if r['id'] not in done]
    if args.limit:
        rows = rows[:args.limit]
    sampler = ConfidenceSampler(args.checkpoint, max_tokens=args.max_tokens)
    lock = threading.Lock()
    local = threading.local()

    def worker():
        if not hasattr(local, 'w'):
            local.w = Worker()
        return local.w

    def mine(row):
        w = worker()
        prepared = w.prepare(row['id'], row)
        if not prepared.get('ok'):
            return {'id': row['id'], 'family': row['family'], 'prepared': False, 'reason': prepared.get('reason')}
        user = drop_duplicate_imports(row['user'])
        messages = [{'role': 'system', 'content': SYSTEM_V3}, {'role': 'user', 'content': json.dumps(user, separators=(',', ':'))}]
        answers = [('greedy', s) for s in sampler.sample_many(messages, n=1, temperature=0.0)] + [('sample', s) for s in sampler.sample_many(messages, n=args.k, temperature=args.temperature)]
        records = []
        for kind, sample in answers:
            verdict = w.check(row['id'], sample['raw'], feedback=True, max_tokens=args.max_tokens)
            records.append({'kind': kind, 'raw': sample['raw'], 'tokens': sample['tokens'], 'stop_reason': sample['stop_reason'], 'features': confidence_features(sample),
                            'accepted': bool(verdict.get('accepted')), 'failed_at': verdict.get('failedAt'), 'reason': verdict.get('reason'), 'feedback': verdict.get('feedback'),
                            'restored': verdict.get('restored'), 'rename_coverage': (verdict.get('restoration') or {}).get('renameCoverage'),
                            'formatting_only': (verdict.get('restoration') or {}).get('formattingOnly'), 'ineligible': verdict.get('ineligible')})
        w.call({'op': 'drop', 'id': row['id']})
        teacher = verdicts[row['id']]
        return {'id': row['id'], 'family': row['family'], 'contract': row['task_contract'], 'profile': row['profile'], 'prepared': True, 'teacher_accepted': teacher.get('accepted'),
                'strength': prepared.get('strength'), 'answers': records}

    with args.output.open('a') as handle, ThreadPoolExecutor(max_workers=args.workers) as pool:
        futures = [pool.submit(mine, row) for row in rows]
        for count, future in enumerate(as_completed(futures), 1):
            try:
                record = future.result()
            except Exception as error:
                print('error', str(error)[:160], flush=True)
                continue
            with lock:
                handle.write(json.dumps(record) + '\n')
                handle.flush()
            if count % 25 == 0:
                print(json.dumps({'mined': count, 'of': len(rows)}), flush=True)
    sampler.close()


if __name__ == '__main__':
    main()
