"""Paired blinded-review difference between two arms of one packet set (plan 15.9).

  review_pair_delta.py --packets DIR --ratings FILE... --arm A --reference B [--output FILE]

For every packet that both arms appear in: the mean of the five 1-5 dimensions for A minus for B, with a bootstrap 95% interval, per-dimension means, per-rater means and the
misleading-name counts. The private key stays in DIR; the output carries no case ids, no sets and no source text.
"""
import argparse
import json
import random
import statistics
from pathlib import Path

DIMS = ['semantic_fit', 'consistency', 'control_flow', 'interface', 'editability']


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--packets', type=Path, required=True)
    p.add_argument('--ratings', type=Path, nargs='+', required=True)
    p.add_argument('--arm', required=True)
    p.add_argument('--reference', required=True)
    p.add_argument('--output', type=Path)
    a = p.parse_args()
    key = json.loads((a.packets / 'key.private.json').read_text())
    rows = []
    for f in a.ratings:
        for line in f.read_text().split('\n'):
            if not line.strip():
                continue
            r = json.loads(line)
            labels = {v['origin']: k for k, v in key[r['packet']]['labels'].items()}
            if a.arm not in labels or a.reference not in labels:
                continue
            x, y = r['ratings'][labels[a.arm]], r['ratings'][labels[a.reference]]
            rows.append({'rater': r['rater'], 'overall': statistics.mean(x[d] - y[d] for d in DIMS), 'dims': {d: x[d] - y[d] for d in DIMS}, 'mis': (x['misleading_name'], y['misleading_name'])})
    deltas = [r['overall'] for r in rows]
    rng = random.Random(3)
    boot = sorted(statistics.mean(rng.choices(deltas, k=len(deltas))) for _ in range(5000))
    out = {'packets': len(rows), 'arm': a.arm, 'reference': a.reference, 'mean_overall_delta': round(statistics.mean(deltas), 3), 'ci95': [round(boot[125], 3), round(boot[4874], 3)],
           'by_dimension': {d: round(statistics.mean(r['dims'][d] for r in rows), 3) for d in DIMS},
           'by_rater': {k: round(statistics.mean(r['overall'] for r in rows if r['rater'] == k), 3) for k in sorted({r['rater'] for r in rows})},
           'misleading_name_flags': {'arm': sum(r['mis'][0] for r in rows), 'reference': sum(r['mis'][1] for r in rows)},
           'note': 'model-assisted raters, each packet rated by one rater; diagnostic only until human agreement is measured'}
    text = json.dumps(out, indent=2)
    if a.output:
        a.output.write_text(text + '\n')
    print(text)


if __name__ == '__main__':
    main()
