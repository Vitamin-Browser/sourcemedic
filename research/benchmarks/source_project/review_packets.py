"""Blinded readability review packets and scoring (plan section 3 'blinded naming/code reviews', experiment A5/H-review).

A packet shows the compiled input and several anonymous candidates in random order: the arms under test, the authored
source (gold control) and the compiled code itself (floor control). Reviewers see no arm names, no pass/fail status, no
metrics. Cases where an arm produced no usable answer (framing failure, rejected output) keep a visible
"no usable output" slot so survivor bias cannot hide failures. The mapping is kept in a separate private key file.

  python review_packets.py build --cases DIR:CONDITION ... --runs ARM=SET:RUNDIR ... --per-set N --seed S --output OUT
  python review_packets.py score --packets OUT --ratings FILE.jsonl [FILE.jsonl ...]

Ratings JSONL, one line per (packet, rater): {"packet": id, "rater": name, "kind": "human"|"model-assisted",
"ratings": {label: {"semantic_fit": 1-5, "consistency": 1-5, "control_flow": 1-5, "interface": 1-5, "editability": 1-5, "misleading_name": 0|1}}}
Model-assisted raters are diagnostic only until their agreement with two human reviewers is measured.
"""
import argparse
import hashlib
import json
from pathlib import Path
import random
import statistics

DIMENSIONS = ['semantic_fit', 'consistency', 'control_flow', 'interface', 'editability']
RUBRIC = {'semantic_fit': 'Do the names and structure say what the code does? (1 misleading/opaque ... 5 exactly right)', 'consistency': 'Are names used consistently and conventionally? (1-5)',
          'control_flow': 'Is the control flow as clear as it can be while doing the same thing? (1-5)', 'interface': 'Are parameters, return value and external references clear? (1-5)',
          'editability': 'Would you be comfortable making a bug fix in this? (1-5)', 'misleading_name': '1 if any name asserts something the code does not do, else 0'}


def rows(path):
    return [json.loads(l) for l in Path(path).read_text().split('\n') if l.strip()] if Path(path).exists() else []


def candidate_source(raw):
    try:
        value = json.loads(raw)
        return value['source'] if isinstance(value, dict) and isinstance(value.get('source'), str) else None
    except Exception:
        return None


def build(args):
    rng = random.Random(args.seed)
    arms = [spec.split('=') for spec in args.runs]  # ARM=SET:RUNDIR
    packets, key = [], {}
    for spec in args.cases:
        directory, condition = spec.split(':')
        cases = rows(Path(directory) / 'cases.jsonl')
        set_name = Path(directory).name
        pool = sorted(cases, key=lambda c: hashlib.sha256((str(args.seed) + c['id']).encode()).hexdigest())
        for case in pool[:args.per_set]:
            candidates = []
            for arm, run in arms:
                run_set, run_dir = run.split(':', 1)
                if run_set != set_name:
                    continue
                response = {r['id']: r for r in rows(Path(run_dir) / 'responses.jsonl')}.get(case['id'])
                grade = {r['id']: r for r in rows(Path(run_dir) / 'results.jsonl')}.get(case['id'], {}).get('grade', {})
                source = candidate_source(response['raw']) if response else None
                candidates.append({'origin': arm, 'source': source, 'passed': bool(grade.get('passed')), 'rename_coverage': (grade.get('restoration') or {}).get('renameCoverage')})
            if not candidates:
                continue
            candidates.append({'origin': 'control:authored', 'source': case['oracle'].get('authoredSource'), 'passed': True})
            candidates.append({'origin': 'control:compiled', 'source': case['oracle']['primaryCode'], 'passed': True})
            rng.shuffle(candidates)
            packet_id = 'pk-' + hashlib.sha256((args.seed.__str__() + case['id']).encode()).hexdigest()[:12]
            labels = {}
            shown = []
            for i, c in enumerate(candidates):
                label = 'ABCDEFGH'[i]
                labels[label] = {'origin': c['origin'], 'passed': c['passed'], 'rename_coverage': c.get('rename_coverage'), 'usable': c['source'] is not None}
                shown.append({'label': label, 'source': c['source'] if c['source'] is not None else None, 'note': None if c['source'] is not None else 'no usable output (the compiled code would be kept)'})
            packets.append({'packet': packet_id, 'language': case['language'], 'compiled_input': case['oracle']['primaryCode'], 'candidates': shown, 'rubric': RUBRIC})
            key[packet_id] = {'set': set_name, 'case': case['id'], 'profile': case['profile'], 'labels': labels}
    args.output.mkdir(parents=True, exist_ok=True)
    (args.output / 'packets.jsonl').write_text(''.join(json.dumps(p) + '\n' for p in packets))
    (args.output / 'key.private.json').write_text(json.dumps(key, indent=2) + '\n')
    print(json.dumps({'packets': len(packets), 'candidates': sum(len(p['candidates']) for p in packets)}))


