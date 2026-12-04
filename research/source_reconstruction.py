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

def restore_checked(unit,sample,verify,*,max_attempts=3,initial_response=None,system=SYSTEM,repair_mode='chat'):
    """Never accept unverified output; retained attempts can teach repair on train apps."""
    if not 1<=max_attempts<=4:raise ValueError('Bounded search requires 1..4 attempts')
    if repair_mode not in ['chat','single_turn']:raise ValueError('Unknown repair mode')
    messages=[{'role':'system','content':system},{'role':'user','content':json.dumps(unit,separators=(',',':'))}]
    attempts=[]
    for index in range(max_attempts):
        response=initial_response if index==0 and initial_response is not None else sample(messages)
        raw=response['raw']if isinstance(response,dict)else response
        check=verify(unit,raw,seed=11,feedback=True)
        independent=None
        if check.get('accepted'):
            independent=verify(unit,raw,seed=97,feedback=False)
        accepted=check.get('accepted')is True and independent is not None and independent.get('accepted')is True
        attempts.append({'raw':raw,'check':check,'independent_check':independent,'accepted':accepted,
            'messages_before_response':[dict(m)for m in messages]})
        if accepted:return {'accepted':True,'raw':raw,'attempts':attempts,'behavior_verified':True,'semantic_readability_reviewed':False}
        if not check.get('eligible'):
            return {'accepted':False,'raw':None,'attempts':attempts,'reason':check.get('error','unverifiable_reference'),
                'fallback':'retain compiled implementation; no readability recovery claim'}
        feedback=check.get('feedback')or{'error':'failed_independent_compiled_probes'}
        if repair_mode=='single_turn':
            request={**unit,'previous_failed_proposal':raw,'verification_feedback':feedback,'required_action':'Repair the entire primary unit; preserve its interface and effects. Return a different, corrected source object.'}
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
    def __call__(self,messages):
        from tinker import types
        result=self.sampler.sample(prompt=self.renderer.build_generation_prompt(messages,effort=0),num_samples=1,
            sampling_params=types.SamplingParams(max_tokens=self.max_tokens,temperature=0,stop=self.renderer.get_stop_sequences())).result(timeout=240)
        tokens=list(result.sequences[0].tokens);parsed,_=self.renderer.parse_response(tokens);value=parsed.get('content','')
        return {'raw':'\n'.join(part.get('text','')for part in value if part.get('type')=='text')if isinstance(value,list)else str(value),'tokens':len(tokens)}
    def close(self):
        try:self.service.close('success','source-reconstruction-checked').result(timeout=15)
        except Exception:pass
