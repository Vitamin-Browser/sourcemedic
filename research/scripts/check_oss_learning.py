"""Prove fixed-batch learning and full-state reload before a broad source fit."""
import argparse
import collections
import hashlib
import json
from pathlib import Path
import random
import time
import train_sft
def sha(path):return hashlib.sha256(path.read_bytes()).hexdigest()
def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--dataset',type=Path,required=True);parser.add_argument('--output',type=Path,required=True);args=parser.parse_args()
    report=json.loads((args.dataset/'renderer-validation.json').read_text());source=args.dataset/'train.jsonl'
    if report['examples_failed']or report['dataset_sha256']!=sha(source):raise ValueError('Require passing validation of this exact dataset')
    args.output.mkdir(parents=True,exist_ok=True)
    if(args.output/'report.json').exists()or(args.output/'events.jsonl').exists():raise ValueError('Canary output already exists')
    train_sft.load_api_key()
    import tinker
    from tinker import types
    from tinker_cookbook import model_info
    from tinker_cookbook.renderers import TrainOnWhat,get_renderer
    from tinker_cookbook.tokenizer_utils import get_tokenizer
    tokenizer=get_tokenizer(train_sft.DEFAULT_MODEL);renderer=get_renderer(model_info.get_recommended_renderer_name(train_sft.DEFAULT_MODEL),tokenizer)
    groups=collections.defaultdict(list)
    for row in train_sft.load_jsonl(source):
        target=json.loads(row['messages'][-1]['content'])
        if row['split']!='train':raise ValueError('Evaluation row in canary')
        if 300<=len(target['source'])<=3500 and len(row['messages'][1]['content'])<12000:groups[row['family']].append(row)
    selected=[]
    for family,rows in sorted(groups.items()):
        rows.sort(key=lambda r:r['id']);random.Random('learning-canary:'+family).shuffle(rows)
        selected.extend(rows[:2])
    if len(selected)<16:raise ValueError('Need two real training rows from each of at least eight families')
    datums=[]
    for row in selected:
        ds,_=train_sft.build_datum(renderer,TrainOnWhat.CUSTOMIZED,row,effort=0,max_ctx=65536,dataset_path=source,tokenizer=tokenizer);datums+=ds
    mass=sum(sum(d.loss_fn_inputs['weights'].tolist())for d in datums)
    result={'dataset_sha256':sha(source),'examples':[r['id']for r in selected],'families':len(groups),'updates':8,'lr':1.5e-4,
        'purpose':'Optimizer/renderer/reload sanity only; fixed training rows are not model-quality evaluation','passed':False,'checkpoint_retained':False}
    service=None;state=None;rest=tinker.RestClient();start=time.monotonic()
    def event(value):
        with(args.output/'events.jsonl').open('a')as handle:handle.write(json.dumps(value)+'\n')
        print(json.dumps(value),flush=True)
    def likelihood(client):
        output=client.forward(datums,'cross_entropy').result(timeout=300)
        total=0.
        for datum,loss_output in zip(datums,output.loss_fn_outputs,strict=True):
            lp=loss_output['logprobs'].tolist();weights=datum.loss_fn_inputs['weights'].tolist()
            if len(lp)!=len(weights):raise ValueError('Loss/logprob shape mismatch')
            total-=sum(float(a)*float(b)for a,b in zip(lp,weights,strict=True))
        return total/mass
    try:
        service=tinker.ServiceClient();client=service.create_lora_training_client(base_model=train_sft.DEFAULT_MODEL,rank=32,seed=20261204).result(timeout=600)
        before=likelihood(client);event({'event':'before','loss':before})
        for step in range(1,9):
            forward=client.forward_backward(datums,'cross_entropy');update=client.optim_step(types.AdamParams(learning_rate=1.5e-4,beta1=.9,beta2=.95,weight_decay=.01))
            forward.result(timeout=300);update.result(timeout=300);event({'event':'update','step':step})
        after=likelihood(client);result.update(before_loss=before,after_loss=after,relative_loss_reduction=(before-after)/before)
        event({'event':'after','loss':after,'relative_loss_reduction':result['relative_loss_reduction']})
        state=client.save_state(name='athelas-oss-learning-canary-state',ttl_seconds=7200).result(timeout=300).path
        event({'event':'state_saved','path':state})
        service.close('success','oss-canary-before-reload').result(timeout=30);service=None
        service=tinker.ServiceClient();reloaded=service.create_training_client_from_state_with_optimizer(path=state).result(timeout=600)
        restored=likelihood(reloaded);result.update(reloaded_loss=restored,reload_absolute_loss_difference=abs(after-restored))
        result['passed']=result['relative_loss_reduction']>=.05 and abs(after-restored)<=.001
        event({'event':'reload','loss':restored,'passed':result['passed']})
    finally:
        if service:
            try:service.close('success'if result['passed']else'errored','oss-learning-canary').result(timeout=30)
            except Exception:pass
        if state:
            try:rest.delete_checkpoint_from_tinker_path(state).result(timeout=30);event({'event':'canary_checkpoint_deleted'})
            except Exception as error:result.update(checkpoint_retained=True,cleanup_error=str(error)[:200],checkpoint=state)
        result['elapsed_s']=time.monotonic()-start
        (args.output/'report.json').write_text(json.dumps(result,indent=2)+'\n')
    if not result['passed']:raise RuntimeError('Learning/reload sanity failed; broad training is gated')
if __name__=='__main__':main()
