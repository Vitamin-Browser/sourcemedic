"""Behavior-verify the adapted authored teachers of source-project rows (plan B3, R14).

For each row: rebuild the behavior oracle from its learner input alone, qualify it (reference exercised,
deterministic, primary-mutation sensitive) and run the adapted target through the full staged grader on
the two SELECTION pools (11, 97). The result is a per-row verdict; nothing is written into the rows.

  python verify_teachers.py --rows DIR [DIR ...] --output FILE.jsonl [--workers 8] [--limit N]
"""
import argparse
import collections
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'research/benchmarks/source_project'))
from verify_client import Pool  # noqa: E402


def load_rows(directories):
    rows = []
    for directory in directories:
        for file in sorted(Path(directory).glob('rows-*.jsonl')):
            rows.extend(json.loads(line) for line in file.read_text().split('\n') if line)  # not splitlines(): JSON.stringify writes U+2028 raw
    return rows


def verify(worker, row, decoder_gate=None, allow_async=False, probe_pack=None, model_compiler_cache=False):
    prepared = worker.prepare(row['id'], row, decoder_gate=decoder_gate, allow_async=allow_async, probe_pack=probe_pack, model_compiler_cache=model_compiler_cache)
    record = {'id': row['id'], 'family': row['family'], 'profile': row['profile'], 'contract': row['task_contract'], 'eligible': bool(prepared.get('ok')),
              'reason': prepared.get('reason'), 'strength': prepared.get('strength')}
    if prepared.get('ok'):
        result = worker.check(row['id'], json.dumps(row['target']))
        if result.get('ineligible'):
            record.update({'eligible': False, 'reason': result['ineligible']})
            worker.call({'op': 'drop', 'id': row['id']})
            return record
        record.update({'accepted': bool(result.get('accepted')), 'failed_at': result.get('failedAt'), 'fail_reason': result.get('reason'), 'feedback': result.get('feedback'),
                       'restored': result.get('restored'), 'rename_coverage': (result.get('restoration') or {}).get('renameCoverage')})
        worker.call({'op': 'drop', 'id': row['id']})
    return record


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--rows', type=Path, nargs='+', required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--workers', type=int, default=8)
    parser.add_argument('--limit', type=int, default=0)
    parser.add_argument('--decoder-gate', choices=['any', 'call'], default=None, help="'call' narrows the obfuscator-decoder exclusion to real decoder calls (opt-in; default keeps the historical gate)")
    parser.add_argument('--allow-async', action='store_true', help='qualify and verify async primary functions via deterministic promise settlement (opt-in)')
    parser.add_argument('--probe-pack', choices=['v2', 'v3'], default=None, help='probe pack (v3 adds AST-guided nested/destructured/threshold probes; opt-in)')
    parser.add_argument('--model-compiler-cache', action='store_true', help='model React Compiler memo cache c(N) silently (opt-in)')
    parser.add_argument('--split', default='train', help='only rows of this split (development rows are never training data)')
    args = parser.parse_args()
    rows = [r for r in load_rows(args.rows) if r['split'] == args.split]
    if args.limit:
        rows = rows[:args.limit]
    pool = Pool(args.workers)
    try:
        results = pool.map(lambda w, r: verify(w, r, args.decoder_gate, args.allow_async, args.probe_pack, args.model_compiler_cache), rows)
    finally:
        pool.close()
    args.output.write_text(''.join(json.dumps(r) + '\n' for r in results))
    by = collections.Counter()
    for r in results:
        key = (r.get('contract'), 'accepted' if r.get('accepted') else ('rejected@' + str(r.get('failed_at'))) if r.get('eligible') else 'ineligible:' + str(r.get('reason') or r.get('error')))
        by[key] += 1
    for key, n in sorted(by.items(), key=lambda x: -x[1]):
        print(n, key)
    print(json.dumps({'rows': len(results), 'eligible': sum(bool(r.get('eligible')) for r in results), 'accepted': sum(bool(r.get('accepted')) for r in results)}))


if __name__ == '__main__':
    main()
