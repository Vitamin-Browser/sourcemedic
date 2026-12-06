"""Verifier-reward reinforcement learning on source-project units (plan section 15; GRPO-style, group-centred advantages).

Starts from a development training state, samples a group of answers per training row, scores each with the row oracle (selection pools 11 and 97
only; never the sealed pool, never a development case), and updates the policy with the importance-sampling policy gradient. Two kinds of
episode share one optimizer step:

  one-shot   the production prompt (SYSTEM_V3 + learner input) -> an answer
  repair     a failed answer of this very step plus its compiled-evidence feedback (restore_checked(repair_mode='single_turn')) -> a corrected answer

Rows come from the verified pool: train rows whose adapted teacher was accepted by the behavior oracle (verify_teachers.py verdicts). Development
rows are refused. Output: a state checkpoint and a sampler checkpoint (development candidates; nothing is promoted).

  python rl_source_project.py --rows DIR... --teachers FILE... --init-state tinker://... --output DIR --prefix NAME [--steps 60]
"""
import argparse
import collections
import hashlib
import json
from pathlib import Path
import queue
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / 'research/benchmarks/source_project'), str(ROOT / 'research/scripts'), str(ROOT / 'research')]
from assemble_source_project_dataset import SYSTEM_V3, drop_duplicate_imports, load_rows  # noqa: E402
from rl_reward import advantages, reward, split_chunks, weighted_order  # noqa: E402
from frontier_curriculum import FrontierCurriculum  # noqa: E402
from verify_client import Worker  # noqa: E402

REPAIR_ACTION = 'Repair the entire primary unit; preserve its interface and effects. Return a different, corrected source object.'
REPAIRABLE = {'behavior', 'linkage', 'typecheck', 'syntax', 'schema'}


def sha(data):
    return hashlib.sha256(data if isinstance(data, bytes) else data.encode()).hexdigest()


def one_shot_messages(user):
    return [{'role': 'system', 'content': SYSTEM_V3}, {'role': 'user', 'content': json.dumps(user, separators=(',', ':'))}]


def repair_messages(user, raw, feedback):
    request = {**user, 'previous_failed_proposal': raw, 'verification_feedback': feedback, 'required_action': REPAIR_ACTION}
    return [{'role': 'system', 'content': SYSTEM_V3}, {'role': 'user', 'content': json.dumps(request, separators=(',', ':'))}]


class WorkerPool:
    """Persistent verification workers (one Node process each); a poisoned worker is replaced."""

    def __init__(self, size, node):
        self.node, self.idle = node, queue.Queue()
        for _ in range(size):
            self.idle.put(Worker(node))

    def run(self, fn):
        worker = self.idle.get()
        try:
            return fn(worker)
        except Exception as error:
            worker.close()
            worker = Worker(self.node)
            return {'error': 'worker_failure: ' + str(error)[:120]}
        finally:
            self.idle.put(worker)

    def close(self):
        while not self.idle.empty():
            self.idle.get().close()


