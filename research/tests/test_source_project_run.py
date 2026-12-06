import importlib.util,sys,unittest
from pathlib import Path
ROOT=Path(__file__).resolve().parents[2]
spec=importlib.util.spec_from_file_location('run_linked',ROOT/'research/benchmarks/source_project/run_linked.py')
run_linked=importlib.util.module_from_spec(spec);spec.loader.exec_module(run_linked)
report=importlib.util.spec_from_file_location('report_linked',ROOT/'research/benchmarks/source_project/report_linked.py')
report_linked=importlib.util.module_from_spec(report);report.loader.exec_module(report_linked)

AUTHORED='''export function formatRelativeTime(timestamp: number, now: number) {
  const elapsed = Math.max(0, now - timestamp);
  return elapsed < 1000 ? 'just now' : Math.round(elapsed / 1000) + ' seconds ago';
}'''
def case():return {'oracle':{'authoredSource':AUTHORED},'provenance':{'authoredPath':'src/lib/time.ts'}}
class LinkedRunTests(unittest.TestCase):
    def test_compiled_prompt_has_no_authored_text(self):
        prompt='{"compiled_units":[{"code":"cM=(e,t)=>{let n=Math.max(0,t-e);return n<1e3?`just now`:Math.round(n/1e3)+` seconds ago`}"}]}'
        found=run_linked.leaks(case(),prompt);self.assertEqual(found['authored_substrings'],0);self.assertFalse(found['authored_path'])
    def test_authored_source_in_prompt_is_detected_even_when_reformatted(self):
        prompt='context: '+AUTHORED.replace('\n','\n\n   ')
        self.assertGreater(run_linked.leaks(case(),prompt)['authored_substrings'],0)
    def test_shared_string_literals_are_not_leakage(self):
        message='Enum type definitions are not supported and will be ignored by the parser'
        skeleton='function f(x) { throw new Error("");\n}'
        prompt='f=e=>{throw new Error(`'+message+'`)}'
        c=case();c['oracle']['authoredSource']='function f(x) { throw new Error("'+message+'");\n}'
        self.assertGreater(run_linked.leaks(c,prompt)['authored_substrings'],0)  # the raw text would be flagged
        self.assertEqual(run_linked.leaks(c,prompt,skeleton)['authored_substrings'],0)
    def test_authored_path_in_prompt_is_detected(self):
        self.assertTrue(run_linked.leaks(case(),'see src/lib/time.ts for context')['authored_path'])
    def test_exact_sign_test(self):
        self.assertEqual(report_linked.sign_test(0,0),1.0)
        self.assertAlmostEqual(report_linked.sign_test(5,0),0.0625);self.assertEqual(report_linked.sign_test(3,3),1.0)
    def test_pairing_counts_discordant_cases(self):
        mk=lambda ok:{'family':'a','grade':{'passed':ok}}
        a={'results':{'1':mk(True),'2':mk(True),'3':mk(False),'4':mk(False)}};b={'results':{'1':mk(True),'2':mk(False),'3':mk(True),'4':mk(False)}}
        out=report_linked.paired(a,b,report_linked.passed)
        self.assertEqual((out['a_only'],out['b_only'],out['both'],out['neither']),(1,1,1,1));self.assertEqual(out['sign_test_p'],1.0)
if __name__=='__main__':unittest.main()
