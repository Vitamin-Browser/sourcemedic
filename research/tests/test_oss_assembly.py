import sys,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'scripts'))
from assemble_oss_reconstruction import assemble,weighted,content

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

    def test_carriers_from_one_asset_keep_one_asset_identity(self):
        module=row();module['unitKind']='module'
        module['compiled']=[{'asset':'assets/a-1.js','start':10,'end':30,'code':'var a=1','kind':'variable_declarator'},
            {'asset':'assets/a-1.js','start':40,'end':70,'code':'function b(){return a}','kind':'FunctionDeclaration'},
            {'asset':'assets/other.js','start':0,'end':9,'code':'var a=2','kind':'variable_declarator'}]
        user,_=content(module);units=user['compiled_units']
        self.assertEqual([u['asset'] for u in units],['asset-1.js','asset-1.js','asset-2.js'])
        self.assertEqual([u['emission_order'] for u in units],[0,1,2])
        self.assertTrue(all(u['primary'] for u in units))
    def test_context_complete_rows_keep_roles_and_order(self):
        complete=row();complete['compiledContextComplete']=True
        complete['compiled']=[{'asset':'x.js','start':50,'end':80,'code':'function p(){return q()}','primary':True,'kind':'primary_function_carrier'},
            {'asset':'x.js','start':5,'end':30,'code':'function q(){return 1}','primary':False,'kind':'FunctionDeclaration'}]
        user,_=content(complete);units=user['compiled_units']
        self.assertEqual({u['asset'] for u in units},{'asset-1.js'})
        self.assertEqual([u['primary'] for u in units],[True,False]);self.assertEqual([u['emission_order'] for u in units],[1,0])
    def test_legacy_rows_without_offsets_keep_their_shape(self):
        user,_=content(row());self.assertEqual(set(user['compiled_units'][0]),{'asset','kind','code'})

if __name__=='__main__':unittest.main()
