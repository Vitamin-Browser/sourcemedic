"""Assemble a 100% behavior-verified, structure-gap-focused SFT dataset for Stage T4a (plan section 16).

Every non-repair example comes from a TRAIN row whose adapted teacher passed the row oracle
(selection pools 11 and 97, never the sealed pool, never any dev/held-out family). Rows are
scored by compiled-vs-authored structure agreement (`structure.mjs`) so the SFT mix focuses
directly on the exact failure modes measured in T3:
  - obfuscated-control-flow rows with large structural gap (raw + string-array-resolved + unflattened)
  - terser-dense rows with large structural gap (ternary/comma/logical un-minification)
  - native-production rows with structural gap plus clean native anchors (preserving linkage & syntax)
  - JSX-modeled rows (never seen in T1/T2 SFT)
  - verified repair trajectories from `t2-extras-v1.jsonl` (preserving bounded repair)

Family loss mass is balanced within each pool so no single large repository dominates.
"""
import argparse
import collections
import hashlib
import json
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'research/scripts'))
from assemble_source_project_dataset import SOURCE_KIND, SYSTEM_V3, drop_duplicate_imports, load_rows, sha  # noqa: E402
from assemble_oss_reconstruction import weighted  # noqa: E402

DEFAULT_NODE = '/tmp/sourcemedic-supported-node/node-v24.15.0-linux-x64/bin/node'


def compute_structure_gaps(rows, node):
    """Compute structureAgreement(compiledPrimary, authoredSource) for each row via one Node subprocess."""
    script = r"""
import fs from 'node:fs';
import {structureAgreement} from './benchmarks/source_project/structure.mjs';
const input = fs.readFileSync(0, 'utf8').split('\n').filter(Boolean);
const out = {};
for (const line of input) {
  const item = JSON.parse(line);
  out[item.id] = structureAgreement(item.compiled, item.authored, {candidateLanguage: 'js', referenceLanguage: item.lang});
}
process.stdout.write(JSON.stringify(out));
"""
    payload = '\n'.join(
        json.dumps({
            'id': r['id'],
            'compiled': next((u['code'] for u in r['user']['compiled_units'] if u.get('primary')), ''),
            'authored': r['target']['source'],
            'lang': r.get('language') or r['user'].get('requested_language') or 'js',
        })
        for r in rows
    )
    proc = subprocess.run(
        [node, '--max-old-space-size=2048', '--input-type=module', '-e', script],
        input=payload, text=True, capture_output=True, check=True, cwd=ROOT / 'research',
    )
    return json.loads(proc.stdout)


def pick_balanced(items, quota, key_prefix, seen_prompts, max_per_authored=2):
    """Deterministic family-balanced round-robin selection, preferring larger structural gaps."""
    by_fam = collections.defaultdict(list)
    for item in items:
        by_fam[item['family']].append(item)
    for fam, group in by_fam.items():
        # Prefer lower compiled_vs_authored (larger structural restoration teaching signal), deterministic tie-break
        group.sort(key=lambda r: (
            round(r.get('_comp_vs_auth', 1.0), 2),
            sha((key_prefix + r['id']).encode()),
        ))
    queues = collections.deque(collections.deque(g) for _, g in sorted(by_fam.items()))
    out = []
    authored_counts = collections.Counter()
    while queues and len(out) < quota:
        q = queues.popleft()
        while q:
            cand = q.popleft()
            pkey = cand['_prompt_key']
            akey = cand.get('_authored_key')
            if pkey in seen_prompts:
                continue
            if akey and authored_counts[akey] >= max_per_authored:
                continue
            seen_prompts.add(pkey)
            if akey:
                authored_counts[akey] += 1
            out.append(cand)
            break
        if q:
            queues.append(q)
    return out


