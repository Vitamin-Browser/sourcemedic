"""Sample one contender on frozen linked-callable cases and grade it in explicit stages.

Raw responses are written before grading. A run is fixed by its specification
(case hash, grader dependency hashes, prompt, condition, model, token cap); a
changed specification requires a fresh output directory. No retries, no repair,
one attempt per case at temperature 0, so cost is calls x tokens exactly.

Conditions
  local        the primary carrier plus the names of outside bindings (H0)
  linked       the primary carrier plus its complete compiled closure (H1)
  normalized   the linked input after verified mechanical normalization, where it verified (H2)
"""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import hashlib
import json
import re
from pathlib import Path
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / 'research/scripts'))
sys.path.insert(0, str(ROOT / 'research'))
from assemble_oss_reconstruction import SYSTEM_V2  # noqa: E402

LINKED_NOTE = ' external_bindings lists names defined outside the requested unit. Reference them by exactly those emitted names; renaming them would not link.'
SYSTEM_LINKED = SYSTEM_V2 + LINKED_NOTE
V2 = 'tinker://a79af45a-bb81-5e64-ac0c-d0f163630744:train:0/sampler_weights/athelas-oss-source-v2-sampler'
GRADER_DEPENDENCIES = [
    'research/benchmarks/source_project/grade_linked.mjs', 'research/benchmarks/source_project/unit_grade.mjs', 'research/benchmarks/source_project/restoration.mjs',
    'research/benchmarks/source_project/schema.mjs', 'research/context_graph.mjs', 'research/benchmarks/oss_source/contextual_check.mjs',
    'research/benchmarks/oss_source/effectful_check.mjs', 'research/benchmarks/oss_source/compiled_check.mjs', 'research/benchmarks/oss_source/callable.mjs',
    'service/src/runtime_parity_verifier.mjs', 'service/src/isolated_execution.mjs', 'service/src/isolated_execution_worker.mjs', 'research/package-lock.json']


def sha_bytes(data):
    return hashlib.sha256(data).hexdigest()


def sha(path):
    return sha_bytes(Path(path).read_bytes())


def rows(path):
    return [json.loads(line) for line in Path(path).read_text().splitlines() if line.strip()] if Path(path).exists() else []


def skeletons(cases_file, node):
    """Authored source with string/template/regex literal contents blanked, per case id."""
    out = subprocess.run([node, str(ROOT / 'research/benchmarks/source_project/leak_skeletons.mjs'), str(cases_file)], capture_output=True, text=True, check=True, cwd=ROOT / 'research')
    return json.loads(out.stdout)


def leaks(case, prompt, skeleton=None):
    """Mechanical prompt-leak check: no long authored-source substring, no authored path.

    Literal contents are blanked first: compilers keep string literals verbatim, so
    an error message shared with the shipped code is evidence, not leakage. Comments,
    identifiers and structure (what a leaked body would carry) are still compared.
    """
    normalize = lambda text: re.sub(r'\s+', ' ', text)
    authored, text = normalize(skeleton if skeleton is not None else case['oracle']['authoredSource']), normalize(prompt)
    shingle = 48
    found = [authored[i:i + shingle] for i in range(0, max(0, len(authored) - shingle), 4) if authored[i:i + shingle] in text]
    path = case['provenance'].get('authoredPath')
    path_leak = bool(path) and path in prompt
    return {'authored_substrings': len(found), 'authored_path': path_leak, 'example': found[0][:60] if found else None}


