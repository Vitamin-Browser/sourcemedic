"""Revalidate existing training targets for a restoration-only supervised stage."""
import collections
import hashlib
import json
from pathlib import Path
import sys

ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'src'))
from node_rpc_pool import get_rpc_pool
from athelas_semantic_loss import weighted_target
from train_rl_grpo_manifest import _get_verifier_code

def sha(path):return hashlib.sha256(path.read_bytes()).hexdigest()
def main():
    source=ROOT/'data_athelas_spa_pilot/train.jsonl';output=ROOT/'data_athelas_retention_repair';output.mkdir(exist_ok=True)
    rows=[json.loads(line)for line in source.read_text().splitlines()if line]
    pool=get_rpc_pool(size=2);accepted=[];audit=[]
    for row in rows:
        if row['pilot_stratum']=='memos_native':continue
        manifest=row['gt_manifest'];evidence={'id':row['id'],'stratum':row['pilot_stratum']}
        if row.get('wasm_mode')=='lift':
            checked=pool.call('verify-wasm',{'wasm_b64':row['wasm_b64'],'lifted_js':manifest['lifted_js'],'test_specs':row['test_specs']})
            if not checked.get('ok'):raise ValueError('Existing WASM target failed: '+row['id'])
            evidence['wasm']=checked
        else:
            code=_get_verifier_code(row)
            applied=pool.call('apply-js',{'code':code,'manifest':manifest,'already_normalized':True,'closure_mode':True})
            if not applied.get('ok'):raise ValueError('Target application failed: '+row['id'])
            stats=applied['stats'];actual=stats.get('applied_map')or{}
            bindings={k:v for k,v in manifest.get('bindings',{}).items()if actual.get(k)==v or k.split(':',1)[-1]==v}
            pins=row.get('pinned_v1_symbols')or{}
            if any(bindings.get(k)!=v for k,v in pins.items()):raise ValueError('Target cannot preserve pin: '+row['id'])
            canonical={**manifest,'bindings':bindings,'prop_renames':stats.get('applied_prop_map')or{}}
            replay=pool.call('apply-js',{'code':code,'manifest':canonical,'already_normalized':True,'closure_mode':True})
            if not replay.get('ok')or replay['code']!=applied['code']:raise ValueError('Canonical target failed round-trip')
            formal=pool.call('verify-formal',{'mode':'js','orig_code':code,'ren_code':replay['code'],'prop_renames':canonical['prop_renames']})
            runtime=pool.call('verify-runtime',{'orig_code':code,'ren_code':replay['code'],
                'options':{'harness':row.get('parity_harness')or'','functionProbes':row.get('function_probes')or[]}})
            if not formal.get('formally_equivalent')or runtime.get('status')!='passed':raise ValueError('Target not currently verified: '+row['id']+' '+str(runtime))
            evidence.update(static=True,runtime='passed',removed_binding_targets=len(manifest.get('bindings',{}))-len(bindings),
                before_property_targets=len(manifest.get('prop_renames',{})),after_property_targets=len(canonical['prop_renames']))
            manifest=canonical
        target,weights=weighted_target(manifest,row.get('pinned_v1_symbols'))
        accepted.append({**row,'messages':row['messages'][:-1]+[{'role':'assistant','content':target}],
            'gt_manifest':manifest,'loss_weights':weights,'example_weight':1.,'split':'train',
            'validation':{'current_target_runtime':'passed','model_quality_not_measured':True},
            'retention_stage':'existing training targets only; no new SPA supervision'})
        audit.append(evidence);print(json.dumps({k:v for k,v in evidence.items()if k!='wasm'}),flush=True)
    assert len(accepted)==96
    heldout=set()
    for folder in ['data_v11','data_v12','data_v13']:
        for path in (ROOT/folder).glob('eval*.jsonl'):
            heldout.update(json.loads(l)['id']for l in path.read_text().splitlines()if l)
    assert not heldout.intersection(r['id']for r in accepted)
    file=output/'train.jsonl';file.write_text(''.join(json.dumps(r,separators=(',',':'))+'\n'for r in accepted))
    (output/'target-audit.json').write_text(json.dumps(audit,indent=2))
    (output/'manifest.json').write_text(json.dumps({'examples':len(accepted),'strata':dict(collections.Counter(r['pilot_stratum']for r in accepted)),
        'dataset_sha256':sha(file),'source_sha256':sha(source),'source_collection':str(source.relative_to(ROOT)),
        'origin':'existing internal non-browser training contexts; original IDs and prompt provenance retained',
        'new_spa_examples':0,'heldout_item_overlap':False,'target_audit_sha256':sha(output/'target-audit.json'),
        'builder_sha256':sha(Path(__file__)),'source_guard_sha256':sha(ROOT/'src/closure_shape_analyzer.mjs'),
        'purpose':'Restoration-only supervised control before adding SPA gradients','production_changed':False},indent=2))

if __name__=='__main__':main()
