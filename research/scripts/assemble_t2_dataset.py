"""Assemble matched-budget T2 training mixes (plan 6.4: T2 repair, T3 hard-profile curriculum; one factor per comparison).

All mixes have the SAME number of examples (so the same number of optimizer updates at a fixed batch size) and equal
family loss mass inside each pool; only the composition differs:

  ctl  native source rows only                     (control: more training on the same kind of data)
  rep  native source + verified repair trajectories
  hard native source + compiler-stress rows (terser-dense, obfuscated control flow; local and linked)
  comb all pools: native, stress, repair, verified-self/hard replay

Rows whose adapted teacher was behavior-REJECTED against the compiled program are excluded everywhere; rows with a
behavior-verified teacher are preferred inside each pool when the pool must be cut down. Rows the checkpoint saw in
its earlier training (--seen) are used only to fill, never first.

  python assemble_t2_dataset.py --native-rows D... --stress-rows D... --teachers F --extras F --seen DATASET --mix NAME --n 960 --output DIR
"""
import argparse
import collections
import hashlib
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'research/scripts'))
from assemble_source_project_dataset import assemble, load_rows, sha  # noqa: E402

MIXES = {'ctl': {'native': 1.0}, 'rep': {'native': 0.7, 'repair': 0.3}, 'hard': {'native': 0.7, 'stress': 0.3},
         'comb': {'native': 0.4, 'stress': 0.2, 'repair': 0.25, 'replay': 0.15}}


def pick(records, n, key):
    """Deterministic family-balanced selection of n records (round robin over families). Inside a family: records the checkpoint
    has not trained on first, behavior-verified teachers before unverified ones, then hash order."""
    groups = collections.defaultdict(list)
    for r in sorted(records, key=lambda r: (bool(r.get('_seen')), not r.get('validation', {}).get('behavior_verified'), sha((key + r['id']).encode()))):
        groups[r['family']].append(r)
    out, queues = [], collections.deque(collections.deque(g) for _, g in sorted(groups.items()))
    while queues and len(out) < n:
        q = queues.popleft()
        out.append(q.popleft())
        if q:
            queues.append(q)
    return out


