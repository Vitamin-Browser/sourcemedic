"""Assemble the corrected-contract source dataset (revision v6, plan B2/B3 and section 6.3).

Inputs are the rows written by build_source_project_rows.mjs: function units whose
learner input is built from compiled evidence only and whose authored teacher was
adapted so outside bindings take their emitted spelling. Every row carries an
explicit supported context (supported_local or linkable), a verified target
(syntax, linkage, typecheck) and full provenance. The revision is written to a NEW
directory; the earlier dataset is never regenerated.

Allocation: loss mass is equal across families; inside a family it is split between
the local and linked contracts (default 50/50, the plan's starting allocation
without the repair share, which belongs to T2). A family that lacks one contract
puts its whole mass on the other; the manifest reports what the data supports.
"""
import argparse
import collections
import hashlib
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
from assemble_oss_reconstruction import SYSTEM_V2, weighted  # noqa: E402

LINKED_NOTE = ' external_bindings lists names defined outside the requested unit. Reference them by exactly those emitted names; renaming them would not link.'
SYSTEM_V3 = SYSTEM_V2 + LINKED_NOTE
SOURCE_KIND = 'oss-authored-source-reconstruction-v2'
WAVE = ROOT.parent / '.local/oss-wave-v1'


def sha(value):
    return hashlib.sha256(value).hexdigest()


def load_rows(directory):
    rows = []
    for file in sorted(Path(directory).glob('rows-*.jsonl')):
        # split on \n only: str.splitlines() also breaks on U+2028/U+2029/U+0085, which JSON.stringify writes raw inside strings
        rows.extend(json.loads(line) for line in file.read_text().split('\n') if line)
    return rows


def drop_duplicate_imports(user):
    """Closure import declarations repeat public_imports verbatim; keep one copy, as in the evaluation prompts."""
    public = {text.strip().rstrip(';') for text in user.get('public_imports', [])}
    units = user['compiled_units']
    imports = [u for u in units if u['kind'] == 'ImportDeclaration']
    if not imports or not all(u['code'].strip().rstrip(';') in public for u in imports):
        return user
    kept = [u for u in units if u['kind'] != 'ImportDeclaration']
    return dict(user, compiled_units=[dict(u, emission_order=i) for i, u in enumerate(kept)])


