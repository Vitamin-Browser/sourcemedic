#!/usr/bin/env python3
"""Unit tests for Anti-Collapse Joint RL upgrades in `rl_v14_joint_multitask.py`."""
from __future__ import annotations

import math
import sys
import types as pytypes
from pathlib import Path

import pytest

SCRIPTS_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPTS_DIR))

import rl_v14_joint_multitask as rl14  # noqa: E402
from rl_cluster_structural import _make_grpo_datum  # noqa: E402


class _FakeChunk:
    def __init__(self, tokens: list[int]) -> None:
        self.tokens = list(tokens)


class _FakeModelInput:
    def __init__(self, chunks: list[_FakeChunk], length: int | None = None) -> None:
        self.chunks = list(chunks)
        self.length = sum(len(c.tokens) for c in self.chunks) if length is None else length


def test_compute_group_advantages_prevents_negative_sum_bombing() -> None:
    # 1 valid rollout + 2 clamped positive invalid rollouts + 1 negative invalid rollout.
    # Without balancing, clamping the 2 positive invalids leaves sum(advs) strongly negative!
    rewards = [0.60, 0.55, 0.50, -0.40]
    valid = [True, False, False, False]
    lens = [500, 500, 500, 500]
    advs, clamped, skipped = rl14._compute_group_advantages(
        rewards, valid, lens, max_tokens=3600, clamp_invalid_positive=True
    )
    assert not skipped
    assert clamped == 2
    assert advs is not None
    assert advs[0] > 0.0
    assert advs[1] == 0.0 and advs[2] == 0.0
    assert advs[3] < 0.0
    assert sum(advs) >= -1e-6, f"negative-sum bombing detected: sum={sum(advs)} advs={advs}"
    assert math.isclose(sum(advs), 0.0, abs_tol=1e-6)


def test_compute_group_advantages_preserves_valid_negatives_when_scaling_invalid_negatives() -> None:
    # 2 valid rollouts (one positive, one slightly negative) + 1 clamped invalid + 1 negative invalid.
    rewards = [0.90, 0.10, 0.50, -0.70]
    valid = [True, True, False, False]
    lens = [400, 400, 400, 400]
    advs, clamped, skipped = rl14._compute_group_advantages(
        rewards, valid, lens, max_tokens=3600, clamp_invalid_positive=True
    )
    assert not skipped
    assert clamped == 1
    assert advs is not None
    assert advs[0] > 0.0
    assert advs[1] < 0.0
    assert advs[2] == 0.0
    assert advs[3] < 0.0
    assert math.isclose(sum(advs), 0.0, abs_tol=1e-6)


def test_compute_group_advantages_skips_when_zero_positive_adv_remains() -> None:
    # Only invalid rollouts beat the mean; clamping leaves pos_sum == 0 -> must skip cleanly.
    rewards = [0.30, 0.70, 0.60, -0.40]
    valid = [True, False, False, False]
    lens = [300, 300, 300, 300]
    advs, clamped, skipped = rl14._compute_group_advantages(
        rewards, valid, lens, max_tokens=3600, clamp_invalid_positive=True
    )
    assert advs is None
    assert clamped == 2
    assert not skipped


def test_compute_group_advantages_healthy_valid_group_unchanged() -> None:
    rewards = [1.0, 0.6, 0.2, -0.2]
    valid = [True, True, True, True]
    lens = [2800, 2900, 3000, 3100]
    # Under dynamic max_tokens=3600, 3100-token completions are valid (NOT truncated at 2400).
    advs, clamped, skipped = rl14._compute_group_advantages(
        rewards, valid, lens, max_tokens=3600, clamp_invalid_positive=True
    )
    assert advs is not None
    assert clamped == 0
    assert not skipped
    assert math.isclose(sum(advs), 0.0, abs_tol=1e-5)
    assert advs[0] > advs[1] > advs[2] > advs[3]


def test_resolve_arch_max_tokens_dynamic_and_override() -> None:
    small_row = {"pre_modules": [{"id": f"mod_{i}"} for i in range(5)]}
    assert rl14._resolve_arch_max_tokens(small_row, 0) == 3600

    med_row = {
        "pre_modules": (
            [{"id": f"mod_{i}"} for i in range(30)]
            + [{"id": f"lib_{i}", "library": True} for i in range(20)]
        )
    }
    # 30 non-library modules -> 30 * 115 + 700 = 4150 (library modules ignored)
    assert rl14._resolve_arch_max_tokens(med_row, 0) == 4150

    huge_row = {"pre_modules": [{"id": f"mod_{i}"} for i in range(60)]}
    assert rl14._resolve_arch_max_tokens(huge_row, 0) == 6144

    # Explicit positive override wins
    assert rl14._resolve_arch_max_tokens(huge_row, 4096) == 4096


