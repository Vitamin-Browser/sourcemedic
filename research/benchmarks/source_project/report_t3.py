"""Apply the pre-registered T3 rules (plan section 15.2) for an RL arm against its parent.

  1  passes arm-only minus parent-only >= +4 and restored arm-only minus parent-only >= +3 (pooled)
  2  passing-but-not-restored answers increase by at most 2; mean rename coverage on passing answers does not fall by more than 0.02; (blinded review part: judged separately)
  3  framing failures <= parent's; linkage failures <= parent's + 1; no app loses more than 2 net restored; fresh-pool passes >= parent's - 1; losses inspected
  4  output tokens <= 1.3 x parent's
  5  bounded repair: system passes >= parent's + 2, zero false accepts, repaired fraction of one-shot failures >= parent's
  6  replication by a second run (reported by comparing two invocations; not decided here)
Cases whose own authored source fails the grader are dropped for every model (gold control files).
"""
import argparse
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import report_t2 as t2  # noqa: E402


def quality(recs, ids):
    passed = [i for i in ids if t2.f(recs[i])['passed']]
    not_restored = sum(not t2.f(recs[i])['restored'] for i in passed)
    cov = []
    for i in passed:
        r = (recs[i]['grade'].get('restoration') or {}).get('renameCoverage')
        if isinstance(r, (int, float)):
            cov.append(r)
    return {'passed': len(passed), 'passed_not_restored': not_restored, 'mean_rename_coverage_on_passing': round(sum(cov) / len(cov), 4) if cov else None}


def verdict(c, qa, qp, repair):
    r1 = c['pooled_passed']['net'] >= 4 and c['pooled_restored']['net'] >= 3
    r2_numeric = qa['passed_not_restored'] <= qp['passed_not_restored'] + 2 and (qa['mean_rename_coverage_on_passing'] or 0) >= (qp['mean_rename_coverage_on_passing'] or 0) - 0.02
    cf, of = c['failures']['candidate'], c['failures']['other']
    r3 = cf['framing'] <= of['framing'] and cf['linkage'] <= of['linkage'] + 1 and all(v >= -2 for v in c['per_app_net_restored'].values()) and c['fresh_passed']['net'] >= -1
    r4 = c['tokens']['ratio'] <= 1.3
    out = {'rule1_accuracy': r1, 'rule2_numeric_no_copy_hack': r2_numeric, 'rule2_blinded_review': 'pending', 'rule3_safety_pending_loss_inspection': r3, 'rule4_cost': r4}
    if repair is not None:
        cand, other = repair['candidate'], repair['other']
        rate = lambda x: x['repaired'] / x['failed'] if x['failed'] else 0.0
        out['rule5_repair'] = cand['system_passes'] >= other['system_passes'] + 2 and cand['false_accepts'] == 0 and rate(cand) >= rate(other)
    out['rule6_replication'] = 'pending'
    out['stress_not_below_parent'] = c['stress_passed']['net'] >= 0
    out['advance_by_numbers_single_run'] = all(v for k, v in out.items() if isinstance(v, bool) and k != 'stress_not_below_parent') and out['stress_not_below_parent']
    return out


def repair_block(rep, ids):
    sub = {i: rep[i] for i in ids}
    failed = [i for i in sub if not sub[i]['one_shot_passed']]
    return {**t2.repair_summary(sub), 'failed': len(failed), 'repaired': sum(sub[i]['repaired_passed'] for i in failed)}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--root', type=Path, required=True)
    p.add_argument('--parent', default='t2rep')
    p.add_argument('--candidates', nargs='+', required=True)
    p.add_argument('--sets', nargs='+', default=t2.EXISTING + t2.FRESH + t2.FRESH2)
    p.add_argument('--gold-control', type=Path, nargs='+', required=True)
    p.add_argument('--output', type=Path)
    a = p.parse_args()
    excluded = frozenset(i for f in a.gold_control for i, v in json.loads(f.read_text()).items() if not v['passed'])
    parent = t2.load(a.root, a.sets, a.parent, excluded)
    parent_rep = t2.load_repair(a.root, a.sets, a.parent, excluded)
    report = {'protocol': 'pilot rules T3 (plan 15.2)', 'sets': a.sets, 'gold_control_excluded': len(excluded), 'parent': a.parent, 'parent_cases': len(parent), 'arms': {}}
    for m in a.candidates:
        recs = t2.load(a.root, a.sets, m, excluded)
        ids = sorted(set(recs) & set(parent))
        comp = t2.compare(recs, parent, ids)
        qa, qp = quality(recs, ids), quality(parent, ids)
        rep = t2.load_repair(a.root, a.sets, m, excluded)
        repair = None
        if rep and parent_rep:
            rid = sorted(set(rep) & set(parent_rep) & set(ids))
            repair = {'candidate': repair_block(rep, rid), 'other': repair_block(parent_rep, rid)}
        by_profile = {}
        for prof in sorted({t2.f(recs[i])['profile'] for i in ids}):
            sub = [i for i in ids if t2.f(recs[i])['profile'] == prof]
            by_profile[prof] = {'cases': len(sub), 'arm_passed': sum(t2.f(recs[i])['passed'] for i in sub), 'parent_passed': sum(t2.f(parent[i])['passed'] for i in sub),
                                'arm_restored': sum(t2.f(recs[i])['restored'] for i in sub), 'parent_restored': sum(t2.f(parent[i])['restored'] for i in sub)}
        report['arms'][m] = {'vs_parent': comp, 'quality_arm': qa, 'quality_parent': qp, 'by_profile': by_profile, 'repair_vs_parent': repair, 'verdict': verdict(comp, qa, qp, repair)}
    text = json.dumps(report, indent=2)
    if a.output:
        a.output.write_text(text + '\n')
    print(text)


if __name__ == '__main__':
    main()
