"""Write the public aggregate of the T2 round: counts and rates only (no source text, case ids, response text, maps or private paths).

  python summarize_t2_public.py --output benchmarks/results/source-project-t2-v1.json
"""
import argparse
import collections
import hashlib
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'research/benchmarks/source_project'))
import report_t2 as t2  # noqa: E402

L = ROOT / '.local'
E = L / 'source-project-experiments-v1'


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def jl(path):
    return [json.loads(x) for x in Path(path).read_text().split('\n') if x.strip()]


def strip(report):
    out = json.loads(json.dumps(report))
    for arm in out['arms'].values():
        for key in ('vs_base', 'vs_control'):
            if key in arm:
                arm[key]['candidate_only_losses'] = {'count': len(arm[key]['candidate_only_losses']), 'by_stage': dict(collections.Counter(x['failed_at'] for x in arm[key]['candidate_only_losses']))}
    return out


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--output', type=Path, required=True)
    a = p.parse_args()
    gold = json.loads((L / 'gold-control-fresh.json').read_text())
    excluded = frozenset(i for i, v in gold.items() if not v['passed'])
    gold_reasons = collections.Counter(('jsx_react_runtime' if 'React' in v['reason'] else v['failedAt'] + ':' + (json.loads(v['reason']).get('reason') or '')) for v in gold.values() if not v['passed'])
    teachers = jl(L / 'teacher-verify-v5.jsonl')
    mined = jl(L / 'mined-t1-v4.jsonl')
    datasets = {}
    for mix in ('ctl', 'rep', 'hard', 'comb'):
        d = L / f't2-dataset-v2-{mix}'
        m = json.loads((d / 'manifest.json').read_text())
        datasets[mix] = {'examples': m['n'], 'shares': m['shares'], 'by_contract': m['by_contract'], 'by_profile': m['by_profile'], 'behavior_verified_share': round(m['behavior_verified_share'], 3),
                         'pool_taken': {k: v for k, v in m['pool_stats'].items() if k.endswith('_taken')}, 'train_sha256': sha(d / 'train.jsonl'), 'manifest_sha256': sha(d / 'manifest.json')}
    models = ['base', 't1', 't2ctl', 't2rep', 't2hard', 't2comb', 't2ctls2', 't2reps2']
    sets = t2.EXISTING + t2.FRESH
    data = {m: t2.load(E, sets, m, excluded) for m in models}
    ids = sorted(set.intersection(*[set(v) for v in data.values()]))
    by_profile = collections.defaultdict(list)
    for i in ids:
        by_profile[t2.f(data['t1'][i])['profile']].append(i)
    per_profile = {prof: {'cases': len(l), 'passed': {m: sum(t2.f(data[m][i])['passed'] for i in l) for m in models}, 'restored': {m: sum(t2.f(data[m][i])['restored'] for i in l) for m in models}} for prof, l in by_profile.items()}
    by_contract = {c: {'cases': len(l), 'passed': {m: sum(t2.f(data[m][i])['passed'] for i in l) for m in models}} for c, l in
                   ((c, [i for i in ids if t2.POOL[i[0]] == c]) for c in ('local', 'linked'))}
    h5b = json.loads((L / 'h5b-source-project-v1.json').read_text())
    review = json.loads((L / 'review-packets-t2-v1' / 'score-model-assisted-1.json').read_text())
    fresh_cases = {}
    for name in ('oss-stub-dev-v1', 'oss-stub-dev-v3'):
        cases = jl(L / name / 'cases.jsonl')
        fresh_cases[name] = {'cases': len(cases), 'by_contract': dict(collections.Counter(c['contract'] for c in cases)), 'by_profile': dict(collections.Counter(c['profile'] for c in cases)),
                             'apps': len({c['family'] for c in cases}), 'casesSha256': json.loads((L / name / 'manifest.json').read_text())['casesSha256']}
    greedy = collections.Counter()
    samples = collections.Counter()
    for r in mined:
        for ans in r.get('answers', []):
            if ans.get('ineligible'):
                continue
            (greedy if ans['kind'] == 'greedy' else samples)['accepted' if ans['accepted'] else 'rejected'] += 1
    result = {
        'schema': 'sourcemedic.source-project-t2.v1', 'date': '2026-12-05', 'track': 'source-project, complete-unit restoration, round T2 on top of T1', 'productionChanged': False, 'promoted': False, 'heldoutOpened': False,
        'level': 'screening: 216 valid paired cases from 12 development apps (37 compiler-stress cases); paired discordant counts with exact two-sided sign tests; two training seeds for ctl and rep only',
        'scope': 'Development candidates continued from the T1 training state, one epoch of 960 examples, batch 16, lr 5e-5. One sample per case at temperature 0, 8,192-token cap. Bounded repair: three attempts, verifier on selection pools 11 and 97, sealed pool 4099 for grading.',
        'decision_script': 'research/benchmarks/source_project/report_t2.py', 'decision_script_sha256': sha(ROOT / 'research/benchmarks/source_project/report_t2.py'),
        'harness': {'row_oracle': 'behavior oracle rebuilt from a training row alone: recording stubs for free outside names, probe pack v2, mutation-sensitivity qualification',
                    'teacher_verification': {'rows': len(teachers), 'qualifiable': sum(bool(x['eligible']) for x in teachers), 'accepted': sum(bool(x.get('accepted')) for x in teachers),
                                             'rejected_at_behavior': sum(bool(x['eligible']) and not x.get('accepted') for x in teachers),
                                             'not_qualifiable_by_reason': dict(collections.Counter(x['reason'] for x in teachers if not x['eligible']))},
                    'gold_control': {'cases': len(gold), 'invalid_because_authored_source_fails_grader': len(excluded), 'by_reason': dict(gold_reasons),
                                     'note': 'the control was added after T1 outputs on the fresh pools were seen; it is model-independent and applies to every arm'}},
        'fresh_pools': fresh_cases,
        'mining': {'source': 'T1 sampled on behavior-qualifiable training rows (rows T1 was trained on)', 'rows': len(mined), 'greedy': dict(greedy), 'samples_k4_t0.8': dict(samples)},
        'datasets': datasets,
        'pool': {'valid_cases': len(ids), 'sets': sets, 'by_profile': per_profile, 'by_contract': by_contract, 'output_tokens': {m: sum(t2.f(data[m][i])['tokens'] for i in ids) for m in models}},
        'rules_seed1': strip(json.loads((E / 'report-t2-seed1.json').read_text())),
        'rules_seed2': strip(json.loads((E / 'report-t2-seed2.json').read_text())),
        'h5b': {k: h5b[k] for k in ('fit_rows', 'fit_base_rate', 'features', 'train_crossfit', 'policy', 'dev')},
        'blinded_review_model_assisted': {'packets': 29, 'raters': review['raters'], 'rater_kinds': review['rater_kinds'], 'by_origin': review['by_origin'], 'paired_vs_compiled_floor': review['paired_vs_compiled_floor'],
                                          'status': 'diagnostic only: one model-assisted rater, no human agreement measured'},
        'caveats': ['Screening evidence: small paired counts; exact sign tests are descriptive, not a population claim.',
                    'Only 33% of training rows have behavior-verified teachers; the rest are syntax/linkage/typecheck-verified.',
                    'The compiler-stress evaluation has 37 cases (23 obfuscated, 14 terser-dense); a stress-data effect smaller than a few cases cannot be seen.',
                    'v1/v2 fresh-pool cases are unit-fresh but come from development apps that earlier sets also used; wave-3 development apps are application-fresh.',
                    'Bounded repair is a system comparison (extra inference); false accepts are verifier acceptances that fail the sealed grade.',
                    'JSX units cannot be verified (the grader JSX runtime differs from the projects factory); they were dropped from evaluation by the gold control and from behavior verification of teachers.',
                    'Whole-application recovery, the enclosing-scope contract and held-out evaluation are not tested here. No production weights changed.']}
    a.output.write_text(json.dumps(result, indent=2) + '\n')
    print(json.dumps({'written': str(a.output), 'bytes': a.output.stat().st_size}))


if __name__ == '__main__':
    main()
