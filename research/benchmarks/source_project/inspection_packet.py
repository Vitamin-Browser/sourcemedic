"""Private inspection packet: per case, each contender's output beside the shipped code.

For agent or human review of paired wins, losses, joint failures and sampled joint
successes. Contains authored source and model responses, so it stays under .local.
Not blinded: authored names are shown as a reference for the reviewer only.
"""
import argparse
import json
from pathlib import Path


def rows(path):
    return [json.loads(line) for line in Path(path).read_text().splitlines() if line.strip()]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, required=True)
    parser.add_argument('--set', dest='set_name', required=True)
    parser.add_argument('--cases', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    cases = {c['id']: c for c in rows(args.cases / 'cases.jsonl')}
    runs = {}
    for directory in sorted((args.root / args.set_name).iterdir()):
        if (directory / 'results.jsonl').exists():
            responses = {r['id']: r for r in rows(directory / 'responses.jsonl')}
            runs[directory.name] = ({r['id']: r for r in rows(directory / 'results.jsonl')}, responses)
    packet = []
    for case_id, case in cases.items():
        entry = {'id': case_id, 'family': case['family'], 'profile': case['profile'], 'compiled_primary': case['oracle']['primaryCode'][:1200],
            'closure_units': len(case['oracle']['support']), 'authored_reference': case['oracle']['authoredSource'][:1200], 'runs': {}}
        for name, (results, responses) in sorted(runs.items()):
            result, response = results.get(case_id), responses.get(case_id)
            if not result:
                continue
            source = None
            try:
                source = json.loads(response['raw']).get('source')
            except Exception:
                pass
            grade = result['grade']
            entry['runs'][name] = {'passed': grade.get('passed'), 'failed_at': grade.get('failedAt'),
                'reason': (grade.get('stages', {}).get(grade.get('failedAt') or '', {}) or {}).get('reason'),
                'framing': grade.get('framing'), 'restored': grade.get('restored'),
                'rename_coverage': (grade.get('restoration') or {}).get('renameCoverage'),
                'tokens': result.get('tokens'), 'source': (source or (response.get('raw') or '')[:600])[:1200]}
        packet.append(entry)
    args.output.write_text(json.dumps(packet, indent=2) + '\n')
    print(f'wrote {len(packet)} cases to {args.output}')


if __name__ == '__main__':
    main()
