"""Apply the pre-registered T2 decision rules (plan section 13.7) to frozen runs.

Runs are laid out as ROOT/SET/MODEL-CONDITION/results.jsonl (one-shot) and ROOT/repair/SET/MODEL-CONDITION/results.jsonl (bounded repair).
Paired, per case; cases whose own authored source fails the grader (gold control) are dropped for every model.

  1  restored: T2-only - T1-only >= +3 and passes T2-only - T1-only >= 0 (pooled over all sets)
  2  compiler-stress cases (profile terser-dense / obfuscated-control-flow, all sets): T2 passes >= T1 passes + 2
  3  no application loses more than 2 net restored; linkage and framing failures <= T1's; fresh-pool passes >= T1 - 1; every T2-only loss listed
  4  output tokens <= 1.5 x T1
  5  bounded repair: system passes >= T1's + 1 with zero false accepts (accepted by the in-loop verifier, failing the sealed grade)
A second seed is required before an arm is called better than T1. Single-factor arms are also compared to the control arm.
"""
import argparse
import collections
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from report_pilot import POOL, rows, sign_test  # noqa: E402

EXISTING = ['closed', 'native', 'stress', 'closed-v2', 'native-v2']
FRESH = ['stub-local', 'stub-linked', 'v3-local', 'v3-linked']
FRESH2 = ['p2-local', 'p2-linked']  # pool 2 (frozen before the first T3 sampling), used by report_t3.py
STRESS6 = ['v6-local', 'v6-linked']  # wave-3 stress development pool (frozen after T3b training started, before any model sampled it): reported separately
JSX = ['jsx-local', 'jsx-linked', 'jsxr1-local', 'jsxr1-linked', 'jsxr4-local', 'jsxr4-linked']  # JSX pools (frozen after the first T3 snapshot was sampled, before any model sampled them): reported separately
STRESS_PROFILES = {'terser-dense', 'obfuscated-control-flow'}


def load(root, sets, model, excluded):
    out = {}
    for s in sets:
        path = Path(root) / s / f'{model}-{POOL[s]}' / 'results.jsonl'
        if path.exists():
            for r in rows(path):
                if r['id'] not in excluded:
                    out[(s, r['id'])] = r
    return out


def load_repair(root, sets, model, excluded):
    out = {}
    for s in sets:
        path = Path(root) / 'repair' / s / f'{model}-{POOL[s]}' / 'results.jsonl'
        if path.exists():
            for r in rows(path):
                if r['id'] not in excluded:
                    out[(s, r['id'])] = r
    return out


def f(r):
    g = r['grade']
    return {'passed': bool(g.get('passed')), 'restored': bool(g.get('restored')), 'failed_at': g.get('failedAt'), 'tokens': r.get('tokens') or 0, 'family': r['family'], 'profile': r.get('profile')}


def paired(a, b, ids, metric):
    only_a = sum(metric(f(a[i])) and not metric(f(b[i])) for i in ids)
    only_b = sum(metric(f(b[i])) and not metric(f(a[i])) for i in ids)
    return {'cases': len(ids), 'candidate_only': only_a, 'other_only': only_b, 'net': only_a - only_b, 'sign_test_p': round(sign_test(only_a, only_b), 4)}


def compare(cand, other, ids):
    stress = [i for i in ids if f(cand[i])['profile'] in STRESS_PROFILES]
    fresh = [i for i in ids if i[0] in FRESH]
    fam = collections.Counter()
    for i in ids:
        fam[f(cand[i])['family']] += f(cand[i])['restored'] - f(other[i])['restored']
    stage = lambda recs, n: sum(f(recs[i])['failed_at'] == n for i in ids)
    tok = lambda recs: sum(f(recs[i])['tokens'] for i in ids)
    return {'pooled_restored': paired(cand, other, ids, lambda x: x['restored']), 'pooled_passed': paired(cand, other, ids, lambda x: x['passed']),
            'stress_passed': paired(cand, other, stress, lambda x: x['passed']), 'stress_restored': paired(cand, other, stress, lambda x: x['restored']),
            'fresh_passed': paired(cand, other, fresh, lambda x: x['passed']), 'fresh_restored': paired(cand, other, fresh, lambda x: x['restored']),
            'per_app_net_restored': dict(sorted(fam.items())),
            'failures': {'candidate': {n: stage(cand, n) for n in ('framing', 'syntax', 'linkage', 'typecheck', 'behavior')}, 'other': {n: stage(other, n) for n in ('framing', 'syntax', 'linkage', 'typecheck', 'behavior')}},
            'tokens': {'candidate': tok(cand), 'other': tok(other), 'ratio': round(tok(cand) / max(1, tok(other)), 3)},
            'candidate_only_losses': [{'set': s, 'id': i, 'failed_at': f(cand[(s, i)])['failed_at'], 'profile': f(cand[(s, i)])['profile']} for (s, i) in ids if f(other[(s, i)])['passed'] and not f(cand[(s, i)])['passed']]}


