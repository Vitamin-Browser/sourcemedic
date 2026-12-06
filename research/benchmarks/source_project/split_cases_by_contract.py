"""Split a frozen case set into per-contract (-local / -linked) child sets, as the stub development pools were made.

  split_cases_by_contract.py SET_DIR

Writes SET_DIR-local and SET_DIR-linked next to SET_DIR. Each child keeps the cases of one contract in parent order,
byte for byte, and its manifest is the parent's with `cases`, `casesSha256`, `condition`, `parent_set` and
`parent_casesSha256` set. Existing child directories are never overwritten.
"""
import hashlib
import json
from pathlib import Path
import sys


def main(argv):
    parent = Path(argv[0]).resolve()
    body = parent.joinpath('cases.jsonl').read_bytes()
    manifest = json.loads(parent.joinpath('manifest.json').read_text())
    lines = [line for line in body.decode().split('\n') if line]  # JSON.stringify output: split on \n only, never splitlines()
    for condition in ('local', 'linked'):
        child = parent.with_name(parent.name + '-' + condition)
        if child.exists():
            raise SystemExit(f'{child} already exists')
        kept = [line for line in lines if json.loads(line)['contract'] == condition]
        text = ''.join(line + '\n' for line in kept)
        child.mkdir(parents=True)
        child.joinpath('cases.jsonl').write_text(text)
        out = dict(manifest)
        out.update({'cases': len(kept), 'casesSha256': hashlib.sha256(text.encode()).hexdigest(), 'condition': condition,
                    'parent_set': parent.name, 'parent_casesSha256': manifest['casesSha256']})
        child.joinpath('manifest.json').write_text(json.dumps(out, indent=2) + '\n')
        print(child.name, len(kept), out['casesSha256'])


if __name__ == '__main__':
    main(sys.argv[1:])
