"""Athelas naming pilot using recovered compiled context, without gold labels."""
import argparse,collections,hashlib,json,os,sys
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'src'))
from guided_inference import UnifiedManifestClient
from manifest_prompt import SYSTEM_MANIFEST
from z3_maxsmt_solver import build_constraints_from_extraction,solve_maxsmt_assignment
from structured_name_output import parse_name_output
RUN=ROOT/'runs/memos-recovery'
CHECKPOINT='tinker://9cacbec8-2d24-5f9d-9620-a702e2f931b4:train:0/sampler_weights/athelas-v13-recovery-rl-step16-sampler'

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--checkpoint',default=CHECKPOINT)
    parser.add_argument('--label',default='')
    parser.add_argument('--standard-manifest',action='store_true')
    args=parser.parse_args()
    if args.label and not all(c.isalnum()or c in '-_'for c in args.label):raise ValueError('Invalid experiment label')
    prefix=args.label+'-'if args.label else ''
    task=json.loads((RUN/'search-name-request.json').read_text())
    selected=task['bindings'];keys={b['key'] for b in selected}
    all_bindings=json.loads((RUN/'prepared-inventory.json').read_text())['bindings']
    by_key={b['key']:b for b in all_bindings}
    for b in selected:
        forbidden=set(b.get('forbidden_names',[]))
        forbidden.update(other['name'] for other in all_bindings if other['scope_id']==b['scope_id'] and other['key'] not in keys)
        forbidden.update(by_key[k]['name'] for k in b.get('capture_conflicts',[]) if k not in keys and k in by_key)
        b['forbidden_names']=sorted(forbidden)
    context={'app_context':task['appContext'],'complete_component':task['componentCode'],
        'bindings':[{k:b.get(k) for k in ['key','name','scope_id','parent_scope','kind','refs','snippet','context']} for b in selected]}
    system=SYSTEM_MANIFEST+'\nFor this task output ONLY {"bindings":{...}}. Omit virtualPath, summary and other fields. Preserve meaningful existing names. Name React Compiler memo-cache values technically rather than inventing app domain meanings. Keep the original identifier when evidence is insufficient.'
    if args.standard_manifest:
        system=SYSTEM_MANIFEST+'\nUse the standard manifest schema. Set virtualPath to src/runtime/memo-search-dialog.js and keep non-binding rename buckets empty. Preserve meaningful existing names. Name React Compiler memo-cache values technically. Keep original identifiers when evidence is insufficient.'
    request={'checkpoint':args.checkpoint,'source_sha256':task['sourceSha256'],'messages':[
        {'role':'system','content':system},{'role':'user','content':json.dumps(context)}],
        'num_samples':3,'temperature':.4,'max_tokens':4096,'inputs_exclude_authored_source_and_maps':True}
    response_file=RUN/(prefix+'search-model-responses.json')
    if response_file.exists():
        response=json.loads(response_file.read_text())
        if response['request']!=request:raise ValueError('Refusing stale model responses')
        samples=response['samples']
    else:
        os.environ['TINKER_API_KEY']=(os.environ.get('TINKER_API_KEY')or (Path.home()/'tinker2').read_text().strip())
        client=UnifiedManifestClient(checkpoint=args.checkpoint,tinker_timeout_s=180)
        try:samples=client.sample_manifest(messages=request['messages'],temperature=.4,num_samples=3,max_tokens=4096)
        finally:client.close()
        response_file.write_text(json.dumps({'request':request,'samples':samples},indent=2))
    votes={b['key']:collections.Counter() for b in selected};format_evidence=[]
    for sample in samples:
        try:names,evidence=parse_name_output(sample['raw'],keys,allow_manifest_metadata=args.standard_manifest);format_evidence.append(evidence)
        except ValueError as error:format_evidence.append({'rejected':str(error)});continue
        for key,name in names.items():
            if key in votes and isinstance(name,str):votes[key][name]+=1
    candidates={key:[{'name':name,'weight':count/len(samples)} for name,count in counter.most_common() if count>=2]
        for key,counter in votes.items()}
    symbols,edges=build_constraints_from_extraction(js_bindings=selected,candidate_map=candidates)
    result=solve_maxsmt_assignment(symbols=symbols,pairwise_neq=edges,allow_auto_suffix_fallback=False)
    (RUN/(prefix+'search-assignment.json')).write_text(json.dumps({'checkpoint':args.checkpoint,'source_sha256':task['sourceSha256'],
        'search':result,'votes':{k:dict(v)for k,v in votes.items()},'format_evidence':format_evidence,'agreement_is_not_correctness_probability':True},indent=2))
    print(json.dumps({'raw_valid_samples':sum(bool(s.get('json_ok'))for s in samples),'format_evidence':format_evidence,
        'tokens':[s.get('tokens')for s in samples],**result}),flush=True)

if __name__=='__main__':main()
