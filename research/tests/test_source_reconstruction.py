import json,sys,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from source_reconstruction import restore_checked
class RepairTests(unittest.TestCase):
    def test_repairs_using_compiled_feedback_and_independent_check(self):
        calls=[]
        def verify(unit,raw,**options):
            calls.append(options)
            return {'eligible':True,'accepted':raw=='fixed','feedback':{'error':'behavior_mismatch','counterexamples':[{'args':[2],'expected':3,'actual':4}]}}
        prompts=[]
        def sample(messages):prompts.append(messages);return 'fixed'
        result=restore_checked({'unit_kind':'function'},sample,verify,initial_response='broken')
        self.assertTrue(result['accepted']);self.assertEqual(len(result['attempts']),2)
        self.assertIn('counterexamples',prompts[0][-1]['content']);self.assertEqual(calls[-1]['seed'],97)
    def test_unexercised_reference_never_accepts(self):
        result=restore_checked({},lambda m:'guess',lambda *a,**k:{'eligible':False,'accepted':False,'error':'unexercised'})
        self.assertFalse(result['accepted']);self.assertIsNone(result['raw'])
if __name__=='__main__':unittest.main()
