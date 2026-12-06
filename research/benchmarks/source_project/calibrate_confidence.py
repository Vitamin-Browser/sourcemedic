"""Calibrated answer confidence from token log-probabilities (experiment H5b, source-project form).

Fit: greedy answers of the checkpoint on TRAINING rows, labelled by the verifier (accepted on both selection pools).
Model: ridge logistic regression on log-probability features, then isotonic recalibration of its score, cross-fitted
by application family (each family's predictions come from a model that never saw that family).
Evaluate: development one-shot answers (confidence_dev.py), labelled by the sealed grade. The development set is
never used for fitting. Output: calibration quality (AUROC, ECE, Brier) and a selective-answering policy, i.e. what
precision is bought by abstaining (keeping the compiled implementation) below a threshold chosen on training data only.

  python calibrate_confidence.py --mined FILE... --dev FILE... --output report.json
"""
import argparse
import json
import math
from pathlib import Path

import numpy as np

FEATURES = ['source_mean_logprob', 'source_min_logprob', 'name_mean_logprob', 'frac_below_p50', 'frac_below_p10', 'log_tokens']


def vector(features):
    if not features:
        return None
    f = dict(features)
    f['log_tokens'] = math.log(max(1, f['tokens']))
    v = [f[k] for k in FEATURES]
    return None if any(x is None or (isinstance(x, float) and math.isnan(x)) for x in v) else v


def fit_logistic(X, y, l2=1.0, steps=400):
    mu, sd = X.mean(0), X.std(0) + 1e-9
    Z = np.hstack([(X - mu) / sd, np.ones((len(X), 1))])
    w = np.zeros(Z.shape[1])
    for _ in range(steps):
        p = 1 / (1 + np.exp(-Z @ w))
        grad = Z.T @ (p - y) / len(y) + l2 * np.r_[w[:-1], 0] / len(y)
        hess = (Z.T * (p * (1 - p))) @ Z / len(y) + l2 * np.diag(np.r_[np.ones(Z.shape[1] - 1), 0]) / len(y) + 1e-6 * np.eye(Z.shape[1])
        w -= np.linalg.solve(hess, grad)
    return {'mu': mu, 'sd': sd, 'w': w}


def score(model, X):
    Z = np.hstack([(X - model['mu']) / model['sd'], np.ones((len(X), 1))])
    return Z @ model['w']


def isotonic(scores, y):
    """Pool-adjacent-violators on (score, label); returns a monotone step function."""
    order = np.argsort(scores)
    s, v = scores[order], y[order].astype(float)
    blocks = [[v[i], 1, s[i], s[i]] for i in range(len(v))]
    out = []
    for b in blocks:
        out.append(b)
        while len(out) > 1 and out[-2][0] / out[-2][1] > out[-1][0] / out[-1][1]:
            last, prev = out.pop(), out.pop()
            out.append([prev[0] + last[0], prev[1] + last[1], prev[2], last[3]])
    xs = np.array([b[3] for b in out])
    ys = np.array([b[0] / b[1] for b in out])
    return lambda q: np.clip(ys[np.minimum(np.searchsorted(xs, q, side='left'), len(xs) - 1)], 0.0, 1.0)


def auroc(p, y):
    pos, neg = p[y == 1], p[y == 0]
    if not len(pos) or not len(neg):
        return None
    ranks = np.argsort(np.argsort(np.r_[pos, neg])) + 1
    return float((ranks[:len(pos)].sum() - len(pos) * (len(pos) + 1) / 2) / (len(pos) * len(neg)))


def ece(p, y, bins=8):
    edges = np.quantile(p, np.linspace(0, 1, bins + 1))
    total = 0.0
    for lo, hi in zip(edges[:-1], edges[1:]):
        m = (p >= lo) & (p <= hi) if hi == edges[-1] else (p >= lo) & (p < hi)
        if m.any():
            total += m.mean() * abs(p[m].mean() - y[m].mean())
    return float(total)