def repair_summary(rep):
    return {'cases': len(rep), 'system_passes': sum(r['repaired_passed'] for r in rep.values()), 'accepted': sum(bool(r['accepted']) for r in rep.values()),
            'false_accepts': sum(bool(r['accepted']) and not r['repaired_passed'] for r in rep.values()), 'one_shot_passes': sum(r['one_shot_passed'] for r in rep.values()),
            'extra_requests': sum(r['attempts'] - 1 for r in rep.values())}


def verdict(c, repair=None):
    r1 = c['pooled_restored']['net'] >= 3 and c['pooled_passed']['net'] >= 0
    r2 = c['stress_passed']['net'] >= 2
    cf, of = c['failures']['candidate'], c['failures']['other']
    r3 = all(v >= -2 for v in c['per_app_net_restored'].values()) and cf['linkage'] <= of['linkage'] and cf['framing'] <= of['framing'] and c['fresh_passed']['net'] >= -1
    r4 = c['tokens']['ratio'] <= 1.5
    out = {'rule1_source_usefulness': r1, 'rule2_weak_point_stress': r2, 'rule3_safety_pending_loss_inspection': r3, 'rule4_cost': r4}
    if repair is not None:
        out['rule5_repair'] = repair['candidate']['system_passes'] >= repair['other']['system_passes'] + 1 and repair['candidate']['false_accepts'] == 0
    out['advance_by_numbers'] = all(out.values())
    return out


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--root', type=Path, required=True)
    p.add_argument('--candidates', nargs='+', required=True)
    p.add_argument('--base', default='t1')
    p.add_argument('--control', default='t2ctl')
    p.add_argument('--sets', nargs='+', default=EXISTING + FRESH)
    p.add_argument('--gold-control', type=Path, nargs='+', required=True)
    p.add_argument('--output', type=Path)
    a = p.parse_args()
    excluded = frozenset(i for f in a.gold_control for i, v in json.loads(f.read_text()).items() if not v['passed'])
    base = load(a.root, a.sets, a.base, excluded)
    base_rep = load_repair(a.root, a.sets, a.base, excluded)
    report = {'protocol': 'pilot rules T2 (plan 13.7)', 'sets': a.sets, 'gold_control_excluded': len(excluded), 'base': a.base, 'base_cases': len(base), 'arms': {}}
    arms = {}
    for m in [a.control] + [c for c in a.candidates if c != a.control]:
        arms[m] = load(a.root, a.sets, m, excluded)
    for m, recs in arms.items():
        ids = sorted(set(recs) & set(base))
        entry = {'vs_base': compare(recs, base, ids)}
        rep = load_repair(a.root, a.sets, m, excluded)
        repair = None
        if rep and base_rep:
            rid = sorted(set(rep) & set(base_rep))
            repair = {'candidate': repair_summary({i: rep[i] for i in rid}), 'other': repair_summary({i: base_rep[i] for i in rid})}
            entry['repair_vs_base'] = repair
        entry['verdict_vs_base'] = verdict(entry['vs_base'], repair)
        if m != a.control and a.control in arms:
            cid = sorted(set(recs) & set(arms[a.control]))
            entry['vs_control'] = compare(recs, arms[a.control], cid)
            crep = load_repair(a.root, a.sets, a.control, excluded)
            if rep and crep:
                rid = sorted(set(rep) & set(crep))
                entry['repair_vs_control'] = {'candidate': repair_summary({i: rep[i] for i in rid}), 'other': repair_summary({i: crep[i] for i in rid})}
        report['arms'][m] = entry
    text = json.dumps(report, indent=2)
    if a.output:
        a.output.write_text(text + '\n')
    print(text)


if __name__ == '__main__':
    main()
