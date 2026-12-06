"""Reward, advantage and datum helpers for verifier-reward reinforcement learning on source-project units (plan section 15).

Pure functions (no network): the RL driver `research/scripts/rl_source_project.py` imports them and `tests/test_rl_reward.py` pins their behavior.

Reward design (all numbers pre-registered in plan 15.1, from one pass of the verifier on the SELECTION pools 11 and 97; the sealed pool is never used):
  * failed answer: 0.25 * (stages passed / 6), so a candidate that gets as far as the behavior stage earns more than one that fails framing;
  * accepted but formatting-only (the compiled code copied back): 0.30. Copying the input is the obvious hack of a behavior-preserving
    objective, so it earns barely more than a candidate that fails at the behavior stage (0.25) and far less than a real restoration;
  * accepted with renames: 0.30 + 0.70 * min(1, renameCoverage / 0.5), so full credit needs the same coverage the 'restored' definition needs;
  * restored units add up to 0.15 for agreement of unit, parameter and local names with the row's authored source (training rows only: the
    authored source of a development case is never an input to any optimisation);
  * optionally (structure_weight > 0, T3d onward) restored units add structure_weight * the control-flow/expression structure agreement with the authored source
    (`structure.mjs`; validated against blinded control-flow ratings, Spearman 0.80 on 40 packets, before it was used).
"""
import math

STAGES = ['framing', 'schema', 'syntax', 'linkage', 'typecheck', 'build', 'behavior']
NAME_KEYS = ('unitNameF1', 'paramF1', 'declaredSubtokenF1')
MAX_REWARD = 1.15  # with structure_weight w the maximum is 1.15 + w


def name_score(names):
    """Mean of the available name-agreement F1 values (0 when none)."""
    if not names:
        return 0.0
    values = [names[k] for k in NAME_KEYS if isinstance(names.get(k), (int, float))]
    return sum(values) / len(values) if values else 0.0


def structure_score(structure):
    """Control-flow/expression structure agreement of the answer with the row's authored source, in [0, 1] (0 when unavailable)."""
    value = structure.get('vsAuthored') if isinstance(structure, dict) else None
    return float(value) if isinstance(value, (int, float)) else 0.0


def structure_copy_excess(structure, margin=0.04):
    """How much closer the answer's structure is to the compiled code than to the authored source, beyond `margin` (0 when unavailable or not closer to compiled)."""
    if not isinstance(structure, dict):
        return 0.0
    va, vc = structure.get('vsAuthored'), structure.get('vsCompiled')
    if not isinstance(va, (int, float)) or not isinstance(vc, (int, float)):
        return 0.0
    return max(0.0, float(vc) - float(va) - margin)


def reward(check, names=None, structure=None, structure_weight=0.0, structure_copy_penalty=0.0, structure_margin=0.04, name_weight=0.15, generic_name_penalty=0.0):
    """Scalar reward of one verifier verdict, or None when the verdict is unusable (worker failure, unverifiable reference).

    structure_weight (default 0, the T3a/T3b/T3c reward) adds structure_weight * structure agreement with the authored source for restored units (plan 15.9).
    structure_copy_penalty (default 0, T4 onward) closes the rename-only-keep-minified-structure shortcut smoothly: when an answer is closer to the compiled
    structure than to the authored structure by more than structure_margin, the structure bonus ramps down to 0 over 0.10 excess and structure_copy_penalty * excess
    is deducted (floored at 0.35, strictly above formattingOnly=0.30 and behavior_fail=0.25).
    name_weight (default 0.15) scales name agreement; generic_name_penalty (default 0.0, T5 onward) deducts for excessive vague placeholder bindings
    (`genericRate > 0.35`) when authored name agreement is low (`< 0.5`). All defaults reproduce earlier rounds bit-for-bit."""
    if not isinstance(check, dict) or check.get('error') or check.get('ineligible'):
        return None
    if check.get('accepted'):
        restoration = check.get('restoration') or {}
        if restoration.get('formattingOnly'):
            return 0.30
        coverage = restoration.get('renameCoverage')
        credit = 1.0 if coverage is None else min(1.0, max(0.0, coverage) / 0.5)
        value = 0.30 + 0.70 * credit
        if check.get('restored'):
            ns = name_score(names)
            value += name_weight * ns
            if generic_name_penalty and isinstance(names, dict) and isinstance(names.get('genericRate'), (int, float)) and ns < 0.5:
                gen_excess = max(0.0, float(names['genericRate']) - 0.35)
                if gen_excess > 0.0:
                    value = max(0.35, value - generic_name_penalty * gen_excess)
            if structure_copy_penalty:
                excess = structure_copy_excess(structure, margin=structure_margin)
                copy_fraction = min(1.0, excess / 0.10)
                if structure_weight:
                    value += structure_weight * structure_score(structure) * (1.0 - copy_fraction)
                if excess > 0.0:
                    value = max(0.35, value - structure_copy_penalty * excess)
            elif structure_weight:
                value += structure_weight * structure_score(structure)
        return value
    stage = check.get('failedAt')
    passed = STAGES.index(stage) if stage in STAGES else len(STAGES) - 1
    return 0.25 * passed / (len(STAGES) - 1)


def advantages(rewards):
    """Group-centred advantages (GRPO without std scaling); None entries (unusable verdicts) get None.

    Returns None for the whole group when fewer than two usable rewards exist or every usable reward is equal: such a group carries no
    gradient signal and costs a forward/backward pass, so it is dropped.
    """
    usable = [r for r in rewards if r is not None]
    if len(usable) < 2 or max(usable) - min(usable) < 1e-9:
        return None
    mean = sum(usable) / len(usable)
    return [None if r is None else r - mean for r in rewards]


def split_chunks(items, weight, budget):
    """Greedy chunks whose summed weight stays within budget (an item above the budget gets its own chunk)."""
    chunks, current, total = [], [], 0
    for item in items:
        w = weight(item)
        if current and total + w > budget:
            chunks.append(current)
            current, total = [], 0
        current.append(item)
        total += w
    if current:
        chunks.append(current)
    return chunks


def weighted_order(items, weight, seed):
    """Deterministic weighted order without replacement (Efraimidis-Spirakis keys)."""
    import random
    rng = random.Random(seed)
    keyed = []
    for item in items:
        w = max(1e-9, weight(item))
        u = max(1e-12, rng.random())
        keyed.append((-math.log(u) / w, item))
    keyed.sort(key=lambda x: x[0])
    return [item for _, item in keyed]
