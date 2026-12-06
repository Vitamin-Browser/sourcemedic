"""Experimental checked source generation with feedback from compiled code only."""
import json
from pathlib import Path
import subprocess
import sys
ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'research/scripts'))
from assemble_oss_reconstruction import SYSTEM

class CompiledVerifier:
    def __init__(self,node='node'):self.node=node
    def __call__(self,unit,candidate,*,seed=11,feedback=True):
        process=subprocess.run([self.node,str(ROOT/'research/benchmarks/oss_source/compiled_check.mjs')],
            input=json.dumps({'unit':unit,'candidate':candidate,'options':{'seed':seed,'feedback':feedback}}),
            text=True,capture_output=True,timeout=40,check=True)
        return json.loads(process.stdout)

def _candidate_quality(check):
    """Compiled-evidence-only quality score for Best-of-N tie-breaking among behavior-passing candidates.
    Prefers non-formatting-only, high rename/eliminated-mangled coverage, and lower compiled-structure copying (zero authored source)."""
    rest = check.get('restoration') or {}
    if rest.get('formattingOnly'):
        return -1.0
    cov = rest.get('eliminatedMangledCoverage')
    if cov is None:
        cov = rest.get('renameCoverage')
    cov_score = float(cov) if isinstance(cov, (int, float)) else 0.5
    comp_struct = check.get('compiledStructure')
    copy_pen = 0.5 * max(0.0, float(comp_struct) - 0.70) if isinstance(comp_struct, (int, float)) else 0.0
    return cov_score - copy_pen

def restore_checked(unit,sample,verify,*,max_attempts=3,initial_response=None,system=SYSTEM,repair_mode='chat',reject_formatting_only=False,repair_temperature=0.0,best_of_n=1,bon_temperature=0.4):
    """Never accept unverified output; retained attempts can teach repair on train apps."""
    if not 1<=max_attempts<=4:raise ValueError('Bounded search requires 1..4 attempts')
    if repair_mode not in ['chat','single_turn']:raise ValueError('Unknown repair mode')
    messages=[{'role':'system','content':system},{'role':'user','content':json.dumps(unit,separators=(',',':'))}]
    attempts=[]
    seen_raws=[]
    for index in range(max_attempts):
        if index==0 and initial_response is not None:
            candidates=[initial_response]
        elif best_of_n>1 and (index>=1 or initial_response is None):
            temp=bon_temperature or 0.4
            if hasattr(sample,'__call__'):
                try:
                    batch=sample(messages,temperature=temp,num_samples=best_of_n)
                    candidates=batch if isinstance(batch,list) else [batch]
                except TypeError:
                    candidates=[sample(messages) for _ in range(best_of_n)]
            else:
                candidates=[sample(messages)]
        else:
            temp=repair_temperature if (repair_temperature and (index>=2 or (len(seen_raws)>=2 and seen_raws[-1]==seen_raws[-2]))) else 0.0
            try:response=sample(messages,temperature=temp) if temp else sample(messages)
            except TypeError:response=sample(messages)
            candidates=[response]
        evaluated=[]
        for cand in candidates:
            raw=cand['raw']if isinstance(cand,dict)else cand
            check=verify(unit,raw,seed=11,feedback=True)
            independent=None
            if check.get('accepted'):
                independent=verify(unit,raw,seed=97,feedback=True)
            accepted=check.get('accepted')is True and independent is not None and independent.get('accepted')is True
            formatting_only=bool((check.get('restoration')or{}).get('formattingOnly'))
            evaluated.append((raw,check,independent,accepted,formatting_only))
        passing=[e for e in evaluated if e[3] and (not reject_formatting_only or not e[4] or index+1>=max_attempts)]
        if passing:
            passing.sort(key=lambda e:_candidate_quality(e[1]),reverse=True)
            raw,check,independent,accepted,formatting_only=passing[0]
        else:
            raw,check,independent,accepted,formatting_only=evaluated[0]
            if accepted and reject_formatting_only and formatting_only and index+1<max_attempts:
                accepted=False
                check={**check,'accepted':False,'feedback':{'failed_stage':'restoration','reason':'formatting_only_copy','hint':'Do not copy compiled code with formatting changes only; rename mangled bindings and restore clean control flow.'}}
        seen_raws.append(raw)
        attempts.append({'raw':raw,'check':check,'independent_check':independent,'accepted':accepted,'candidates_tried':len(evaluated),
            'messages_before_response':[dict(m)for m in messages]})
        if accepted:return {'accepted':True,'raw':raw,'attempts':attempts,'behavior_verified':True,'semantic_readability_reviewed':False}
        if not check.get('eligible'):
            return {'accepted':False,'raw':None,'attempts':attempts,'reason':check.get('error','unverifiable_reference'),
                'fallback':'retain compiled implementation; no readability recovery claim'}
        feedback=check.get('feedback')or(independent.get('feedback') if isinstance(independent,dict) else None)or{'error':'failed_independent_compiled_probes'}
        if repair_mode=='single_turn':
            extra={}
            if len(seen_raws)>=2 and seen_raws[-1]==seen_raws[-2]:
                extra['note']='Previous repair repeated the same failing code; make a substantive fix addressing verification_feedback.'
            request={**unit,'previous_failed_proposal':raw,'verification_feedback':feedback,'required_action':'Repair the entire primary unit; preserve its interface and effects. Return a different, corrected source object.',**extra}
            messages=[{'role':'system','content':system},{'role':'user','content':json.dumps(request,separators=(',',':'))}]
            continue
        messages.extend([{'role':'assistant','content':raw},{'role':'user','content':
            'The proposed source failed verification against the compiled implementation. Repair it and return the complete JSON source object. '
            'Keep behavior, including invalid-input handling, unchanged. Verification feedback: '+json.dumps(feedback,separators=(',',':'))}])
    return {'accepted':False,'raw':None,'attempts':attempts,'reason':'bounded_repair_exhausted',
        'fallback':'retain compiled implementation; no readability recovery claim'}

class SourceSampler:
    def __init__(self,checkpoint='base',max_tokens=8192):
        import tinker
        from tinker_cookbook import model_info
        from tinker_cookbook.renderers import get_renderer
        from tinker_cookbook.tokenizer_utils import get_tokenizer
        from train_sft import DEFAULT_MODEL,load_api_key
        load_api_key();self.service=tinker.ServiceClient();self.max_tokens=max_tokens
        self.renderer=get_renderer(model_info.get_recommended_renderer_name(DEFAULT_MODEL),get_tokenizer(DEFAULT_MODEL))
        self.sampler=self.service.create_sampling_client(**({'base_model':DEFAULT_MODEL}if checkpoint=='base'else{'model_path':checkpoint})).result(timeout=180)
    def __call__(self,messages,*,temperature=0,num_samples=1):
        from tinker import types
        result=self.sampler.sample(prompt=self.renderer.build_generation_prompt(messages,effort=0),num_samples=num_samples,
            sampling_params=types.SamplingParams(max_tokens=self.max_tokens,temperature=temperature,stop=self.renderer.get_stop_sequences())).result(timeout=240)
        out=[]
        for seq in result.sequences:
            tokens=list(seq.tokens);parsed,_=self.renderer.parse_response(tokens);value=parsed.get('content','')
            out.append({'raw':'\n'.join(part.get('text','')for part in value if part.get('type')=='text')if isinstance(value,list)else str(value),'tokens':len(tokens)})
        return out[0] if num_samples==1 else out
    def close(self):
        try:self.service.close('success','source-reconstruction-checked').result(timeout=15)
        except Exception:pass
