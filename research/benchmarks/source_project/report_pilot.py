"""Apply the pre-registered pilot decision rules (plan section 11) to frozen runs.

Reads runs laid out as ROOT/SET/MODEL-CONDITION/{specification.json,results.jsonl}. The pooled
comparison uses, per set, the condition fixed in advance:

    closed  -> local     native -> linked     stress -> linked    (and their -v2 wave twins)
    stub-local -> local  stub-linked -> linked   (fresh stub-capable pool, rows_to_cases.mjs)

Rules (T = candidate, B = base, paired on the same cases):
  1. restored units: T-only minus B-only >= +3 and no application loses more than 2 net;
  2. safety: T passes >= B passes - 2; T linkage failures <= 1; T framing failures <= B's;
     the T-only losses are listed for code inspection (no automatic semantic verdict);
  3. cost: T output tokens <= 1.5 x B's.
Every number is a paired discordant count with an exact two-sided sign test; with a handful of
development apps these are screening results, not population estimates.
"""
import argparse
import collections
import json
from math import comb
from pathlib import Path

POOL = {'closed': 'local', 'native': 'linked', 'stress': 'linked', 'closed-v2': 'local', 'native-v2': 'linked', 'stub-local': 'local', 'stub-linked': 'linked', 'v3-local': 'local', 'v3-linked': 'linked', 'p2-local': 'local', 'p2-linked': 'linked', 'jsx-local': 'local', 'jsx-linked': 'linked', 'jsxr1-local': 'local', 'jsxr1-linked': 'linked', 'jsxr4-local': 'local', 'jsxr4-linked': 'linked', 'v6-local': 'local', 'v6-linked': 'linked', 'v6sr-local': 'local', 'v6sr-linked': 'linked', 'stress-sr': 'local', 'srv1-local': 'local', 'srv1-linked': 'linked', 'srv4-local': 'local', 'srv4-linked': 'linked'}


def rows(path):
    return [json.loads(line) for line in Path(path).read_text().split('\n') if line.strip()]  # not splitlines(): U+2028 inside strings


def sign_test(wins, losses):
    n = wins + losses
    if not n:
        return 1.0
    k = min(wins, losses)
    return min(1.0, 2 * sum(comb(n, i) for i in range(k + 1)) / 2 ** n)


def load(root, sets, model, excluded=frozenset()):
    out = {}
    for set_name in sets:
        directory = Path(root) / set_name / f'{model}-{POOL[set_name]}'
        if (directory / 'results.jsonl').exists():
            for record in rows(directory / 'results.jsonl'):
                if record['id'] not in excluded:
                    out[(set_name, record['id'])] = record
    return out


def flags(record):
    grade = record['grade']
    return {'passed': bool(grade.get('passed')), 'restored': bool(grade.get('restored')), 'failed_at': grade.get('failedAt'),
        'family': record['family'], 'tokens': record.get('tokens') or 0}


