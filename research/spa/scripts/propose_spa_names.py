"""Small model/search experiment on development SPA code; never training data."""
import collections
import hashlib
import json
import os
from pathlib import Path
import sys

ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'src'))
from guided_inference import UnifiedManifestClient
from manifest_prompt import SYSTEM_MANIFEST
from z3_maxsmt_solver import build_constraints_from_extraction,solve_maxsmt_assignment

RUN=ROOT/'runs/excalidraw-reflection'
CHECKPOINT='tinker://9cacbec8-2d24-5f9d-9620-a702e2f931b4:train:0/sampler_weights/athelas-v13-recovery-rl-step16-sampler'

def main():
    code=(RUN/'app.prepared.js').read_text()
    inventory=json.loads((RUN/'inventory.json').read_text())['bindings']
    selected=json.loads((RUN/'context-bindings.json').read_text())
    keys={b['key'] for b in selected}
    by_key={b['key']:b for b in inventory}
    # Every unselected declaration stays fixed, including declarations omitted
    # from this bounded proposal experiment but present in the full app.
    for b in selected:
        forbidden=set(b.get('forbidden_names',[]))
        forbidden.update(other['name'] for other in inventory if other['scope_id']==b['scope_id'] and other['key'] not in keys)
        forbidden.update(by_key[k]['name'] for k in b.get('capture_conflicts',[]) if k not in keys and k in by_key)
        b['forbidden_names']=sorted(forbidden)
    context={
        'app':'Drawing editor: rectangle creation, undo/redo, scene serialization and preferences.',
        'task':'Name only these selected bindings in a complete production chunk. Snippets are local evidence, not standalone programs. Keep the original name if uncertain.',
        'bindings':[{k:b.get(k) for k in ('key','name','scope_id','parent_scope','refs','snippet','context','imported_implementation')} for b in selected],
    }
    system=SYSTEM_MANIFEST+'\nFor this bounded task return ONLY {"bindings":{...}}. Omit virtualPath, summary and all other fields. Distinguish application code from bundled framework internals; do not infer every symbol from the app domain.'
    messages=[{'role':'system','content':system},{'role':'user','content':json.dumps(context)}]
    request={'checkpoint':CHECKPOINT,'input_sha256':hashlib.sha256(code.encode()).hexdigest(),
        'keys':sorted(keys),'messages':messages,'temperature':.4,'num_samples':3,'max_tokens':4096,
        'partition':'development','not_training_data':True,'scope':'12 selected bindings; no whole-app semantic quality claim'}
    (RUN/'context-model-request.json').write_text(json.dumps(request,indent=2))
    response_file=RUN/'context-model-responses.json'
    if response_file.exists():
        response=json.loads(response_file.read_text())
        if response['request']!=request:raise ValueError('Refusing stale model responses')
        samples=response['samples']
    else:
        os.environ['TINKER_API_KEY']=(os.environ.get('TINKER_API_KEY')or (Path.home()/'tinker2').read_text().strip())
        client=UnifiedManifestClient(checkpoint=CHECKPOINT,tinker_timeout_s=180)
        try:samples=client.sample_manifest(messages=messages,temperature=.4,num_samples=3,max_tokens=4096)
        finally:client.close()
        response_file.write_text(json.dumps({'request':request,'samples':samples},indent=2))
    votes={b['key']:collections.Counter() for b in selected}
    for sample in samples:
        if not sample.get('json_ok'):continue
        for key,name in sample.get('manifest',{}).get('bindings',{}).items():
            if key in votes and isinstance(name,str):votes[key][name]+=1
    # Require two independent proposals to agree for this experiment. Keep
    # disagreements for a later context-repair round rather than forcing a guess.
    candidates={key:[{'name':name,'weight':count/len(samples)} for name,count in counter.most_common() if count>=2] for key,counter in votes.items()}
    symbols,edges=build_constraints_from_extraction(js_bindings=selected,candidate_map=candidates)
    search=solve_maxsmt_assignment(symbols=symbols,pairwise_neq=edges,allow_auto_suffix_fallback=False)
    # This score is proposal agreement, not calibrated semantic confidence.
    result={'request_sha256':hashlib.sha256(json.dumps(request,sort_keys=True).encode()).hexdigest(),
        'candidate_bank':candidates,'all_votes':{key:dict(counter) for key,counter in votes.items()},'search':search,'weight_meaning':'sample agreement, not correctness probability'}
    (RUN/'context-search.json').write_text(json.dumps(result,indent=2))
    print(json.dumps(search),flush=True)

if __name__=='__main__':main()
