"""Publish aggregate paired scores without private source or grading excerpts."""
import hashlib
from datetime import datetime,timezone
import json
import os
from pathlib import Path
import random
import statistics
from compare_embedding_statistics import compare as compare_embeddings

REPO=Path(__file__).resolve().parents[2]
DEFAULT_CONFIGURATION='csp-off'
CONFIGURATION=os.environ.get('SOURCEMEDIC_BENCHMARK_CONFIG')or DEFAULT_CONFIGURATION
# The default keeps the historical run directory and output names; configured runs get their own.
SUFFIX='' if CONFIGURATION==DEFAULT_CONFIGURATION else '-'+CONFIGURATION
RUN=REPO/('.local/benchmark-comparison-v11-base'+SUFFIX)
LABELS=['athelas-v11','inkling-mini-base']

def sha(path):return hashlib.sha256(path.read_bytes()).hexdigest()
def main():
    comparison=json.loads((RUN/'comparison.json').read_text())
    assert comparison['runtime_unchanged']
    summaries=comparison['results'];a,b=[summaries[label]for label in LABELS]
    for key in ['runtime','browser','manifestSha256','qualificationSha256','request','cases']:
        assert a[key]==b[key],key
    # Summaries written before named configurations carry none of these fields.
    for key in ['configuration','track','experiment','sourceProjectResult','label']:
        assert a.get(key)==b.get(key),key
    configured={key:a[key]for key in ['configuration','track','experiment','sourceProjectResult','label']if key in a}
    if configured:
        assert a['request']['use_csp']==(a['configuration']['name']=='csp-on'),'use_csp does not match configuration'
        assert a['configuration']['name']==CONFIGURATION,'summary configuration differs from requested configuration'
    elif CONFIGURATION!=DEFAULT_CONFIGURATION:raise AssertionError('Summaries predate named configurations; only the default applies')
    experiment=configured.get('experiment')
    assert a['cases']==24
    records={label:[json.loads(line)for line in (RUN/label/'results.jsonl').read_text().splitlines()]for label in LABELS}
    assert [(r['id'],r['family'],r['profile'])for r in records[LABELS[0]]]==[(r['id'],r['family'],r['profile'])for r in records[LABELS[1]]]
    families=sorted(a['naming']['byFamily']);assert families==sorted(b['naming']['byFamily'])and len(families)==8
    differences=[a['naming']['byFamily'][f]['subtokenF1']-b['naming']['byFamily'][f]['subtokenF1']for f in families]
    rng=random.Random(20261204)
    boot=sorted(statistics.fmean(rng.choices(differences,k=8))for _ in range(10000))
    aggregate={}
    for label in LABELS:
        summary=summaries[label]
        times=[r['result']['latency_ms']for row in records[label]for r in row['responses']if isinstance(r.get('result',{}).get('latency_ms'),(int,float))]
        tokens=[r['result']['tokens']for row in records[label]for r in row['responses']if isinstance(r.get('result',{}).get('tokens'),(int,float))]
        aggregate[label]={'cases':summary['cases'],'verified':summary['verified'],'browser_passed':summary['browserPassed'],
            'errors':summary['errors'],'family_macro':summary['naming']['familyMacro'],'binding_totals':summary['naming']['totals'],
            'by_profile':summary['naming']['byProfile'],'median_service_latency_ms':statistics.median(times)if times else None,
            'median_response_tokens':statistics.median(tokens)if tokens else None,'results_sha256':sha(RUN/label/'results.jsonl')}
        semantic=RUN/label/'semantic.json'
        if semantic.exists():
            report=json.loads(semantic.read_text());assert report['resultsSha256']==aggregate[label]['results_sha256']
            aggregate[label]['semantic_diagnostic']={k:v for k,v in report.items()if k not in ['rows','bindings','summary','byFamily','byProfile']}
            aggregate[label]['semantic_diagnostic']['summary']={k:v for k,v in report['summary'].items()if k!='byFamily'}
    report={'benchmark':'synthetic-v0','independent_families':8,'variants':24,'runtime_commit':a['runtime'],
        'completed_at_utc':datetime.fromtimestamp((RUN/'comparison.json').stat().st_mtime,timezone.utc).isoformat(),
        **configured,'runtime_unchanged':True,'browser':a['browser'],'manifest_sha256':a['manifestSha256'],
        'qualification_sha256':a['qualificationSha256'],'request':a['request'],'model_configuration':comparison['metadata'],
        'results':aggregate,'paired_family_macro_f1_difference':statistics.fmean(differences),
        'exploratory_family_bootstrap_95_percentile_interval':[boot[250],boot[9749]],
        'bootstrap':{'unit':'paired family','families':8,'resamples':10000,'seed':20261204},
        'limitations':['Existing synthetic families; contender-specific training exposure remains unknown',
            'Unobserved landed names receive zero credit; deobfuscation maps can end at intermediate code',
            'Passing browser exercises does not establish arbitrary-SPA recovery or restored architecture',
            'Embedding similarity is diagnostic only; the bundled sanity calibration preferred the acceptable alternative in only 1 of 7 pairs'],
        'production_changed':False}
    calibration=RUN/'semantic-calibration.json'
    if calibration.exists():
        checked=json.loads(calibration.read_text())
        report['embedding_metric_calibration']={key:checked[key]for key in ['model','revision','configuration','dtype','device','versions','metric','calibration']}
        report['embedding_metric_calibration']['full_benchmark_embedding_scores_withheld']=False
    semantic_files=[RUN/label/'semantic.json'for label in LABELS]
    if all(file.exists()for file in semantic_files):
        report['paired_embedding_diagnostic']=compare_embeddings(*(json.loads(file.read_text())for file in semantic_files))
    # Keep detailed runtime inventory and local artifact paths in the private run record.
    report['model_configuration']={k:v for k,v in report['model_configuration'].items()if k not in ['runtime_hashes']}
    destination=REPO/'benchmarks/results';destination.mkdir(exist_ok=True)
    (destination/f'v0-athelas-v11-vs-inkling-mini{SUFFIX}.json').write_text(json.dumps(report,indent=2)+'\n')
    pct=lambda x:f'{100*x:.1f}%'
    lines=['# Synthetic v0: Athelas V11 versus base Inkling Mini'+(' (naming-track CSP experiment)'if experiment else ''),'',
        *([f'> {configured["label"]} This is a naming-track experiment on the existing `/v1/heal` protocol with refinement enabled; '
            'it is not a source-project result and is not comparable with CSP-off scores.',''] if experiment else []),
        'Both contenders used the same SourceMedic runtime, inputs, prompts, browser and inference limits. '
        'This is a development comparison on eight existing synthetic families and 24 compiler variants. '
        'Contender-specific training exposure remains unknown.','',
        '| Measure | Athelas V11 | Base Inkling Mini |','| --- | ---: | ---: |']
    for title,key in [('Family-averaged naming F1','subtokenF1'),('Family-averaged exact match','exactMatch'),('Family-averaged rename coverage','renameCoverage')]:
        lines.append(f'| {title} | {pct(a["naming"]["familyMacro"][key])} | {pct(b["naming"]["familyMacro"][key])} |')
    lines.extend([f'| Static acceptance | {a["verified"]}/24 | {b["verified"]}/24 |',f'| Browser parity | {a["browserPassed"]}/24 | {b["browserPassed"]}/24 |','',
        '| Profile | Athelas naming F1 | Base naming F1 | Athelas unobserved / grounded | Base unobserved / grounded |',
        '| --- | ---: | ---: | ---: | ---: |'])
    for profile in ['minified','compiled','obfuscated']:
        x,y=[summary['naming']['byProfile'][profile]for summary in [a,b]]
        lines.append(f'| {profile} | {pct(x["subtokenF1"])} | {pct(y["subtokenF1"])} | {x["unobserved"]}/{x["grounded"]} | {y["unobserved"]}/{y["grounded"]} |')
    lines+=['','Unobserved names receive zero recovery credit. The obfuscation path can return a source map to '
        'intermediate deobfuscated code rather than the shipped bytes, so these rows limit what the naming scores establish. '
        'They are not evidence that every proposed obfuscated name is wrong. Identity output also earns zero naming credit.',
        '',f'The paired family-average F1 difference is {100*report["paired_family_macro_f1_difference"]:.1f} percentage points. '
        f'The exploratory paired-family bootstrap interval is [{100*boot[250]:.1f}, {100*boot[9749]:.1f}] points '
        '(10,000 resamples, eight independent families). The 24 variants are correlated within families.',
        '',f'Runtime commit: `{a["runtime"]}`. Browser: `{a["browser"]}`. '
        'Temperature and effort: 0. Generation limit: 2,048 tokens. '
        +('HTTP refinement: enabled (use_csp=true, service-default refinement rounds). 'if experiment else 'HTTP refinement: disabled. ')+
        'Both services used the same Tinker base-model identifier; V11 supplied its pinned sampler checkpoint and '
        'the base service explicitly used `--allow-base-model`.',
        '',f'Corpus SHA-256: `{a["manifestSha256"]}`. Qualification SHA-256: `{a["qualificationSha256"]}`.',
        '', 'The offline embedding sanity calibration was rerun and preferred the acceptable alternative in only '
        '1/7 pairs. Embedding scores are reported as diagnostics and do not determine semantic correctness.',
        '', f'[Machine-readable aggregates](../../benchmarks/results/v0-athelas-v11-vs-inkling-mini{SUFFIX}.json). '
        'Private originals, oracle maps, per-binding excerpts and complete responses remain in the local run directory. '
        'These results do not establish reliable recovery of arbitrary production SPAs.','']
    if 'paired_embedding_diagnostic'in report:
        sa,sb=[aggregate[label]['semantic_diagnostic']['summary']for label in LABELS]
        paired=report['paired_embedding_diagnostic'];lo,hi=paired['exploratory_family_bootstrap_95_percentile_interval']
        lines[-1:-1]=['',f'On {paired["matched_bindings"]:,} matched observable bindings, output cosine is '
            f'{sa["meanOutputCosine"]:.4f} for Athelas and {sb["meanOutputCosine"]:.4f} for base; '
            f'the shared untouched-input cosine is {sa["meanInputCosine"]:.4f}. '
            f'Athelas is higher in {sum(v>0 for v in paired["family_output_cosine_gaps"].values())}/{paired["families"]} families. '
            f'The equal-family paired gap is {paired["family_macro_output_cosine_gap"]:.4f}, exploratory 95% '
            f'paired-family bootstrap interval [{lo:.4f}, {hi:.4f}]. '
            'The 694 unobserved bindings are excluded from both embedding scores. '
            'These cosine values are not percentages correct; near-identical code structure dominates this diagnostic.','']
    docs=REPO/'docs/benchmarks';docs.mkdir(exist_ok=True)
    (docs/f'v0-athelas-v11-vs-inkling-mini{SUFFIX}.md').write_text('\n'.join(lines))
    print(json.dumps({label:result['family_macro']for label,result in aggregate.items()},indent=2))

if __name__=='__main__':main()
