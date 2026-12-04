"""Merge real, reverified train-only repair dialogues into the next corpus revision."""
import argparse,collections,hashlib,json,sys
from pathlib import Path
ROOT=Path(__file__).resolve().parents[2];sys.path.insert(0,str(ROOT/'research'))
from contextual_source_verifier import ContextualVerifier
def sha(path):return hashlib.sha256(path.read_bytes()).hexdigest()
def load(path):return [json.loads(line)for line in path.read_text().splitlines()if line]
def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--dataset',type=Path,required=True);parser.add_argument('--repairs',type=Path,required=True)
    parser.add_argument('--parents',type=Path,required=True);parser.add_argument('--output',type=Path,required=True);parser.add_argument('--node',default='node');args=parser.parse_args()
    if args.output.exists():raise ValueError('Refuse to replace an assembled corpus revision')
    manifest=json.loads((args.dataset/'manifest.json').read_text());data={s:load(args.dataset/(s+'.jsonl'))for s in ['train','dev','heldout']}
    for split in data:
        if sha(args.dataset/(split+'.jsonl'))!=manifest['splits'][split]['sha256']:raise ValueError('Source dataset changed')
    withheld={hashlib.sha256(json.loads(r['messages'][-1]['content'])['source'].encode()).hexdigest()for s in ['dev','heldout']for r in data[s]}
    parents={r['id']:r for r in load(args.parents)};families={r['family']for r in data['train']};verify=ContextualVerifier(args.node)
    seen={r['id']for r in data['train']};added=0;excluded=collections.Counter()
    for row in load(args.repairs):
        if row['split']!='train'or row['family']not in families:excluded['not_existing_train_family']+=1;continue
        parent=parents[row['provenance']['derivation_of']]
        if parent['split']!='train'or parent['family']!=row['family']or parent['provenance']['wave']!='athelas-oss-source-v1':raise ValueError('Invalid repair parent')
        target=json.loads(row['messages'][-1]['content'])
        if hashlib.sha256(target['source'].encode()).hexdigest()in withheld:excluded['evaluation_body_overlap']+=1;continue
        if target!=parent['teacher']:raise ValueError('Repair target changed from pinned authored source')
        if row['id']in seen:excluded['duplicate']+=1;continue
        if not all(verify(parent['unit'],target,seed=seed,feedback=False).get('accepted')for seed in [11,97]):excluded['stronger_teacher_verification_failed']+=1;continue
        if sum(len(m['content'].encode())for m in row['messages'])>60000:excluded['complete_conversation_bound']+=1;continue
        row['validation']['structure_guided_teacher_reverified']=True
        data['train'].append(row);seen.add(row['id']);added+=1
    counts=collections.Counter(r['family']for r in data['train']);total=len(data['train'])
    for row in data['train']:row['example_weight']=total/(len(counts)*counts[row['family']])
    manifest.update(dataset_revision='compiler-context-and-repair-v2',repair_merge={'added':added,'excluded':dict(excluded),
        'source_dataset_manifest_sha256':sha(args.dataset/'manifest.json'),'repair_data_sha256':sha(args.repairs),'parent_sha256':sha(args.parents),
        'builder_sha256':sha(Path(__file__))},splits={})
    args.output.mkdir(parents=True)
    for split,rows in data.items():
        file=args.output/(split+'.jsonl');file.write_text(''.join(json.dumps(r,separators=(',',':'))+'\n'for r in rows))
        manifest['splits'][split]={'examples':len(rows),'families':len({r['family']for r in rows}),'sha256':sha(file)}
    (args.output/'manifest.json').write_text(json.dumps(manifest,indent=2)+'\n');print(json.dumps({'splits':manifest['splits'],'repair_merge':manifest['repair_merge']},indent=2))
if __name__=='__main__':main()