def weighted_kappa(a, b, levels=5):
    if len(a) < 2:
        return None
    n = len(a)
    obs = [[0] * levels for _ in range(levels)]
    for x, y in zip(a, b):
        obs[x - 1][y - 1] += 1
    ma = [sum(r) for r in obs]
    mb = [sum(obs[i][j] for i in range(levels)) for j in range(levels)]
    num = den = 0.0
    for i in range(levels):
        for j in range(levels):
            w = ((i - j) / (levels - 1)) ** 2
            num += w * obs[i][j] / n
            den += w * ma[i] * mb[j] / n / n
    return None if den == 0 else 1 - num / den


def bootstrap_ci(values, rng, reps=2000):
    if not values:
        return None
    means = sorted(statistics.mean(rng.choices(values, k=len(values))) for _ in range(reps))
    return [round(means[int(0.025 * reps)], 3), round(means[int(0.975 * reps)], 3)]


def score(args):
    key = json.loads((Path(args.packets) / 'key.private.json').read_text())
    ratings = [json.loads(l) for f in args.ratings for l in Path(f).read_text().split('\n') if l.strip()]
    per = {}  # (packet, label) -> {rater: {...}}
    for r in ratings:
        for label, scores in r['ratings'].items():
            per.setdefault((r['packet'], label), {})[r['rater']] = scores
    arms, rng = {}, random.Random(7)
    for (packet, label), by_rater in per.items():
        origin = key[packet]['labels'][label]['origin']
        mean = lambda dim: statistics.mean(s[dim] for s in by_rater.values())
        arms.setdefault(origin, []).append({'packet': packet, 'semantic_fit': mean('semantic_fit'), 'overall': statistics.mean(mean(d) for d in DIMENSIONS),
                                           'misleading': statistics.mean(s['misleading_name'] for s in by_rater.values()), 'passed': key[packet]['labels'][label]['passed'],
                                           'coverage': key[packet]['labels'][label]['rename_coverage']})
    report = {'raters': sorted({r['rater'] for r in ratings}), 'rater_kinds': sorted({r['kind'] for r in ratings}), 'by_origin': {}, 'paired_vs_compiled_floor': {}, 'agreement': {}}
    for origin, items in sorted(arms.items()):
        report['by_origin'][origin] = {'rated': len(items), 'mean_overall': round(statistics.mean(i['overall'] for i in items), 3), 'mean_semantic_fit': round(statistics.mean(i['semantic_fit'] for i in items), 3),
                                       'misleading_rate': round(statistics.mean(i['misleading'] for i in items), 3), 'overall_ci95': bootstrap_ci([i['overall'] for i in items], rng)}
    floor = {i['packet']: i['overall'] for i in arms.get('control:compiled', [])}
    for origin, items in arms.items():
        deltas = [i['overall'] - floor[i['packet']] for i in items if i['packet'] in floor and not origin.startswith('control')]
        if deltas:
            report['paired_vs_compiled_floor'][origin] = {'cases': len(deltas), 'mean_delta': round(statistics.mean(deltas), 3), 'ci95': bootstrap_ci(deltas, rng)}
    raters = sorted({r['rater'] for r in ratings})
    for i, a in enumerate(raters):
        for b in raters[i + 1:]:
            xs, ys = [], []
            for by_rater in per.values():
                if a in by_rater and b in by_rater:
                    xs.append(round(by_rater[a]['semantic_fit'])); ys.append(round(by_rater[b]['semantic_fit']))
            report['agreement'][f'{a} vs {b}'] = {'items': len(xs), 'weighted_kappa_semantic_fit': None if weighted_kappa(xs, ys) is None else round(weighted_kappa(xs, ys), 3)}
    # Do mechanical metrics track the blinded judgment? (Spearman between rename coverage and semantic fit, passing arms only)
    pairs = [(i['coverage'], i['semantic_fit']) for items in arms.values() for i in items if i['coverage'] is not None and i['passed']]
    if len(pairs) > 4:
        rank = lambda v: [sorted(v).index(x) + 1 for x in v]
        rx, ry = rank([p[0] for p in pairs]), rank([p[1] for p in pairs])
        mx, my = statistics.mean(rx), statistics.mean(ry)
        den = (sum((x - mx) ** 2 for x in rx) * sum((y - my) ** 2 for y in ry)) ** 0.5
        report['mechanical_vs_blinded'] = {'items': len(pairs), 'spearman_rename_coverage_vs_semantic_fit': round(sum((x - mx) * (y - my) for x, y in zip(rx, ry)) / den, 3) if den else None}
    report['note'] = 'Model-assisted ratings are diagnostic until agreement with human reviewers is measured; failures stay in the denominator via the no-usable-output slots.'
    print(json.dumps(report, indent=2))
    if args.output:
        Path(args.output).write_text(json.dumps(report, indent=2) + '\n')


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest='cmd', required=True)
    b = sub.add_parser('build')
    b.add_argument('--cases', nargs='+', required=True)
    b.add_argument('--runs', nargs='+', required=True)
    b.add_argument('--per-set', type=int, default=8)
    b.add_argument('--seed', type=int, default=20261206)
    b.add_argument('--output', type=Path, required=True)
    s = sub.add_parser('score')
    s.add_argument('--packets', type=Path, required=True)
    s.add_argument('--ratings', nargs='+', required=True)
    s.add_argument('--output', type=Path)
    args = parser.parse_args()
    build(args) if args.cmd == 'build' else score(args)


if __name__ == '__main__':
    main()
