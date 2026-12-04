"""Real train-app failure/feedback/correction dialogues; no dev/held-out rehearsal."""
import argparse,collections,hashlib,json,sys,threading
from concurrent.futures import ThreadPoolExecutor,as_completed
from pathlib import Path
ROOT=Path(__file__).resolve().parents[2];sys.path.insert(0,str(ROOT/'research'))
from source_reconstruction import CompiledVerifier,SourceSampler,restore_checked
from assemble_oss_reconstruction import weighted
def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--input',type=Path,required=True);parser.add_argument('--output',type=Path,required=True)
    parser.add_argument('--checkpoint',default='base');parser.add_argument('--node',default='node');parser.add_argument('--concurrency',type=int,default=3);args=parser.parse_args()
    args.output.mkdir(parents=True,exist_ok=True);tracefile=args.output/'traces.jsonl';datafile=args.output/'train-repair.jsonl'
    done={json.loads(line)['id']for line in tracefile.read_text().splitlines()}if tracefile.exists()else set()
    sampler=SourceSampler(args.checkpoint);verify=CompiledVerifier(args.node);counts=collections.Counter();parents=collections.Counter()
    source=[json.loads(line)for line in args.input.open()];source_by_id={row['id']:row for row in source}
    for row in source:
        if row['split']!='train'or row['provenance']['wave']!='athelas-oss-source-v1':raise ValueError('Repair collection requires existing train-wave parents')
    journal=args.output/'responses.jsonl';lock=threading.Lock()
    cached={row['key']:row['response']for row in map(json.loads,journal.read_text().splitlines())}if journal.exists()else {}
    def collect(row):
        def sample(messages):
            key=hashlib.sha256(json.dumps(messages,sort_keys=True).encode()).hexdigest()
            with lock:
                if key in cached:return cached[key]
            response=sampler(messages)
            with lock:
                with journal.open('a')as handle:handle.write(json.dumps({'id':row['id'],'key':key,'response':response})+'\n');handle.flush()
                cached[key]=response
            return response
        return {'id':row['id'],'family':row['family'],'split':'train','result':restore_checked(row['unit'],sample,verify,max_attempts=3)}
    try:
        with tracefile.open('a')as traces,ThreadPoolExecutor(max_workers=args.concurrency)as pool:
            for future in as_completed([pool.submit(collect,row)for row in source if row['id']not in done]):
                record=future.result();traces.write(json.dumps(record)+'\n');traces.flush()
                print(json.dumps({'completed_parent':record['id'],'family':record['family'],'accepted':record['result']['accepted']}),flush=True)
        with datafile.open('w')as dataset:
            for trace in map(json.loads,tracefile.read_text().splitlines()):
                row=source_by_id[trace['id']];result=trace['result']
                text,weights=weighted(row['teacher'])
                if not result['attempts'][0]['accepted']:
                    # The correction is the complete, behavior-verified authored
                    # source, using feedback generated solely from compiled code.
                    attempt=result['attempts'][1]if len(result['attempts'])>1 else None
                    if attempt:
                        messages=attempt['messages_before_response']
                        messages=[{**m,'trainable':False}if m['role']=='assistant'else m for m in messages]
                        messages.append({'role':'assistant','content':text,'trainable':True})
                        record={'id':row['id']+'-repair','split':'train','family':row['family'],'task_type':'function',
                            'source_kind':'oss-authored-source-reconstruction-v1','messages':messages,'loss_weights':weights,'example_weight':1.,
                            'provenance':{**row['provenance'],'derivation_of':row['id'],'item_origin':'same-wave augmentation of existing pinned OSS train unit'},
                            'validation':{'teacher_compiled_behavior_verified':True,'independent_probe_pools':2,'dev_or_heldout_data_used':False,'semantic_readability_human_reviewed':False}}
                        dataset.write(json.dumps(record)+'\n');dataset.flush();counts['repair_dialogues']+=1
                parents[row['family']]+=1;counts['parents']+=1;counts['accepted_by_harness']+=int(result['accepted'])
                counts['model_attempts']+=len(result['attempts'])
                print(json.dumps({'counts':dict(counts),'family':row['family']}),flush=True)
    finally:sampler.close()
    (args.output/'summary.json').write_text(json.dumps({'counts':dict(counts),'families':dict(parents),'split':'train',
        'parent_sha256':hashlib.sha256(args.input.read_bytes()).hexdigest(),'checkpoint':args.checkpoint,
        'source':'actual model failures and complete pinned authored corrections; no generated source templates'},indent=2)+'\n')
if __name__=='__main__':main()
