"""Prompt-leakage audit for a corrected-contract training revision.

For every training row, compares the learner input with the private authored body it was
derived from: a 48-character shingle match (string/template/regex/JSX-text contents blanked,
because compilers preserve literals verbatim) or the authored path in the input is reported.
Shared shingles occur where the production chunk is unminified (compiled evidence equals
authored text); they are input evidence, are counted here and are not excluded.

  python audit_prompt_leakage.py --dataset DIR --authored DIR [DIR ...] --node NODE
"""
import argparse
import json
from pathlib import Path
import re
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dataset', type=Path, required=True)
    parser.add_argument('--authored', type=Path, nargs='+', required=True, help='original dataset directories holding the authored targets')
    parser.add_argument('--node', default='node')
    args = parser.parse_args()
    authored = {}
    for directory in args.authored:
        for line in (directory / 'train.jsonl').read_text().splitlines():
            row = json.loads(line)
            p = row['provenance']
            if 'source_file' in p:
                authored[(row['family'], p['source_file'], p['source_start'], p['source_end'], p.get('compiler_profile'))] = json.loads(row['messages'][-1]['content'])
    rows = [json.loads(line) for line in (args.dataset / 'train.jsonl').read_text().splitlines()]
    cases, missing = [], 0
    for row in rows:
        p = row['provenance']
        target = authored.get((row['family'], p['source_file'], p['source_start'], p['source_end'], p['compiler_profile']))
        if target is None:
            missing += 1
            continue
        cases.append({'id': row['id'], 'oracle': {'authoredSource': target['source'], 'authoredLanguage': target['language']}})
    with tempfile.NamedTemporaryFile('w', suffix='.jsonl', delete=False) as handle:
        handle.write(''.join(json.dumps(c) + '\n' for c in cases))
    skeletons = json.loads(subprocess.run([args.node, str(ROOT / 'benchmarks/source_project/leak_skeletons.mjs'), handle.name], capture_output=True, text=True, check=True, cwd=ROOT).stdout)
    Path(handle.name).unlink()
    norm = lambda text: re.sub(r'\s+', ' ', text)
    flagged, path_hits, target_path = [], 0, 0
    for row in rows:
        if row['id'] not in skeletons:
            continue
        skeleton, prompt = norm(skeletons[row['id']]), norm(row['messages'][1]['content'])
        if any(skeleton[i:i + 48] in prompt for i in range(0, max(0, len(skeleton) - 48), 4)):
            flagged.append(row['id'])
        path_hits += row['provenance']['source_file'] in row['messages'][1]['content']
        target_path += row['provenance']['source_file'] in row['messages'][2]['content']
    report = {'checked': len(cases), 'rows': len(rows), 'authored_unavailable': missing, 'prompts_sharing_a_48char_authored_shingle': len(flagged), 'authored_path_in_prompt': path_hits,
        'target_carries_original_path': target_path, 'method': 'AST-based blanking of string/template/regex/JSX-text literals, then 48-char shingles every 4 chars',
        'note': 'Shared shingles occur where the production chunk is unminified, so compiled evidence equals authored text; this is input evidence, not leakage of private source.'}
    (args.dataset / 'leak-audit.json').write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps(report, indent=2))


if __name__ == '__main__':
    main()
