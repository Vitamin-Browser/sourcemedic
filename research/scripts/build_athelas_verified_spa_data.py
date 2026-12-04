"""Assemble verified production-SPA naming data, deduplicated across compiler profiles."""
import collections
import hashlib
import json
from pathlib import Path
import sys
import subprocess

ROOT=Path(__file__).resolve().parents[1]
LAB=ROOT/'spa'
sys.path[:0]=[str(ROOT/'src'),str(ROOT/'scripts')]
from manifest_prompt import SYSTEM_MANIFEST
from athelas_semantic_loss import weighted_target

PROFILES=['native-oxc','terser-dense','terser-private-properties','obfuscated-control-flow','closure-advanced']
def sha(path):return hashlib.sha256(path.read_bytes()).hexdigest()
def canonical(value):return json.dumps(value,sort_keys=True,separators=(',',':'))
def digest(value):return hashlib.sha256(canonical(value).encode()).hexdigest()

def main():
    final=LAB/'runs/memos-final-target-checks/summary.json'
    checks=json.loads(final.read_text())
    assert set(checks['profiles'])==set(PROFILES)
    assert all(c.get('trainingReady')for c in checks['profiles'].values())
    groups=collections.defaultdict(list);inputs={};counts={};source_names={}
    for profile in PROFILES:
        directory=LAB/'runs'/('memos-target-validation' if profile=='native-oxc' else 'memos-variant-target-validation/'+profile)
        file=directory/'sft-contexts.jsonl'
        assert sha(file)==checks['profiles'][profile]['contexts_sha256']
        comparison=json.loads((directory/'comparison.json').read_text())
        assert comparison['status']=='passed' and comparison['sameApiContracts'] and comparison['sameObservations']
        rows=[json.loads(line)for line in file.read_text().splitlines()if line.strip()]
        inputs[str(file.relative_to(ROOT))]=sha(file);counts[profile]=len(rows)
        for row in rows:
            assert row['family']=='usememos' and row['split']=='train' and row['validation']['runtime']=='passed' and row['validation']['rl_eligible'] is False
            assert row['provenance']['maps_and_authored_source_excluded_from_prompt']
            assert 'provenance' not in row['prompt_input'] and 'labels' not in row['prompt_input']
            inventory={b['key']for b in row['prompt_input']['bindings']}
            names=row['gt_manifest']['bindings'];assert set(names)==inventory and names
            for label in row['provenance']['labels']:
                identity=(label['sourceSha256'],label['originalBinding'])
                name=names[label['key']]
                assert identity not in source_names or source_names[identity]==name,'Inconsistent authored identity'
                source_names[identity]=name
            groups[digest(row['prompt_input'])].append(row)
    output=ROOT/'data_athelas_spa_verified';output.mkdir(exist_ok=True)
    rows=[];conflicts=[];duplicates=0
    for prompt_hash,candidates in sorted(groups.items()):
        targets={canonical(r['gt_manifest']['bindings'])for r in candidates}
        if len(targets)>1:
            conflicts.append({'prompt_sha256':prompt_hash,'ids':[r['id']for r in candidates],
                'reason':'Identical compiled context has conflicting authored targets; require better context before supervision'})
            continue
        row=candidates[0];duplicates+=len(candidates)-1
        compiled=row['prompt_input']['compiled_chunk']
        virtual='src/runtime/'+compiled
        # Use the service's standard manifest protocol, rather than mixing a
        # compact-only override with existing full-manifest capability rehearsal.
        target={'virtualPath':virtual,'summary':'Recovered production JavaScript bindings',
            'bindings':row['gt_manifest']['bindings'],'classes':{},'ids':{},'css_vars':{},'keyframes':{},'prop_renames':{},'site_resolutions':{}}
        content,weights=weighted_target(target)
        # Keep schema supervision bounded; emphasize the two delimiters observed
        # missing in actual samples without making constant metadata dominate names.
        bindings_end=content.index(',"classes":')-1
        assert content[bindings_end]=='}' and content[-1]=='}'
        weights['spans'] += [{'start':i,'end':i+1,'weight':1.0,'path':['_schema','closing_delimiter']}for i in [bindings_end,len(content)-1]]
        user={**row['prompt_input'],'requested_output_module':virtual}
        profiles=sorted({r['profile']for r in candidates})
        rows.append({**row,'id':'memos-qualified-'+prompt_hash[:20],'profiles':profiles,'gt_manifest':target,
            'gt_binding_count':len(target['bindings']),'messages':[{'role':'system','content':SYSTEM_MANIFEST},
                {'role':'user','content':canonical(user)},{'role':'assistant','content':content}],
            'loss_weights':weights,'duplicate_sources':[{'id':r['id'],'profile':r['profile'],
                'comparison_sha256':r['provenance']['comparison_sha256']}for r in candidates],
            'architecture_recovery_target':False,'output_module_is_provided_layout':True})
    train=output/'train.jsonl';train.write_text(''.join(json.dumps(r,separators=(',',':'))+'\n'for r in rows))
    (output/'conflicting-contexts.jsonl').write_text(''.join(json.dumps(r)+'\n'for r in conflicts))
    license_path=LAB/'benchmarks/training-sources/usememos_memos_a05e7cc30210/LICENSE'
    (output/'LICENSE.memos').write_bytes(license_path.read_bytes())
    legal=json.loads(subprocess.run(['/usr/bin/node',str(ROOT/'scripts/collect_memos_legal_notices.mjs')],
        cwd=ROOT,check=True,capture_output=True,text=True).stdout)
    notice='Source: usememos/memos, revision a05e7cc30210d53e2f3ad483ab74736ddc601ee8.\nMemos license: LICENSE.memos.\nThe following legal comment fragments are retained from the complete captured production frontend.\n\n'
    notice+='\n\n'.join('Captured files: '+', '.join(item['files'])+'\n'+item['text']for item in legal)
    (output/'THIRD_PARTY_NOTICES.txt').write_text(notice)
    unique_retained=set()
    for row in rows:
        for label in row['provenance']['labels']:unique_retained.add((label['sourceSha256'],label['originalBinding']))
    manifest={'origin':'Vitamin-generated transformations of a pinned fresh OSS browser application',
        'wave':'athelas-spa-memos-20261204','canonical_upstream':'usememos/memos','revision':'a05e7cc30210d53e2f3ad483ab74736ddc601ee8',
        'split':'train','independent_application_families':1,'compiler_variants_are_correlated':True,
        'input_contexts_by_profile':counts,'input_contexts':sum(counts.values()),'unique_training_examples':len(rows),
        'duplicate_contexts_collapsed':duplicates,'conflicting_prompt_groups_excluded':len(conflicts),
        'retained_label_occurrences':sum(r['gt_binding_count']for r in rows),'unique_authored_bindings':len(unique_retained),
        'source_sha256':inputs,'dataset_sha256':sha(train),'builder_sha256':sha(Path(__file__)),
        'target_checks_sha256':sha(final),'family_split_sha256':sha(LAB/'benchmarks/family_split.json'),
        'history_audit_sha256':sha(LAB/'benchmarks/memos-history-audit.json'),
        'source_maps_and_authored_source_in_student_prompts':False,'first_party_targets_only':True,
        'runtime_scope':'bounded whole-app journey; not isolated fragment execution','rl_eligible':False,
        'model_recovery_evidence':False,'architecture_recovery_supervision':False,
        'output_protocol':'standard SourceMedic manifest; no compact-only override',
        'loss_policy':'example-normalized semantic values, default schema weight 0.15, closing-delimiter weight 1.0',
        'production_changed':False}
    manifest['license_sha256']=sha(output/'LICENSE.memos')
    manifest['third_party_notices_sha256']=sha(output/'THIRD_PARTY_NOTICES.txt')
    (output/'manifest.json').write_text(json.dumps(manifest,indent=2));print(json.dumps(manifest,indent=2))

if __name__=='__main__':main()
