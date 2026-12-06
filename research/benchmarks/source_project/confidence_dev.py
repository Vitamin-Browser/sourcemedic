"""Capture token log-probabilities for a finished one-shot run on a frozen case set (experiment H5b, evaluation side).

Re-samples each case greedily with the same prompt and checkpoint, records the confidence features, and attaches the
sealed grade: the stored grade when the answer is identical to the run's earlier answer, a fresh grade otherwise.
The development set is used to EVALUATE a calibration fitted on training rows; it is never fitted on.

  python confidence_dev.py --cases DIR --run RUN_DIR --checkpoint URI --condition local|linked --output FILE.jsonl
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import subprocess
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
sys.path.insert(0, str(HERE))
from run_linked import SYSTEM_LINKED, rows  # noqa: E402
from sampling import ConfidenceSampler, confidence_features  # noqa: E402


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--cases', type=Path, required=True)
    parser.add_argument('--run', type=Path, required=True)
    parser.add_argument('--checkpoint', required=True)
    parser.add_argument('--condition', choices=['local', 'linked'], required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--node', default='node')
    parser.add_argument('--max-tokens', type=int, default=8192)
    parser.add_argument('--concurrency', type=int, default=4)
    args = parser.parse_args()
    cases = rows(args.cases / 'cases.jsonl')
    earlier = {r['id']: r for r in rows(args.run / 'responses.jsonl')}
    grades = {r['id']: r for r in rows(args.run / 'results.jsonl')}
    done = {r['id'] for r in rows(args.output)}
    sampler = ConfidenceSampler(args.checkpoint, max_tokens=args.max_tokens)

    def work(case):
        messages = [{'role': 'system', 'content': SYSTEM_LINKED}, {'role': 'user', 'content': json.dumps(case['user'][args.condition], separators=(',', ':'))}]
        sample = sampler.sample_many(messages, n=1, temperature=0.0)[0]
        same = case['id'] in earlier and earlier[case['id']].get('raw') == sample['raw']
        if same:
            grade = grades[case['id']]['grade']
        else:
            process = subprocess.run([args.node, str(ROOT / 'research/benchmarks/source_project/grade_linked.mjs')], input=json.dumps({'case': case, 'response': {'raw': sample['raw'], 'tokens': sample['tokens'], 'maxTokens': args.max_tokens}}),
                                     text=True, capture_output=True, timeout=120, check=True, cwd=ROOT / 'research')
            grade = json.loads(process.stdout)
        return {'id': case['id'], 'family': case['family'], 'profile': case['profile'], 'identical_to_earlier': same, 'features': confidence_features(sample), 'tokens': sample['tokens'],
                'passed': bool(grade.get('passed')), 'restored': bool(grade.get('restored')), 'failed_at': grade.get('failedAt')}
    try:
        with args.output.open('a') as handle, ThreadPoolExecutor(max_workers=args.concurrency) as pool:
            for record in pool.map(work, [c for c in cases if c['id'] not in done]):
                handle.write(json.dumps(record) + '\n')
                handle.flush()
    finally:
        sampler.close()


if __name__ == '__main__':
    main()
