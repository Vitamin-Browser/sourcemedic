"""Render every new SFT row and check its actual token/loss masks without training."""
import hashlib
import json
from pathlib import Path
import statistics
import sys

ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'scripts'))
import train_sft

def main():
    from tinker_cookbook import model_info
    from tinker_cookbook.renderers import TrainOnWhat,get_renderer
    from tinker_cookbook.tokenizer_utils import get_tokenizer
    model=train_sft.DEFAULT_MODEL
    train_sft.load_api_key()
    tokenizer=get_tokenizer(model)
    renderer=get_renderer(model_info.get_recommended_renderer_name(model),tokenizer)
    file=ROOT/'data_athelas_spa_verified/train.jsonl'
    lengths=[];bad=[];max_error=0
    for row in train_sft.load_jsonl(file):
        try:
            datums,tokens=train_sft.build_datum(renderer,TrainOnWhat.CUSTOMIZED,row,effort=0,max_ctx=65536,dataset_path=file,tokenizer=tokenizer)
            mass=sum(sum(d.loss_fn_inputs['weights'].tolist())for d in datums)
            max_error=max(max_error,abs(mass-1))
            if abs(mass-1)>1e-5:raise ValueError('Loss is not normalized per example')
            lengths.append(tokens)
        except Exception as error:bad.append({'id':row['id'],'error':str(error)[:350]})
    report={'model':model,'examples_prepared':len(lengths),'examples_failed':len(bad),
        'max_tokens':max(lengths,default=0),'mean_tokens':statistics.fmean(lengths)if lengths else 0,
        'max_loss_mass_error':max_error,'training_updates_performed':0,'failures':bad,
        'dataset_sha256':hashlib.sha256(file.read_bytes()).hexdigest(),
        'checker_sha256':hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
        'trainer_sha256':hashlib.sha256((ROOT/'scripts/train_sft.py').read_bytes()).hexdigest(),
        'loss_helper_sha256':hashlib.sha256((ROOT/'scripts/athelas_semantic_loss.py').read_bytes()).hexdigest()}
    (file.parent/'renderer-validation.json').write_text(json.dumps(report,indent=2));print(json.dumps(report,indent=2))
    if bad:raise RuntimeError('SFT rows need renderer/loss repair')

if __name__=='__main__':main()
