"""Paired comparison of the raw and string-array-resolved input conditions on identical cases (plan section 15, front-end experiment).

  report_sr_pairs.py --root EXPERIMENTS --models t2rep t3rl1 ... --pair SET_RAW:SET_SR:COND:PAIRS_JSON [...] --gold-control FILE... [--output FILE]

A pair is a case of the parent pool and its `-sr1` twin (same oracle, authored source and sealed probes; only the compiled input differs). Pairs whose twin fails the
gold control, or whose parent or twin has no result, are dropped for every model. Counts are McNemar-style: raw-only passes and resolved-only passes.
"""
import argparse
import json
from pathlib import Path


def rows(path):
    return [json.loads(x) for x in Path(path).read_text().split('\n') if x.strip()] if Path(path).exists() else []


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--root', type=Path, required=True)
    p.add_argument('--models', nargs='+', required=True)
    p.add_argument('--pair', nargs='+', required=True, help='SET_RAW:SET_SR:CONDITION:PAIRS_JSON')
    p.add_argument('--gold-control', type=Path, nargs='+', required=True)
    p.add_argument('--parent-gold-control', type=Path, nargs='*', default=[])
    p.add_argument('--output', type=Path)
    a = p.parse_args()
    bad = {i for f in a.gold_control for i, v in json.loads(f.read_text()).items() if not v['passed']}
    bad_parent = {i for f in a.parent_gold_control for i, v in json.loads(f.read_text()).items() if not v['passed']}
    out = {'pairs_total': 0, 'models': {}}
    for model in a.models:
        tot = {'pairs': 0, 'raw_passed': 0, 'sr_passed': 0, 'raw_only': 0, 'sr_only': 0, 'raw_restored': 0, 'sr_restored': 0, 'tokens_raw': 0, 'tokens_sr': 0}
        for spec in a.pair:
            raw_set, sr_set, cond, pairs_path = spec.split(':', 3)
            pairs = json.loads(Path(pairs_path).read_text())
            raw = {r['id']: r for r in rows(a.root / raw_set / f'{model}-{cond}' / 'results.jsonl')}
            sr = {r['id']: r for r in rows(a.root / sr_set / f'{model}-{cond}' / 'results.jsonl')}
            for twin, parent in pairs.items():
                if twin in bad or parent in bad_parent or twin not in sr or parent not in raw:
                    continue
                g0, g1 = raw[parent]['grade'], sr[twin]['grade']
                p0, p1 = bool(g0.get('passed')), bool(g1.get('passed'))
                tot['pairs'] += 1; tot['raw_passed'] += p0; tot['sr_passed'] += p1; tot['raw_only'] += p0 and not p1; tot['sr_only'] += p1 and not p0
                tot['raw_restored'] += bool(g0.get('restored')); tot['sr_restored'] += bool(g1.get('restored'))
                tot['tokens_raw'] += raw[parent].get('tokens') or 0; tot['tokens_sr'] += sr[twin].get('tokens') or 0
        out['models'][model] = tot
        out['pairs_total'] = max(out['pairs_total'], tot['pairs'])
    text = json.dumps(out, indent=2)
    if a.output:
        a.output.write_text(text + '\n')
    print(text)


if __name__ == '__main__':
    main()
