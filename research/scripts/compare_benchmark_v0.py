"""Run frozen synthetic v0 through the same SourceMedic service for V11 and base."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import urllib.request

REPO=Path(__file__).resolve().parents[2]
MODEL='thinkingmachines/Inkling-2-Mini:peft:65536:free'
CHECKPOINT='tinker://829ae968-2e70-5905-8688-d1b596e3ee2e:train:0/sampler_weights/athelas-26b-v11-sampler'

CONFIGURATIONS={'csp-off':False,'csp-on':True}  # mirrors benchmarks/v0/config.mjs
DEFAULT_CONFIGURATION='csp-off'
def configuration():
    name=os.environ.get('SOURCEMEDIC_BENCHMARK_CONFIG')or DEFAULT_CONFIGURATION
    if name not in CONFIGURATIONS:raise SystemExit('Unknown SOURCEMEDIC_BENCHMARK_CONFIG: '+name)
    return name,CONFIGURATIONS[name]

def sha(path):return hashlib.sha256(path.read_bytes()).hexdigest()
def fingerprint():
    paths=[p for p in (REPO/'service').rglob('*')if p.is_file()and 'node_modules'not in p.parts and '__pycache__'not in p.parts]
    paths += [p for p in (REPO/'benchmarks/v0').iterdir()if p.is_file()]
    return {str(p.relative_to(REPO)):sha(p)for p in sorted(paths)}

def main():
    config,use_csp=configuration()
    corpus=REPO/'.local/benchmark-corpus-current'
    # Only the default keeps the historical directory; CSP experiments never share it.
    out=REPO/('.local/benchmark-comparison-v11-base'+('' if config==DEFAULT_CONFIGURATION else '-'+config))
    out.mkdir(exist_ok=False)
    commit=subprocess.check_output(['git','rev-parse','HEAD'],cwd=REPO,text=True).strip()
    subprocess.run(['git','diff','--exit-code','HEAD','--','service','benchmarks/v0'],cwd=REPO,check=True,stdout=subprocess.DEVNULL)
    frozen=fingerprint()
    env={**os.environ,'TINKER_API_KEY':(os.environ.get('TINKER_API_KEY')or (Path.home()/'tinker2').read_text().strip()),
        'SOURCEMEDIC_BENCHMARK_ADAPTER':str(REPO/'research/benchmarks/v0/adapter.mjs'),
        'CHROMIUM_PATH':str(REPO/'research/spa/benchmarks/build-toolchain/chrome-158.0.8127.107/chrome-linux64/chrome')}
    metadata={'runtime_commit':commit,'runtime_hashes':frozen,'base_model':MODEL,'athelas_checkpoint':CHECKPOINT,
        'manifest_sha256':sha(corpus/'manifest.json'),'qualification_sha256':sha(corpus/'qualification.json'),
        'settings':{'temperature':0.,'effort':0.,'max_tokens':2048,'use_csp':use_csp,'benchmark_request_timeout_ms':120000},
        'benchmark_configuration':config,
        'sdk':{name:importlib.metadata.version(name)for name in ['tinker','tinker-cookbook']},
        'scope':'24 variants of eight existing synthetic families; model training exposure is not established; not an unseen production-SPA benchmark'}
    (out/'run.json').write_text(json.dumps(metadata,indent=2))
    def run(item):
        label,port,checkpoint=item;log=(out/(label+'.log')).open('w')
        command=[sys.executable,'-u','service/serve.py','--port',str(port),'--model',MODEL,
            '--effort','0','--max-tokens','2048']
        command+=['--athelas-checkpoint',checkpoint]if checkpoint else ['--allow-base-model']
        server=subprocess.Popen(command,cwd=REPO,env=env,stdout=log,stderr=subprocess.STDOUT)
        try:
            url=f'http://127.0.0.1:{port}';deadline=time.monotonic()+120;health=None
            while time.monotonic()<deadline and server.poll()is None:
                try:
                    with urllib.request.urlopen(url+'/v1/health',timeout=2)as response:health=json.load(response)
                    break
                except Exception:time.sleep(.5)
            if health is None:raise RuntimeError('Service did not start: '+label)
            actual=health['checkpoints']['athelas-26b']
            if (actual or '')!=(checkpoint or ''):raise ValueError('Wrong model selected for '+label)
            (out/(label+'-health.json')).write_text(json.dumps(health,indent=2))
            print('Evaluating '+label,flush=True)
            with (out/(label+'-benchmark.log')).open('w')as bench_log:
                subprocess.run(['node','benchmarks/v0/run.mjs','evaluate',str(corpus),str(out/label)],cwd=REPO,
                    env={**env,'SOURCEMEDIC_URL':url,'SOURCEMEDIC_MODEL_LABEL':label,'SOURCEMEDIC_RUNTIME_COMMIT':commit},
                    stdout=bench_log,stderr=subprocess.STDOUT,check=True,timeout=5400)
            summary=json.loads((out/label/'summary.json').read_text())
            if summary['request']['use_csp']!=use_csp or summary.get('configuration',{}).get('name')!=config:
                raise RuntimeError('Runner configuration differs from the recorded one for '+label)
            return label,summary
        finally:
            server.terminate()
            try:server.wait(timeout=15)
            except subprocess.TimeoutExpired:server.kill();server.wait()
            log.close()
    with ThreadPoolExecutor(max_workers=2)as pool:results=dict(pool.map(run,[('athelas-v11',57831,CHECKPOINT),('inkling-mini-base',57832,None)]))
    unchanged=fingerprint()==frozen
    report={'metadata':metadata,'runtime_unchanged':unchanged,'results':results,'production_changed':False}
    (out/'comparison.json').write_text(json.dumps(report,indent=2))
    if not unchanged:raise RuntimeError('Runtime changed during comparison')
    print(json.dumps({label:{k:v for k,v in result.items()if k in ['cases','verified','browserPassed','errors','naming']}for label,result in results.items()},indent=2),flush=True)

if __name__=='__main__':main()
