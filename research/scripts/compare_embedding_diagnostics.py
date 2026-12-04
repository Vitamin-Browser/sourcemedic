"""Score both frozen benchmark contenders with one shared offline encoder/cache."""
import importlib.util
from importlib.metadata import version
import json
from pathlib import Path
from hashlib import sha256
from huggingface_hub import snapshot_download

ROOT=Path(__file__).resolve().parents[2]
RUN=ROOT/'.local/benchmark-comparison-v11-base'
source=ROOT/'benchmarks/v0/semantic.py'
spec=importlib.util.spec_from_file_location('semantic_diagnostic',source)
module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
path=snapshot_download(module.REPO,revision=module.REVISION,local_files_only=True)
encoder=module.Encoder(path,4,ROOT/'.local/semantic-vector-cache')
labels=['athelas-v11','inkling-mini-base'];inputs={label:RUN/label/'results.jsonl'for label in labels}
comparisons={label:module.load_comparisons(file)[0]for label,file in inputs.items()}
identity=lambda row:(row['case'],row['asset'],row['binding'])
assert {identity(row)for row in comparisons[labels[0]]}=={identity(row)for row in comparisons[labels[1]]},'Embedding coverage differs; require a matched subset'
encoder.add(text for rows in comparisons.values()for row in rows for text in [row['reference'],row['input'],row['output'],*row['identifierPair']]if text)
for label,file in inputs.items():
    report={'model':module.REPO,'revision':module.REVISION,'configuration':'270M text-only','dtype':'float32','device':'cpu',
        'prompt':module.PROMPT,'dimensions':module.DIMENSION,'versions':{package:version(package)for package in ['sentence-transformers','transformers','torch']},
        'metric':'diagnostic-only','resultsSha256':sha256(file.read_bytes()).hexdigest(),'scorer_sha256':sha256(source.read_bytes()).hexdigest(),
        'matched_coverage_required':True,'calibration_gate':{'headline_eligible':False,'reason':'Existing sanity calibration ranked only 1/7 pairs correctly; no calibrated semantic-quality claim'},
        **module.score_results(encoder,file)}
    target=RUN/label/'semantic.json'
    with target.open('x')as handle:json.dump(report,handle,indent=2,allow_nan=False)
    print(json.dumps({'label':label,'summary':report['summary']}),flush=True)
