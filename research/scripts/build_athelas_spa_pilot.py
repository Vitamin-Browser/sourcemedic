"""Build a small balanced SPA SFT pilot, with frozen-family exclusions and closure rehearsal."""
import collections
import hashlib
import json
from pathlib import Path
import random
import sys

ROOT=Path(__file__).resolve().parents[1]
LAB=ROOT/'spa'
sys.path.insert(0,str(ROOT/'src'))
from manifest_prompt import SYSTEM_MANIFEST
from athelas_semantic_loss import weighted_target

def read(path):return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]
def sha(path):return hashlib.sha256(path.read_bytes()).hexdigest()

def main():
    destination=ROOT/'data_athelas_spa_pilot'
    destination.mkdir(exist_ok=True)
    paths=[LAB/'runs/memos-target-validation/sft-contexts.jsonl',ROOT/'data_v13/train_runtime_semantic_sft.jsonl',ROOT/'data_v13_followup/optimizer_pilot_sft.jsonl']
    contexts,previous,followup=map(read,paths)
    split=json.loads((LAB/'benchmarks/family_split.json').read_text())
    assert 'usememos' in split['training_families'] and 'usememos' not in split['development_families']+split['blind_families']
    rng=random.Random(20261204)
    groups=collections.defaultdict(list)
    for row in contexts:
        assert row['split']=='train' and row['validation']['runtime']=='passed' and row['validation']['rl_eligible'] is False
        groups[row['prompt_input']['compiled_chunk']].append(row)
    for group in groups.values():rng.shuffle(group)
    selected=[]
    while len(selected)<32:
        progress=False
        for chunk in sorted(groups):
            if groups[chunk] and len(selected)<32:
                row=groups[chunk].pop()
                content,weights=weighted_target(row['gt_manifest'])
                weights['default']=0.5  # Keep complete JSON structure supervised alongside naming values.
                row={**row,'messages':[{'role':'system','content':SYSTEM_MANIFEST+'\nFor this task output ONLY {"bindings":{...}}. Omit other fields. Preserve meaningful names and use technical names for compiler caches.'},
                    {'role':'user','content':json.dumps(row['prompt_input'],separators=(',',':'))},
                    {'role':'assistant','content':content}],'loss_weights':weights,'pilot_stratum':'memos_native'}
                selected.append(row);progress=True
        if not progress:raise ValueError('Insufficient distinct Memos contexts')
    closure=collections.defaultdict(list)
    for row in previous:
        if 'closure' in row.get('source_kind','') and row.get('validation',{}).get('runtime')=='passed':
            assert row.get('split') in (None,'train')  # Legacy training-only rows predate explicit split fields.
            closure[row['source_kind']].append(row)
    assert len(closure)==8
    for kind in sorted(closure):
        choices=closure[kind];rng.shuffle(choices)
        for row in choices[:6]:selected.append({**row,'split':'train','pilot_stratum':'closure_rehearsal'})
    for stratum,count in [('original_wasm',16),('anonymous_wasm',16),('pins',16)]:
        choices=[row for row in followup if row.get('followup_stratum')==stratum]
        rng.shuffle(choices)
        assert len(choices)>=count
        for row in choices[:count]:selected.append({**row,'pilot_stratum':stratum})
    assert len(selected)==128
    assert len({row['id']for row in selected})==128
    # Do not train any case already present in the frozen development/release suites.
    heldout=[]
    for directory in ['data_v11','data_v12','data_v13']:
        for path in (ROOT/directory).glob('eval*.jsonl'):heldout.extend(read(path))
    held_ids={row.get('id')for row in heldout}
    held_prompts={hashlib.sha256(json.dumps(row.get('messages',[])[:-1],sort_keys=True).encode()).hexdigest()for row in heldout if row.get('messages')}
    for row in selected:
        assert row['id'] not in held_ids, 'Held-out ID overlap'
        if row.get('messages'):assert hashlib.sha256(json.dumps(row['messages'][:-1],sort_keys=True).encode()).hexdigest() not in held_prompts,'Held-out prompt overlap'
        target=json.loads(row['messages'][-1]['content'])
        assert isinstance(target,dict)
        if row['pilot_stratum']=='memos_native':
            assert set(target)=={'bindings'}
            allowed={b['key']for b in row['prompt_input']['bindings']}
            assert set(target['bindings'])==allowed
            assert 'originalBinding' not in row['messages'][1]['content']
    rng.shuffle(selected)
    output=destination/'train.jsonl'
    output.write_text(''.join(json.dumps(row,separators=(',',':'))+'\n'for row in selected))
    manifest={'examples':len(selected),'strata':dict(collections.Counter(row['pilot_stratum']for row in selected)),
        'source_sha256':{str(path.relative_to(ROOT)):sha(path)for path in paths},'dataset_sha256':sha(output),
        'builder_sha256':sha(Path(__file__)),'family_split_sha256':sha(LAB/'benchmarks/family_split.json'),
        'training_family':'usememos','compiler_variants_are_correlated':True,'new_app_profiles':['native-oxc'],
        'heldout_id_and_prompt_overlap':False,'new_rows_rl_eligible':False,
        'new_rows_runtime_scope':'bounded whole-app journey; not standalone snippet execution',
        'new_rows_structural_loss_weight':0.5,'updates_planned':8,
        'parent_state':'tinker://9cacbec8-2d24-5f9d-9620-a702e2f931b4:train:0/weights/athelas-v13-recovery-rl-rec-0016',
        'production_checkpoint_changed':False}
    (destination/'manifest.json').write_text(json.dumps(manifest,indent=2))
    print(json.dumps(manifest,indent=2))

if __name__=='__main__':main()
