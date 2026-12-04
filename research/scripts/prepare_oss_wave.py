"""Freeze fresh canonical app identities and whole-family splits before examples."""
import hashlib
import json
from pathlib import Path

ROOT=Path(__file__).resolve().parents[1]
def sha(path):return hashlib.sha256(path.read_bytes()).hexdigest()
def main():
    audit=json.loads((ROOT/'oss-candidate-audit.json').read_text());pins=json.loads((ROOT/'oss-pinned-candidates.json').read_text())['repositories']
    existing=json.loads((ROOT/'spa/benchmarks/training-sources/catalog.json').read_text())['sources']
    permitted={'MIT','Apache-2.0','GPL-3.0','AGPL-3.0','BSD-2-Clause'}
    dev={'chartdb/chartdb','lissy93/dashy','nolanlawson/pinafore'}
    test={'Yqnn/svg-path-editor','docmost/docmost','wg-easy/wg-easy'}
    records=[];rejected=[]
    for candidate in audit['candidates']:
        canonical=next((p for p in pins if p.get('queried_repo','').lower()==candidate['repo'].lower()),None)
        reason=None
        if not candidate['preliminary_identity_clear']:reason='prior project use in recorded history'
        elif not canonical or canonical.get('error'):reason='missing canonical identity or pinned revision'
        elif canonical['fork']or canonical.get('parent')or canonical.get('source'):reason='fork lineage requires separate review'
        elif canonical.get('license')not in permitted:reason='license not classified for this wave'
        if reason:rejected.append({'repo':candidate['repo'],'reason':reason});continue
        repo=canonical['repo'];split='dev'if repo in dev else'heldout'if repo in test else'train'
        if candidate.get('reserved_split')and split!=candidate['reserved_split']:raise ValueError('Existing reservation changed')
        retained=next((s for s in existing if s['repo'].lower()==repo.lower()),None)
        record={'repo':repo,'project_id':canonical['id'],'family':repo.lower(),'revision':retained['commit']if retained else canonical['commit'],
            'license':canonical['license'],'framework_hint':candidate['framework_hint'],'archived':canonical['archived'],
            'origin':'Vitamin-generated OSS source reconstruction','split':split,'wave':audit['wave'],
            'aliases_checked':sorted(set([candidate['repo'],*candidate.get('aliases',[]),repo])),
            'canonical_fork':False,'history_clear':True,'stage':'reserved_pending_native_build',
            'source_maps_are_evaluator_only':True,'app_variants_share_split':True}
        if retained:record['reuse_acquired_only_tree']='spa/'+retained['tree']
        records.append(record)
    assert len({r['project_id']for r in records})==len(records)
    assert {r['repo']for r in records if r['split']=='dev'}==dev
    assert {r['repo']for r in records if r['split']=='heldout'}==test
    output=ROOT/'oss_wave_v1';output.mkdir(exist_ok=True)
    manifest={'wave':audit['wave'],'origin':'Generated from fresh canonical OSS app families, not synthetic templates',
        'apps':records,'rejected_candidates':rejected,'history_audit_sha256':sha(ROOT/'oss-candidate-audit.json'),
        'canonical_metadata_sha256':sha(ROOT/'oss-canonical-metadata.json'),'pinned_metadata_sha256':sha(ROOT/'oss-pinned-candidates.json'),
        'training_task':'compiled code to authored functions and modules; names are auxiliary targets',
        'policy':{'no_maps_or_authored_source_in_model_inputs':True,'whole_app_split':True,'no_positive_fragment_runtime_rewards':True,
            'compiler_variants_not_independent_families':True,'source_pair_validity':'successful complete native production build and exact pinned source-map alignment',
            'runtime_coverage_reported_separately':True,'no_single_app_dominates_training':True}}
    (output/'manifest.json').write_text(json.dumps(manifest,indent=2)+'\n')
    print(json.dumps({'apps':len(records),'splits':{s:sum(r['split']==s for r in records)for s in ['train','dev','heldout']},'rejected':rejected},indent=2))

if __name__=='__main__':main()
