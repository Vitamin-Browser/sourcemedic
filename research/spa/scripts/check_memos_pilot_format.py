"""Capture token-level output to distinguish model JSON errors from renderer effects."""
import json
import os
from pathlib import Path
import sys

LAB=Path(__file__).resolve().parents[1]
ROOT=LAB.parent
sys.path.insert(0,str(LAB/'src'))
from guided_inference import UnifiedManifestClient
from structured_name_output import parse_name_output

def main():
    reference=json.loads((LAB/'runs/memos-recovery/search-model-responses.json').read_text())
    checkpoint=json.loads((ROOT/'runs/athelas-spa-pilot/checkpoint.json').read_text())['sampler_checkpoint']
    request={**reference['request'],'checkpoint':checkpoint}
    output=LAB/'runs/memos-recovery/pilot-token-format-probe.json'
    if output.exists():raise ValueError('Refusing to overwrite an actual sampling receipt')
    os.environ['TINKER_API_KEY']=(os.environ.get('TINKER_API_KEY')or (Path.home()/'tinker2').read_text().strip())
    client=UnifiedManifestClient(checkpoint=checkpoint,tinker_timeout_s=180)
    try:
        prompt=client._renderer.build_generation_prompt(request['messages'],effort=client.effort)
        sampled=client._sampler.sample(prompt=prompt,num_samples=3,sampling_params=client._types.SamplingParams(
            max_tokens=4096,temperature=.4,stop=client._stop_seqs)).result(timeout=180)
        known={b['key']for b in json.loads((LAB/'runs/memos-recovery/prepared-inventory.json').read_text())['bindings']}
        records=[]
        for sequence in sampled.sequences:
            tokens=list(sequence.tokens)
            decoded=client._tokenizer.decode(tokens)
            message,termination=client._renderer.parse_response(tokens)
            content=message.get('content','')
            rendered='\n'.join(p.get('text','')for p in content if isinstance(p,dict)and p.get('type')=='text')if isinstance(content,list)else str(content)
            record={'tokens':tokens,'token_decoded':decoded,'rendered':rendered,'termination':str(termination)}
            try:json.loads(rendered);record['raw_json_valid']=True
            except json.JSONDecodeError:record['raw_json_valid']=False
            try:
                names,evidence=parse_name_output(rendered,known)
                record.update(bounded_validation=evidence,valid_binding_count=len(names))
            except ValueError as error:record['bounded_validation']={'rejected':str(error)}
            records.append(record)
        output.write_text(json.dumps({'request':request,'samples':records,'training_family_probe_not_generalization':True},indent=2))
        print(json.dumps({'raw_valid_samples':sum(r['raw_json_valid']for r in records),'samples':[
            {'tokens':len(r['tokens']),'raw_valid':r['raw_json_valid'],'validation':r['bounded_validation'],'decoded_tail':r['token_decoded'][-160:],'rendered_tail':r['rendered'][-160:]}for r in records]},indent=2))
    finally:client.close()

if __name__=='__main__':main()
