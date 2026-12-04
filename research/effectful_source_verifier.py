import json,subprocess
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]
class EffectfulVerifier:
    def __init__(self,node='node'):self.node=node
    def __call__(self,unit,candidate,*,seed=11,feedback=True):
        process=subprocess.run([self.node,str(ROOT/'research/benchmarks/oss_source/effectful_check.mjs')],
            input=json.dumps({'unit':unit,'candidate':candidate,'options':{'seed':seed,'feedback':feedback}}),
            text=True,capture_output=True,timeout=40,check=True)
        return json.loads(process.stdout)
