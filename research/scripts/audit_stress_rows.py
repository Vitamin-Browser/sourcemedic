"""Audit of stress rows (build_stress_rows.mjs output): counts, deferral reasons, overlap with the native dataset.

Prints JSON; reads private .local rows only. The native dataset's authored units are compared by
(upstream, source_file, source_start, source_end): the same authored body under a different compiled form is
intended augmentation, but it is reported here. Held-out data is never opened.

    /tmp/sourcemedic-readiness-venv/bin/python research/scripts/audit_stress_rows.py \
        [--rows .local/source-project-rows-stress-v1] [--native .local/source-project-dataset-v7/train.jsonl]
"""
import argparse
import collections
import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def lines(path):
    return [json.loads(line) for line in Path(path).read_text().split('\n') if line]  # not splitlines(): JSON.stringify writes U+2028 raw


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--rows', type=Path, default=ROOT / '.local/source-project-rows-stress-v1')
    parser.add_argument('--native', type=Path, default=ROOT / '.local/source-project-dataset-v7/train.jsonl')
    parser.add_argument('--previous', type=Path, nargs='*', default=[ROOT / '.local/source-project-rows-v1', ROOT / '.local/source-project-rows-v2'])
    args = parser.parse_args()
    rows = [r for f in sorted(args.rows.glob('rows-*.jsonl')) for r in lines(f)]
    deferred = [r for f in sorted(args.rows.glob('deferred-*.jsonl')) for r in lines(f)]
    ledgers = [json.loads(f.read_text()) for f in sorted(args.rows.glob('ledger-*.json'))]
    native = lines(args.native)
    native_units = collections.defaultdict(list)
    for r in native:
        p = r['provenance']
        native_units[(p['upstream'], p['source_file'], p['source_start'], p['source_end'])].append(r)
    previous_ids = set()
    previous_prompts = set()
    for d in args.previous:
        for f in d.glob('rows-*.jsonl'):
            for r in lines(f):
                previous_ids.add(r['id'])
                previous_prompts.add(hashlib.sha256((json.dumps(r['user'], separators=(',', ':'), ensure_ascii=False) + r['target']['source']).encode()).hexdigest())
    by_pc = collections.Counter((r['profile'], r['task_contract']) for r in rows)
    by_family = collections.defaultdict(collections.Counter)
    for r in rows:
        by_family[r['family']][f"{r['profile']}/{r['task_contract']}"] += 1
    ids = [r['id'] for r in rows]
    overlap = collections.Counter()
    shared_units = set()
    native_prompt_exact = 0
    for r in rows:
        p = r['provenance']
        key = (p['upstream'], p['source_file'], p['source_start'], p['source_end'])
        if key in native_units:
            overlap['rows_sharing_authored_unit_with_native_row'] += 1
            shared_units.add(key)
            if any(n['task_contract'] == r['task_contract'] for n in native_units[key]):
                overlap['same_contract_as_a_native_row_of_the_unit'] += 1
    unique_units = {(r['provenance']['upstream'], r['provenance']['source_file'], r['provenance']['source_start'], r['provenance']['source_end']) for r in rows}
    stress_in_native = collections.Counter((n['family'], n['provenance'].get('compiler_profile'), n['task_contract']) for n in native if n['provenance'].get('compiler_profile') != 'native-production')
    report = {
        'rows': len(rows), 'unique_ids': len(set(ids)), 'id_collisions_with_previous_rows': len(set(ids) & previous_ids),
        'prompt_target_duplicates_of_previous_rows': sum(1 for r in rows if hashlib.sha256((json.dumps(r['user'], separators=(',', ':'), ensure_ascii=False) + r['target']['source']).encode()).hexdigest() in previous_prompts),
        'by_profile_contract': {f'{a}/{b}': n for (a, b), n in sorted(by_pc.items())},
        'by_family': {k: dict(v) for k, v in sorted(by_family.items())},
        'deferral_reasons': dict(collections.Counter(d['reason'] for d in deferred).most_common()),
        'deferral_reasons_by_profile': {p: dict(collections.Counter(d['reason'] for d in deferred if d['profile'] == p).most_common()) for p in sorted({d['profile'] for d in deferred})},
        'per_app': [{k: l[k] for k in ('repo', 'profile', 'considered', 'adapted', 'byContract', 'closureReferencesPrimary', 'duplicatePrompts')} for l in ledgers],
        'authored_units_in_stress_rows': len(unique_units), 'native_dataset_rows': len(native),
        'overlap_with_native_dataset': {**{k: v for k, v in overlap.items() if v}, 'distinct_shared_authored_units': len(shared_units),
            'share_of_stress_rows': round(overlap['rows_sharing_authored_unit_with_native_row'] / max(1, len(rows)), 4)},
        'existing_stress_rows_in_native_dataset': {'/'.join(k): v for k, v in sorted(stress_in_native.items())},
    }
    print(json.dumps(report, indent=2))


if __name__ == '__main__':
    main()