def load_pool(args):
    verdicts = {}
    for file in args.teachers:
        for line in filter(None, Path(file).read_text().split('\n')):
            v = json.loads(line)
            verdicts[v['id']] = v
    seen = set()
    if args.seen:
        for line in filter(None, (args.seen / 'train.jsonl').read_text().split('\n')):
            p = json.loads(line)['provenance']
            seen.add((p['source_file'], p['source_start'], p['source_end'], p['compiler_profile']))
    hard = {}
    for file in args.mined or []:
        for line in filter(None, Path(file).read_text().split('\n')):
            m = json.loads(line)
            answers = [a for a in m.get('answers', []) if not a.get('ineligible')]
            if answers and any(not a['accepted'] for a in answers):
                hard[m['id']] = True
    rows = []
    for directory in args.rows:
        for row in load_rows(directory):
            if row['split'] != 'train':
                continue  # development and held-out rows are never optimisation material
            v = verdicts.get(row['id'])
            if not v or not v.get('eligible') or not v.get('accepted'):
                continue
            user = drop_duplicate_imports(row['user'])
            prompt_chars = len(json.dumps(user, separators=(',', ':')))
            if prompt_chars > args.max_prompt_chars:
                continue
            key = (row['provenance']['source_file'], row['provenance']['source_start'], row['provenance']['source_end'], row['profile'])
            rows.append({'id': row['id'], 'family': row['family'], 'profile': row['profile'], 'contract': row['task_contract'], 'user': user, 'row': row, 'seen': key in seen, 'hard': row['id'] in hard,
                         'target_chars': len(row['target']['source'])})
    # one entry per row id (row directories may overlap), and the string-array-resolved twin (`<id>-sr1`) replaces its original: the system applies the front-end
    unique = {}
    for r in rows:
        unique.setdefault(r['id'], r)
    if not getattr(args, 'keep_raw_with_sr', False):
        rows = [r for i, r in unique.items() if i + '-sr1' not in unique]
    else:
        rows = list(unique.values())
    # rows from different profiles/waves can carry the same prompt and target (a terser-dense unit that was already minified): one entry per (prompt, target)
    content, deduped = set(), []
    for r in rows:
        key = hashlib.sha256((json.dumps(r['user'], sort_keys=True, separators=(',', ':')) + '\0' + r['row']['target']['source']).encode()).hexdigest()
        if key not in content:
            content.add(key)
            deduped.append(r)
    rows = deduped
    by_family = collections.Counter(r['family'] for r in rows)
    return rows, by_family


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--rows', type=Path, nargs='+', required=True)
    parser.add_argument('--teachers', type=Path, nargs='+', required=True)
    parser.add_argument('--mined', type=Path, nargs='*', default=[])
    parser.add_argument('--boost-ids', type=Path, default=None, help='file with one row id per line whose sampling weight is multiplied by --boost (weak-point rows)')
    parser.add_argument('--boost', type=float, default=3.0)
    parser.add_argument('--structure-weight', type=float, default=0.0, help='reward weight of structure agreement with the authored source for restored answers (0: the T3a-T3c reward)')
    parser.add_argument('--structure-copy-penalty', type=float, default=0.0, help='penalty multiplier on excess compiled-over-authored structure agreement (0: disabled, T3a-T3d behavior)')
    parser.add_argument('--structure-margin', type=float, default=0.04, help='tolerance margin before vsCompiled > vsAuthored counts as structure copying')
    parser.add_argument('--name-weight', type=float, default=0.15, help='reward weight of name agreement with the authored source (default 0.15)')
    parser.add_argument('--generic-name-penalty', type=float, default=0.0, help='penalty on excessive vague generic placeholder names when name agreement is low (0: disabled)')
    parser.add_argument('--allow-async', action='store_true', help='qualify async primary functions in RL row oracle (opt-in)')
    parser.add_argument('--probe-pack', choices=['v2', 'v3'], default=None, help='row-oracle probe pack (opt-in v3 AST-guided probes)')
    parser.add_argument('--model-compiler-cache', action='store_true', help='model React Compiler memo cache c(N) silently (opt-in)')
    parser.add_argument('--keep-raw-with-sr', action='store_true', help='keep raw obfuscated rows alongside their -sr1 resolved twins instead of dropping the raw original')
    parser.add_argument('--profile-weights', default='', help='comma list profile=weight multiplying the sampling weight of every row of that compiler profile (keeps the native share when stress rows are added)')
    parser.add_argument('--seen', type=Path, default=None, help='dataset dir (train.jsonl) the init checkpoint was trained on: unseen rows are preferred')
    parser.add_argument('--init-state', required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--prefix', required=True)
    parser.add_argument('--steps', type=int, default=60)
    parser.add_argument('--rows-per-step', type=int, default=24)
    parser.add_argument('--group', type=int, default=8)
    parser.add_argument('--repair-groups', type=int, default=8, help='max repair groups per step (taken from this step\'s failed first attempts)')
    parser.add_argument('--repair-group-size', type=int, default=4)
    parser.add_argument('--lr', type=float, default=1e-5)
    parser.add_argument('--warmup', type=int, default=3)
    parser.add_argument('--temperature', type=float, default=1.0)
    parser.add_argument('--max-prompt-chars', type=int, default=28000)
    parser.add_argument('--chunk-tokens', type=int, default=80000)
    parser.add_argument('--workers', type=int, default=3)
    parser.add_argument('--seed', type=int, default=20261208)
    parser.add_argument('--start-step', type=int, default=0, help='resume: skip this many steps of the deterministic row order (init-state must be the matching state)')
    parser.add_argument('--save-every', type=int, default=20, help='sampler snapshot every N steps')
    parser.add_argument('--state-every', type=int, default=40, help='full training-state snapshot (4.4 GB each; needed to resume) every N steps; 0 = only the final state')
    parser.add_argument('--decoder-gate', choices=['any', 'call'], default=None, help='row-oracle decoder gate for rows verified under the narrowed gate (verify_teachers --decoder-gate call)')
    parser.add_argument('--frontier-curriculum', action='store_true', help='Idea 2: dynamically prioritize high-signal 0.15..0.85 pass-rate frontier rows via online EMA difficulty tracking')
    parser.add_argument('--frontier-ema-alpha', type=float, default=0.35, help='EMA smoothing factor for --frontier-curriculum')
    parser.add_argument('--no-update', action='store_true', help='sample and verify only (measure the policy on the pool); no gradient step')
    parser.add_argument('--node', default='/tmp/sourcemedic-supported-node/node-v24.15.0-linux-x64/bin/node')
    args = parser.parse_args()

    import torch
    import tinker
    from tinker import types
    from tinker.types.tensor_data import TensorData
    from tinker_cookbook import model_info, renderers
    from tinker_cookbook.tokenizer_utils import get_tokenizer
    import train_sft
    train_sft.load_api_key()

    pool, by_family = load_pool(args)
    if not pool:
        raise SystemExit('No verified train rows in the pool')
    boosted = frozenset(x for x in args.boost_ids.read_text().split('\n') if x) if args.boost_ids else frozenset()
    profile_weight = {k: float(v) for k, v in (item.split('=') for item in args.profile_weights.split(',') if item)}
    weight = lambda r: (3.0 if r['hard'] else 1.0) * (1.0 if r['seen'] else 2.0) * (args.boost if r['id'] in boosted else 1.0) * profile_weight.get(r['profile'], 1.0) / (by_family[r['family']] ** 0.5)
    order = weighted_order(pool, weight, args.seed)
    curriculum = FrontierCurriculum(pool, weight, seed=args.seed + 17, ema_alpha=args.frontier_ema_alpha) if args.frontier_curriculum else None
    args.output.mkdir(parents=True, exist_ok=True)
    log_path = args.output / 'rl_log.jsonl'
    spec = {k: (str(v) if isinstance(v, Path) else [str(x) for x in v] if isinstance(v, list) else v) for k, v in vars(args).items()}
    spec.update({'script_sha256': sha(Path(__file__).read_bytes()), 'reward_sha256': sha((ROOT / 'research/benchmarks/source_project/rl_reward.py').read_bytes()), 'pool_rows': len(pool),
                 'pool_by_profile': dict(collections.Counter(r['profile'] for r in pool)), 'pool_by_contract': dict(collections.Counter(r['contract'] for r in pool)),
                 'pool_unseen': sum(not r['seen'] for r in pool), 'pool_boosted': sum(r['id'] in boosted for r in pool), 'pool_hard': sum(r['hard'] for r in pool), 'pool_families': len(by_family), 'planned_rows_by_profile': dict(collections.Counter(r['profile'] for r in order[:args.steps * args.rows_per_step])), 'order_sha256': sha(','.join(r['id'] for r in order))})
    spec_path = args.output / 'rl_spec.json'
    if spec_path.exists() and json.loads(spec_path.read_text()) != spec and not args.start_step:
        raise SystemExit('rl_spec.json exists with different settings; use a fresh output directory')
    spec_path.write_text(json.dumps(spec, indent=2) + '\n')
    print(json.dumps({k: spec[k] for k in ('pool_rows', 'pool_unseen', 'pool_hard', 'pool_families', 'pool_by_profile', 'pool_by_contract')}), flush=True)

    tokenizer = get_tokenizer(train_sft.DEFAULT_MODEL)
    renderer = renderers.get_renderer(model_info.get_recommended_renderer_name(train_sft.DEFAULT_MODEL), tokenizer)
    service = tinker.ServiceClient()
    print('creating training client from', args.init_state, flush=True)
    training = service.create_training_client_from_state(path=args.init_state).result()
    print('training client ready', flush=True)
    verifiers = WorkerPool(args.workers, args.node)

    def text_of(tokens):
        message, _ = renderer.parse_response(list(tokens))
        value = message.get('content', '')
        return '\n'.join(part.get('text', '') for part in value if part.get('type') == 'text') if isinstance(value, list) else str(value)

    def sample_group(client, messages, n, max_tokens):
        prompt = renderer.build_generation_prompt(messages, effort=0)
        params = types.SamplingParams(max_tokens=max_tokens, temperature=args.temperature, top_p=1.0, stop=renderer.get_stop_sequences())
        return prompt, client.sample(prompt=prompt, num_samples=n, sampling_params=params)

    def verify_group(item, raws, feedback):
        """Prepare the row oracle once on one worker and judge every raw answer of the group on it."""
        def task(worker):
            prepared = worker.prepare(item['id'], item['row'], decoder_gate=args.decoder_gate, allow_async=args.allow_async, probe_pack=args.probe_pack, model_compiler_cache=args.model_compiler_cache)
            if not prepared.get('ok'):
                return [{'error': 'not_prepared:' + str(prepared.get('reason'))} for _ in raws]
            out = [worker.check(item['id'], raw, feedback=feedback, names=True) for raw in raws]
            worker.call({'op': 'drop', 'id': item['id']})
            return out
        result = verifiers.run(task)
        return result if isinstance(result, list) else [result for _ in raws]

    def datum(prompt, sampled, logprobs, advantage):
        sampled = list(sampled)
        if not sampled:
            return None
        ob_len = prompt.length - 1
        prefix = sampled[:-1]
        model_input = prompt.append(types.EncodedTextChunk(tokens=prefix)) if prefix else prompt
        target = [0] * ob_len + sampled
        padded_lp = [0.0] * ob_len + list(logprobs)
        padded_adv = [0.0] * ob_len + [advantage] * (model_input.length - ob_len)
        assert model_input.length == len(target) == len(padded_lp) == len(padded_adv)
        return types.Datum(model_input=model_input, loss_fn_inputs={'target_tokens': TensorData.from_torch(torch.tensor(target)), 'logprobs': TensorData.from_torch(torch.tensor(padded_lp)),
                                                                   'advantages': TensorData.from_torch(torch.tensor(padded_adv))})

    executor = ThreadPoolExecutor(max_workers=max(args.workers * 2, 4))
    snapshots = json.loads((args.output / 'snapshots.json').read_text()) if args.start_step and (args.output / 'snapshots.json').exists() else []
    if args.start_step and not args.no_update:
        # resuming from a state: publish its sampler weights now (the run that wrote the state may have died before doing so)
        sampler = training.save_weights_for_sampler(name=f'{args.prefix}-step{args.start_step}-sampler').result()
        snapshots.append({'step': args.start_step, 'state': args.init_state, 'sampler': sampler.path})
        (args.output / 'snapshots.json').write_text(json.dumps(snapshots, indent=2) + '\n')
    step_start = args.start_step
    total = args.steps
    try:
        for step in range(step_start, total):
            t0 = time.time()
            if curriculum is not None:
                batch = curriculum.sample_batch(args.rows_per_step)
            else:
                batch = order[(step * args.rows_per_step) % len(order):][:args.rows_per_step]
                if len(batch) < args.rows_per_step:
                    batch += order[:args.rows_per_step - len(batch)]
            print(f'step {step + 1}: syncing sampler', flush=True)
            client = training.save_weights_and_get_sampling_client().result()
            t_sync = time.time() - t0
            # Stage 1: one-shot groups.
            pending = []
            for item in batch:
                max_tokens = min(4096, max(768, int(item['target_chars'] / 2.2) + 300))
                prompt, future = sample_group(client, one_shot_messages(item['user']), args.group, max_tokens)
                pending.append((item, prompt, future, max_tokens))
            groups = []
            for item, prompt, future, max_tokens in pending:
                result = future.result(timeout=900)
                seqs = [(list(s.tokens), [float(x) for x in s.logprobs]) for s in result.sequences]
                groups.append({'item': item, 'prompt': prompt, 'seqs': seqs, 'raws': [text_of(t) for t, _ in seqs], 'max_tokens': max_tokens})
            verdicts = list(executor.map(lambda g: verify_group(g['item'], g['raws'], True), groups))
            datums, stats = [], collections.Counter()
            rewards_all, names_all, tokens_all = [], [], []
            struct_auth, struct_comp, struct_copy = [], [], []
            failed_pool = []
            for g, checks in zip(groups, verdicts):
                rs = [reward(c, c.get('names') if isinstance(c, dict) else None, c.get('structure') if isinstance(c, dict) else None, args.structure_weight, args.structure_copy_penalty, args.structure_margin, args.name_weight, args.generic_name_penalty) for c in checks]
                row_valid = 0
                row_acc = 0
                row_sp = 0
                row_st = 0
                for c, r, (t, _) in zip(checks, rs, g['seqs']):
                    tokens_all.append(len(t))
                    if r is None:
                        stats['unusable'] += 1
                        continue
                    row_valid += 1
                    row_acc += int(bool(c.get('accepted')))
                    rewards_all.append(r)
                    stats['accepted'] += bool(c.get('accepted'))
                    stats['restored'] += bool(c.get('restored'))
                    stats['samples'] += 1
                    if not c.get('accepted'):
                        stats['failed_' + str(c.get('failedAt'))] += 1
                    if c.get('names'):
                        names_all.append(c['names'].get('declaredSubtokenF1') or 0)
                    if c.get('restored') and isinstance(c.get('structure'), dict):
                        va, vc = c['structure'].get('vsAuthored'), c['structure'].get('vsCompiled')
                        if isinstance(va, (int, float)):
                            struct_auth.append(va)
                        if isinstance(vc, (int, float)):
                            struct_comp.append(vc)
                        if isinstance(va, (int, float)) and isinstance(vc, (int, float)):
                            is_cp = 1 if vc - va > 0.10 else 0
                            struct_copy.append(is_cp)
                            row_st += 1
                            row_sp += is_cp
                if curriculum is not None and row_valid > 0:
                    curriculum.update(g['item']['id'], row_acc / row_valid, row_sp / max(1, row_st))
                adv = advantages(rs)
                stats['groups'] += 1
                if adv is None:
                    stats['groups_no_signal'] += 1
                else:
                    for (t, lp), a, r in zip(g['seqs'], adv, rs):
                        if a is not None and t:
                            d = datum(g['prompt'], t, lp, a)
                            if d is not None:
                                datums.append(d)
                for raw, c, r in zip(g['raws'], checks, rs):
                    if isinstance(c, dict) and c.get('feedback') and c.get('failedAt') in REPAIRABLE and r is not None:
                        failed_pool.append((g['item'], raw, c['feedback']))
            # Stage 2: repair groups from this step's own failures (on-policy repair episodes).
            repair_stats = collections.Counter()
            if failed_pool and args.repair_groups:
                chosen, per_row = [], collections.Counter()
                for entry in failed_pool:
                    if per_row[entry[0]['id']] < 1 and len(chosen) < args.repair_groups:
                        per_row[entry[0]['id']] += 1
                        chosen.append(entry)
                rep_pending = []
                for item, raw, feedback in chosen:
                    max_tokens = min(4096, max(768, int(item['target_chars'] / 2.2) + 300))
                    prompt, future = sample_group(client, repair_messages(item['user'], raw, feedback), args.repair_group_size, max_tokens)
                    rep_pending.append((item, prompt, future))
                rep_groups = []
                for item, prompt, future in rep_pending:
                    result = future.result(timeout=900)
                    seqs = [(list(s.tokens), [float(x) for x in s.logprobs]) for s in result.sequences]
                    rep_groups.append({'item': item, 'prompt': prompt, 'seqs': seqs, 'raws': [text_of(t) for t, _ in seqs]})
                rep_verdicts = list(executor.map(lambda g: verify_group(g['item'], g['raws'], False), rep_groups))
                for g, checks in zip(rep_groups, rep_verdicts):
                    rs = [reward(c, c.get('names') if isinstance(c, dict) else None, c.get('structure') if isinstance(c, dict) else None, args.structure_weight, args.structure_copy_penalty, args.structure_margin, args.name_weight, args.generic_name_penalty) for c in checks]
                    for c, r in zip(checks, rs):
                        if r is not None:
                            repair_stats['samples'] += 1
                            repair_stats['accepted'] += bool(c.get('accepted'))
                    adv = advantages(rs)
                    repair_stats['groups'] += 1
                    if adv is None:
                        repair_stats['groups_no_signal'] += 1
                    else:
                        for (t, lp), a in zip(g['seqs'], adv):
                            if a is not None and t:
                                d = datum(g['prompt'], t, lp, a)
                                if d is not None:
                                    datums.append(d)
            # Update.
            metrics = {}
            if datums and not args.no_update:
                lr = args.lr * min(1.0, (step + 1) / max(1, args.warmup))
                chunks = split_chunks(datums, lambda d: d.model_input.length, args.chunk_tokens)
                futures = [training.forward_backward(chunk, loss_fn='importance_sampling') for chunk in chunks]
                optim = training.optim_step(types.AdamParams(learning_rate=lr, beta1=0.9, beta2=0.95, eps=1e-8))
                for f in futures:
                    f.result()
                result = optim.result()
                metrics = dict(result.metrics or {})
            record = {'step': step + 1, 'rows': len(batch), 'datums': len(datums), 'samples': stats['samples'], 'accept_rate': round(stats['accepted'] / max(1, stats['samples']), 4),
                      'restored_rate': round(stats['restored'] / max(1, stats['samples']), 4), 'mean_reward': round(sum(rewards_all) / max(1, len(rewards_all)), 4),
                      'groups': stats['groups'], 'groups_no_signal': stats['groups_no_signal'], 'unusable': stats['unusable'], 'mean_tokens': round(sum(tokens_all) / max(1, len(tokens_all)), 1),
                      'name_f1': round(sum(names_all) / max(1, len(names_all)), 4), 'structure_vs_authored': round(sum(struct_auth) / len(struct_auth), 4) if struct_auth else None, 'structure_vs_compiled': round(sum(struct_comp) / len(struct_comp), 4) if struct_comp else None, 'structure_preserving_rate': round(sum(struct_copy) / len(struct_copy), 4) if struct_copy else None, 'failed': {k[7:]: v for k, v in stats.items() if k.startswith('failed_')},
                      'repair_samples': repair_stats['samples'], 'repair_accept_rate': round(repair_stats['accepted'] / max(1, repair_stats['samples']), 4), 'repair_groups': repair_stats['groups'],
                      'optim': {k: round(v, 5) for k, v in metrics.items() if isinstance(v, (int, float))}, 'sync_s': round(t_sync, 1), 'step_s': round(time.time() - t0, 1)}
            with log_path.open('a') as handle:
                handle.write(json.dumps(record) + '\n')
            print(json.dumps({k: record[k] for k in ('step', 'datums', 'accept_rate', 'restored_rate', 'mean_reward', 'structure_preserving_rate', 'groups_no_signal', 'repair_accept_rate', 'step_s')}), flush=True)
            if args.save_every and (step + 1) % args.save_every == 0 and step + 1 < total and not args.no_update:
                state = training.save_state(name=f'{args.prefix}-step{step + 1}-state').result() if args.state_every and (step + 1) % args.state_every == 0 else None
                sampler = training.save_weights_for_sampler(name=f'{args.prefix}-step{step + 1}-sampler').result()
                snapshots.append({'step': step + 1, 'state': state.path if state else None, 'sampler': sampler.path})
                (args.output / 'snapshots.json').write_text(json.dumps(snapshots, indent=2) + '\n')
        if not args.no_update:
            state = training.save_state(name=f'{args.prefix}-state').result()
            sampler = training.save_weights_for_sampler(name=f'{args.prefix}-sampler').result()
            summary = {'prefix': args.prefix, 'init_state': args.init_state, 'training_checkpoint': state.path, 'sampler_checkpoint': sampler.path, 'steps': total, 'snapshots': snapshots,
                       'production_changed': False, 'promoted': False, 'spec_sha256': sha((args.output / 'rl_spec.json').read_bytes())}
            (args.output / 'rl_summary.json').write_text(json.dumps(summary, indent=2) + '\n')
            print(json.dumps(summary, indent=2), flush=True)
    finally:
        verifiers.close()
        executor.shutdown(wait=False)


if __name__ == '__main__':
    main()