def load(paths, greedy_only, excluded=frozenset()):
    X, y, groups = [], [], []
    for path in paths:
        for line in filter(None, Path(path).read_text().split('\n')):
            r = json.loads(line)
            if 'answers' in r:  # mined row
                if not r.get('prepared'):
                    continue
                for a in r['answers']:
                    if greedy_only and a['kind'] != 'greedy':
                        continue
                    v = vector(a.get('features'))
                    if v is not None and not a.get('ineligible'):
                        X.append(v), y.append(int(a['accepted'])), groups.append(r['family'])
            else:  # dev record
                if r['id'] in excluded:
                    continue
                v = vector(r.get('features'))
                if v is not None:
                    X.append(v), y.append(int(r['passed'])), groups.append(r['family'])
    return np.array(X, float), np.array(y, int), np.array(groups)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--mined', nargs='+', required=True)
    parser.add_argument('--dev', nargs='+', required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--target-precision', type=float, default=0.95)
    parser.add_argument('--gold-control', type=Path, help='gold_control.py output: dev cases whose own authored source fails the grader are invalid and dropped')
    parser.add_argument('--all-samples', action='store_true', help='fit on sampled answers too (default: greedy only, matching deployment)')
    args = parser.parse_args()
    X, y, g = load(args.mined, greedy_only=not args.all_samples)
    excluded = frozenset(i for i, v in json.loads(args.gold_control.read_text()).items() if not v['passed']) if args.gold_control else frozenset()
    Xd, yd, gd = load(args.dev, greedy_only=True, excluded=excluded)
    families = sorted(set(g))
    # Cross-fitted training-row calibration.
    cross = np.zeros(len(y))
    for fam in families:
        tr, te = g != fam, g == fam
        if tr.sum() < 30 or len(set(y[tr])) < 2:
            cross[te] = y[tr].mean() if tr.sum() else y.mean()
            continue
        model = fit_logistic(X[tr], y[tr])
        iso = isotonic(score(model, X[tr]), y[tr])
        cross[te] = iso(score(model, X[te]))
    model = fit_logistic(X, y)
    iso = isotonic(score(model, X), y)
    pd = iso(score(model, Xd)) if len(yd) else np.array([])
    # Threshold from training data only: lowest cross-fitted p whose retained set meets the precision target.
    order = np.argsort(-cross)
    best = None
    for k in range(10, len(y) + 1):
        if y[order[:k]].mean() >= args.target_precision:
            best = (float(cross[order[k - 1]]), k / len(y))
    tau = best[0] if best else 1.0
    raw_dev = Xd[:, 0] if len(yd) else np.array([])  # source mean log-prob as the uncalibrated baseline
    report = {'fit_rows': int(len(y)), 'fit_base_rate': float(y.mean()), 'families': families, 'features': FEATURES,
              'train_crossfit': {'auroc': auroc(cross, y), 'ece': ece(cross, y), 'brier': float(((cross - y) ** 2).mean())},
              'policy': {'target_precision': args.target_precision, 'threshold_from_training_only': tau, 'training_coverage_at_threshold': best[1] if best else 0.0}}
    if len(yd):
        keep = pd >= tau
        report['dev'] = {'cases': int(len(yd)), 'base_rate': float(yd.mean()), 'auroc_calibrated': auroc(pd, yd), 'auroc_raw_mean_logprob': auroc(raw_dev, yd),
                         'ece': ece(pd, yd), 'brier': float(((pd - yd) ** 2).mean()), 'brier_constant_baseline': float(((yd.mean() - yd) ** 2).mean()),
                         'answer_all': {'coverage': 1.0, 'precision': float(yd.mean())},
                         'selective': {'coverage': float(keep.mean()), 'precision': float(yd[keep].mean()) if keep.any() else None, 'abstained': int((~keep).sum()), 'wrong_answers_avoided': int(((~keep) & (yd == 0)).sum()), 'correct_answers_lost': int(((~keep) & (yd == 1)).sum())}}
    report['note'] = 'Development data evaluate, never fit. With a few dozen development cases these are screening numbers; refit per checkpoint.'
    args.output.write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps(report, indent=2))


if __name__ == '__main__':
    main()
