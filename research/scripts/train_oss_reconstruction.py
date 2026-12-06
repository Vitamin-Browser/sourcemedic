"""Fresh-base source reconstruction fit, gated by rendering and optimizer checks."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import train_sft
def sha(path):return hashlib.sha256(path.read_bytes()).hexdigest()
def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--dataset',type=Path,required=True);parser.add_argument('--canary',type=Path,required=True)
    parser.add_argument('--output',type=Path,required=True);parser.add_argument('--resume',action='store_true')
    parser.add_argument('--lr',type=float,default=1.5e-4);parser.add_argument('--seed',type=int,default=20261204);parser.add_argument('--prefix',default='athelas-oss-source-v1');args=parser.parse_args()
    source=args.dataset/'train.jsonl';render=json.loads((args.dataset/'renderer-validation.json').read_text());canary=json.loads(args.canary.read_text())
    if render['examples_failed']or render['dataset_sha256']!=sha(source)or render['dataset_manifest_sha256']!=sha(args.dataset/'manifest.json'):raise ValueError('Exact current dataset must pass rendering')
    if not canary['passed']or canary['dataset_sha256']!=sha(source):raise ValueError('Exact dataset must pass fixed-batch learning and full optimizer-state reload')
    args.output.mkdir(parents=True,exist_ok=True);frozen=args.output/'data';frozen.mkdir(exist_ok=True)
    for name in ['train.jsonl','dev.jsonl','heldout.jsonl','manifest.json','renderer-validation.json']:
        target=frozen/name
        if target.exists()and sha(target)!=sha(args.dataset/name):raise ValueError('Frozen training inputs changed')
        if not target.exists():shutil.copy2(args.dataset/name,target)
    if len(render['family_examples'])<8:raise ValueError('Require broad family coverage')
    metadata={'protocol':'complete source-body reconstruction','parent':'fresh base','legacy_rehearsal':False,
        'production_replacement':False,'training_dataset_sha256':sha(frozen/'train.jsonl'),'canary_report_sha256':sha(args.canary),
        'wrapper_sha256':sha(Path(__file__)),'learning_rate':args.lr,'checkpoint_prefix':args.prefix,
        'required_evaluation':'app-disjoint source reconstruction, plus whole-app integration before release'}
    if args.seed!=20261204:metadata['seed']=args.seed
    protocol=args.output/'source-protocol.json'
    if protocol.exists()and json.loads(protocol.read_text())!=metadata:raise ValueError('Frozen source training protocol changed')
    protocol.write_text(json.dumps(metadata,indent=2)+'\n')
    train_sft.train_sft(train_path=frozen/'train.jsonl',output_dir=args.output,model=train_sft.DEFAULT_MODEL,lora_rank=32,
        epochs=1,batch_size=16,lr=args.lr,warmup_steps=6,effort=0,max_ctx=65536,seed=args.seed,
        ckpt_prefix=args.prefix,save_every=20,max_batch_tokens=96000,resume=args.resume,retain_snapshots=False)
if __name__=='__main__':main()
