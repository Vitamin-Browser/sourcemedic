"""Validated fresh-base learning cycle, then paired DEV evaluation; no promotion."""
import argparse,json,subprocess,sys,time
from pathlib import Path
ROOT=Path(__file__).resolve().parents[2]
def main():
    p=argparse.ArgumentParser(description=__doc__);p.add_argument('--dataset',type=Path,required=True);p.add_argument('--output',type=Path,required=True);p.add_argument('--benchmark',type=Path,required=True);p.add_argument('--node',required=True);args=p.parse_args()
    args.output.mkdir(parents=True,exist_ok=True)
    def run(stage,script,*options):
        (args.output/'status.json').write_text(json.dumps({'stage':stage,'updated_at':time.time(),'production_changed':False},indent=2)+'\n')
        print('STAGE '+stage,flush=True)
        subprocess.run([sys.executable,str(ROOT/script),*map(str,options)],check=True,cwd=ROOT)
    canary=args.output/'learning-check';fit=args.output/'fit';comparison=args.output/'dev-comparison'
    run('rendering','research/scripts/check_oss_reconstruction.py','--dataset',args.dataset)
    run('learning-and-reload-check','research/scripts/check_oss_learning.py','--dataset',args.dataset,'--output',canary)
    run('training','research/scripts/train_oss_reconstruction.py','--dataset',args.dataset,'--canary',canary/'report.json','--output',fit,
        '--lr','3e-5','--prefix','athelas-oss-source-v2')
    checkpoint=json.loads((fit/'checkpoint.json').read_text())['sampler_checkpoint']
    for label,model in [('base','base'),('source-v2',checkpoint)]:
        run('dev-one-shot-'+label,'research/benchmarks/oss_source/run.py','--benchmark',args.benchmark,'--output',comparison/label,
            '--label',label,'--checkpoint',model,'--split','dev','--contract','--node',args.node)
        run('dev-checked-'+label,'research/scripts/evaluate_checked_source.py','--benchmark',args.benchmark,'--initial',comparison/label,
            '--output',comparison/(label+'-checked'),'--label',label,'--checkpoint',model,'--effects','--contract','--repair-mode','single_turn','--node',args.node)
    report={'production_changed':False,'split':'dev','models':{},'heldout_used_for_model_selection':False,
        'remaining_release_requirements':['source readability review','module linkage and whole-project rebuild','browser journeys and reflection-sensitive integration']}
    for label in ['base','source-v2']:
        report['models'][label]={mode:json.loads((comparison/(label if mode=='one_shot'else label+'-checked')/'summary.json').read_text())for mode in ['one_shot','checked']}
    (args.output/'comparison.json').write_text(json.dumps(report,indent=2)+'\n')
    (args.output/'status.json').write_text(json.dumps({'stage':'evaluated-not-promoted','updated_at':time.time(),'production_changed':False},indent=2)+'\n')
    print(json.dumps(report,indent=2),flush=True)
if __name__=='__main__':main()
