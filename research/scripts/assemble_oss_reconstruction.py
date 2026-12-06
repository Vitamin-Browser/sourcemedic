"""Balance independent apps and keep executable source bodies as the SFT target."""
import argparse
import collections
import hashlib
import json
from pathlib import Path
import random

ROOT=Path(__file__).resolve().parents[1];LOCAL=ROOT.parent/'.local/oss-wave-v1'
SYSTEM='''Recover readable source from production JavaScript. Return one JSON object with unit_kind, language, path, suggested_name, and source. For a function, source must contain the complete function expression or declaration and path suggests its containing module. For a module, source must contain the complete authored-style module. Restore meaningful names and control structure while preserving the program's behavior. Use the compiled units and public imports as evidence. Output source code, not a rename manifest. Compiler optimizations can remove information, so exact original comments, types, paths and architecture are not uniquely recoverable. The supplied language is the requested output language.'''
SYSTEM_V2=SYSTEM+''' Implement the ENTIRE primary compiled unit, including its outer wrapper; never substitute an inner callback or comparator for the containing function. Preserve the observed callable interface, return shape, input mutation, returned object identity, ordering, defaults and error behavior. Improving names or control structure must not change those effects. A mutating implementation must not silently become an immutable copy. Use verification counterexamples to repair the actual behavior; do not repeat a proposal that already failed. Original filenames and architecture are not known: choose a suitable path from the visible code rather than claiming exact original provenance.'''
def sha(value):return hashlib.sha256(value).hexdigest()
def content(row):
    """Build the learner input. Carriers from one emitted asset share one asset ID.

    Asset IDs are assigned per distinct emitted asset in order of first
    appearance. A module's several noncontiguous carriers therefore keep a
    single asset identity instead of looking like separate chunks, and equal
    short names from different chunks are never presented as one scope. Every
    unit carries its primary/support role and its emission order within the asset
    so lexical order and ownership survive for all compiler profiles.
    """
    assets={name:f'asset-{index+1}.js'for index,name in enumerate(dict.fromkeys(unit.get('asset')for unit in row['compiled']))}
    order={key:i for i,key in enumerate(sorted({(unit.get('asset'),unit.get('start',0),unit.get('end',0))for unit in row['compiled']},key=lambda k:(str(k[0]),k[1],k[2])))}
    complete=bool(row.get('compiledContextComplete'))
    units=[]
    for unit in row['compiled']:
        entry={'asset':assets[unit.get('asset')],'kind':unit.get('kind','function_carrier'),'code':unit['code']}
        # Rows that predate the unit offsets keep the original shape for the same ID.
        if complete or 'start' in unit:
            entry.update({'primary':unit.get('primary',True),'declaration_kind':unit.get('declarationKind'),
                'emission_order':order[(unit.get('asset'),unit.get('start',0),unit.get('end',0))]})
        units.append(entry)
    user={'unit_kind':row['unitKind'],'requested_language':row['language'],'compiled_units':units,
        'public_imports':row.get('moduleImports',[]),'context_kind':row['contextKind']}
    target={'unit_kind':row['unitKind'],'language':row['language'],'path':row['authoredPath'],'suggested_name':row.get('suggestedName'),'source':row['source']}
    if row.get('executionMode'):user['execution_mode']=row['executionMode']
    return user,target
def weighted(target):
    text=json.dumps(target,separators=(',',':'),ensure_ascii=True)
    start=text.index('"source":')+len('"source":');end=start+len(json.dumps(target['source'],ensure_ascii=True))
    return text,{'version':'semantic-values-v1','default':.15,'normalize':'example','spans':[
        {'start':start,'end':end,'weight':1.5,'path':['source']},{'start':len(text)-1,'end':len(text),'weight':1.,'path':[]}]}
