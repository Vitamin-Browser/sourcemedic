"""Normalize mechanical obfuscation, then learn/repair semantics against original code."""
import json,subprocess
from pathlib import Path
from source_reconstruction import restore_checked
ROOT=Path(__file__).resolve().parents[1]
def restore_with_tools(unit,sample,verify,*,node='node',max_attempts=3):
    process=subprocess.run([node,str(ROOT/'research/benchmarks/oss_source/normalize_input.mjs')],
        input=json.dumps({'unit':unit}),text=True,capture_output=True,timeout=45,check=True)
    normalization=json.loads(process.stdout);student_unit=normalization['unit']if normalization['changed']else unit
    # Even when the prompt is simplified, every acceptance/repair check uses
    # original shipped evidence. Simplification alone is not a trusted proof.
    def against_original(_student_unit,candidate,**options):return verify(unit,candidate,**options)
    result=restore_checked(student_unit,sample,against_original,max_attempts=max_attempts)
    result['normalization']={k:v for k,v in normalization.items()if k!='unit'}
    return result
