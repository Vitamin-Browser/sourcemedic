"""Check that research uses service code only through links, and hash the active training inputs."""
import hashlib
import json
from pathlib import Path

REPO=Path(__file__).resolve().parents[2]
def sha(path):return hashlib.sha256(path.read_bytes()).hexdigest()

def main():
    # One implementation: research reaches service code through symlinks, never copies.
    service={p.name for p in (REPO/'service/src').iterdir() if p.is_file()}
    compared=[]
    for path in sorted((REPO/'research').rglob('*')):
        if any(part in {'node_modules','runs','training-sources','fixtures','.venv','__pycache__'} for part in path.parts):continue
        if path.name in service and path.suffix in {'.py','.mjs','.js'}:
            if not path.is_symlink():raise ValueError('Copy of service code in research: '+str(path.relative_to(REPO)))
            if path.resolve()!=(REPO/'service/src'/path.name).resolve():raise ValueError('Link to the wrong file: '+str(path))
            compared.append(str(path.relative_to(REPO)))
    datasets={}
    for directory in sorted((REPO/'research').glob('data_athelas_*')):
        manifest=json.loads((directory/'manifest.json').read_text())
        expected=manifest.get('dataset_sha256')or manifest.get('train_sha256')
        actual=sha(directory/'train.jsonl')
        if expected and actual!=expected:raise ValueError('Active training data changed: '+str(directory))
        datasets[directory.name]={'sha256':actual,'manifest_hash_checked':bool(expected)}
    report={'service_links_checked':compared,'active_training_datasets':datasets}
    (REPO/'research/evidence/runtime-copy-audit.json').write_text(json.dumps(report,indent=2)+'\n')
    print(json.dumps({'runtime_copies':len(compared),'datasets':len(datasets),'passed':True}))

if __name__=='__main__':main()
