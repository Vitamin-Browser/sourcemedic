"""Exploratory paired-family statistics; cosine is not a correctness rate."""
import itertools
import random
from statistics import fmean


def compare(a, b):
    identity = lambda row: (row['case'], row['asset'], row['binding'])
    left = {identity(row): row for row in a['bindings']}
    right = {identity(row): row for row in b['bindings']}
    if len(left) != len(a['bindings']) or len(right) != len(b['bindings']) or left.keys() != right.keys():
        raise ValueError('Require unique, identically observed paired bindings')
    groups = {}
    for key, row in left.items():
        other = right[key]
        if row['family'] != other['family'] or abs(row['inputCosine'] - other['inputCosine']) > 1e-8:
            raise ValueError('Mismatched family or input score')
        groups.setdefault(row['family'], []).append(row['outputCosine'] - other['outputCosine'])
    gaps = {family: fmean(values) for family, values in sorted(groups.items())}
    values = list(gaps.values())
    if not values:
        raise ValueError('No paired families')
    rng = random.Random(8743)
    bootstrap = sorted(fmean(rng.choices(values, k=len(values))) for _ in range(100000))
    observed = fmean(values)
    probability = None
    if len(values) <= 16:
        probability = sum(abs(fmean(x * sign for x, sign in zip(values, signs))) >= abs(observed) - 1e-14
                          for signs in itertools.product([-1, 1], repeat=len(values))) / 2 ** len(values)
    return {'matched_bindings': len(left), 'families': len(gaps), 'family_output_cosine_gaps': gaps,
            'family_macro_output_cosine_gap': observed,
            'exploratory_family_bootstrap_95_percentile_interval': [bootstrap[2500], bootstrap[97499]],
            'bootstrap': {'unit': 'paired family', 'resamples': 100000, 'seed': 8743},
            'exploratory_exact_family_sign_flip_two_sided_p': probability,
            'interpretation': 'Conditional exploratory comparison on these existing families. Correlated bindings are not independent samples. '
                              'Uncalibrated cosine does not establish semantic correctness or population generalization.'}
