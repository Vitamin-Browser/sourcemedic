"""Combine clean reconstruction with an explicit, capped repair objective."""
import argparse,collections,hashlib,json,sys
from pathlib import Path
from assemble_oss_reconstruction import SYSTEM_V2,weighted,content
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from effectful_source_verifier import EffectfulVerifier
def sha(path):return hashlib.sha256(path.read_bytes()).hexdigest()
def load(path):return [json.loads(s)for s in path.read_text().splitlines()if s]
def main():
    p=argparse.ArgumentParser(description=__doc__);p.add_argument('--dataset',type=Path,required=True);p.add_argument('--curriculum',type=Path,required=True);p.add_argument('--output',type=Path,required=True);p.add_argument('--node',default='node');args=p.parse_args()
    if args.output.exists():raise ValueError('Refuse to replace a corpus revision')
    manifest=json.loads((args.dataset/'manifest.json').read_text());data={s:load(args.dataset/(s+'.jsonl'))for s in ['train','dev','heldout']}
    for split in data:
        if sha(args.dataset/(split+'.jsonl'))!=manifest['splits'][split]['sha256']:raise ValueError('Dataset changed')
    families={r['family']for r in data['train']};withheld={json.loads(r['messages'][-1]['content'])['source']for split in ['dev','heldout']for r in data[split]}
    repair_counts=collections.Counter();excluded=collections.Counter();verify=EffectfulVerifier(args.node)
    latest={}
    for file in (Path(__file__).resolve().parents[2]/'.local/oss-wave-v1/apps').glob('*/pairs-*.jsonl'):
        for line in file.open():
            record=json.loads(line)
            if record['split']=='train'and record['unitKind']=='function'and record.get('boundaryAlignment',{}).get('runtimeArityMatch'):
                key=(record['repo'],record['profile'],record['authoredSha256'],record['authoredStart'],record['authoredEnd'],record['compiledChunkSha256'])
                latest[key]=record
    for row in load(args.curriculum):
        if row['split']!='train'or row['family']not in families:excluded['not_existing_train_family']+=1;continue
        if row['teacher']['source']in withheld:excluded['evaluation_body_overlap']+=1;continue
        provenance=row['provenance'];key=tuple(provenance[k]for k in ['repo','profile','authoredSha256','authoredStart','authoredEnd','compiledChunkSha256'])
        aligned=latest.get(key)
        if not aligned:excluded['not_current_boundary_qualified']+=1;continue
        unit,_=content(aligned)
        if not all(verify(unit,row['teacher'],seed=seed,feedback=False).get('accepted')for seed in [11,97]):excluded['effectful_teacher_failed']+=1;continue
        wrong=row['request']['previous_failed_proposal'];negative=verify(unit,wrong,seed=11,feedback=True)
        if not negative.get('eligible')or negative.get('accepted')or not negative.get('feedback'):excluded['negative_not_confirmed']+=1;continue
        request={**unit,'compiled_contract':{'declared_parameter_count':aligned['compiledArity'],'target_scope':'entire primary compiled function'},
            'previous_failed_proposal':wrong,'verification_feedback':negative['feedback'],'required_action':row['request']['required_action']}
        text,weights=weighted(row['teacher']);messages=[{'role':'system','content':SYSTEM_V2},{'role':'user','content':json.dumps(request,separators=(',',':'))},{'role':'assistant','content':text}]
        if sum(len(m['content'].encode())for m in messages)>60000:excluded['complete_conversation_bound']+=1;continue
        data['train'].append({'id':row['id'],'split':'train','family':row['family'],'task_type':'function','source_kind':'oss-authored-source-reconstruction-v1',
            'learning_role':'verified_repair','messages':messages,'loss_weights':weights,'provenance':row['provenance'],'validation':row['validation']})
        repair_counts[row['family']]+=1
    counts=collections.Counter(r['family']for r in data['train']);normal=collections.Counter(r['family']for r in data['train']if r.get('learning_role')!='verified_repair')
    total=len(data['train']);family_mass=total/len(counts)
    for row in data['train']:
        family=row['family'];is_repair=row.get('learning_role')=='verified_repair';share=.15 if repair_counts[family]else 0.
        row['example_weight']=family_mass*share/repair_counts[family]if is_repair else family_mass*(1-share)/normal[family]
    args.output.mkdir(parents=True)
    for split,rows in data.items():
        file=args.output/(split+'.jsonl');file.write_text(''.join(json.dumps(r,separators=(',',':'))+'\n'for r in rows))
        manifest['splits'][split]={'examples':len(rows),'families':len({r['family']for r in rows}),'sha256':sha(file)}
    manifest.update(dataset_revision='scope-contract-and-verified-repair-v4',repair_curriculum={'examples':sum(repair_counts.values()),'families':dict(repair_counts),
        'family_loss_share':.15,'excluded':dict(excluded),'curriculum_sha256':sha(args.curriculum),'source_manifest_sha256':sha(args.dataset/'manifest.json')})
    (args.output/'manifest.json').write_text(json.dumps(manifest,indent=2)+'\n');print(json.dumps({'splits':manifest['splits'],'repair_curriculum':manifest['repair_curriculum']},indent=2))
if __name__=='__main__':main()
