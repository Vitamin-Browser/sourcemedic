"""Probe V11 reference scoring on student rollouts; performs no training updates."""
import hashlib
import json
import math
import os
from pathlib import Path
import statistics
import sys

ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'src'))
from guided_inference import UnifiedManifestClient

TEACHER='tinker://829ae968-2e70-5905-8688-d1b596e3ee2e:train:0/sampler_weights/athelas-26b-v11-sampler'
STUDENT='tinker://9cacbec8-2d24-5f9d-9620-a702e2f931b4:train:0/sampler_weights/athelas-v13-recovery-rl-step16-sampler'
def read(path):return [json.loads(line)for line in path.read_text().splitlines()if line.strip()]

def main():
    os.environ['TINKER_API_KEY']=(os.environ.get('TINKER_API_KEY')or (Path.home()/'tinker2').read_text().strip())
    old=read(ROOT/'data_v13/train_runtime_semantic_sft.jsonl')
    followup=read(ROOT/'data_v13_followup/optimizer_pilot_sft.jsonl')
    select=lambda rows:min((r for r in rows if not r.get('image_path')),key=lambda r:len(r['messages'][1]['content']))
    cases=[('closure',select(r for r in old if r.get('source_kind')=='v11_closure_multifile_bundle'and r.get('validation',{}).get('runtime')=='passed')),
        ('wasm',select(r for r in followup if r.get('followup_stratum')=='anonymous_wasm')),
        ('pins',select(r for r in followup if r.get('followup_stratum')=='pins'))]
    teacher=UnifiedManifestClient(checkpoint=TEACHER,tinker_timeout_s=180)
    student=UnifiedManifestClient(checkpoint=STUDENT,tinker_timeout_s=180)
    report={'teacher':TEACHER,'student':STUDENT,'training_updates_performed':0,'correctness_rewards_used':False,
        'purpose':'API and token-alignment compatibility probe on existing training items; not a model-quality evaluation','cases':[]}
    output=ROOT/'runs/athelas-reference-distillation';output.mkdir(exist_ok=True)
    try:
        for index,(kind,row)in enumerate(cases):
            messages=row['messages'][:-1]
            prompt=student._renderer.build_generation_prompt(messages,effort=0)
            teacher_prompt=teacher._renderer.build_generation_prompt(messages,effort=0)
            assert all(hasattr(c,'tokens')for c in prompt.chunks)
            tokens=[t for c in prompt.chunks for t in c.tokens]
            assert tokens==[t for c in teacher_prompt.chunks for t in c.tokens],'Teacher/student renderer mismatch'
            sampled=student._sampler.sample(prompt=prompt,num_samples=1,sampling_params=student._types.SamplingParams(
                max_tokens=512,temperature=1,seed=20261204+index,stop=student._stop_seqs)).result(timeout=180).sequences[0]
            generated=list(sampled.tokens)
            assert generated and sampled.logprobs is not None,'Missing actual sampling probabilities'
            student_lp=list(sampled.logprobs)
            assert len(generated)==len(student_lp)
            full=student._types.ModelInput.from_ints(tokens+generated)
            teacher_lp=teacher._sampler.compute_logprobs(full,prompt_logprobs_last_n=len(generated)).result(timeout=180)
            assert len(teacher_lp)==len(tokens)+len(generated),'Reference alignment mismatch'
            scored=[(float(a),float(b))for a,b in zip(student_lp,teacher_lp[-len(generated):])
                if a is not None and b is not None and math.isfinite(float(a))and math.isfinite(float(b))]
            assert scored,'No scored response tokens'
            result={'kind':kind,'id':row['id'],'prompt_tokens':len(tokens),'generated_tokens':len(generated),'reference_scored_tokens':len(scored),
                'sampled_mean_log_probability_gap':statistics.fmean(a-b for a,b in scored),'sample_estimate_not_quality_score':True,
                'student_response_tokens':generated,'student_logprobs':student_lp,'teacher_response_logprobs':teacher_lp[-len(generated):],
                'prompt_sha256':hashlib.sha256(json.dumps(messages,sort_keys=True).encode()).hexdigest()}
            report['cases'].append(result)
            (output/'compatibility-probe.json').write_text(json.dumps(report,indent=2))
            print(json.dumps({k:v for k,v in result.items()if k not in ['student_response_tokens','student_logprobs','teacher_response_logprobs']}),flush=True)
        report['reference_scoring_available']=True
        (output/'compatibility-probe.json').write_text(json.dumps(report,indent=2))
    finally:teacher.close();student.close()

if __name__=='__main__':main()
