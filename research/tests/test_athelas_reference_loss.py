import math
from pathlib import Path
import sys
import unittest
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'scripts'))
from athelas_reference_loss import reference_advantages,reference_datum

class ReferenceLossTests(unittest.TestCase):
    def test_direction_and_example_normalization(self):
        values=reference_advantages([-.7,-.2],[-.4,-.6])
        self.assertAlmostEqual(values[0],.15)
        self.assertAlmostEqual(values[1],-.2)
    def test_exact_token_shift_and_prompt_mask(self):
        from tinker import types
        datum=reference_datum(types.ModelInput.from_ints([1,2,3]),[4,5],[-.7,-.2],[-.4,-.6])
        self.assertEqual(datum.model_input.length,4)
        self.assertEqual(datum.loss_fn_inputs['target_tokens'].tolist(),[2,3,4,5])
        values=datum.loss_fn_inputs['advantages'].tolist()
        self.assertEqual(values[:2],[0.,0.])
        self.assertAlmostEqual(values[2],.15,places=6)
        self.assertAlmostEqual(values[3],-.2,places=6)
    def test_no_fabricated_missing_or_nonfinite_scores(self):
        for student,teacher in [([],[]),([-.2],[]),([None],[-.3]),([-.3],[math.nan]),([-math.inf],[-.2])]:
            with self.assertRaises(ValueError):reference_advantages(student,teacher)

if __name__=='__main__':unittest.main()
