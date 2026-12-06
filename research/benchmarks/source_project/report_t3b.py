"""Apply the pre-registered T3b rules (plan section 15.4) for an RL arm against T3a (RL1 final).

  1  weak points: on the JSX pools plus every stress-profile case (all non-native cases of the pooled sets), passes arm - T3a >= +3 (paired)
  2  no regression: pooled fresh sets (stub, v3, p2) passes >= T3a - 3 and restored >= T3a - 3; framing <= T3a; linkage <= T3a + 1; no app loses more than 2 net restored
  3  no copy hack: passing-but-not-restored +2 at most; mean rename coverage on passing answers not more than 0.02 lower (blinded review judged separately)
  4  output tokens <= 1.3 x T3a
  5  bounded repair: system passes >= T3a's with zero false accepts
  6  replication (a second seed; not decided here)
Gold-control exclusions: --gold-control for the pooled sets, --jsx-gold-control for the JSX pools (their ids repeat earlier failing ids by design).
"""
import argparse
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import report_t2 as t2  # noqa: E402
import report_t3 as t3  # noqa: E402


def exclusion(files):
    return frozenset(i for f in files for i, v in json.loads(Path(f).read_text()).items() if not v['passed'])


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--root', type=Path, required=True)
    p.add_argument('--parent', default='t3rl1')
    p.add_argument('--candidates', nargs='+', required=True)
    p.add_argument('--gold-control', type=Path, nargs='+', required=True)
    p.add_argument('--jsx-gold-control', type=Path, nargs='+', required=True)
    p.add_argument('--output', type=Path)
    a = p.parse_args()
    pooled_sets = t2.EXISTING + t2.FRESH + t2.FRESH2
    ex_pool, ex_jsx = exclusion(a.gold_control), exclusion(a.jsx_gold_control)
    out = {'protocol': 'pilot rules T3b (plan 15.4)', 'parent': a.parent, 'arms': {}}
    parent_pool = t2.load(a.root, pooled_sets, a.parent, ex_pool)
    parent_jsx = t2.load(a.root, t2.JSX, a.parent, ex_jsx)
    parent_rep = t2.load_repair(a.root, pooled_sets, a.parent, ex_pool)
    for m in a.candidates:
        pool, jsx = t2.load(a.root, pooled_sets, m, ex_pool), t2.load(a.root, t2.JSX, m, ex_jsx)
        ids = sorted(set(pool) & set(parent_pool))
        jids = sorted(set(jsx) & set(parent_jsx))
        comp = t2.compare(pool, parent_pool, ids)
        weak_pool = [i for i in ids if t2.f(pool[i])['profile'] != 'native-production']
        merged_c, merged_p = {**pool, **{('J' + s, i): r for (s, i), r in jsx.items()}}, {**parent_pool, **{('J' + s, i): r for (s, i), r in parent_jsx.items()}}
        weak = weak_pool + [('J' + s, i) for (s, i) in jids]
        weak_pass = t2.paired(merged_c, merged_p, weak, lambda x: x['passed'])
        fresh_restored = comp['fresh_restored']['net']
        qa, qp = t3.quality(pool, ids), t3.quality(parent_pool, ids)
        cf, of = comp['failures']['candidate'], comp['failures']['other']
        rep = t2.load_repair(a.root, pooled_sets, m, ex_pool)
        repair = None
        if rep and parent_rep:
            rid = sorted(set(rep) & set(parent_rep) & set(ids))
            repair = {'candidate': t3.repair_block(rep, rid), 'other': t3.repair_block(parent_rep, rid)}
        verdict = {'rule1_weak_points': weak_pass['net'] >= 3,
                   'rule2_no_regression': comp['fresh_passed']['net'] >= -3 and fresh_restored >= -3 and cf['framing'] <= of['framing'] and cf['linkage'] <= of['linkage'] + 1 and all(v >= -2 for v in comp['per_app_net_restored'].values()),
                   'rule3_numeric_no_copy_hack': qa['passed_not_restored'] <= qp['passed_not_restored'] + 2 and (qa['mean_rename_coverage_on_passing'] or 0) >= (qp['mean_rename_coverage_on_passing'] or 0) - 0.02,
                   'rule3_blinded_review': 'pending', 'rule4_cost': comp['tokens']['ratio'] <= 1.3, 'rule6_replication': 'pending'}
        if repair is not None:
            verdict['rule5_repair'] = repair['candidate']['system_passes'] >= repair['other']['system_passes'] and repair['candidate']['false_accepts'] == 0
        verdict['advance_by_numbers_single_run'] = all(v for v in verdict.values() if isinstance(v, bool))
        out['arms'][m] = {'pooled_cases': len(ids), 'jsx_cases': len(jids), 'weak_point_passes': weak_pass, 'vs_parent_pooled': comp, 'jsx_vs_parent': t2.compare(jsx, parent_jsx, jids) if jids else None,
                          'quality_arm': qa, 'quality_parent': qp, 'repair_vs_parent': repair, 'verdict': verdict}
    text = json.dumps(out, indent=2)
    if a.output:
        a.output.write_text(text + '\n')
    print(text)


if __name__ == '__main__':
    main()
