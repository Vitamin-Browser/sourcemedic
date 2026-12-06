"""Structure agreement of passing answers per arm (plan 15.9), post hoc and additive.

  report_structure.py --root EXPERIMENTS --cases-root LOCAL --models t3rl1 t3rl3c ... --gold-control FILE... [--parent t3rl1] [--output FILE]

For every arm: over the cases that every arm passes (paired), the mean structure agreement of the answer with the authored source and with the compiled code, and the share of
"structure-preserving" answers (closer to the compiled than to the authored structure by more than 0.10). Cases whose authored source fails the grader are dropped (gold control).
"""
import argparse
import collections
import json
from pathlib import Path
import subprocess

NODE = '/tmp/sourcemedic-supported-node/node-v24.15.0-linux-x64/bin/node'
HERE = Path(__file__).resolve().parent
# set -> (case directory, condition)
SETS = {'closed': ('oss-closed-callable-v1', 'local'), 'native': ('oss-linked-callable-v1', 'linked'), 'stress': ('oss-linked-stress-v1', 'linked'), 'closed-v2': ('oss-closed-native-v2', 'local'),
        'native-v2': ('oss-linked-callable-v2', 'linked'), 'stub-local': ('oss-stub-dev-v1-local', 'local'), 'stub-linked': ('oss-stub-dev-v1-linked', 'linked'),
        'v3-local': ('oss-stub-dev-v3-local', 'local'), 'v3-linked': ('oss-stub-dev-v3-linked', 'linked'), 'p2-local': ('oss-stub-dev-v4-local', 'local'), 'p2-linked': ('oss-stub-dev-v4-linked', 'linked'),
        'v6-local': ('oss-stress-dev-v6-local', 'local'), 'v6-linked': ('oss-stress-dev-v6-linked', 'linked'), 'v7-local': ('oss-stress-dev-v7-local', 'local'), 'v7-linked': ('oss-stress-dev-v7-linked', 'linked'), 'jsx-local': ('oss-jsx-dev-v1-local', 'local'), 'jsx-linked': ('oss-jsx-dev-v1-linked', 'linked'),
        'jsxr1-local': ('oss-stub-dev-jsx-regold-v1-local', 'local'), 'jsxr1-linked': ('oss-stub-dev-jsx-regold-v1-linked', 'linked'),
        'jsxr4-local': ('oss-stub-dev-jsx-regold-v4-local', 'local'), 'jsxr4-linked': ('oss-stub-dev-jsx-regold-v4-linked', 'linked')}
POOLED = ['closed', 'native', 'stress', 'closed-v2', 'native-v2', 'stub-local', 'stub-linked', 'v3-local', 'v3-linked', 'p2-local', 'p2-linked']
MARGIN = 0.10


def run_set(root, cases_root, name, model):
    cases, condition = SETS[name]
    run = Path(root) / name / f'{model}-{condition}'
    if not (run / 'results.jsonl').exists():
        return {}
    done = subprocess.run([NODE, '--max-old-space-size=2048', str(HERE / 'structure_report.mjs'), str(Path(cases_root) / cases), str(run), condition], capture_output=True, text=True, check=True)
    return {r['id']: r for r in json.loads(done.stdout)}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--root', type=Path, required=True)
    p.add_argument('--cases-root', type=Path, required=True)
    p.add_argument('--models', nargs='+', required=True)
    p.add_argument('--sets', nargs='+', default=POOLED + ['v6-local', 'v6-linked'])
    p.add_argument('--gold-control', type=Path, nargs='*', default=[])
    p.add_argument('--output', type=Path)
    a = p.parse_args()
    excluded = {i for f in a.gold_control for i, v in json.loads(f.read_text()).items() if not v['passed']}
    data = {m: {} for m in a.models}
    for m in a.models:
        for s in a.sets:
            for i, r in run_set(a.root, a.cases_root, s, m).items():
                if i not in excluded:
                    data[m][(s, i)] = r
    ids = sorted(set.intersection(*[set(v) for v in data.values()]))
    both = [k for k in ids if all(data[m][k]['passed'] and data[m][k]['vsAuthored'] is not None and data[m][k]['vsCompiled'] is not None for m in a.models)]
    out = {'cases_in_all_arms': len(ids), 'cases_passed_by_all_arms': len(both), 'sets': a.sets, 'margin': MARGIN, 'models': {}}
    for m in a.models:
        passing = [data[m][k] for k in ids if data[m][k]['passed'] and data[m][k]['vsAuthored'] is not None and data[m][k]['vsCompiled'] is not None]
        mean = lambda xs: round(sum(xs) / len(xs), 4) if xs else None
        by_profile = collections.defaultdict(list)
        for r in passing:
            by_profile[r['profile']].append(r)
        out['models'][m] = {
            'passing_answers': len(passing), 'mean_vs_authored': mean([r['vsAuthored'] for r in passing]), 'mean_vs_compiled': mean([r['vsCompiled'] for r in passing]),
            'structure_preserving_share': mean([r['vsCompiled'] - r['vsAuthored'] > MARGIN for r in passing]),
            'paired_all_arms_pass': {'cases': len(both), 'mean_vs_authored': mean([data[m][k]['vsAuthored'] for k in both]), 'mean_vs_compiled': mean([data[m][k]['vsCompiled'] for k in both]),
                                     'structure_preserving_share': mean([data[m][k]['vsCompiled'] - data[m][k]['vsAuthored'] > MARGIN for k in both])},
            'by_profile': {prof: {'answers': len(rs), 'mean_vs_authored': mean([r['vsAuthored'] for r in rs]), 'mean_vs_compiled': mean([r['vsCompiled'] for r in rs]),
                                  'structure_preserving_share': mean([r['vsCompiled'] - r['vsAuthored'] > MARGIN for r in rs])} for prof, rs in sorted(by_profile.items())},
        }
    text = json.dumps(out, indent=2)
    if a.output:
        a.output.write_text(text + '\n')
    print(text)


if __name__ == '__main__':
    main()