def pick_stress(records, n, key):
    """Half terser-dense, half obfuscated control flow (the weak profile), each family-balanced; a short profile hands its share over."""
    by = collections.defaultdict(list)
    for r in records:
        by[r['provenance']['compiler_profile']].append(r)
    profiles = sorted(by)
    quota = {p: n // len(profiles) + (i < n % len(profiles)) for i, p in enumerate(profiles)}
    for p in profiles:
        spare = quota[p] - len(by[p])
        if spare > 0:
            quota[p] -= spare
            others = [q for q in profiles if q != p and len(by[q]) > quota[q]]
            for q in others[:1]:
                quota[q] += min(spare, len(by[q]) - quota[q])
    return [r for p in profiles for r in pick(by[p], quota[p], key + p)]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--native-rows', type=Path, nargs='+', required=True)
    parser.add_argument('--stress-rows', type=Path, nargs='*', default=[])
    parser.add_argument('--teachers', type=Path, required=True)
    parser.add_argument('--extras', type=Path, default=None)
    parser.add_argument('--seen', type=Path, default=None, help='dataset dir whose training examples the starting checkpoint already saw')
    parser.add_argument('--mix', choices=sorted(MIXES), required=True)
    parser.add_argument('--n', type=int, default=960)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    if (args.output / 'manifest.json').exists():
        raise ValueError('Dataset revision exists; choose a new output directory')
    teachers = {r['id']: r for r in map(json.loads, (l for l in args.teachers.read_text().split('\n') if l))}
    rejected = {i for i, r in teachers.items() if r.get('eligible') and not r.get('accepted')}
    verified = {i for i, r in teachers.items() if r.get('accepted')}
    seen = set()
    if args.seen:
        for line in (l for l in (args.seen / 'train.jsonl').read_text().split('\n') if l):
            p = json.loads(line)['provenance']
            seen.add((p['source_file'], p['source_start'], p['source_end'], p['compiler_profile']))
    stats = collections.Counter()

    def source_pool(directories, label):
        # Directories may mix splits (wave rows are built per wave): only TRAIN rows can enter a training mix.
        rows = [r for d in directories for r in load_rows(d) if r['split'] == 'train' and r['id'] not in rejected
                and ((r['profile'] == 'native-production') == (label == 'native'))]  # native pool = native profile only; stress pool = stress profiles only
        stats[label + '_rows_after_reject_filter'] = len(rows)
        for r in rows:
            r['_verified'] = r['id'] in verified
            r['_seen'] = (r['provenance']['source_file'], r['provenance']['source_start'], r['provenance']['source_end'], r['profile']) in seen
        # Unseen and verified first; the assembler's balanced selection then runs inside this preference order.
        rows.sort(key=lambda r: (r['_seen'], not r['_verified'], sha(r['id'].encode())))
        records, report = assemble(rows, max_per_family=10 ** 6, max_per_file=40, per_unit_variants=2)
        flags = {(r['provenance']['source_file'], r['provenance']['source_start'], r['provenance']['source_end'], r['profile'], r['task_contract']): (r['_seen'], r['_verified']) for r in rows}
        for rec in records:
            p = rec['provenance']
            rec['_seen'], row_verified = flags.get((p['source_file'], p['source_start'], p['source_end'], p['compiler_profile'], rec['task_contract']), (True, False))
            if row_verified:  # the row oracle (pools 11 and 97) accepted this adapted teacher against the compiled program
                rec['validation']['behavior_verified'] = True
                rec['validation']['behavior_verification'] = 'row oracle v1: recording stubs, probes v2, selection pools 11 and 97'
        return records, report

    shares, pools = MIXES[args.mix], {}
    pools['native'], rep = source_pool(args.native_rows, 'native')
    if 'stress' in shares:
        pools['stress'], _ = source_pool(args.stress_rows, 'stress')
    extras = [json.loads(l) for l in args.extras.read_text().split('\n') if l] if args.extras else []
    if any(e['split'] != 'train' for e in extras):
        raise ValueError('Extras must be built from train rows only')
    # The same completeness gate as native rows (assemble(min_source_chars=100), enforced again by check_oss_reconstruction).
    complete = [e for e in extras if len(json.loads(e['messages'][-1]['content'])['source']) >= 100]
    stats['extras_dropped_short_target'] = len(extras) - len(complete)
    extras = complete
    if 'repair' in shares:
        pools['repair'] = [e for e in extras if e['kind'] == 'repair']
    if 'replay' in shares:
        pools['replay'] = [e for e in extras if e['kind'] in ('verified_self', 'hard')]
    chosen, wants = [], {name: round(args.n * share) for name, share in shares.items()}
    shortfall = sum(max(0, wants[n] - len(pools.get(n, []))) for n in shares)
    for name in shares:
        wants[name] = min(wants[name], len(pools.get(name, [])))
    receivers = [n for n in ('repair', 'stress') if n in shares and len(pools[n]) > wants[n]] or ['native']
    while shortfall > 0:
        gave = False
        for name in receivers:
            if shortfall > 0 and len(pools[name]) > wants[name]:
                wants[name] += 1
                shortfall -= 1
                gave = True
        if not gave:
            break
    for name in shares:
        have = pools.get(name, [])
        taken = (pick_stress if name == 'stress' else pick)(have, wants[name], args.mix + name)
        stats[f'{name}_wanted'], stats[f'{name}_available'], stats[f'{name}_taken'] = round(args.n * shares[name]), len(have), len(taken)
        for r in taken:
            r['mix_pool'] = name
        chosen.extend(taken)
    if len(chosen) != args.n:
        raise ValueError(f'Matched budget broken: {len(chosen)} examples, wanted {args.n}')
    # Equal family mass within a pool, equal mass per example across pools (so pool share = example share).
    for r in chosen:
        r.pop('_seen', None)
        r['example_weight'] = 1.0
    for name in shares:
        group = [r for r in chosen if r['mix_pool'] == name]
        families = collections.Counter(r['family'] for r in group)
        for r in group:
            r['example_weight'] = len(group) / len(families) / families[r['family']]
    if any(r['split'] != 'train' for r in chosen):
        raise ValueError('A non-train example reached the training mix')
    args.output.mkdir(parents=True, exist_ok=True)
    text = ''.join(json.dumps(r, separators=(',', ':')) + '\n' for r in sorted(chosen, key=lambda r: sha(r['id'].encode())))
    (args.output / 'train.jsonl').write_text(text)
    for name in ('dev', 'heldout'):
        (args.output / f'{name}.jsonl').write_text('')
    manifest = {'wave': 'athelas-oss-source-v3', 'revision': 't2-' + args.mix, 'mix': args.mix, 'shares': shares, 'n': len(chosen), 'builder_sha256': sha(Path(__file__).read_bytes()),
                'heldout': 'sealed; not assembled or read', 'pool_stats': dict(stats), 'by_pool_family': {n: dict(collections.Counter(r['family'] for r in chosen if r['mix_pool'] == n)) for n in shares},
                'by_contract': dict(collections.Counter(r['task_contract'] for r in chosen)), 'by_profile': dict(collections.Counter(r['provenance']['compiler_profile'] for r in chosen)),
                'behavior_verified_share': sum(bool(r['validation'].get('behavior_verified')) for r in chosen) / max(1, len(chosen)),
                'splits': {'train': {'examples': len(chosen), 'families': len({r["family"] for r in chosen}), 'sha256': sha(text.encode())},
                           'dev': {'examples': 0, 'families': 0, 'sha256': sha(b'')}, 'heldout': {'examples': 0, 'families': 0, 'sha256': sha(b'')}},
                'inputs': {'teachers_sha256': sha(args.teachers.read_bytes()), 'extras_sha256': sha(args.extras.read_bytes()) if args.extras else None}}
    (args.output / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
    print(json.dumps({k: manifest[k] for k in ('mix', 'n', 'pool_stats', 'by_contract', 'by_profile', 'behavior_verified_share')}, indent=2))


if __name__ == '__main__':
    main()
