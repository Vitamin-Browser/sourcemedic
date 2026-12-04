"""Check canonical runtime copies and hashes of the moved active training inputs."""
import hashlib
import json
from pathlib import Path

REPO=Path(__file__).resolve().parents[2]
def sha(path):return hashlib.sha256(path.read_bytes()).hexdigest()

def main():
    compared=[]
    for source in sorted((REPO/'service/src').iterdir()):
        if not source.is_file():continue
        for directory in ['research/src','research/spa/src']:
            target=REPO/directory/source.name
            if target.is_file():
                if sha(source)!=sha(target):raise ValueError('Runtime copy diverged: '+str(target))
                compared.append(str(target.relative_to(REPO)))
    canonical=REPO/'service/scripts/server.py'
    if sha(canonical)!=sha(REPO/'research/scripts/sliverback_model_server.py'):raise ValueError('Research server copy diverged')
    datasets={}
    for directory in sorted((REPO/'research').glob('data_athelas_*')):
        manifest=json.loads((directory/'manifest.json').read_text())
        expected=manifest.get('dataset_sha256')or manifest.get('train_sha256')
        actual=sha(directory/'train.jsonl')
        if expected and actual!=expected:raise ValueError('Active training data changed: '+str(directory))
        datasets[directory.name]={'sha256':actual,'manifest_hash_checked':bool(expected)}
    report={'canonical_runtime_copies_checked':compared,'server_copy_matches':True,'active_training_datasets':datasets}
    (REPO/'research/evidence/runtime-copy-audit.json').write_text(json.dumps(report,indent=2)+'\n')
    print(json.dumps({'runtime_copies':len(compared),'datasets':len(datasets),'passed':True}))

if __name__=='__main__':main()
