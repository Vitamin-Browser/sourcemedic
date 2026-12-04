import sys,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'scripts'))
from assemble_oss_reconstruction import assemble,weighted

def row(family='a',split='train',source='function readable(value) { return value + 1; }',code='function a(b){return b+1}'):
    return {'unitKind':'function','language':'js','source':source,'suggestedName':'readable','compiled':[{'code':code}],
        'contextKind':'complete emitted function','moduleImports':[],'split':split,'family':family,'authoredPath':'src/a.js','authoredStart':0,
        'authoredEnd':len(source),'repo':family+'/app','projectId':family,'revision':'x','wave':'test','authoredSha256':'x','compiledChunkSha256':'y',
        'mapSha256':'z','license':'MIT','origin':'unit-test-only','mappedLineFraction':1.}
class AssemblyTests(unittest.TestCase):
    def test_conflicting_contexts_are_rejected(self):
        a=row();b=row(source='function other(value) { return value + 1; }')
        out,report=assemble([a,b],min_per_family=1)
        self.assertEqual(sum(map(len,out.values())),0);self.assertEqual(report['filters']['conflicting_prompt_groups_excluded'],1)
    def test_cross_split_prompt_boundaries_are_preserved(self):
        out,report=assemble([row(),row('b','heldout')],min_per_family=1)
        self.assertEqual(sum(map(len,out.values())),0);self.assertEqual(report['filters']['cross_split_duplicate_prompts_excluded'],2)
    def test_loss_targets_source_body(self):
        target={'unit_kind':'function','language':'js','suggested_name':None,'source':'(value) => "quoted" + value'}
        text,policy=weighted(target);span=policy['spans'][0]
        import json
        self.assertEqual(json.loads(text[span['start']:span['end']]),target['source'])

if __name__=='__main__':unittest.main()