def assemble(rows,max_per_family=600,max_per_file=40,min_per_family=50,system=SYSTEM,require_boundaries=False):
    grouped=collections.defaultdict(list);counts=collections.Counter();stats=collections.Counter()
    for row in rows:
        if require_boundaries and row['unitKind']=='function'and not row.get('boundaryAlignment',{}).get('runtimeArityMatch'):
            stats['unqualified_function_boundary']+=1;continue
        user,target=content(row);encoded=json.dumps(user,sort_keys=True,separators=(',',':'))
        if require_boundaries and row['unitKind']=='function':
            user['compiled_contract']={'declared_parameter_count':row['compiledArity'],'target_scope':'entire primary compiled function'}
            encoded=json.dumps(user,sort_keys=True,separators=(',',':'))
        if len(encoded)>56000:stats['oversize_complete_context']+=1;continue
        # Bound the entire rendered conversation, including escaped target text.
        # Non-ASCII dictionaries can expand substantially in JSON. No row is
        # truncated to fit: complete source units are kept or excluded.
        if len(system.encode())+len(encoded.encode())+len(json.dumps(target,separators=(',',':'),ensure_ascii=True).encode())>60000:
            stats['oversize_complete_conversation']+=1;continue
        key=sha((system+encoded).encode());grouped[key].append((row,user,target))
    accepted=[]
    for key,group in grouped.items():
        targets={json.dumps(target,sort_keys=True)for _,_,target in group}
        if len(targets)>1:stats['conflicting_prompt_groups_excluded']+=1;continue
        if len({r['split']for r,_,_ in group})>1:stats['cross_split_duplicate_prompts_excluded']+=len(group);continue
        stats['exact_duplicates_collapsed']+=len(group)-1
        accepted.append((key,*min(group,key=lambda x:(x[0]['family'],x[0]['authoredPath'],x[0]['authoredStart'],x[0].get('profile','native-production')))))
    # A shared copied source body must not become a train/evaluation duplicate.
    by_body=collections.defaultdict(list)
    for entry in accepted:by_body[sha(entry[3]['source'].encode())].append(entry)
    filtered=[]
    for entries in by_body.values():
        splits={x[1]['split']for x in entries}
        keep=max(splits,key=lambda s:{'train':0,'dev':1,'heldout':2}[s])
        for entry in entries:
            if entry[1]['split']!=keep:stats['cross_split_duplicate_targets_excluded']+=1
            else:filtered.append(entry)
    families=collections.defaultdict(list)
    for entry in filtered:families[entry[1]['family']].append(entry)
    selected=[];family_reports={}
    for family,entries in sorted(families.items()):
        rng=random.Random('oss-source-v1:'+family)
        rng.shuffle(entries)
        buckets=collections.defaultdict(list)
        for entry in entries:buckets[entry[1].get('profile','native-production')].append(entry)
        for bucket in buckets.values():bucket.sort(key=lambda x:x[1]['unitKind']!='module')
        queues=collections.deque(collections.deque(buckets[profile])for profile in sorted(buckets))
        balanced=[]
        while queues:
            queue=queues.popleft();balanced.append(queue.popleft())
            if queue:queues.append(queue)
        files=collections.Counter();take=[];kinds=collections.Counter();units=collections.Counter();profiles=collections.Counter()
        for entry in balanced:
            row=entry[1]
            unit_key=(row['authoredPath'],row['authoredStart'],row['authoredEnd'])
            if units[unit_key]>=2:stats['per_authored_unit_variant_cap']+=1;continue
            if files[row['authoredPath']]>=max_per_file:stats['per_file_cap']+=1;continue
            # Keep source modules represented without allowing them to erase
            # function supervision when a project has many tiny modules.
            if kinds[row['unitKind']]>=max_per_family*.7:continue
            take.append(entry);files[row['authoredPath']]+=1;kinds[row['unitKind']]+=1;units[unit_key]+=1;profiles[row.get('profile','native-production')]+=1
            if len(take)>=max_per_family:break
        ready=len(take)>=min_per_family and len(files)>=5
        family_reports[family]={'split':entries[0][1]['split'],'qualified_candidates':len(entries),'selected':len(take)if ready else 0,
            'authored_files':len(files),'unit_kinds':dict(kinds),'compiler_profiles':dict(profiles),'ready':ready,
            'reason':None if ready else'insufficient distinct first-party source bodies for a representative family'}
        if ready:selected+=take
        else:stats['low_coverage_family_rows_deferred']+=len(take)
    family_sizes=collections.Counter(row['family']for _,row,_,_ in selected if row['split']=='train')
    total=sum(family_sizes.values());outputs=collections.defaultdict(list)
    for key,row,user,target in selected:
        text,weights=weighted(target)
        record={'id':'oss-source-'+sha((row['family']+key+text).encode())[:24],'split':row['split'],'family':row['family'],
            'source_kind':'oss-authored-source-reconstruction-v1','task_type':row['unitKind'],'messages':[
                {'role':'system','content':system},{'role':'user','content':json.dumps(user,separators=(',',':'))},{'role':'assistant','content':text}],
            'loss_weights':weights,'example_weight':total/(len(family_sizes)*family_sizes[row['family']])if row['split']=='train'else 1.,
            'provenance':{'origin':row['origin'],'upstream':row['repo'],'project_id':row['projectId'],'revision':row['revision'],'split':row['split'],'wave':row['wave'],
                'source_file':row['authoredPath'],'source_sha256':row['authoredSha256'],'source_start':row['authoredStart'],'source_end':row['authoredEnd'],
                'compiled_sha256':row['compiledChunkSha256'],'map_sha256':row['mapSha256'],'license':row['license'],'compiler_profile':row.get('profile','native-production')},
            'validation':{'native_build':True,'exact_pinned_source_alignment':True,'mapped_line_fraction':row['mappedLineFraction'],
                'boundary_alignment':row.get('boundaryAlignment'),'isolated_fragment_runtime_verified':False,'rl_eligible':False,'full_project_recovery_claim':False}}
        outputs[row['split']].append(record)
    return outputs,{'filters':dict(stats),'families':family_reports,'supervision':'complete authored function/module bodies; no legacy synthetic rehearsal',
        'family_balanced_loss_mass':True,'min_examples_per_family':min_per_family,'max_examples_per_family':max_per_family,
        'max_examples_per_authored_file':max_per_file,'source_maps_or_oracle_text_in_inputs':False,'require_function_boundaries':require_boundaries,
        'system_prompt_sha256':sha(system.encode())}
