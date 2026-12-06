"""Render the frozen source-body training set and verify actual loss mass."""
import argparse
import collections
import hashlib
import json
from pathlib import Path
import statistics
import train_sft
def sha(path):return hashlib.sha256(path.read_bytes()).hexdigest()
def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--dataset',type=Path,required=True);args=parser.parse_args()
    directory=args.dataset;manifest=json.loads((directory/'manifest.json').read_text())
    for split in ['train','dev','heldout']:
        if sha(directory/(split+'.jsonl'))!=manifest['splits'][split]['sha256']:raise ValueError('Dataset hash changed')
    # A revision may declare its held-out split sealed (not assembled): it then contributes no family-count requirement.
    sealed=bool(manifest.get('heldout'))and manifest['splits']['heldout']['examples']==0
    if manifest['splits']['train']['families']<8 or(not sealed and(manifest['splits']['dev']['families']<2 or manifest['splits']['heldout']['families']<1)):raise ValueError('Insufficient app-disjoint coverage for a broad fit')
    from tinker_cookbook import model_info
    from tinker_cookbook.renderers import TrainOnWhat,get_renderer
    from tinker_cookbook.tokenizer_utils import get_tokenizer
    tokenizer=get_tokenizer(train_sft.DEFAULT_MODEL);renderer=get_renderer(model_info.get_recommended_renderer_name(train_sft.DEFAULT_MODEL),tokenizer)
    lengths=[];bad=[];max_error=0.;families=collections.Counter();kinds=collections.Counter();loss_mass=collections.Counter()
    for row in train_sft.load_jsonl(directory/'train.jsonl'):
        try:
            if row['split']!='train'or row['source_kind']not in('oss-authored-source-reconstruction-v1','oss-authored-source-reconstruction-v2'):raise ValueError('Wrong split/protocol')
            target=json.loads(row['messages'][-1]['content'])
            if not isinstance(target['source'],str)or len(target['source'])<100:raise ValueError('Missing complete source-body target')
            datums,tokens=train_sft.build_datum(renderer,TrainOnWhat.CUSTOMIZED,row,effort=0,max_ctx=65536,dataset_path=directory/'train.jsonl',tokenizer=tokenizer)
            mass=sum(sum(d.loss_fn_inputs['weights'].tolist())for d in datums);expected=row['example_weight'];error=abs(mass-expected)
            max_error=max(max_error,error)
            if error>1e-5*max(1.,expected):raise ValueError('Unexpected example-normalized family loss mass')
            lengths.append(tokens);families[row['family']]+=1;kinds[row['task_type']]+=1;loss_mass[row['family']]+=mass
        except Exception as error:bad.append({'id':row['id'],'error':str(error)[:350]})
        if(len(lengths)+len(bad))%250==0:print(json.dumps({'rendered':len(lengths),'failed':len(bad)}),flush=True)
    report={'examples_prepared':len(lengths),'examples_failed':len(bad),'max_tokens':max(lengths,default=0),'mean_tokens':statistics.fmean(lengths)if lengths else 0,
        'family_examples':dict(families),'family_loss_mass':dict(loss_mass),'unit_kinds':dict(kinds),'max_loss_mass_error':max_error,
        'dataset_sha256':sha(directory/'train.jsonl'),'dataset_manifest_sha256':sha(directory/'manifest.json'),
        'trainer_sha256':sha(Path(train_sft.__file__)),'checker_sha256':sha(Path(__file__)),'failures':bad,'training_updates_performed':0}
    (directory/'renderer-validation.json').write_text(json.dumps(report,indent=2)+'\n');print(json.dumps(report,indent=2),flush=True)
    if bad:raise RuntimeError('Source training renderer validation failed')
if __name__=='__main__':main()
