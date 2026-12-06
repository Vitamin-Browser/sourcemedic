"""Freeze the third OSS wave: canonical identities, lineage, pins and whole-family splits (no heldout).

Same contract as prepare_oss_wave2.py. Additional identity sources: the second wave's manifest,
rejected candidates and candidate aliases, and the earlier OSS candidate files. BSD-3-Clause joins the
permitted set. Reads reservations.json (dev reserved first) and history-audit.json produced by
audit_oss_candidates.py and writes oss_wave_v3/manifest.json before any build.
"""
import argparse
import json
from pathlib import Path
import sys

sys.path.insert(0,str(Path(__file__).resolve().parent))
import prepare_oss_wave2 as base

ROOT=base.ROOT
PERMITTED=base.PERMITTED|{'BSD-3-Clause'}
def known_identities(history_root):
    ids,names,owners=base.known_identities(history_root)
    def add(name,ident=None):
        if name and '/' in name:names.add(name.lower());owners.add(name.split('/')[0].lower())
        if ident:ids.add(int(ident))
    v2=json.loads((ROOT/'oss_wave_v2/manifest.json').read_text())
    for row in v2['apps']:
        add(row['repo'],row['project_id'])
        for alias in row.get('aliases_checked',[]):add(alias)
    for row in v2['rejected_candidates']:add(row['repo'])
    for row in json.loads((ROOT/'oss_wave_v2/candidates.json').read_text())['candidates']:
        add(row['repo'])
        for alias in row.get('aliases',[]):add(alias)
    for row in json.loads((ROOT/'oss_candidates.json').read_text())['candidates']:
        add(row['repo'])
        for alias in row.get('aliases',[]):add(alias)
    for row in json.loads((ROOT/'oss-pinned-candidates.json').read_text())['repositories']:add(row.get('repo'),row.get('id'))
    return ids,names,owners
def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--history-root',type=Path,required=True)
    parser.add_argument('--wave-dir',type=Path,default=ROOT/'oss_wave_v3');args=parser.parse_args()
    wave=args.wave_dir;res=json.loads((wave/'reservations.json').read_text());audit=json.loads((wave/'history-audit.json').read_text())
    cands={c['repo']:c for c in audit['candidates']};ids,names,owners=known_identities(args.history_root)
    records=[];problems=[]
    manifest_file=wave/'manifest.json';prior=json.loads(manifest_file.read_text())if manifest_file.exists()else None
    jobs=[(split,item,None)for split in('dev','train')for item in res[split]]   # dev is reserved first
    if prior:   # a manifest is already frozen: keep every pin and only append recorded replacements
        records=prior['apps'];have={r['repo']for r in records};jobs=[(r['split'],r,r['replaces'])for r in res.get('replacements',[])if r['repo']not in have]
        assert all(r['split']in('dev','train')for _,r,_ in jobs)
    if True:
        for split,item,replaces in jobs:
            repo=item['repo'];c=cands[repo];meta=base.api('repos/'+repo);head=base.api(f"repos/{repo}/commits/{meta['default_branch']}")
            checks={'history_match_free':not c['historical_matches'],'not_fork':not meta['fork'] and not meta.get('parent') and not meta.get('source'),
                'not_renamed':meta['full_name'].lower()==repo.lower(),'not_archived':not meta['archived'],
                'license_permitted':(meta.get('license')or{}).get('spdx_id')in PERMITTED,
                'project_id_unseen':meta['id']not in ids,'canonical_name_unseen':meta['full_name'].lower()not in names and repo.lower()not in names,
                'alias_names_unseen':all(a.lower()not in names for a in c.get('aliases',[]))}
            sibling=meta['owner']['login'].lower()in owners
            if not all(checks.values()):problems.append((repo,checks))
            records.append({'repo':meta['full_name'],'project_id':meta['id'],'family':meta['full_name'].lower(),'upstream_url':meta['html_url'],'revision':head['sha'],
                'revision_commit_date':head['commit']['committer']['date'],'default_branch':meta['default_branch'],'license':meta['license']['spdx_id'],
                'framework_hint':item['framework_hint'],'archived':meta['archived'],'origin':'Vitamin-generated OSS source reconstruction',
                'split':split,'wave':audit['wave'],'aliases_checked':sorted(set([repo,meta['full_name'],*c.get('aliases',[])])),
                'canonical_fork':False,'history_clear':all(checks.values()),'lineage_checks':checks,'owner_has_other_recorded_projects':sibling,
                'stage':'reserved_pending_native_build','source_maps_are_evaluator_only':True,'app_variants_share_split':True,
                **({'replacement_for':replaces,'replacement_reason':item['reason']}if replaces else{})})
    if problems:raise SystemExit('Lineage/history problems: '+json.dumps(problems,indent=1))
    assert len({r['project_id']for r in records})==len(records) and not any(r['split']=='heldout' for r in records)
    manifest={'wave':audit['wave'],'origin':'Generated from fresh canonical OSS app families, not synthetic templates','apps':records,
        'rejected_candidates':res['excluded'],'replacement_pool':res.get('replacement_pool',[]),
        'considered_not_reserved':sorted(set(cands)-{r['repo']for r in records}-{x['repo']for x in res['excluded']}),
        'history_audit_sha256':base.sha(wave/'history-audit.json'),'candidates_sha256':base.sha(wave/'candidates.json'),'reservations_sha256':base.sha(wave/'reservations.json'),
        'history_sources':len(audit['history_sources']),'heldout_split':'none in this wave','prior_waves_checked':['athelas-oss-source-v1','athelas-oss-source-v2'],
        'training_task':'compiled code to authored functions and modules; names are auxiliary targets',
        'policy':{'no_maps_or_authored_source_in_model_inputs':True,'whole_app_split':True,'no_heldout_split_in_this_wave':True,'no_positive_fragment_runtime_rewards':True,
            'compiler_variants_not_independent_families':True,'source_pair_validity':'successful complete native production build and exact pinned source-map alignment',
            'runtime_coverage_reported_separately':True,'no_single_app_dominates_training':True,'dev_reserved_before_train':True,'sealed_heldout_contents_not_opened':True}}
    (wave/'manifest.json').write_text(json.dumps(manifest,indent=2)+'\n')
    print(json.dumps({'apps':len(records),'splits':{s:sum(r['split']==s for r in records)for s in('dev','train')},'siblings':[r['repo']for r in records if r['owner_has_other_recorded_projects']]},indent=2))
if __name__=='__main__':main()
