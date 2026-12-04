"""Response-aligned, example-normalized reference KL for text rollouts."""
import math

def reference_advantages(student_logprobs,teacher_logprobs,coefficient=1.0):
    if not student_logprobs or len(student_logprobs)!=len(teacher_logprobs):
        raise ValueError('Reference probabilities must cover the entire actual response')
    if not math.isfinite(coefficient)or coefficient<0:raise ValueError('Invalid reference coefficient')
    pairs=[]
    for student,teacher in zip(student_logprobs,teacher_logprobs):
        if student is None or teacher is None or not math.isfinite(float(student))or not math.isfinite(float(teacher)):
            raise ValueError('Missing or non-finite actual response probability')
        pairs.append((float(student),float(teacher)))
    return [(teacher-student)*coefficient/len(pairs)for student,teacher in pairs]

def reference_datum(prompt,response_tokens,student_logprobs,teacher_logprobs,coefficient=1.0):
    from tinker import types
    from train_rl_grpo_manifest import build_rl_datum
    if len(response_tokens)!=len(student_logprobs):raise ValueError('Response/probability alignment mismatch')
    if prompt.length<1:raise ValueError('Missing generation prefix')
    advantages=reference_advantages(student_logprobs,teacher_logprobs,coefficient)
    datum=build_rl_datum(prompt,response_tokens,student_logprobs,0)
    return types.Datum(model_input=datum.model_input,loss_fn_inputs={**datum.loss_fn_inputs,
        'advantages':[0.]*(prompt.length-1)+advantages})
