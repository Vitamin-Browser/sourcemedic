"""Paired report for the linked-callable experiments (H0/H1/H2), screening level.

Reads runs laid out as ROOT/SET/MODEL-CONDITION/{specification,results}.jsonl.
Every comparison pairs the SAME frozen cases. With two or three development
apps these are screening results: discordant counts and an exact two-sided sign
test, never population estimates. A case counts as passing only when every
stage passes (framing through behavior); restoration is reported separately so
a pass cannot hide an unchanged-identity output.
"""
import argparse
import json
from math import comb
from pathlib import Path


def rows(path):
    return [json.loads(line) for line in Path(path).read_text().splitlines() if line.strip()]


def sign_test(wins, losses):
    n = wins + losses
    if not n:
        return 1.0
    k = min(wins, losses)
    return min(1.0, 2 * sum(comb(n, i) for i in range(k + 1)) / 2 ** n)


def load(root, set_name, model, condition):
    directory = Path(root) / set_name / f'{model}-{condition}'
    if not (directory / 'results.jsonl').exists():
        return None
    return {'spec': json.loads((directory / 'specification.json').read_text()), 'results': {r['id']: r for r in rows(directory / 'results.jsonl')}}


def passed(record):
    return bool(record['grade'].get('passed'))


def restored(record):
    return bool(record['grade'].get('restored'))


def stage_of(record):
    return record['grade'].get('failedAt') or 'passed'


def describe(run):
    rs = list(run['results'].values())
    failed = {}
    for r in rs:
        failed[stage_of(r)] = failed.get(stage_of(r), 0) + 1
    coverage = [r['grade']['restoration']['renameCoverage'] for r in rs if passed(r) and r['grade'].get('restoration') and r['grade']['restoration']['renameCoverage'] is not None]
    unrestored_pass = sum(passed(r) and not restored(r) for r in rs)
    return {'cases': len(rs), 'passed_all_stages': sum(passed(r) for r in rs), 'restored': sum(restored(r) for r in rs),
        'passed_but_unrestored': unrestored_pass, 'first_failed_stage': dict(sorted(failed.items())),
        'mean_rename_coverage_of_passing': round(sum(coverage) / len(coverage), 3) if coverage else None,
        'model_calls': len(rs), 'output_tokens': sum(r.get('tokens') or 0 for r in rs),
        'mean_prompt_chars': round(sum(r.get('prompt_chars') or 0 for r in rs) / max(1, len(rs))),
        'wall_seconds': round(sum(r.get('elapsed_s') or 0 for r in rs), 1)}


def paired(a, b, metric, key=lambda r: r):
    """a, b: runs. Returns A-only, B-only, both, neither counts for metric(record)."""
    ids = sorted(set(a['results']) & set(b['results']))
    out = {'cases': len(ids), 'a_only': 0, 'b_only': 0, 'both': 0, 'neither': 0, 'a_only_ids': [], 'b_only_ids': []}
    by_family = {}
    for i in ids:
        x, y = metric(a['results'][i]), metric(b['results'][i])
        family = a['results'][i]['family']
        slot = by_family.setdefault(family, {'a_only': 0, 'b_only': 0, 'both': 0, 'neither': 0})
        if x and not y:
            out['a_only'] += 1; slot['a_only'] += 1; out['a_only_ids'].append(i)
        elif y and not x:
            out['b_only'] += 1; slot['b_only'] += 1; out['b_only_ids'].append(i)
        elif x and y:
            out['both'] += 1; slot['both'] += 1
        else:
            out['neither'] += 1; slot['neither'] += 1
    out['sign_test_p'] = round(sign_test(out['a_only'], out['b_only']), 4)
    out['by_family'] = by_family
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, required=True)
    parser.add_argument('--sets', nargs='+', required=True)
    parser.add_argument('--output', type=Path)
    args = parser.parse_args()
    report = {'protocol': 'oss-linked-callable-v1', 'level': 'screening: paired discordant counts with an exact two-sided sign test; no population claim',
        'pass_definition': 'framing, schema, syntax, linkage, typecheck, build and sealed behavior all pass', 'sets': {}}
    for set_name in args.sets:
        runs = {(m, c): load(args.root, set_name, m, c) for m in ['base', 'v2'] for c in ['local', 'linked', 'normalized']}
        runs = {k: v for k, v in runs.items() if v}
        entry = {'runs': {f'{m}-{c}': describe(run) for (m, c), run in runs.items()}, 'comparisons': {}}
        for m in ['base', 'v2']:
            if (m, 'local') in runs and (m, 'linked') in runs:
                entry['comparisons'][f'{m}: linked vs local (H1 vs H0)'] = paired(runs[(m, 'linked')], runs[(m, 'local')], passed)
                entry['comparisons'][f'{m}: linked vs local, restored'] = paired(runs[(m, 'linked')], runs[(m, 'local')], restored)
            if (m, 'linked') in runs and (m, 'normalized') in runs:
                entry['comparisons'][f'{m}: normalized vs linked (H2)'] = paired(runs[(m, 'normalized')], runs[(m, 'linked')], passed)
        for c in ['local', 'linked', 'normalized']:
            if ('base', c) in runs and ('v2', c) in runs:
                entry['comparisons'][f'{c}: v2 vs base'] = paired(runs[('v2', c)], runs[('base', c)], passed)
                entry['comparisons'][f'{c}: v2 vs base, restored'] = paired(runs[('v2', c)], runs[('base', c)], restored)
        report['sets'][set_name] = entry
    text = json.dumps(report, indent=2)
    if args.output:
        args.output.write_text(text + '\n')
    print(text)


if __name__ == '__main__':
    main()
