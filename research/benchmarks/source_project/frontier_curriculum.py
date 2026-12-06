"""Idea 2 — Dynamic Frontier Curriculum for Verifier-Reward RL.

Tracks per-row EMA `(pass_rate, sp_rate)` during GRPO training and re-weights future draws toward
the high-signal `0.15 <= pass_rate <= 0.85` frontier (and rows still exhibiting structure-copying),
while down-weighting saturated easy rows (`pass_rate > 0.92`, `sp_rate < 0.05`) that otherwise
produce zero-advantage `groups_no_signal` batches.
"""
from __future__ import annotations

import random
from typing import Any, Callable


class FrontierCurriculum:
    """Online EMA difficulty tracker + frontier batch sampler for GRPO."""

    def __init__(
        self,
        pool: list[dict[str, Any]],
        base_weight: Callable[[dict[str, Any]], float],
        *,
        seed: int = 20261220,
        ema_alpha: float = 0.35,
    ) -> None:
        self.pool = list(pool)
        self.base_weights = {r["id"]: max(1e-6, float(base_weight(r))) for r in self.pool}
        self.ema_alpha = min(1.0, max(0.05, float(ema_alpha)))
        self.rng = random.Random(seed)
        self.stats: dict[str, dict[str, float]] = {}

    def multiplier(self, row_id: str) -> float:
        st = self.stats.get(row_id)
        if not st or st["seen"] < 1:
            return 1.25  # mild exploration bonus for unseen rows
        pr = st["pass_rate"]
        sp = st["sp_rate"]
        # High priority: active learning frontier where GRPO group variance is maximal!
        if 0.15 <= pr <= 0.85:
            base = 3.0
        elif pr < 0.15:
            # Very hard rows: keep moderate weight so we still learn without stalling
            base = 1.4
        elif sp >= 0.20:
            # Passing via structure-copying shortcut: keep high weight to break the shortcut!
            base = 2.6
        elif pr > 0.92 and sp < 0.05:
            # Saturated clean rows: sharply down-weight to avoid groups_no_signal waste
            base = 0.25
        else:
            base = 0.8
        return base

    def effective_weight(self, row_id: str) -> float:
        return self.base_weights[row_id] * self.multiplier(row_id)

    def update(self, row_id: str, pass_rate: float, sp_rate: float = 0.0) -> None:
        pr = min(1.0, max(0.0, float(pass_rate)))
        sp = min(1.0, max(0.0, float(sp_rate)))
        st = self.stats.get(row_id)
        if st is None:
            self.stats[row_id] = {"seen": 1.0, "pass_rate": pr, "sp_rate": sp}
        else:
            a = self.ema_alpha
            st["seen"] += 1.0
            st["pass_rate"] = (1.0 - a) * st["pass_rate"] + a * pr
            st["sp_rate"] = (1.0 - a) * st["sp_rate"] + a * sp

    def sample_batch(self, k: int) -> list[dict[str, Any]]:
        """Sample `k` distinct rows without replacement using weighted Efraimidis-Spirakis keys."""
        if k >= len(self.pool):
            return list(self.pool)
        scored = []
        for r in self.pool:
            w = self.effective_weight(r["id"])
            u = max(1e-12, self.rng.random())
            scored.append((u ** (1.0 / max(1e-9, w)), r))
        scored.sort(key=lambda x: x[0], reverse=True)
        return [r for _, r in scored[:k]]

    def summary(self) -> dict[str, Any]:
        if not self.stats:
            return {"tracked": 0, "frontier": 0, "saturated": 0, "hard": 0}
        frontier = sum(1 for s in self.stats.values() if 0.15 <= s["pass_rate"] <= 0.85)
        saturated = sum(1 for s in self.stats.values() if s["pass_rate"] > 0.92 and s["sp_rate"] < 0.05)
        hard = sum(1 for s in self.stats.values() if s["pass_rate"] < 0.15)
        return {"tracked": len(self.stats), "frontier": frontier, "saturated": saturated, "hard": hard}
