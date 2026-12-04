"""Balanced verified SPA supervision plus old training prompts for reference matching."""
import collections
import hashlib
import json
from pathlib import Path
import random

ROOT=Path(__file__).resolve().parents[1]
def read(path):return [json.loads(line)for line in path.read_text().splitlines()if line.strip()]
def sha(path):return hashlib.sha256(path.read_bytes()).hexdigest()

def main():
    spa=ROOT/'data_athelas_spa_verified/train.jsonl'
    legacy=ROOT/'data_athelas_spa_pilot/train.jsonl'
    qualified=read(spa);old=read(legacy)
    rng=random.Random(20261204);used=set();fresh=[]
    for profile,count in [('native-oxc',7),('terser-dense',7),('terser-private-properties',6),('obfuscated-control-flow',6),('closure-advanced',6)]:
        pool=[r for r in qualified if 'memos-'+profile in r['profiles']and r['id']not in used]
        rng.shuffle(pool);pool.sort(key=lambda r:(r['prompt_input']['context_kind']!='complete_function',-r['gt_binding_count']))
        contexts=set()
        for row in pool:
            if row['source_example_id']in contexts:continue
            contexts.add(row['source_example_id']);used.add(row['id'])
            fresh.append({**row,'learning_role':'supervised','pilot_stratum':'spa_supervision'})
            if len(contexts)==count:break
        if len(contexts)!=count:raise ValueError('Insufficient distinct contexts for '+profile)
    groups=collections.defaultdict(list)
    for row in old:
        stratum=row['pilot_stratum']
        if stratum=='memos_native':continue
        if row.get('image_path'):raise ValueError('This pilot requires explicitly text-only reference contexts')
        assert row['messages'][-1]['role']=='assistant'
        groups[stratum].append({'id':row['id'],'split':'train','learning_role':'reference','pilot_stratum':stratum,
            'messages':row['messages'][:-1],'source_kind':row.get('source_kind'),
            'provenance':{'origin':'existing internal non-browser training prompt','source_collection':str(legacy.relative_to(ROOT)),
                'original_id':row['id'],'original_split':row.get('split')or'training-only legacy collection'},
            'correctness_rewards_used':False})
    expected={'closure_rehearsal':48,'original_wasm':16,'anonymous_wasm':16,'pins':16}
    assert {k:len(v)for k,v in groups.items()}==expected
    rng.shuffle(fresh)
    for group in groups.values():rng.shuffle(group)
    rows=[]
    for step in range(8):
        batch=fresh[step*4:step*4+4]
        for key,count in [('closure_rehearsal',6),('original_wasm',2),('anonymous_wasm',2),('pins',2)]:batch+=groups[key][step*count:step*count+count]
        rng.shuffle(batch);assert len(batch)==16;rows+=batch
    assert len(rows)==len({r['id']for r in rows})==128
    eval_ids=set()
    for folder in ['data_v11','data_v12','data_v13']:
        for path in (ROOT/folder).glob('eval*.jsonl'):eval_ids.update(r['id']for r in read(path))
    assert not eval_ids.intersection(r['id']for r in rows)
    output=ROOT/'data_athelas_reference_pilot';output.mkdir(exist_ok=True)
    file=output/'train.jsonl';file.write_text(''.join(json.dumps(r,separators=(',',':'))+'\n'for r in rows))
    manifest={'examples':128,'roles':dict(collections.Counter(r['learning_role']for r in rows)),
        'strata':dict(collections.Counter(r['pilot_stratum']for r in rows)),
        'balanced_batches':{'steps':8,'supervised_per_step':4,'reference_per_step':12},
        'supervised_binding_targets':sum(r.get('gt_binding_count',0)for r in fresh),
        'source_sha256':{str(p.relative_to(ROOT)):sha(p)for p in [spa,legacy]},'dataset_sha256':sha(file),
        'builder_sha256':sha(Path(__file__)),'new_spa_rows_are_supervised_only':True,'correctness_rewards_used':False,
        'reference_targets_are_distributions_not_legacy_gold_answers':True,'heldout_item_overlap':False,
        'independent_new_spa_families':1,'compiler_variants_are_correlated':True,'production_changed':False}
    (output/'manifest.json').write_text(json.dumps(manifest,indent=2));print(json.dumps(manifest,indent=2))

if __name__=='__main__':main()
