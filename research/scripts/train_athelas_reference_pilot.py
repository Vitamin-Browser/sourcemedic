"""Small supervised SPA pilot with frozen V11 on-policy reference distillation."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import math
import os
from pathlib import Path
import statistics
import sys
import time

ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'src'))
import train_sft
from athelas_reference_loss import reference_datum

RUN=ROOT/'runs/athelas-spa-reference-pilot'
DATA=ROOT/'data_athelas_reference_pilot/train.jsonl'
PARENT='tinker://9cacbec8-2d24-5f9d-9620-a702e2f931b4:train:0/weights/athelas-v13-recovery-rl-rec-0016'
TEACHER='tinker://829ae968-2e70-5905-8688-d1b596e3ee2e:train:0/sampler_weights/athelas-26b-v11-sampler'
PREFIX='athelas-spa-reference-pilot'
TIMEOUT=300

def sha(path):return hashlib.sha256(path.read_bytes()).hexdigest()
def write(path,value):train_sft._write_checkpoint(path,value)
def emit(value):print(json.dumps(value),flush=True)

def main():
    import tinker
    from tinker import types
    from tinker_cookbook import model_info
    from tinker_cookbook.renderers import TrainOnWhat,get_renderer
    from tinker_cookbook.tokenizer_utils import get_tokenizer
    os.environ['TINKER_API_KEY']=(os.environ.get('TINKER_API_KEY')or (Path.home()/'tinker2').read_text().strip())
    RUN.mkdir(exist_ok=True)
    config={'parent':PARENT,'teacher':TEACHER,'dataset_sha256':sha(DATA),'trainer_sha256':sha(Path(__file__)),
        'helpers_sha256':{name:sha(ROOT/'scripts'/name)for name in ['train_sft.py','athelas_reference_loss.py','athelas_semantic_loss.py','train_rl_grpo_manifest.py']},
        'model':train_sft.DEFAULT_MODEL,'batch_size':16,'steps':8,'lr':2e-6,'warmup_steps':2,'seed':20261204,
        'reference_coefficient':1.,'reference_temperature':1.,'reference_max_tokens':2048,
        'reference_loss':'sampled reverse KL, response-length normalized per example',
        'supervised_loss':'semantic token weights, normalized per example',
        'optimizer':{'name':'Adam','beta1':.9,'beta2':.95,'weight_decay':.01},
        'correctness_rewards_used':False,'spa_fragments_are_supervised_only':True,'production_changed':False}
    recipe=RUN/'recipe.json'
    if recipe.exists()and json.loads(recipe.read_text())!=config:raise ValueError('Recipe changed; use a new run directory')
    write(recipe,config)
    final=RUN/'checkpoint.json';recovery=RUN/'recovery.json'
    if final.exists():emit({'already_completed':True});return
    progress=json.loads(recovery.read_text())if recovery.exists()else None
    if progress and progress['config']!=config:raise ValueError('Recovery recipe mismatch')
    if not progress and (RUN/'steps.jsonl').exists():raise ValueError('Incomplete run without a recovery state; inspect before restarting')
    tokenizer=get_tokenizer(config['model'])
    renderer=get_renderer(model_info.get_recommended_renderer_name(config['model']),tokenizer)
    rows=train_sft.load_jsonl(DATA);assert len(rows)==128
    prepared={}
    for row in rows:
        if row['learning_role']=='supervised':
            datums,_=train_sft.build_datum(renderer,TrainOnWhat.CUSTOMIZED,row,effort=0,max_ctx=65536,dataset_path=DATA,tokenizer=tokenizer)
            assert abs(sum(sum(d.loss_fn_inputs['weights'].tolist())for d in datums)-1)<1e-5
            prepared[row['id']]=datums
        else:
            assert row['messages'][-1]['role']!='assistant'and not row.get('image_path')
            prompt=renderer.build_generation_prompt(row['messages'],effort=0)
            assert all(hasattr(c,'tokens')for c in prompt.chunks)and prompt.length+2048<=65536
            prepared[row['id']]=prompt
    emit({'event':'prepared','rows':len(rows),'resume_step':progress['step']if progress else 0})
    service=tinker.ServiceClient();rest=service.create_rest_client();start=time.monotonic();success=False
    previous=progress['training_checkpoint']if progress else None
    def save_progress(step,path):
        nonlocal previous
        write(recovery,{'config':config,'step':step,'training_checkpoint':path})
        if previous and previous!=path:
            assert previous.split('/')[-1].startswith(PREFIX+'-')and previous!=PARENT
            train_sft._safe_delete_ckpt(rest,previous)
        previous=path
    try:
        teacher=service.create_sampling_client(model_path=TEACHER).result(timeout=TIMEOUT)
        client=(service.create_training_client_from_state_with_optimizer(path=previous)if progress
            else service.create_training_client_from_state(path=PARENT)).result(timeout=TIMEOUT)
        emit({'event':'training_client_ready','resumed':bool(progress)})
        for step in range(1,9):
            if progress and step<=progress['step']:continue
            began=time.monotonic();batch=rows[(step-1)*16:step*16]
            refs=[r for r in batch if r['learning_role']=='reference']
            supervised=[d for r in batch if r['learning_role']=='supervised'for d in prepared[r['id']]]
            assert len(refs)==12 and len(supervised)==4
            sampler=client.save_weights_and_get_sampling_client(kind='snapshot').result(timeout=TIMEOUT)
            def rollout(item):
                index,row=item;prompt=prepared[row['id']]
                sample=sampler.sample(prompt=prompt,num_samples=1,sampling_params=types.SamplingParams(
                    max_tokens=2048,temperature=1.,seed=20261204+step*100+index,stop=renderer.get_stop_sequences())).result(timeout=TIMEOUT).sequences[0]
                tokens=list(sample.tokens)
                if not tokens:raise ValueError('Student returned an empty response')
                if sample.logprobs is None:raise ValueError('Actual student probabilities missing')
                student=list(sample.logprobs)
                full=types.ModelInput(chunks=list(prompt.chunks)+[types.EncodedTextChunk(tokens=tokens)])
                scores=teacher.compute_logprobs(full,prompt_logprobs_last_n=len(tokens)).result(timeout=TIMEOUT)
                assert len(scores)==prompt.length+len(tokens),'Teacher token alignment mismatch'
                reference=list(scores[-len(tokens):])
                datum=reference_datum(prompt,tokens,student,reference)
                record={'id':row['id'],'stratum':row['pilot_stratum'],'prompt_tokens':prompt.length,
                    'response_tokens':tokens,'student_logprobs':student,'teacher_logprobs':reference,
                    'hit_token_limit':len(tokens)==2048,'sampled_mean_log_probability_gap':statistics.fmean(a-b for a,b in zip(student,reference))}
                return datum,record
            with ThreadPoolExecutor(max_workers=4)as pool:rollouts=list(pool.map(rollout,enumerate(refs)))
            write(RUN/f'rollouts-step{step:02d}.json',{'step':step,'samples':[r for _,r in rollouts]})
            lr=2e-6*(step/2 if step<=2 else .1+.45*(1+math.cos(math.pi*(step-2)/6)))
            # Accumulate both objectives before the single optimizer update.
            futures=[];micro=[];tokens=0
            for datum,_ in rollouts:
                if micro and tokens+datum.model_input.length>100000:
                    futures.append(client.forward_backward(micro,'importance_sampling'));micro=[];tokens=0
                micro.append(datum);tokens+=datum.model_input.length
            if micro:futures.append(client.forward_backward(micro,'importance_sampling'))
            futures.append(client.forward_backward(supervised,'cross_entropy'))
            update=client.optim_step(types.AdamParams(learning_rate=lr,beta1=.9,beta2=.95,weight_decay=.01))
            metrics=[dict(f.result(timeout=TIMEOUT).metrics or {})for f in futures];update.result(timeout=TIMEOUT)
            record={'step':step,'total_steps':8,'lr':lr,'supervised_examples':4,'reference_examples':12,
                'sampled_reference_gap':statistics.fmean(r['sampled_mean_log_probability_gap']for _,r in rollouts),
                'truncated_reference_responses':sum(r['hit_token_limit']for _,r in rollouts),
                'metrics':metrics,'step_s':round(time.monotonic()-began,2)}
            with (RUN/'steps.jsonl').open('a')as handle:handle.write(json.dumps(record)+'\n')
            emit(record)
            if step==4:
                state=client.save_state(name=PREFIX+'-rec-0004').result(timeout=TIMEOUT)
                save_progress(step,state.path);emit({'event':'recovery_saved','step':step})
        state=client.save_state(name=PREFIX+'-state').result(timeout=TIMEOUT)
        save_progress(8,state.path)
        sampler=client.save_weights_for_sampler(name=PREFIX+'-sampler').result(timeout=TIMEOUT)
        write(final,{'training_checkpoint':state.path,'sampler_checkpoint':sampler.path,'total_steps':8,
            'init_checkpoint':PARENT,'teacher':TEACHER,'train_sha256':sha(DATA),'elapsed_s':round(time.monotonic()-start,1),
            'production_changed':False})
        recovery.unlink(missing_ok=True);success=True;emit({'event':'completed','steps':8})
    finally:service.close('success'if success else 'errored','athelas-spa-reference-pilot').result(timeout=30)

if __name__=='__main__':main()
