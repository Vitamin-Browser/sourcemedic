"""Bounded verified repair on frozen linked/closed cases (plan C3 and experiment H4).

Starts from a finished one-shot run (its first response is attempt 0, so the one-shot result is
unchanged and the repair cost is extra and explicit). Each failed attempt is judged against the
shipped compiled program on the selection pools (seeds 11, then an independent 97 for acceptance)
with counterexamples derived from compiled evidence only; at most MAX_ATTEMPTS-1 further requests
are made. The final answer is graded once on the sealed pool (seed 4099). An answer the checker
cannot accept is NOT graded as a success: the compiled implementation is retained.

  python run_repair_linked.py --cases DIR --initial RUN_DIR --output DIR --label L --checkpoint base|v2|URI --condition linked
"""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import threading

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / 'research/scripts'))
sys.path.insert(0, str(ROOT / 'research'))
sys.path.insert(0, str(ROOT / 'research/benchmarks/source_project'))
from run_linked import SYSTEM_LINKED, V2, rows, sha, sha_bytes  # noqa: E402
from source_reconstruction import SourceSampler, restore_checked  # noqa: E402

FEEDBACK = 'research/benchmarks/source_project/feedback_linked.mjs'
GRADER = 'research/benchmarks/source_project/grade_linked.mjs'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--cases', type=Path, required=True)
    parser.add_argument('--initial', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--label', required=True)
    parser.add_argument('--checkpoint', required=True)
    parser.add_argument('--condition', choices=['local', 'linked'], required=True)
    parser.add_argument('--node', default='node')
    parser.add_argument('--max-attempts', type=int, default=3)
    parser.add_argument('--max-tokens', type=int, default=8192)
    parser.add_argument('--concurrency', type=int, default=3)
    parser.add_argument('--repair-temperature', type=float, default=0.0, help='sampling temperature on final/repeated repair retries (0: greedy, historical default)')
    parser.add_argument('--reject-formatting-only', action='store_true', help='send formatting-only passing answers back for repair while attempts remain')
    parser.add_argument('--best-of-n', type=int, default=1, help='candidates per repair retry (1: historical single-sample; >1 selects best passing by compiled-only rename/structure score)')
    parser.add_argument('--bon-temperature', type=float, default=0.4, help='sampling temperature when --best-of-n > 1')
    args = parser.parse_args()
    manifest = json.loads((args.cases / 'manifest.json').read_text())
    if sha(args.cases / 'cases.jsonl') != manifest['casesSha256']:
        raise ValueError('Frozen cases changed')
    cases = rows(args.cases / 'cases.jsonl')
    initial = {r['id']: r for r in rows(args.initial / 'responses.jsonl')}
    first = {r['id']: r for r in rows(args.initial / 'results.jsonl')}
    if any(c['id'] not in initial for c in cases):
        raise ValueError('Need a finished one-shot run for every case')
    checkpoint = V2 if args.checkpoint == 'v2' else args.checkpoint
    args.output.mkdir(parents=True, exist_ok=True)
    spec = {'cases_sha256': manifest['casesSha256'], 'initial_responses_sha256': sha(args.initial / 'responses.jsonl'), 'label': args.label, 'checkpoint': checkpoint,
        'condition': args.condition, 'max_attempts': args.max_attempts, 'max_tokens_per_attempt': args.max_tokens, 'temperature': 0, 'repair_mode': 'single_turn',
        'system_prompt_sha256': sha_bytes(SYSTEM_LINKED.encode()), 'feedback_pools': [11, 97], 'sealed_pool_used_for_feedback': False,
        'feedback_sha256': sha(ROOT / FEEDBACK), 'grader_sha256': sha(ROOT / GRADER), 'controller_sha256': sha(ROOT / 'research/source_reconstruction.py'), 'runner_sha256': sha(__file__)}
    if args.repair_temperature:
        spec['repair_temperature'] = args.repair_temperature
    if args.reject_formatting_only:
        spec['reject_formatting_only'] = True
    if args.best_of_n > 1:
        spec['best_of_n'] = args.best_of_n
        spec['bon_temperature'] = args.bon_temperature
    specfile = args.output / 'specification.json'
    if specfile.exists() and json.loads(specfile.read_text()) != spec:
        raise ValueError('Repair specification changed; use a fresh output directory')
    specfile.write_text(json.dumps(spec, indent=2) + '\n')
    target, journal = args.output / 'results.jsonl', args.output / 'responses.jsonl'
    done = {r['id'] for r in rows(target)}
    cache = {r['key']: r['response'] for r in rows(journal)}
    lock = threading.Lock()
    sampler = SourceSampler(checkpoint, max_tokens=args.max_tokens)

    def node(script, payload):
        process = subprocess.run([args.node, str(ROOT / script)], input=json.dumps(payload), text=True, capture_output=True, timeout=120, check=True, cwd=ROOT / 'research')
        return json.loads(process.stdout)

    def evaluate(case):
        user = case['user'][args.condition]

        def sample(messages, *, temperature=0.0, num_samples=1):
            key = hashlib.sha256(json.dumps({'m': messages, 't': temperature, 'n': num_samples} if (temperature or num_samples > 1) else messages, sort_keys=True).encode()).hexdigest()
            with lock:
                if key in cache:
                    return cache[key]
            response = sampler(messages, temperature=temperature, num_samples=num_samples) if (temperature or num_samples > 1) else sampler(messages)
            with lock:
                with journal.open('a') as handle:
                    handle.write(json.dumps({'id': case['id'], 'key': key, 'response': response}) + '\n')
                cache[key] = response
            return response

        def verify(unit, raw, *, seed=11, feedback=True):
            return node(FEEDBACK, {'case': case, 'raw': raw, 'options': {'seed': seed, 'feedback': feedback, 'maxTokens': args.max_tokens}})

        result = restore_checked(user, sample, verify, max_attempts=args.max_attempts, initial_response={'raw': initial[case['id']]['raw'], 'tokens': initial[case['id']].get('tokens')},
            system=SYSTEM_LINKED, repair_mode='single_turn', reject_formatting_only=args.reject_formatting_only, repair_temperature=args.repair_temperature,
            best_of_n=args.best_of_n, bon_temperature=args.bon_temperature)
        final = None
        if result['accepted']:
            final = node(GRADER, {'case': case, 'response': {'raw': result['raw'], 'tokens': None, 'maxTokens': args.max_tokens}})
        def _resp_tokens(entry):
            if isinstance(entry, list):
                return sum((x.get('tokens') or 0) for x in entry)
            return (entry.get('tokens') or 0) if isinstance(entry, dict) else 0
        extra_tokens = 0
        for a in result['attempts'][1:]:
            # match any cached entry for this messages list
            k0 = hashlib.sha256(json.dumps(a['messages_before_response'], sort_keys=True).encode()).hexdigest()
            if k0 in cache:
                extra_tokens += _resp_tokens(cache[k0])
            else:
                for t_cand, n_cand in [(args.bon_temperature, args.best_of_n), (args.repair_temperature, 1)]:
                    kc = hashlib.sha256(json.dumps({'m': a['messages_before_response'], 't': t_cand, 'n': n_cand}, sort_keys=True).encode()).hexdigest()
                    if kc in cache:
                        extra_tokens += _resp_tokens(cache[kc])
                        break
        tokens = (initial[case['id']].get('tokens') or 0) + extra_tokens
        return {'id': case['id'], 'family': case['family'], 'profile': case['profile'], 'one_shot_passed': bool(first[case['id']]['grade'].get('passed')),
            'accepted': result['accepted'], 'repaired_passed': bool(result['accepted'] and final and final.get('passed')), 'attempts': len(result['attempts']),
            'failure_stages': [a['check'].get('failedAt') for a in result['attempts']], 'eligible': result['attempts'][0]['check'].get('eligible'), 'tokens': tokens, 'grade': final}

    try:
        with target.open('a') as handle, ThreadPoolExecutor(max_workers=args.concurrency) as pool:
            for future in as_completed([pool.submit(evaluate, c) for c in cases if c['id'] not in done]):
                record = future.result()
                handle.write(json.dumps(record) + '\n')
                handle.flush()
                print(json.dumps({k: record[k] for k in ['id', 'one_shot_passed', 'repaired_passed', 'attempts']}), flush=True)
    finally:
        sampler.close()
    results = rows(target)
    summary = {'label': args.label, 'cases': len(results), 'one_shot_passed': sum(r['one_shot_passed'] for r in results), 'repaired_passed': sum(r['repaired_passed'] for r in results),
        'checker_accepted': sum(r['accepted'] for r in results), 'ineligible_reference': sum(r['eligible'] is False for r in results), 'extra_requests': sum(r['attempts'] - 1 for r in results),
        'output_tokens_including_first_attempt': sum(r['tokens'] for r in results), 'complete': len(results) == len(cases), 'production_changed': False,
        'note': 'One shot versus a bounded three-attempt system; extra inference cost is explicit, so this is not a pure weight comparison.'}
    (args.output / 'summary.json').write_text(json.dumps(summary, indent=2) + '\n')
    print(json.dumps(summary, indent=2))


if __name__ == '__main__':
    main()