def summary(results, cases, spec):
    stage_names = ['framing', 'schema', 'syntax', 'linkage', 'typecheck', 'build', 'behavior']
    def one(rs):
        passed = [r for r in rs if r.get('grade', {}).get('passed')]
        coverage = [r['grade']['restoration']['renameCoverage'] for r in passed if r['grade'].get('restoration') and r['grade']['restoration']['renameCoverage'] is not None]
        agreement = [r['grade']['nameAgreement']['declaredSubtokenF1'] for r in passed if r['grade'].get('nameAgreement') and r['grade']['nameAgreement'].get('declaredSubtokenF1') is not None]
        failed = {}
        for r in rs:
            stage = r.get('grade', {}).get('failedAt')
            if stage:
                failed[stage] = failed.get(stage, 0) + 1
        return {'cases': len(rs), 'passed_all_stages': len(passed),
            'stage_pass_counts': {s: sum(r.get('grade', {}).get('stages', {}).get(s, {}).get('status') == 'pass' for r in rs) for s in stage_names},
            'first_failed_stage': failed, 'restored': sum(bool(r.get('grade', {}).get('restored')) for r in rs),
            'mean_rename_coverage_of_passing': sum(coverage) / len(coverage) if coverage else None,
            'mean_declared_subtoken_f1_of_passing': sum(agreement) / len(agreement) if agreement else None,
            'sampling_errors': sum(bool(r.get('sampling_error')) for r in rs),
            'model_calls': len(rs), 'output_tokens': sum(r.get('tokens') or 0 for r in rs), 'wall_seconds': round(sum(r.get('elapsed_s') or 0 for r in rs), 1)}
    return {'label': spec['label'], 'condition': spec['condition'], 'complete': len(results) == len(cases), 'overall': one(results),
        'by_family': {f: one([r for r in results if r['family'] == f]) for f in sorted({r['family'] for r in results})},
        'readability_reviewed': False, 'whole_app_recovery_tested': False, 'production_changed': False}


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--cases', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--label', required=True)
    parser.add_argument('--checkpoint', required=True, help='base, v2, or a sampler URI')
    parser.add_argument('--condition', choices=['local', 'linked', 'normalized'], required=True)
    parser.add_argument('--normalized', type=Path, help='normalize_cases.mjs output; required for the normalized condition')
    parser.add_argument('--node', default='node')
    parser.add_argument('--max-tokens', type=int, default=8192)
    parser.add_argument('--concurrency', type=int, default=2)
    parser.add_argument('--limit', type=int, default=0, help='first N cases in frozen order (0: all)')
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    manifest = json.loads((args.cases / 'manifest.json').read_text())
    casefile = args.cases / 'cases.jsonl'
    if sha(casefile) != manifest['casesSha256']:
        raise ValueError('Frozen cases changed; prepare a new case set')
    cases = rows(casefile)
    if args.limit:
        cases = cases[:args.limit]
    normalized = {}
    if args.condition == 'normalized':
        if not args.normalized:
            raise ValueError('--normalized is required for the normalized condition')
        normalized = {r['id']: r for r in rows(args.normalized)}
    def prompt_for(case):
        user = case['user']['linked'] if args.condition == 'normalized' else case['user'][args.condition]
        if args.condition == 'normalized' and normalized.get(case['id'], {}).get('changed'):
            user = normalized[case['id']]['unit']
        return json.dumps(user, separators=(',', ':'))
    # R8: refuse to sample a case whose prompt contains authored source text.
    leaked, blanked = {}, skeletons(casefile, args.node)
    for case in cases:
        report = leaks(case, prompt_for(case), blanked[case['id']])
        if report['authored_substrings'] or report['authored_path']:
            leaked[case['id']] = report
    if leaked:
        raise ValueError('Prompt leak check failed: ' + json.dumps(leaked)[:600])
    checkpoint = V2 if args.checkpoint == 'v2' else args.checkpoint
    spec = {'protocol': manifest['protocol'], 'cases_sha256': manifest['casesSha256'], 'case_ids_sha256': sha_bytes('\n'.join(c['id'] for c in cases).encode()),
        'normalized_sha256': sha(args.normalized) if args.normalized else None, 'condition': args.condition, 'label': args.label, 'checkpoint': checkpoint,
        'system_prompt_sha256': sha_bytes(SYSTEM_LINKED.encode()), 'max_tokens': args.max_tokens, 'temperature': 0, 'effort': 0, 'attempts_per_case': 1,
        'repair': False, 'tool_budget': 'none' if args.condition != 'normalized' else 'verified mechanical normalization before the single request',
        'runner_sha256': sha(__file__), 'leak_check_sha256': sha(ROOT / 'research/benchmarks/source_project/leak_skeletons.mjs'), 'grader_dependencies_sha256': {f: sha(ROOT / f) for f in GRADER_DEPENDENCIES}, 'input_mode': manifest['inputMode'],
        'private_oracles_in_prompts': False, 'prompt_leak_check': 'no 48-character substring of authored source (literal contents blanked) and no authored path in any prompt'}
    specfile = args.output / 'specification.json'
    if specfile.exists():
        if json.loads(specfile.read_text()) != spec:
            raise ValueError('Run specification changed; use a fresh output directory')
    else:
        specfile.write_text(json.dumps(spec, indent=2) + '\n')
    responses_file, results_file = args.output / 'responses.jsonl', args.output / 'results.jsonl'
    previous = {r['id']: r for r in rows(responses_file)}
    graded = {r['id']: r for r in rows(results_file)}
    pending = [c for c in cases if c['id'] not in previous]
    if pending:
        from source_reconstruction import SourceSampler
        sampler = SourceSampler(checkpoint, max_tokens=args.max_tokens)

        def sample(case):
            start = time.monotonic()
            messages = [{'role': 'system', 'content': SYSTEM_LINKED}, {'role': 'user', 'content': prompt_for(case)}]
            try:
                response = sampler(messages)
                return {'id': case['id'], 'raw': response['raw'], 'tokens': response['tokens'], 'elapsed_s': time.monotonic() - start, 'prompt_chars': len(messages[1]['content'])}
            except Exception as error:  # recorded, never silently retried
                return {'id': case['id'], 'sampling_error': f'{type(error).__name__}: {error}'[:500], 'elapsed_s': time.monotonic() - start}
        try:
            with responses_file.open('a') as handle, ThreadPoolExecutor(max_workers=args.concurrency) as pool:
                for future in as_completed([pool.submit(sample, case) for case in pending]):
                    response = future.result()
                    handle.write(json.dumps(response) + '\n')
                    handle.flush()
                    previous[response['id']] = response
                    print(json.dumps({'label': args.label, 'sampled': len(previous), 'total': len(cases)}), flush=True)
        finally:
            sampler.close()
    with results_file.open('a') as handle:
        for case in cases:
            if case['id'] in graded:
                continue
            response = previous[case['id']]
            record = {'id': case['id'], 'family': case['family'], 'profile': case['profile'], 'tokens': response.get('tokens'), 'elapsed_s': response.get('elapsed_s'),
                'prompt_chars': response.get('prompt_chars')}
            if 'sampling_error' in response:
                record['sampling_error'] = response['sampling_error']
                record['grade'] = {'passed': False, 'failedAt': 'framing', 'stages': {'framing': {'status': 'fail', 'reason': 'sampling_error'}}}
            else:
                process = subprocess.run([args.node, str(ROOT / 'research/benchmarks/source_project/grade_linked.mjs')],
                    input=json.dumps({'case': case, 'response': {'raw': response['raw'], 'tokens': response['tokens'], 'maxTokens': args.max_tokens}}),
                    text=True, capture_output=True, timeout=120, check=True, cwd=ROOT / 'research')
                record['grade'] = json.loads(process.stdout)
            handle.write(json.dumps(record) + '\n')
            handle.flush()
            graded[case['id']] = record
    results = [graded[c['id']] for c in cases]
    report = summary(results, cases, spec)
    (args.output / 'summary.json').write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps(report['overall'], indent=2), flush=True)


if __name__ == '__main__':
    main()
