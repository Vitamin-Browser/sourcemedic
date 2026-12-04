import sys,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'src'))
from structured_name_output import parse_name_output
class Tests(unittest.TestCase):
    def test_explicit_standard_manifest_mode(self):
        text='{"virtualPath":"src/runtime/component.js","summary":"Recovered bindings","bindings":{"s1:a":"searchMode"},"prop_renames":{}}'
        names,evidence=parse_name_output(text,{'s1:a'},allow_manifest_metadata=True)
        self.assertEqual(names,{'s1:a':'searchMode'});self.assertTrue(evidence['raw_json_valid'])
        with self.assertRaises(ValueError):parse_name_output(text,{'s1:a'})
    def test_metadata_does_not_authorize_other_changes(self):
        for extra in ['"virtualPath":"src/../escape.js"','"virtualPath":"/tmp/code.js"',
                      '"summary":{}','"prop_renames":{"x":"y"}','"extra":"ignored"']:
            with self.assertRaises(ValueError):parse_name_output('{"bindings":{"s1:a":"searchMode"},'+extra+'}',{'s1:a'},allow_manifest_metadata=True)
    def test_only_closing_delimiters(self):
        names,evidence=parse_name_output('{"bindings":{"s1:a":"searchMode"}',{'s1:a'})
        self.assertEqual(names,{'s1:a':'searchMode'});self.assertEqual(evidence['appended_delimiters'],'}')
    def test_reject_incomplete_values_and_ambiguous_outputs(self):
        for text in ['{"bindings":{"s1:a":"search','{"bindings":{"s1:a":','{"bindings":{"s1:a":"good",',
                     '{"bindings":{"s1:a":"one","s1:a":"two"}}','{"bindings":{"s2:b":"bad"}}',
                     '{"bindings":{"s1:a":"valid"},"summary":"guessed"}']:
            with self.assertRaises((ValueError,TypeError)):parse_name_output(text,{'s1:a'})
if __name__=='__main__':unittest.main()