def compare(candidate, base):
    ids = sorted(set(candidate) & set(base))
    paired = lambda metric: {
        'cases': len(ids),
        'candidate_only': sum(metric(flags(candidate[i])) and not metric(flags(base[i])) for i in ids),
        'base_only': sum(metric(flags(base[i])) and not metric(flags(candidate[i])) for i in ids),
        'both': sum(metric(flags(base[i])) and metric(flags(candidate[i])) for i in ids)}
    restored, passed = paired(lambda f: f['restored']), paired(lambda f: f['passed'])
    for block in (restored, passed):
        block['sign_test_p'] = round(sign_test(block['candidate_only'], block['base_only']), 4)
    families = collections.defaultdict(lambda: collections.Counter())
    for i in ids:
        f, g = flags(candidate[i]), flags(base[i])
        families[f['family']]['candidate_restored'] += f['restored']
        families[f['family']]['base_restored'] += g['restored']
        families[f['family']]['cases'] += 1
    net = {family: c['candidate_restored'] - c['base_restored'] for family, c in families.items()}
    stage = lambda records, name: sum(flags(records[i])['failed_at'] == name for i in ids)
    tokens = lambda records: sum(flags(records[i])['tokens'] for i in ids)
    losses = [i for i in ids if flags(base[i])['passed'] and not flags(candidate[i])['passed']]
    # Cases where the base arm produced a parseable answer: a framing failure of the base is a format collapse, not a
    # source-quality loss, so the comparison that isolates source quality excludes it (report both; never only this one).
    answered = [i for i in ids if flags(base[i])['failed_at'] != 'framing']
    sub = lambda metric: {'cases': len(answered), 'candidate_only': sum(metric(flags(candidate[i])) and not metric(flags(base[i])) for i in answered),
                          'base_only': sum(metric(flags(base[i])) and not metric(flags(candidate[i])) for i in answered)}
    on_answered = {'passed': sub(lambda f: f['passed']), 'restored': sub(lambda f: f['restored'])}
    for block in on_answered.values():
        block['sign_test_p'] = round(sign_test(block['candidate_only'], block['base_only']), 4)
    return {'restored': restored, 'passed': passed, 'on_cases_where_base_answered': on_answered, 'per_family_net_restored': net, 'cases': len(ids),
        'candidate_failures': {name: stage(candidate, name) for name in ('framing', 'schema', 'syntax', 'linkage', 'typecheck', 'build', 'behavior')},
        'base_failures': {name: stage(base, name) for name in ('framing', 'schema', 'syntax', 'linkage', 'typecheck', 'build', 'behavior')},
        'output_tokens': {'candidate': tokens(candidate), 'base': tokens(base), 'ratio': round(tokens(candidate) / max(1, tokens(base)), 3)},
        'candidate_only_losses_for_inspection': [{'set': s, 'id': i, 'failed_at': flags(candidate[(s, i)])['failed_at']} for (s, i) in losses]}


def decide(comparison):
    restored = comparison['restored']
    rule1 = restored['candidate_only'] - restored['base_only'] >= 3 and all(v >= -2 for v in comparison['per_family_net_restored'].values())
    cf, bf = comparison['candidate_failures'], comparison['base_failures']
    rule2 = comparison['passed']['candidate_only'] >= comparison['passed']['base_only'] - 2 and cf['linkage'] <= 1 and cf['framing'] <= bf['framing']
    rule3 = comparison['output_tokens']['ratio'] <= 1.5
    return {'rule1_restored': rule1, 'rule2_safety': rule2, 'rule3_cost': rule3, 'advance': rule1 and rule2 and rule3,
        'note': 'Rule 2 additionally requires code inspection of every candidate-only loss; this script cannot judge semantics.'}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, required=True)
    parser.add_argument('--sets', nargs='+', required=True)
    parser.add_argument('--candidates', nargs='+', required=True)
    parser.add_argument('--base', default='base')
    parser.add_argument('--output', type=Path)
    parser.add_argument('--gold-control', type=Path, help='JSON {case id: {passed}} from gold_control.py: cases whose own authored source fails the grader are invalid and dropped for every model')
    args = parser.parse_args()
    excluded = frozenset()
    if args.gold_control:
        excluded = frozenset(i for i, v in json.loads(args.gold_control.read_text()).items() if not v['passed'])
    base = load(args.root, args.sets, args.base, excluded)
    report = {'protocol': 'pilot-decision-rules-v1 (plan section 11)', 'pool': {s: POOL[s] for s in args.sets}, 'base_cases': len(base), 'gold_control_excluded_cases': len(excluded), 'candidates': {}}
    for model in args.candidates:
        candidate = load(args.root, args.sets, model, excluded)
        comparison = compare(candidate, base)
        comparison['decision'] = decide(comparison)
        report['candidates'][model] = comparison
    text = json.dumps(report, indent=2)
    if args.output:
        args.output.write_text(text + '\n')
    print(text)


if __name__ == '__main__':
    main()