def assemble(rows, *, split='train', max_per_family=260, max_per_file=30, per_unit_variants=2, min_source_chars=100, local_share=0.5, system=SYSTEM_V3):
    stats = collections.Counter()
    seen = {}
    candidates = []
    for row in rows:
        if row['split'] != split:
            stats['wrong_split'] += 1
            continue
        if len(row['target']['source']) < min_source_chars:
            stats['target_below_minimum_size'] += 1
            continue
        row = dict(row, user=drop_duplicate_imports(row['user']))
        user = json.dumps(row['user'], separators=(',', ':'))
        target = json.dumps(row['target'], separators=(',', ':'), ensure_ascii=True)
        if len(user) > 56000 or len(system.encode()) + len(user.encode()) + len(target.encode()) > 60000:
            stats['oversize_complete_conversation'] += 1
            continue
        key = sha((system + user).encode())
        previous = seen.get(key)
        if previous is not None:
            stats['conflicting_prompt_groups' if previous['target'] != row['target'] else 'exact_duplicates_collapsed'] += 1
            continue
        seen[key] = row
        candidates.append((key, user, row))
    # A copied authored body must not recur across rows (the same body under different compiled forms is capped below).
    by_family = collections.defaultdict(list)
    for entry in candidates:
        by_family[entry[2]['family']].append(entry)
    selected = []
    families = {}
    for family, entries in sorted(by_family.items()):
        entries.sort(key=lambda e: sha((family + e[0]).encode()))
        files, units, taken = collections.Counter(), collections.Counter(), []
        # Alternate contracts and profiles so caps do not erase the scarcer kind.
        buckets = collections.defaultdict(list)
        for entry in entries:
            buckets[(entry[2]['task_contract'], entry[2]['profile'])].append(entry)
        queues = collections.deque(collections.deque(buckets[k]) for k in sorted(buckets))
        balanced = []
        while queues:
            queue = queues.popleft()
            balanced.append(queue.popleft())
            if queue:
                queues.append(queue)
        for key, user, row in balanced:
            provenance = row['provenance']
            unit_key = (provenance['source_file'], provenance['source_start'], provenance['source_end'])
            if units[unit_key] >= per_unit_variants:
                stats['per_authored_unit_variant_cap'] += 1
                continue
            if files[provenance['source_file']] >= max_per_file:
                stats['per_file_cap'] += 1
                continue
            taken.append((key, user, row))
            files[provenance['source_file']] += 1
            units[unit_key] += 1
            if len(taken) >= max_per_family:
                stats['per_family_cap'] += len(balanced) - len(taken)
                break
        families[family] = {'qualified_candidates': len(entries), 'selected': len(taken), 'authored_files': len(files),
            'contracts': dict(collections.Counter(r['task_contract'] for _, _, r in taken)),
            'profiles': dict(collections.Counter(r['profile'] for _, _, r in taken)),
            'languages': dict(collections.Counter(r['language'] for _, _, r in taken))}
        selected.extend((family, *entry) for entry in taken)
    total = len(selected)
    family_count = len(by_family) or 1
    mass = {}
    for family in by_family:
        counts = collections.Counter(row['task_contract'] for f, _, _, row in selected if f == family)
        shares = {'local': local_share, 'linked': 1 - local_share}
        present = {c: shares[c] for c in counts}
        norm = sum(present.values()) or 1
        for contract, n in counts.items():
            mass[(family, contract)] = (total / family_count) * (present[contract] / norm) / n
    records = []
    for family, key, user, row in selected:
        text, weights = weighted(row['target'])
        provenance = row['provenance']
        records.append({'id': 'oss-source-v3-' + sha((family + key + text).encode())[:24], 'split': split, 'family': family, 'source_kind': SOURCE_KIND,
            'task_type': 'function', 'task_contract': row['task_contract'],
            'messages': [{'role': 'system', 'content': system}, {'role': 'user', 'content': user}, {'role': 'assistant', 'content': text}],
            'loss_weights': weights, 'example_weight': mass[(family, row['task_contract'])],
            'provenance': {'origin': provenance['origin'], 'upstream': provenance['upstream'], 'project_id': provenance['project_id'], 'revision': provenance['revision'],
                'split': split, 'wave': provenance['wave'], 'source_file': provenance['source_file'], 'source_sha256': provenance['source_sha256'],
                'source_start': provenance['source_start'], 'source_end': provenance['source_end'], 'compiled_sha256': provenance['compiled_sha256'],
                'map_sha256': provenance['map_sha256'], 'license': provenance['license'], 'compiler_profile': row['profile'],
                'authored_source_sha256': row['authored_source_sha256']},
            'validation': {'supported_context': row['task_contract'], 'teacher': 'authored bytes aligned by private source map, outside bindings rewritten to emitted spelling',
                'adaptation': row['adaptation'], 'syntax_linkage_typecheck': row['adaptation']['verification'], 'behavior_verified': False,
                'native_build': True, 'exact_pinned_source_alignment': True, 'rl_eligible': False, 'full_project_recovery_claim': False}})
    loss = collections.Counter()
    for record in records:
        loss[record['task_contract']] += record['example_weight']
    report = {'filters': dict(stats), 'families': families, 'examples': len(records), 'loss_mass_by_contract': dict(loss),
        'loss_mass_share': {k: v / (sum(loss.values()) or 1) for k, v in loss.items()},
        'requested_local_share': local_share, 'repair_share': 0.0,
        'allocation_note': 'T1 contract: local and linked source tasks only; verified repair (T2) is a separate, budget-matched addition.',
        'system_prompt_sha256': sha(system.encode())}
    return records, report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--rows', type=Path, nargs='+', default=[WAVE.parent / 'source-project-rows-v1'], help='one or more row directories (waves)')
    parser.add_argument('--dev-rows', type=Path, default=None)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--max-per-family', type=int, default=260)
    args = parser.parse_args()
    if (args.output / 'manifest.json').exists():
        raise ValueError('Dataset revision exists; choose a new output directory')
    rows = [row for directory in args.rows for row in load_rows(directory)]
    train, report = assemble([r for r in rows if r['split'] == 'train'], max_per_family=args.max_per_family)
    dev = []
    if args.dev_rows:
        dev, dev_report = assemble(load_rows(args.dev_rows), split='dev', max_per_family=10 ** 6, max_per_file=10 ** 6)
        report['dev_filters'] = dev_report['filters']
    args.output.mkdir(parents=True, exist_ok=True)
    manifest = {'wave': 'athelas-oss-source-v3', 'revision': 'source-project-v1', 'contract': 'local+linked function tasks; external_bindings; adapted teachers',
        'supersedes_dataset_unchanged': str(WAVE / 'dataset'), 'builder_sha256': sha(Path(__file__).read_bytes()),
        'row_builder_ledgers': {f'{d.name}/{p.name}': sha(p.read_bytes()) for d in args.rows for p in sorted(d.glob('ledger-*.json'))}, 'input_rows_sha256': {f'{d.name}/{p.name}': sha(p.read_bytes()) for d in args.rows for p in sorted(d.glob('rows-*.jsonl'))},
        'heldout': 'sealed; not assembled or read in this revision', 'splits': {}, **report}
    for name, records in (('train', train), ('dev', dev), ('heldout', [])):
        file = args.output / (name + '.jsonl')
        file.write_text(''.join(json.dumps(r, separators=(',', ':')) + '\n' for r in records))
        manifest['splits'][name] = {'examples': len(records), 'families': len({r['family'] for r in records}), 'sha256': sha(file.read_bytes())}
    (args.output / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
    print(json.dumps({'splits': manifest['splits'], 'filters': report['filters'], 'loss_mass_share': report['loss_mass_share']}, indent=2))


if __name__ == '__main__':
    main()
