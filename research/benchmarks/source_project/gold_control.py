# Gold control: the authored source of every frozen case through the real case grader (grade_linked.mjs).
#   gold_control.py SET... [--output FILE]     SET = directory name under .local; FILE defaults to .local/gold-control-fresh.json
# Cases that carry oracle.jsxRuntime are graded under the JSX runtime model (jsx_runtime.mjs); older cases are graded as frozen.
import json,subprocess,sys,collections
R='/home/werg/sourcemedic/'
NODE='/tmp/sourcemedic-supported-node/node-v24.15.0-linux-x64/bin/node'
out={}
argv=sys.argv[1:]
OUTPUT=R+'.local/gold-control-fresh.json'
if '--output' in argv:
    i=argv.index('--output'); OUTPUT=argv[i+1]; del argv[i:i+2]
for d in argv:
    for line in open(R+'.local/'+d+'/cases.jsonl'):
        if not line.strip(): continue
        c=json.loads(line)
        o=c['oracle']
        ext={'typescript':'ts','tsx':'tsx','ts':'ts','js':'js','jsx':'jsx','javascript':'js'}.get(o['authoredLanguage'],o['authoredLanguage'])
        raw=json.dumps({'unit_kind':'function','language':o['authoredLanguage'],'path':f'recovered/unit.{ext}','suggested_name':o['authoredName'],'source':o['authoredSource']},separators=(',',':'))
        p=subprocess.run([NODE,R+'research/benchmarks/source_project/grade_linked.mjs'],input=json.dumps({'case':c,'response':{'raw':raw,'tokens':len(raw)//3,'maxTokens':8192}}),text=True,capture_output=True,cwd=R+'research',env={'NODE_OPTIONS':'--max-old-space-size=2048','PATH':'/usr/bin:/bin'})
        try: g=json.loads(p.stdout)
        except Exception: g={'passed':False,'failedAt':'harness','error':p.stderr[-200:]}
        out[c['id']]={'set':d,'family':c['family'],'language':c['language'],'passed':bool(g.get('passed')),'failedAt':g.get('failedAt'),'reason':json.dumps((g.get('stages') or {}).get(g.get('failedAt') or '',{}))[:200]}
json.dump(out,open(OUTPUT,'w'))
c=collections.Counter((v['set'],v['failedAt'] or 'pass') for v in out.values())
for k,v in sorted(c.items()): print(k,v)