def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--max-per-family',type=int,default=600);parser.add_argument('--wave',default='oss_wave_v1')
    parser.add_argument('--output',type=Path,default=None);parser.add_argument('--include-stress',action='store_true');parser.add_argument('--contract',action='store_true')
    parser.add_argument('--replace',action='store_true',help='Explicitly replace an assembled corpus; prefer a new revision directory');args=parser.parse_args();LOCAL=ROOT.parent/'.local'/args.wave.replace('_','-');args.output=args.output or LOCAL/'dataset';wave_id=json.loads((ROOT/args.wave/'manifest.json').read_text())['wave']
    if(args.output/'manifest.json').exists()and not args.replace:raise ValueError('Assembled corpus already exists; choose a new output directory or --replace')
    rows=[];receipts=[]
    for directory in sorted((LOCAL/'apps').iterdir()):
        summaries=sorted(directory.glob('pairs-*-summary.json'))if args.include_stress else[directory/'pairs-native-summary.json']
        for summary in summaries:
            file=directory/(summary.name.removesuffix('-summary.json')+'.jsonl')
            if not summary.exists()or not file.exists():continue
            receipt=json.loads(summary.read_text());profile=receipt.get('profile','native')
            if sha(file.read_bytes())!=receipt['pairsSha256']:raise ValueError('Pair file changed after audit')
            build=directory/'build.json'if profile=='native'else directory/'profiles'/profile/'build.json'
            if not build.exists()or sha(build.read_bytes())!=receipt['buildReceiptSha256']or json.loads(build.read_text())['stage']not in ['native_built','stress_built']:
                raise ValueError('Compiler build changed after source-pair extraction; re-extract this app')
            if profile!='native':
                native=directory/'build.json'
                if sha(native.read_bytes())!=json.loads(build.read_text())['nativeReceiptSha256']:raise ValueError('Stress input native build changed')
            rows.extend(json.loads(line)for line in file.read_text().splitlines()if line);receipts.append({'path':str(summary),'sha256':sha(summary.read_bytes())})
    outputs,manifest=assemble(rows,args.max_per_family,system=SYSTEM_V2 if args.contract else SYSTEM,require_boundaries=args.contract)
    destination=args.output;destination.mkdir(parents=True,exist_ok=True)
    manifest.update(wave=wave_id,input_pairs=len(rows),input_receipts=receipts,builder_sha256=sha(Path(__file__).read_bytes()),splits={})
    for split in ['train','dev','heldout']:
        file=destination/(split+'.jsonl');file.write_text(''.join(json.dumps(row,separators=(',',':'))+'\n'for row in outputs[split]))
        manifest['splits'][split]={'examples':len(outputs[split]),'families':len({r['family']for r in outputs[split]}),'sha256':sha(file.read_bytes())}
    (destination/'manifest.json').write_text(json.dumps(manifest,indent=2)+'\n')
    print(json.dumps({'splits':manifest['splits'],'filters':manifest['filters']},indent=2))

if __name__=='__main__':main()