def format_row(row, pool_name):
    user_str = json.dumps(row['user'], separators=(',', ':'))
    text, weights = weighted(row['target'])
    p = row['provenance']
    return {
        'id': 'oss-t4-sft-' + sha((pool_name + row['id'] + text).encode())[:24],
        'split': 'train',
        'family': row['family'],
        'source_kind': SOURCE_KIND,
        'task_type': 'function',
        'task_contract': row['task_contract'],
        'mix_pool': pool_name,
        'messages': [
            {'role': 'system', 'content': SYSTEM_V3},
            {'role': 'user', 'content': user_str},
            {'role': 'assistant', 'content': text},
        ],
        'loss_weights': weights,
        'example_weight': 1.0,
        'provenance': {
            'origin': p['origin'], 'upstream': p['upstream'], 'project_id': p['project_id'], 'revision': p['revision'],
            'split': 'train', 'wave': p['wave'], 'source_file': p['source_file'], 'source_sha256': p['source_sha256'],
            'source_start': p['source_start'], 'source_end': p['source_end'], 'compiled_sha256': p['compiled_sha256'],
            'map_sha256': p['map_sha256'], 'license': p['license'], 'compiler_profile': row['profile'],
            'authored_source_sha256': row['authored_source_sha256'],
            'compiled_vs_authored_structure': row.get('_comp_vs_auth'),
        },
        'validation': {
            'supported_context': row['task_contract'],
            'teacher': 'authored bytes aligned by private source map, outside bindings rewritten to emitted spelling',
            'adaptation': row['adaptation'],
            'syntax_linkage_typecheck': row['adaptation']['verification'],
            'behavior_verified': True,
            'behavior_verification': 'row oracle v1: recording stubs, probes v2, selection pools 11 and 97, decoderGate call / jsxRuntime',
            'native_build': row['profile'] == 'native-production',
            'exact_pinned_source_alignment': True,
            'rl_eligible': True,
            'full_project_recovery_claim': False,
        },
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--rows', type=Path, nargs='+', required=True)
    parser.add_argument('--jsx-rows', type=Path, nargs='*', default=[])
    parser.add_argument('--teachers', type=Path, nargs='+', required=True)
    parser.add_argument('--extras', type=Path, default=None)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--n', type=int, default=1600)
    parser.add_argument('--node', default=DEFAULT_NODE)
    args = parser.parse_args()
    if (args.output / 'manifest.json').exists():
        raise ValueError('Dataset revision exists; choose a new output directory')

    verdicts = {}
    for file in args.teachers:
        for line in file.read_text().split('\n'):
            if not line:
                continue
            v = json.loads(line)
            verdicts[v['id']] = v

    jsx_ids = set()
    all_rows = {}
    for directory in args.jsx_rows:
        for r in load_rows(directory):
            if r['split'] != 'train':
                continue
            v = verdicts.get(r['id'])
            if not v or not v.get('eligible') or not v.get('accepted'):
                continue
            jsx_ids.add(r['id'])
            all_rows.setdefault(r['id'], r)

    for directory in args.rows:
        for r in load_rows(directory):
            if r['split'] != 'train':
                continue
            v = verdicts.get(r['id'])
            if not v or not v.get('eligible') or not v.get('accepted'):
                continue
            all_rows.setdefault(r['id'], r)

    valid = []
    for r in all_rows.values():
        if len(r['target']['source']) < 100:
            continue
        user = drop_duplicate_imports(r['user'])
        user_str = json.dumps(user, separators=(',', ':'))
        target_str = json.dumps(r['target'], separators=(',', ':'), ensure_ascii=True)
        if len(user_str) > 36000 or len(SYSTEM_V3.encode()) + len(user_str.encode()) + len(target_str.encode()) > 48000:
            continue
        r = dict(r, user=user)
        r['_prompt_key'] = sha((SYSTEM_V3 + user_str).encode())
        p = r['provenance']
        r['_authored_key'] = (p['source_file'], p['source_start'], p['source_end'])
        valid.append(r)

    gaps = compute_structure_gaps(valid, args.node)
    for r in valid:
        g = gaps.get(r['id'])
        r['_comp_vs_auth'] = float(g) if isinstance(g, (int, float)) else 1.0

    # Buckets targeting the measured T3 gaps while anchoring native + repair:
    #   obf_gap       25%  obfuscated (raw + sr1 + sr1u) with structural gap (<0.92)
    #   terser_gap    25%  terser-dense with structural gap (<0.86)
    #   native_gap    15%  native-production with structural gap (<0.88)
    #   jsx            8%  verified JSX-modeled rows
    #   native_anchor 12%  verified native-production clean anchors (any gap)
    #   repair        15%  verified repair trajectories
    buckets = {
        'obf_gap': [r for r in valid if r['profile'] == 'obfuscated-control-flow' and r['_comp_vs_auth'] < 0.92],
        'terser_gap': [r for r in valid if r['profile'] == 'terser-dense' and r['_comp_vs_auth'] < 0.86],
        'native_gap': [r for r in valid if r['profile'] == 'native-production' and r['id'] not in jsx_ids and r['_comp_vs_auth'] < 0.88],
        'jsx': [r for r in valid if r['id'] in jsx_ids],
        'native_anchor': [r for r in valid if r['profile'] == 'native-production' and r['id'] not in jsx_ids],
    }
    repair_pool = []
    if args.extras:
        for line in args.extras.read_text().split('\n'):
            if not line:
                continue
            e = json.loads(line)
            if e['split'] != 'train':
                raise ValueError('Non-train extra')
            if e.get('kind') != 'repair':
                continue
            if len(json.loads(e['messages'][-1]['content'])['source']) < 100:
                continue
            e['_prompt_key'] = sha((e['messages'][0]['content'] + e['messages'][1]['content']).encode())
            e['_comp_vs_auth'] = 0.5
            repair_pool.append(e)

    shares = {'obf_gap': 0.25, 'terser_gap': 0.25, 'native_gap': 0.15, 'jsx': 0.08, 'native_anchor': 0.12, 'repair': 0.15}
    wants = {k: round(args.n * v) for k, v in shares.items()}
    seen_prompts = set()
    chosen_records = []
    pool_stats = {}

    # Pick scarcer pools first (jsx, obf_gap, repair, native_gap, terser_gap, native_anchor) so unused quota flows cleanly.
    order = ['jsx', 'obf_gap', 'repair', 'native_gap', 'terser_gap', 'native_anchor']
    shortfall = 0
    for name in order:
        want = wants[name] + (shortfall if name in ('terser_gap', 'native_anchor') else 0)
        if name in ('terser_gap', 'native_anchor'):
            shortfall = 0
        if name == 'repair':
            picked = pick_balanced(repair_pool, want, 't4-repair-', seen_prompts, max_per_authored=99)
            for e in picked:
                rec = {k: v for k, v in e.items() if not k.startswith('_')}
                rec['mix_pool'] = 'repair'
                rec['example_weight'] = 1.0
                chosen_records.append(rec)
        else:
            max_var = 3 if name == 'obf_gap' else 2
            picked = pick_balanced(buckets[name], want, f't4-{name}-', seen_prompts, max_per_authored=max_var)
            for r in picked:
                chosen_records.append(format_row(r, name))
        got = len(picked)
        if got < want:
            shortfall += want - got
        pool_stats[name] = {
            'available': len(repair_pool if name == 'repair' else buckets[name]),
            'wanted': want,
            'taken': got,
            'mean_comp_vs_auth': round(sum(x.get('_comp_vs_auth', 1.0) for x in picked) / max(1, got), 4) if name != 'repair' else None,
        }

    # Equal family loss mass within each pool; equal average mass per example across pools.
    for name in order:
        group = [r for r in chosen_records if r['mix_pool'] == name]
        if not group:
            continue
        fams = collections.Counter(r['family'] for r in group)
        for r in group:
            r['example_weight'] = len(group) / len(fams) / fams[r['family']]

    if any(r['split'] != 'train' for r in chosen_records):
        raise ValueError('A non-train example reached T4 SFT dataset')

    args.output.mkdir(parents=True, exist_ok=True)
    text = ''.join(json.dumps(r, separators=(',', ':')) + '\n' for r in sorted(chosen_records, key=lambda r: sha(r['id'].encode())))
    (args.output / 'train.jsonl').write_text(text)
    for name in ('dev', 'heldout'):
        (args.output / f'{name}.jsonl').write_text('')

    manifest = {
        'wave': 'athelas-oss-source-v3',
        'revision': 't4-sft-structure-v1',
        'n': len(chosen_records),
        'builder_sha256': sha(Path(__file__).read_bytes()),
        'heldout': 'sealed; not assembled or read',
        'pool_stats': pool_stats,
        'by_contract': dict(collections.Counter(r['task_contract'] for r in chosen_records)),
        'by_profile': dict(collections.Counter(r['provenance']['compiler_profile'] for r in chosen_records)),
        'behavior_verified_share': sum(bool(r['validation'].get('behavior_verified')) for r in chosen_records) / max(1, len(chosen_records)),
        'splits': {
            'train': {'examples': len(chosen_records), 'families': len({r['family'] for r in chosen_records}), 'sha256': sha(text.encode())},
            'dev': {'examples': 0, 'families': 0, 'sha256': sha(b'')},
            'heldout': {'examples': 0, 'families': 0, 'sha256': sha(b'')},
        },
    }
    (args.output / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
    print(json.dumps({k: manifest[k] for k in ('revision', 'n', 'pool_stats', 'by_contract', 'by_profile', 'behavior_verified_share', 'splits')}, indent=2))


if __name__ == '__main__':
    main()
