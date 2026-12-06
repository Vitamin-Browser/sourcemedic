"""Write the public aggregate of the T3 round (verifier-reward RL): counts and rates only (no source text, case ids, response text, maps, application names or private paths).

  python summarize_t3_public.py --output benchmarks/results/source-project-t3-v1.json

Reads the private reports under .local/source-project-experiments-v1 that exist and records which were absent.
"""
import argparse
import collections
import hashlib
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
L = ROOT / '.local'
E = L / 'source-project-experiments-v1'


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def load(path):
    path = Path(path)
    return json.loads(path.read_text()) if path.exists() else None


def jl(path):
    path = Path(path)
    return [json.loads(x) for x in path.read_text().split('\n') if x.strip()] if path.exists() else []


def scrub(obj):
    """Replace case lists by counts, application-keyed maps by sorted anonymous values, and drop anything shaped like a path or case id."""
    if isinstance(obj, dict):
        out = {}
        for k, v in obj.items():
            if k == 'candidate_only_losses' and isinstance(v, list):
                out[k] = {'count': len(v), 'by_stage': dict(collections.Counter(x.get('failed_at') for x in v)), 'by_profile': dict(collections.Counter(x.get('profile') for x in v))}
            elif k == 'per_app_net_restored' and isinstance(v, dict):
                out[k] = {'applications': len(v), 'net_by_application_sorted': sorted(v.values(), reverse=True)}
            else:
                out[k] = scrub(v)
        return out
    if isinstance(obj, list):
        return [scrub(x) for x in obj]
    return obj