def test_extract_sft_completion_tokens_prefix_check() -> None:
    pmi = _FakeModelInput([_FakeChunk([10, 20, 30])])
    mi_ok = _FakeModelInput([_FakeChunk([10, 20]), _FakeChunk([30, 40, 50, 60])])
    comp, reason = rl14._extract_sft_completion_tokens(pmi, mi_ok)
    assert reason is None
    assert comp == [40, 50, 60]

    # Prefix mismatch -> skipped cleanly with reason instead of slicing corrupted tokens
    mi_bad = _FakeModelInput([_FakeChunk([10, 99, 30, 40, 50])])
    comp_bad, reason_bad = rl14._extract_sft_completion_tokens(pmi, mi_bad)
    assert comp_bad is None
    assert reason_bad == "prompt_prefix_mismatch"

    # Non-text / length mismatch -> skipped cleanly
    pmi_len_mismatch = _FakeModelInput([_FakeChunk([10, 20])], length=5)
    comp_lm, reason_lm = rl14._extract_sft_completion_tokens(pmi_len_mismatch, mi_ok)
    assert comp_lm is None
    assert reason_lm is not None and reason_lm.startswith("prompt_length_mismatch:")


def test_compute_arch_len_scale_modes() -> None:
    assert rl14._compute_arch_len_scale(1024, mode="none") == 1.0
    assert rl14._compute_arch_len_scale(1024, mode="linear", no_length_norm=True) == 1.0
    assert math.isclose(rl14._compute_arch_len_scale(512, mode="sqrt"), 1.0, abs_tol=1e-6)
    assert math.isclose(rl14._compute_arch_len_scale(2048, mode="sqrt"), 0.5, abs_tol=1e-6)
    # Linear mode on SFT / Architect datums: min(1.5, ref / tok_len)
    assert math.isclose(rl14._compute_arch_len_scale(512, mode="linear", length_norm_ref=256.0), 0.5, abs_tol=1e-6)
    assert math.isclose(rl14._compute_arch_len_scale(100, mode="linear", length_norm_ref=256.0), 1.5, abs_tol=1e-6)


def test_make_grpo_datum_applies_kl_penalty_on_sft_anchor(monkeypatch: pytest.MonkeyPatch) -> None:
    # Stub tinker_cookbook.supervised.common so this test runs fast with zero GPU/tinker deps.
    fake_common = pytypes.ModuleType("tinker_cookbook.supervised.common")

    def _fake_shift(chunks):
        toks = []
        for ch in chunks:
            toks.extend(ch.tokens)
        return _FakeModelInput([_FakeChunk(toks[:-1])]), toks[1:]

    fake_common.create_rightshifted_model_input_and_leftshifted_targets = _fake_shift
    fake_sup = pytypes.ModuleType("tinker_cookbook.supervised")
    fake_sup.common = fake_common
    fake_tc = pytypes.ModuleType("tinker_cookbook")
    fake_tc.supervised = fake_sup
    monkeypatch.setitem(sys.modules, "tinker_cookbook", fake_tc)
    monkeypatch.setitem(sys.modules, "tinker_cookbook.supervised", fake_sup)
    monkeypatch.setitem(sys.modules, "tinker_cookbook.supervised.common", fake_common)

    class _FakeTypes:
        EncodedTextChunk = _FakeChunk

        class TensorData:
            def __init__(self, data, dtype, shape) -> None:
                self.data = list(data)
                self.dtype = dtype
                self.shape = shape

        class Datum:
            def __init__(self, model_input, loss_fn_inputs) -> None:
                self.model_input = model_input
                self.loss_fn_inputs = loss_fn_inputs

    pmi = _FakeModelInput([_FakeChunk([1, 2, 3])])
    comp = [4, 5, 6]
    cur_lps = [-0.2, -0.4, -0.6]
    ref_lps = [-0.5, -0.5, -0.5]
    sft_adv = 0.25 * rl14._compute_arch_len_scale(len(comp), mode="linear", length_norm_ref=256.0)
    kl_coef = 0.05

    datum, kl_val = _make_grpo_datum(
        pmi, comp, cur_lps, sft_adv, _FakeTypes, ref_logprobs=ref_lps, kl_coef=kl_coef
    )
    assert datum is not None
    expected_kls = [pi - rf for pi, rf in zip(cur_lps, ref_lps)]
    assert math.isclose(kl_val, sum(expected_kls) / len(expected_kls), abs_tol=1e-6)
    adv_arr = datum.loss_fn_inputs["advantages"].data
    # Prompt has 3 tokens -> completion targets start at index 2.
    assert adv_arr[:2] == [0.0, 0.0]
    for i, kl_t in enumerate(expected_kls):
        assert math.isclose(adv_arr[2 + i], sft_adv - kl_coef * kl_t, abs_tol=1e-6)


def test_cli_defaults_include_arch_temperature_and_dynamic_arch_max_tokens(monkeypatch: pytest.MonkeyPatch) -> None:
    # Inspect argparse defaults without touching network or files by intercepting parse_args.
    src = Path(rl14.__file__).read_text(encoding="utf-8")
    assert '"--arch-temperature", type=float, default=0.40' in src
    assert '"--arch-max-tokens", type=int, default=0' in src
