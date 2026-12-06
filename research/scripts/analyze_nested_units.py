"""Quantify enclosing-scope (nested) function units against usable training rows (plan 13.3, R16). Reads .local pair files and rows; prints counts."""
import json,glob,collections,os,sys
rows_by_chunk=collections.defaultdict(set)   # (chunk sha) -> set(primary code)
for f in glob.glob('source-project-rows-v1/rows-*.jsonl')+glob.glob('source-project-rows-v2/rows-*.jsonl'):
    for l in open(f):
        r=json.loads(l)
        if r['profile']!='native-production': continue
        p=[u for u in r['user']['compiled_units'] if u['primary']][0]
        rows_by_chunk[r['provenance']['compiled_sha256']].add(p['code'])
tot=collections.Counter(); per={}
for d in sorted(glob.glob('oss-wave-v1/apps/*/pairs-native.jsonl')+glob.glob('oss-wave-v2/apps/*/pairs-native.jsonl')):
    spans=collections.defaultdict(dict)  # chunk -> {(start,end): code}
    fam=d.split('/')[-2]
    for l in open(d):
        p=json.loads(l)
        if p['unitKind']!='function' or p['split']!='train': continue
        prim=[u for u in p['compiled'] if u.get('primary',True)]
        if len(prim)!=1: continue
        u=prim[0]; spans[p['compiledChunkSha256']][(u['start'],u['end'])]=u['code']
    c=collections.Counter()
    for chunk,m in spans.items():
        items=sorted(m)
        for (s,e) in items:
            c['function_pairs']+=1
            code=m[(s,e)]
            in_rows=code in rows_by_chunk.get(chunk,())
            anc=[(a,b) for (a,b) in items if a<=s and e<=b and (a,b)!=(s,e)]
            if anc: c['nested']+=1
            if in_rows: c['in_rows']+=1
            elif anc:
                if any(m[x] in rows_by_chunk.get(chunk,()) for x in anc): c['nested_not_row_but_ancestor_is_row']+=1
                else: c['nested_no_row_ancestor']+=1
            else: c['top_not_row']+=1
    per[fam]=dict(c); tot.update(c)
print(json.dumps(dict(tot),indent=1))
for k,v in per.items(): print(k,v)