def training(log_files, spec_file):
    rows = []
    for f in log_files:
        rows += jl(f)
    by = {}
    for r in rows:
        by[r['step']] = r  # resumed runs: later part wins
    steps = [by[k] for k in sorted(by)]
    if not steps:
        return None
    def mean(sel, key):
        return round(sum(r[key] for r in sel) / len(sel), 4) if sel else None
    quarter = max(1, len(steps) // 4)
    spec = load(spec_file) or {}
    keep = ('steps', 'rows_per_step', 'group', 'repair_groups', 'repair_group_size', 'lr', 'warmup', 'temperature', 'chunk_tokens', 'seed', 'decoder_gate', 'boost', 'profile_weights', 'structure_weight',
            'pool_rows', 'pool_by_profile', 'pool_by_contract', 'pool_unseen', 'pool_boosted', 'pool_hard', 'pool_families', 'planned_rows_by_profile')
    return {'spec': {k: spec[k] for k in keep if k in spec}, 'steps_logged': len(steps),
            'first_quarter': {k: mean(steps[:quarter], k) for k in ('accept_rate', 'restored_rate', 'mean_reward', 'name_f1', 'repair_accept_rate')},
            'last_quarter': {k: mean(steps[-quarter:], k) for k in ('accept_rate', 'restored_rate', 'mean_reward', 'name_f1', 'repair_accept_rate')},
            'groups_without_signal_share': round(sum(r['groups_no_signal'] for r in steps) / max(1, sum(r['groups'] for r in steps)), 3),
            'unusable_verdicts': sum(r['unusable'] for r in steps), 'mean_output_tokens': mean(steps, 'mean_tokens')}


def repair_totals(sets, models):
    """Bounded-repair totals per model over (set directory, condition) pairs; 'accepted - repaired_passed' is the number of false accepts."""
    out = {}
    for m in models:
        tot = {'cases': 0, 'one_shot_passed': 0, 'system_passes': 0, 'accepted': 0, 'extra_requests': 0}
        found = 0
        for name, cond in sets:
            d = load(E / 'repair' / name / f'{m}-{cond}' / 'summary.json')
            if d:
                found += 1
                tot['cases'] += d['cases']; tot['one_shot_passed'] += d['one_shot_passed']; tot['system_passes'] += d['repaired_passed']; tot['accepted'] += d['checker_accepted']; tot['extra_requests'] += d['extra_requests']
        if found == len(sets):
            tot['false_accepts'] = tot['accepted'] - tot['system_passes']
            out[m] = tot
    return out


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--output', type=Path, required=True)
    a = p.parse_args()
    sources = {'pooled_t3a_rl2': E / 'report-t3-pooled.json', 'jsx_rl1': E / 'report-t3-rl1-jsx.json', 'jsx_rl2': E / 'report-t3-rl2-jsx.json', 't3b': E / 'report-t3b.json', 't3c': E / 'report-t3c.json', 't3d': E / 'report-t3d.json', 'structure': E / 'report-structure.json',
               'raw_vs_resolved': E / 'report-sr-pairs.json', 'stress_v6': E / 'report-t3-v6.json', 'review': L / 'review-packets-t3-v1' / 'score-model-assisted.json'}
    reports = {k: load(v) for k, v in sources.items()}
    review = reports.pop('review')
    deltas = {name: load(L / d / f) for name, d, f in (('t3a_vs_t2rep', 'review-packets-t3-v1', 'delta-t3a-vs-t2rep.json'), ('t3c_vs_t3a', 'review-packets-t3c-v1', 'delta-t3c-vs-t3a.json'),
                                                      ('t3d_vs_t3a', 'review-packets-t3d-v1', 'delta-t3d-vs-t3a.json'))}
    result = {
        'schema': 'sourcemedic.source-project-t3.v1', 'date': '2026-12-06', 'track': 'source-project, complete-unit restoration, round T3: verifier-reward reinforcement learning on top of T2-rep',
        'productionChanged': False, 'promoted': False, 'heldoutOpened': False,
        'level': 'screening: one attempt at temperature 0 per case; paired discordant counts; two RL seeds for the first run; development candidates only',
        'scope': 'Group-centred verifier-reward policy-gradient updates (one-shot plus on-policy bounded-repair episodes) from the T2-rep training state. Reward = stage progress, formatting-only copy penalty, rename-coverage credit, name agreement with the train row source. '
                 'T3d adds an opt-in term for restored units: structure agreement with the authored source (benchmarks/source_project/structure.mjs, weight 0.5). '
                 'No development case, selection-pool answer or sealed-pool answer entered the optimisation.',
        'scripts': {n: sha(ROOT / n) for n in ('research/scripts/rl_source_project.py', 'research/benchmarks/source_project/rl_reward.py', 'research/benchmarks/source_project/report_t3.py', 'research/benchmarks/source_project/report_t3b.py')},
        'training': {name: training(logs, L / run / 'rl_spec.json') for name, run, logs in (
            ('rl1', 'rl-run-1', [L / 'rl-run-1' / 'rl_log.jsonl']), ('rl2', 'rl-run-2', [L / 'rl-run-2' / 'rl_log.jsonl']), ('rl3b', 'rl-run-3b', [L / 'rl-run-3b' / 'rl_log.jsonl']),
            ('rl3c', 'rl-run-3c', [L / 'rl-run-3c' / 'rl_log.jsonl']), ('rl3d', 'rl-run-3d', [L / 'rl-run-3d' / 'rl_log.jsonl']))},
        'stress_v6_bounded_repair': repair_totals([('v6-local', 'local'), ('v6-linked', 'linked')], ['t2rep', 't3rl1', 't3rl2', 't3rl3b', 't3rl3c', 't3rl3d']),
        'front_end': {'component': 'string-array resolver with equivalence check on selection pools (benchmarks/source_project/resolve_prompt.mjs, frontend.py)', 'model_calls': 0,
                      'obfuscated_v6_prompts': 41, 'applied_to': 35, 'no_machinery': 6, 'reproduces_evaluated_twin_prompts': '35 of 35 identical'},
        'reports': {k: scrub(v) if v is not None else 'not available' for k, v in reports.items()},
        'blinded_review_model_assisted': ({'packets': 60, 'raters': review['raters'], 'rater_kinds': review['rater_kinds'], 'by_origin': review['by_origin'], 'paired_vs_compiled_floor': review['paired_vs_compiled_floor'],
                                           'mechanical_vs_blinded': review['mechanical_vs_blinded'], 'status': 'diagnostic only: model-assisted raters, no human agreement measured; human review not done'} if review else 'not available'),
        'blinded_review_paired_deltas': {k: (v if v else 'not available') for k, v in deltas.items()},
        'caveats': ['Screening evidence: paired counts of one temperature-0 attempt per case; sign tests are descriptive, not a population claim.',
                    'The comparison pool includes cases from development applications that earlier sets also used; the application families of the RL pool and of the development cases do not overlap.',
                    'Structure finding: behavior-and-rename reward lets the policy rename the compiled code and keep its minified control flow; the share of passing answers structurally closer to the compiled than to the authored source rises with every RL arm (see reports.structure). The structure term in T3d halves the excess but does not remove it and costs accuracy. The structure metric is mechanical and validated only against model-assisted blinded ratings (Spearman 0.80 on 40 packets).',
                    'Mechanical rename coverage is almost uncorrelated with blinded semantic-fit ratings: more renamed bindings is not shown to mean more readable code. Human review is the gate for any readability claim.',
                    'The repaired fraction of one-shot failures (pre-registered rule 5) is lower for the RL arms because their residue is smaller and harder; system-level passes after repair are higher.',
                    'JSX runtime modeling covers React automatic and classic only; Solid DOM templates, React Compiler caches, children arrays and mixed runtimes are unsupported and excluded.',
                    'Whole-application recovery, the enclosing-scope contract and held-out evaluation are not tested here. No production weights changed.']}
    text = json.dumps(result, indent=2)
    for pattern, why in ((r'oss-(linked|closed|native|stub)-[0-9a-f]{8}', 'case id'), (r'/home/|\.local|tinker://', 'private path or checkpoint')):
        if re.search(pattern, text):
            raise SystemExit(f'refusing to write: output contains a {why}')
    a.output.write_text(text + '\n')
    print(json.dumps({'written': str(a.output), 'bytes': a.output.stat().st_size}))


if __name__ == '__main__':
    main()
