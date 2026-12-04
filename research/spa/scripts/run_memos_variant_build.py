"""Run full-deployment compiler variants behind a no-network OS boundary."""
from pathlib import Path
import subprocess
import sys
ROOT=Path(__file__).resolve().parents[1]
output=ROOT/'benchmarks/memos-variants';output.mkdir(exist_ok=True)
args=['/usr/bin/bwrap','--unshare-all','--unshare-user','--disable-userns','--die-with-parent',
 '--new-session','--cap-drop','ALL','--clearenv','--setenv','HOME','/tmp','--setenv','PATH','/usr/bin:/bin']
for location in ['/usr','/lib','/lib64','/bin']:
 if Path(location).exists():args+=['--ro-bind',location,location]
args+=['--dir','/lab','--ro-bind',str(ROOT/'scripts'),'/lab/scripts',
 '--ro-bind',str((ROOT/'node_modules').resolve()),'/lab/node_modules',
 '--ro-bind',str(ROOT/'benchmarks/memos-training'),'/lab/benchmarks/memos-training',
 '--bind',str(output),'/lab/benchmarks/memos-variants',
 '--proc','/proc','--dev','/dev','--tmpfs','/tmp','--chdir','/lab','--',
 '/usr/bin/node','--max-old-space-size=3072','/lab/scripts/'+('build_memos_closure.mjs' if '--closure' in sys.argv else 'build_memos_variants.mjs')]
subprocess.run(args,check=True,timeout=1700)
