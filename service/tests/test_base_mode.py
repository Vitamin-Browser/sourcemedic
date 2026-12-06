"""Keep the base benchmark opt-in separate from released Athelas selection."""
import sys
from pathlib import Path
import unittest
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'scripts'))
import server

class BaseModeTests(unittest.TestCase):
    def setUp(self):
        patcher=patch.object(server.ModelServerRuntime,'get_client',return_value=None)
        patcher.start();self.addCleanup(patcher.stop)
    def test_release_is_still_the_default(self):
        runtime=server.ModelServerRuntime(server.parse_args([]))
        self.assertIn('athelas-26b-v11-sampler',runtime.checkpoint)
    def test_base_requires_explicit_flag(self):
        runtime=server.ModelServerRuntime(server.parse_args(['--allow-base-model']))
        self.assertEqual(runtime.checkpoint,'')
    def test_explicit_checkpoint_is_preserved(self):
        runtime=server.ModelServerRuntime(server.parse_args(['--allow-base-model','--athelas-checkpoint','tinker://explicit']))
        self.assertEqual(runtime.checkpoint,'tinker://explicit')

if __name__=='__main__':unittest.main()
