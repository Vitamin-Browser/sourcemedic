"""Report on the application-fresh wave-3 stress development pool v6 (plan 15.6 rule 7, report-only).

  report_v6.py --root EXPERIMENTS --models t2rep t3rl1 t3rl2 t3rl3b ... --gold-control FILE [--parent t3rl1] [--output FILE]

Raw cases only (the string-array twins are the separate paired experiment in report_sr_pairs.py). Cases whose authored source fails the grader (gold control) are dropped
for every model; only cases every model has a result for are counted. Counts are paired discordant counts against the parent plus per-profile pass and restored counts.
"""
import argparse
import collections
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import report_t2 as t2  # noqa: E402

SETS = ['v6-local', 'v6-linked']
t2.POOL.update({'v6-local': 'local', 'v6-linked': 'linked'})


def sign_p(b, c):
    n = b + c
    if n == 0:
        return 1.0
    from math import comb
    k = min(b, c)
    return min(1.0, 2 * sum(comb(n, i) for i in range(k + 1)) / 2 ** n)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--root', type=Path, required=True)
    p.add_argument('--models', nargs='+', required=True)
    p.add_argument('--parent', default='t3rl1')
    p.add_argument('--gold-control', type=Path, nargs='+', required=True)
    p.add_argument('--output', type=Path)
    a = p.parse_args()
    excluded = frozenset(i for f in a.gold_control for i, v in json.loads(f.read_text()).items() if not v['passed'])
    data = {m: t2.load(a.root, SETS, m, excluded) for m in a.models}
    ids = sorted(set.intersection(*[set(v) for v in data.values()]))
    out = {'cases': len(ids), 'models': {}, 'vs_parent': {}, 'parent': a.parent}
    for m in a.models:
        rs = [t2.f(data[m][i]) for i in ids]
        by_profile = collections.defaultdict(lambda: {'cases': 0, 'passed': 0, 'restored': 0})
        for r in rs:
            b = by_profile[r['profile']]; b['cases'] += 1; b['passed'] += r['passed']; b['restored'] += r['restored']
        out['models'][m] = {'passed': sum(r['passed'] for r in rs), 'restored': sum(r['restored'] for r in rs), 'tokens': sum(r['tokens'] for r in rs),
                            'failed_at': dict(collections.Counter(r['failed_at'] for r in rs if not r['passed'])), 'by_profile': dict(by_profile),
                            'by_contract': {c: {'cases': sum(1 for i in ids if t2.POOL[i[0]] == c), 'passed': sum(t2.f(data[m][i])['passed'] for i in ids if t2.POOL[i[0]] == c)} for c in ('local', 'linked')},
                            'applications': len({r['family'] for r in rs})}
    if a.parent in data:
        for m in a.models:
            if m == a.parent:
                continue
            c = {}
            for metric in ('passed', 'restored'):
                only_m = sum(t2.f(data[m][i])[metric] and not t2.f(data[a.parent][i])[metric] for i in ids)
                only_p = sum(t2.f(data[a.parent][i])[metric] and not t2.f(data[m][i])[metric] for i in ids)
                c[metric] = {'arm_only': only_m, 'parent_only': only_p, 'net': only_m - only_p, 'sign_test_p': round(sign_p(only_m, only_p), 4)}
            out['vs_parent'][m] = c
    text = json.dumps(out, indent=2)
    if a.output:
        a.output.write_text(text + '\n')
    print(text)


if __name__ == '__main__':
    main()
