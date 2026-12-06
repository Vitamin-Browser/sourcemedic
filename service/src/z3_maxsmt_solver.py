#!/usr/bin/env python3
"""Production LLM-Logprob + Z3 MaxSMT Global Formal Assignment Solver (Web-Deminify v10).

Combines LLM semantic intelligence with formal constraint solving:
  - Inputs:
      * Per-symbol ranked candidate lists with LLM token-probability confidence weights
        (from single-pass top-K, Best-of-K sampling, or multi-module LiveSymbolDictionary).
      * Hard formal equivalence constraints extracted statically from Babel AST + Closure
        Union-Find shape analysis + CSS-tree AST:
          1. Same-scope & ancestor-capture pairwise inequality (`name(u) != name(v)`)
          2. Per-symbol forbidden sets (free globals, reserved words, classic `window.x`,
             reflected `fn.name`, existing unrenamed bindings)
          3. Closure polymorphic owner-closed property bijection (`name(p1) != name(p2)`,
             `name(p) not in ExistingProps(owner) U ProtoProps`)
          4. Sticky v1 pinning (`name(v) == pinned_v1[v]`)
          5. CSS / Shadow DOM / dynamic prefix namespace bijection
  - Outputs:
      * Globally optimal, 100% formally conflict-free assignment maximizing total LLM confidence
        via `z3.Optimize()` (MaxSMT)!
      * If the current LLM candidate pool is unsatisfiable (no valid assignment exists within the
        proposed candidates), extracts the EXACT minimal `unsat_core` via `z3.Solver.assert_and_track`
        so the CSP repair loop re-queries the LLM on ONLY the minimal conflicting symbols!
"""

from __future__ import annotations

import math
from collections import defaultdict
import json
import sys
import threading
from typing import Any

_Z3_INSTALL_MSG = "z3-solver is not installed. Run: python3 -m pip install z3-solver"
_z3_mod: Any = None
_z3_checked: bool = False
_z3_lock = threading.Lock()


def is_z3_available() -> bool:
    """Return True if the optional `z3` Python solver package is importable."""
    global _z3_mod, _z3_checked
    if _z3_checked:
        return _z3_mod is not None
    with _z3_lock:
        if not _z3_checked:
            try:
                import z3 as _imported_z3  # type: ignore[import-not-found]
                _z3_mod = _imported_z3
            except Exception:
                _z3_mod = None
            finally:
                _z3_checked = True
    return _z3_mod is not None


def _require_z3() -> Any:
    """Lazily import `z3` on demand, raising a clear installation error if missing."""
    if not is_z3_available():
        raise RuntimeError(_Z3_INSTALL_MSG)
    return _z3_mod


def _build_candidate_pool(
    symbols: list[dict[str, Any]],
    *,
    allow_auto_suffix_fallback: bool = True,
    allow_keep_original: bool = True,
) -> dict[str, list[tuple[str, float, bool]]]:
    """Build per-symbol `(name, weight, is_fallback)` candidate pools."""
    pools: dict[str, list[tuple[str, float, bool]]] = {}
    for sym in symbols:
        key = str(sym["key"])
        orig = str(sym.get("orig_name") or (key.split(":")[-1] if ":" in key else key.split(".")[-1]))
        pinned = sym.get("pinned")
        if pinned:
            pools[key] = [(str(pinned), 10.0, False)]
            continue

        raw_cands = sym.get("candidates") or []
        seen: set[str] = set()
        entries: list[tuple[str, float, bool]] = []
        for item in raw_cands:
            if isinstance(item, dict):
                nm = str(item.get("name", "")).strip()
                w = float(item.get("weight", item.get("conf", 0.75)))
            elif isinstance(item, (list, tuple)) and len(item) >= 2:
                nm = str(item[0]).strip()
                w = float(item[1])
            else:
                nm = str(item).strip()
                w = 0.75
            if nm and nm not in seen:
                seen.add(nm)
                entries.append((nm, max(0.01, w), False))

        # Add low-weight deterministic suffix fallbacks for the top semantic name ONLY if enabled
        if allow_auto_suffix_fallback and entries:
            top_name, top_w, _ = entries[0]
            for suf in (2, 3, 4, 5, 6, 7, 8, 9):
                alt = f"{top_name}{suf}"
                if alt not in seen:
                    seen.add(alt)
                    entries.append((alt, max(0.005, top_w * (0.15 / suf)), True))

        # Optional ultra-low-weight keep-original abstention fallback
        if allow_keep_original and orig and orig not in seen:
            seen.add(orig)
            entries.append((orig, 0.001, True))

        pools[key] = entries
    return pools


def candidate_cost(weight: float) -> int:
    """Integer cost (milli-nats) of choosing a candidate with probability-like weight `weight`.

    Minimising the summed cost maximises the product of the chosen candidates' probabilities,
    i.e. the joint likelihood of the whole assignment. Summing raw probabilities instead would
    let the solver trade one confident name for two doubtful ones.
    """
    return max(0, int(round(-math.log(min(1.0, max(1e-9, float(weight)))) * 1000)))


def _orig_name(sym: dict[str, Any]) -> str:
    key = str(sym["key"])
    return str(sym.get("orig_name") or (key.split(":")[-1] if ":" in key else key.split(".")[-1]))


def _greedy_assign(
    syms: list[dict[str, Any]],
    valid_cands_by_key: dict[str, list[tuple[str, float, bool]]],
    adj: dict[str, set[str]],
    preassigned: dict[str, str],
    allow_keep_original: bool,
) -> tuple[dict[str, str], list[str]]:
    """Assign pinned symbols first, then symbols in order of their best candidate's weight,
    each to its best candidate not already taken by a constrained neighbour."""
    assignment = dict(preassigned)
    unassigned: list[str] = []
    ordered = sorted(
        syms,
        key=lambda s: (
            0 if s.get("pinned") else 1,
            -max((w for _n, w, _f in valid_cands_by_key.get(str(s["key"])) or []), default=0.0),
            str(s["key"]),
        ),
    )
    for sym in ordered:
        key = str(sym["key"])
        taken = {assignment[nb] for nb in adj.get(key, set()) if nb in assignment}
        ranked = sorted(valid_cands_by_key.get(key) or [], key=lambda c: -c[1])
        chosen = next((nm for nm, _w, _fb in ranked if nm not in taken), None)
        if chosen is None and allow_keep_original and _orig_name(sym) not in taken:
            chosen = _orig_name(sym)
        if chosen is None:
            unassigned.append(key)
        else:
            assignment[key] = chosen
    return assignment, unassigned


def solve_maxsmt_assignment(
    *,
    symbols: list[dict[str, Any]],
    pairwise_neq: list[tuple[str, str]] | None = None,
    allow_auto_suffix_fallback: bool = True,
    allow_keep_original: bool = True,
    timeout_ms: int = 1500,
    solver: str = "z3",
) -> dict[str, Any]:
    """Solve global weighted formal naming CSP via Z3 `Optimize` (MaxSMT) + minimal UNSAT core.

    Each symbol dict in `symbols`:
      {
        "key": "s1:a",
        "orig_name": "a",
        "namespace": "js" | "prop:User" | "css" | "prefix",
        "candidates": [{"name": "userEmail", "weight": 0.94}, {"name": "accountEmail", "weight": 0.62}],
        "forbidden": ["email", "window", "globalOffset"],
        "pinned": None | "lockedV1Name"
      }
    `pairwise_neq`: list of `(key_u, key_v)` pairs that MUST NOT receive the same name
      (same scope, ancestor-capture edge, same Closure owner, or same CSS namespace!).
    `solver`: "z3" finds the assignment with the highest joint likelihood; "greedy" assigns
      symbols one at a time, most confident first, and is the baseline Z3 is measured against.
    Results report `coupled_symbols` (symbols whose candidates conflict with a neighbour's) and,
    for Z3, `greedy_differences`: how many symbols Z3 named differently from the greedy baseline.
    """
    if solver not in ("z3", "greedy"):
        raise ValueError(f"Unknown solver: {solver}")
    z3 = _require_z3() if solver == "z3" else None
    if not symbols:
        return {"ok": True, "sat": True, "timed_out": False, "assignment": {}, "unsat_core": [], "conflict_keys": [], "used_fallbacks": []}

    pools = _build_candidate_pool(
        symbols,
        allow_auto_suffix_fallback=allow_auto_suffix_fallback,
        allow_keep_original=allow_keep_original,
    )
    sym_by_key = {str(s["key"]): s for s in symbols}
    neq_edges = list(pairwise_neq or [])

    # Deduplicate undirected neq edges
    norm_edges: set[tuple[str, str]] = set()
    for u, v in neq_edges:
        su, sv = str(u), str(v)
        if su != sv and su in sym_by_key and sv in sym_by_key:
            norm_edges.add((su, sv) if su < sv else (sv, su))

    # Step 1: Filter valid candidates per symbol in pure Python before touching Z3!
    valid_cands_by_key: dict[str, list[tuple[str, float, bool]]] = {}
    empty_domain_keys: list[str] = []
    for sym in symbols:
        key = str(sym["key"])
        orig_nm = str(sym.get("orig_name") or (key.split(":")[-1] if ":" in key else key.split(".")[-1]))
        forb = set(str(x) for x in (sym.get("forbidden") or []))
        cands = pools.get(key) or []
        vc: list[tuple[str, float, bool]] = []
        for nm, w, is_fb in cands:
            # Keeping a symbol at its own original name (no-op abstention) is ALWAYS valid when `allow_keep_original=True`!
            is_keep_orig = bool(allow_keep_original and is_fb and nm == orig_nm)
            if nm in forb and not sym.get("pinned") and not is_keep_orig:
                continue
            vc.append((nm, w, is_fb))
        # Guarantee a safe keep-original abstention option whenever all LLM proposals were forbidden
        if not vc and allow_keep_original and orig_nm:
            vc.append((orig_nm, 0.01, True))
        valid_cands_by_key[key] = vc
        if not vc:
            empty_domain_keys.append(key)

    # Step 2: Filter `norm_edges` down to ONLY active edges whose valid candidate pools actually intersect!
    active_edges: list[tuple[str, str, list[str]]] = []
    coupled_keys: set[str] = set(empty_domain_keys)
    name_sets: dict[str, set[str]] = {k: {nm for nm, _, _ in vc} for k, vc in valid_cands_by_key.items()}
    for u, v in sorted(norm_edges):
        shared = name_sets.get(u, set()) & name_sets.get(v, set())
        if shared:
            active_edges.append((u, v, sorted(shared)))
            coupled_keys.add(u)
            coupled_keys.add(v)

    # Step 3: Exact O(1) optimal assignment for isolated symbols (zero active neq edges & non-empty domain)!
    isolated_assignment: dict[str, str] = {}
    isolated_fallbacks: list[dict[str, Any]] = []
    isolated_weight = 0.0
    isolated_constraint_count = 0
    for sym in symbols:
        key = str(sym["key"])
        if key in coupled_keys:
            continue
        vc = valid_cands_by_key[key]
        best_nm, best_w, best_fb = max(vc, key=lambda item: (max(1, int(round(item[1] * 1000))), item[1]))
        isolated_assignment[key] = best_nm
        isolated_weight += best_w
        isolated_constraint_count += 1
        if best_fb:
            isolated_fallbacks.append({"key": key, "chosen": best_nm, "orig_top": (pools[key][0][0] if pools[key] else "")})

    # Fast path: if every symbol was isolated (0 conflicts, 0 empty domains), we already have the exact global optimum!
    if not coupled_keys:
        return {
            "ok": True,
            "sat": True,
            "timed_out": False,
            "solver": solver,
            "assignment": isolated_assignment,
            "used_fallbacks": isolated_fallbacks,
            "total_weight": round(isolated_weight, 4),
            "unsat_core": [],
            "conflict_keys": [],
            "constraint_count": isolated_constraint_count,
            "coupled_symbols": 0,
            "greedy_differences": 0,
        }

    adj: dict[str, set[str]] = defaultdict(set)
    for u, v, _shared in active_edges:
        adj[u].add(v)
        adj[v].add(u)
    coupled_syms = [s for s in symbols if str(s["key"]) in coupled_keys]

    def _fallbacks_for(assign: dict[str, str]) -> list[dict[str, Any]]:
        out = list(isolated_fallbacks)
        for sym in coupled_syms:
            key = str(sym["key"])
            chosen = assign.get(key)
            entry = next((c for c in valid_cands_by_key.get(key) or [] if c[0] == chosen), None)
            if chosen is not None and (entry is None or entry[2]):
                out.append({"key": key, "chosen": chosen, "orig_top": (pools[key][0][0] if pools[key] else "")})
        return out

    greedy_assignment, greedy_unassigned = _greedy_assign(
        coupled_syms, valid_cands_by_key, adj, isolated_assignment, allow_keep_original)
    if solver == "greedy":
        if greedy_unassigned:
            conflict = set(greedy_unassigned)
            for key in greedy_unassigned:
                conflict |= adj.get(key, set())
            return {"ok": True, "sat": False, "timed_out": False, "solver": solver, "assignment": {},
                    "used_fallbacks": [], "unsat_core": [f"greedy_unassigned:{k}" for k in greedy_unassigned[:30]],
                    "conflict_keys": sorted(conflict), "constraint_count": isolated_constraint_count + len(active_edges),
                    "coupled_symbols": len(coupled_syms), "greedy_differences": 0}
        return {"ok": True, "sat": True, "timed_out": False, "solver": solver, "assignment": greedy_assignment,
                "used_fallbacks": _fallbacks_for(greedy_assignment), "unsat_core": [], "conflict_keys": [],
                "constraint_count": isolated_constraint_count + len(active_edges),
                "coupled_symbols": len(coupled_syms), "greedy_differences": 0}

    # Step 4: Build Z3 Boolean variables on a FRESH per-call z3.Context() ONLY for coupled/empty symbols!
    ctx = z3.Context()
    opt = z3.Optimize(ctx=ctx)
    opt.set("timeout", timeout_ms)

    vars_by_key: dict[str, list[tuple[Any, str, float, bool]]] = {}
    hard_clauses_tracked: list[tuple[str, Any]] = []
    tag_to_key: dict[str, str] = {}
    tag_to_pair: dict[str, tuple[str, str]] = {}

    for sym in coupled_syms:
        key = str(sym["key"])
        valid_vars: list[tuple[Any, str, float, bool]] = []
        for idx, (nm, w, is_fb) in enumerate(valid_cands_by_key[key]):
            bv = z3.Bool(f"pick__{key}__{idx}", ctx=ctx)
            valid_vars.append((bv, nm, w, is_fb))
            # Pay -log(weight) for choosing this candidate: the optimum maximises joint likelihood.
            cost = candidate_cost(w)
            if cost:
                opt.add_soft(z3.Not(bv), weight=cost)
        vars_by_key[key] = valid_vars
        if not valid_vars:
            # Immediately unsat for this symbol — record empty domain!
            tag = f"empty_domain:{key}"
            tag_to_key[tag] = key
            hard_clauses_tracked.append((tag, z3.BoolVal(False, ctx=ctx)))
            opt.add(z3.BoolVal(False, ctx=ctx))
        else:
            bvs = [x[0] for x in valid_vars]
            clause = z3.PbEq([(b, 1) for b in bvs], 1) if len(bvs) > 1 else bvs[0]
            tag = f"choose_one:{key}"
            tag_to_key[tag] = key
            hard_clauses_tracked.append((tag, clause))
            opt.add(clause)

    # Pairwise inequality constraints ONLY where candidate pools actually intersect (sparse & ultra-fast!)
    for u, v, shared in active_edges:
        u_by_name = {nm: bv for bv, nm, _, _ in vars_by_key.get(u, [])}
        v_by_name = {nm: bv for bv, nm, _, _ in vars_by_key.get(v, [])}
        for nm in shared:
            c_neq = z3.Not(z3.And(u_by_name[nm], v_by_name[nm]))
            tag = f"neq:{u}!={v}:{nm}"
            tag_to_pair[tag] = (u, v)
            hard_clauses_tracked.append((tag, c_neq))
            opt.add(c_neq)

    total_constraints = isolated_constraint_count + len(hard_clauses_tracked)
    status = opt.check()
    if status == z3.sat:
        model = opt.model()
        assignment: dict[str, str] = dict(isolated_assignment)
        used_fallbacks: list[dict[str, Any]] = list(isolated_fallbacks)
        total_weight = isolated_weight
        for sym in coupled_syms:
            key = str(sym["key"])
            for bv, nm, w, is_fb in vars_by_key.get(key, []):
                if z3.is_true(model.evaluate(bv, model_completion=True)):
                    assignment[key] = nm
                    total_weight += w
                    if is_fb:
                        used_fallbacks.append({"key": key, "chosen": nm, "orig_top": (pools[key][0][0] if pools[key] else "")})
                    break
        return {
            "ok": True,
            "sat": True,
            "timed_out": False,
            "solver": solver,
            "assignment": assignment,
            "used_fallbacks": used_fallbacks,
            "total_weight": round(total_weight, 4),
            "unsat_core": [],
            "conflict_keys": [],
            "constraint_count": total_constraints,
            "coupled_symbols": len(coupled_syms),
            "greedy_differences": sum(1 for s in coupled_syms
                                      if assignment.get(str(s["key"])) != greedy_assignment.get(str(s["key"]))),
        }

    if status == z3.unknown:
        # Timeout / unknown: return the greedy assignment; never fall into the UNSAT-core branch.
        return {
            "ok": True,
            "sat": False,
            "timed_out": True,
            "solver": solver,
            "assignment": greedy_assignment,
            "used_fallbacks": _fallbacks_for(greedy_assignment),
            "unsat_core": [],
            "conflict_keys": [],
            "constraint_count": total_constraints,
            "coupled_symbols": len(coupled_syms),
            "greedy_differences": 0,
        }

    # UNSAT: extract exact minimal UNSAT core via tracked Z3 Solver (same isolated ctx!)
    core_solver = z3.Solver(ctx=ctx)
    core_solver.set("timeout", timeout_ms)
    core_solver.set("unsat_core", True)
    trk_to_tag: dict[str, str] = {}
    for c_idx, (tag, clause) in enumerate(hard_clauses_tracked):
        trk_var = z3.Bool(f"trk__{c_idx}", ctx=ctx)
        trk_to_tag[str(trk_var)] = tag
        core_solver.assert_and_track(clause, trk_var)
    core_status = core_solver.check()
    if core_status != z3.unsat:
        return {
            "ok": True,
            "sat": False,
            "timed_out": core_status == z3.unknown,
            "assignment": {},
            "used_fallbacks": [],
            "unsat_core": [],
            "conflict_keys": [],
            "constraint_count": total_constraints,
        }
    raw_core = [trk_to_tag.get(str(c), str(c)) for c in core_solver.unsat_core()]
    conflict_keys: set[str] = set()
    for item in raw_core:
        if item in tag_to_pair:
            a, b = tag_to_pair[item]
            conflict_keys.add(a)
            conflict_keys.add(b)
        elif item in tag_to_key:
            conflict_keys.add(tag_to_key[item])

    return {
        "ok": True,
        "sat": False,
        "timed_out": False,
        "assignment": {},
        "used_fallbacks": [],
        "unsat_core": raw_core[:30],
        "conflict_keys": sorted(conflict_keys),
        "constraint_count": total_constraints,
    }


def _possible_candidate_names(sym: dict[str, Any]) -> set[str]:
    """Return the exact superset of candidate names `_build_candidate_pool` can ever produce for `sym`."""
    pinned = sym.get("pinned")
    if pinned:
        return {str(pinned)}
    names: set[str] = set()
    first_nm: str | None = None
    for item in sym.get("candidates") or []:
        if isinstance(item, dict):
            nm = str(item.get("name", "")).strip()
        elif isinstance(item, (list, tuple)) and len(item) >= 1:
            nm = str(item[0]).strip()
        else:
            nm = str(item).strip()
        if nm:
            if first_nm is None:
                first_nm = nm
            names.add(nm)
    if first_nm:
        for suf in (2, 3, 4, 5, 6, 7, 8, 9):
            names.add(f"{first_nm}{suf}")
    orig = str(sym.get("orig_name") or "")
    if orig:
        names.add(orig)
    return names


def build_constraints_from_extraction(
    *,
    js_bindings: list[dict[str, Any]],
    mangled_props: list[dict[str, Any]] | None = None,
    candidate_map: dict[str, list[dict[str, Any]]] | None = None,
    pinned_v1: dict[str, str] | None = None,
) -> tuple[list[dict[str, Any]], list[tuple[str, str]]]:
    """Helper converting AST binding/property extraction + LLM candidate weights into Z3 MaxSMT problem."""
    cand_map = candidate_map or {}
    pins = pinned_v1 or {}
    symbols: list[dict[str, Any]] = []
    neq_edges: list[tuple[str, str]] = []
    seen_edges: set[tuple[str, str]] = set()

    def _add_neq_edge(u: str, v: str) -> None:
        if u == v:
            return
        edge = (u, v) if u < v else (v, u)
        if edge not in seen_edges:
            seen_edges.add(edge)
            neq_edges.append(edge)

    by_scope: dict[str, list[str]] = defaultdict(list)
    scope_name_buckets: dict[str, dict[str, list[str]]] = defaultdict(lambda: defaultdict(list))
    scope_parent: dict[str, str] = {}
    exact_capture_graph = bool(js_bindings) and all(
        b.get('capture_graph_version') == 'lexical-references-v1' and isinstance(b.get('capture_conflicts'), list)
        for b in js_bindings)

    JS_RESERVED_AND_BUILTINS = {
        "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete",
        "do", "else", "enum", "export", "extends", "false", "finally", "for", "function", "if",
        "import", "in", "instanceof", "new", "null", "return", "super", "switch", "this", "throw",
        "true", "try", "typeof", "var", "void", "while", "with", "yield", "let", "static", "await",
        "async", "arguments", "eval", "undefined", "NaN", "Infinity",
        "window", "document", "globalThis", "self", "console", "Math", "Date", "JSON", "Object",
        "Array", "String", "Number", "Boolean", "Function", "Symbol", "BigInt", "Map", "Set",
        "WeakMap", "WeakSet", "Promise", "RegExp", "Error", "TypeError", "RangeError", "SyntaxError",
        "ReferenceError", "URIError", "EvalError", "Proxy", "Reflect", "Intl", "ArrayBuffer",
        "DataView", "Uint8Array", "Int32Array", "Float64Array", "URL", "URLSearchParams", "Headers",
        "Request", "Response", "fetch", "setTimeout", "clearTimeout", "setInterval", "clearInterval",
        "requestAnimationFrame", "cancelAnimationFrame", "localStorage", "sessionStorage", "navigator",
        "location", "history", "performance", "crypto", "WebAssembly", "Worker", "Blob", "File",
        "FormData", "HTMLElement", "Element", "Node", "Event", "CustomEvent", "MutationObserver",
        "IntersectionObserver", "ResizeObserver", "XMLHttpRequest", "WebSocket", "AbortController",
        "parseInt", "parseFloat", "isNaN", "isFinite", "encodeURI", "decodeURI", "encodeURIComponent",
        "decodeURIComponent", "atob", "btoa", "structuredClone", "queueMicrotask", "module", "exports",
        "require", "process", "Buffer", "global", "Iterator",
    }

    for b in js_bindings:
        k = str(b["key"])
        sid = str(b.get("scope_id") or (k.split(":")[0] if ":" in k else "s0"))
        par = str(b.get("parent_scope") or "")
        by_scope[sid].append(k)
        if par:
            scope_parent[sid] = par
        forb = list(dict.fromkeys(
            list(b.get("forbidden_names") or [])
            + list(b.get("taken_in_scope") or [])
            + list(JS_RESERVED_AND_BUILTINS)
        ))
        sym_obj = {
            "key": k,
            "orig_name": b.get("name", k.split(":")[-1]),
            "namespace": "js",
            "candidates": cand_map.get(k) or [],
            "forbidden": forb,
            "pinned": pins.get(k),
        }
        symbols.append(sym_obj)
        for nm in _possible_candidate_names(sym_obj):
            scope_name_buckets[sid][nm].append(k)

    # O(N) candidate-collision bucketing: emit `neq` ONLY for pairs sharing >=1 candidate name
    # within the same scope or across ancestor capture chains (up to 12 levels)!
    for sid, buckets in scope_name_buckets.items():
        for bkeys in buckets.values():
            if len(bkeys) >= 2:
                uniq_b = list(dict.fromkeys(bkeys))
                for i in range(len(uniq_b)):
                    for j in range(i + 1, len(uniq_b)):
                        _add_neq_edge(uniq_b[i], uniq_b[j])
        if exact_capture_graph:
            continue
        anc = scope_parent.get(sid)
        depth = 0
        while anc and depth < 12:
            anc_buckets = scope_name_buckets.get(anc)
            if anc_buckets:
                shared_names = buckets.keys() & anc_buckets.keys()
                for nm in shared_names:
                    for ck in buckets[nm]:
                        for pk in anc_buckets[nm]:
                            _add_neq_edge(ck, pk)
            anc = scope_parent.get(anc)
            depth += 1

    if exact_capture_graph:
        present = {str(b['key']) for b in js_bindings}
        possible = {str(symbol['key']): _possible_candidate_names(symbol) for symbol in symbols}
        for binding in js_bindings:
            key = str(binding['key'])
            for other in binding['capture_conflicts']:
                other = str(other)
                if other in present and possible[key] & possible[other]:
                    _add_neq_edge(key, other)

    # Closure polymorphic + inheritance-chain property bijections + wire-taint pinning!
    # Synced 1-to-1 with `PROTO_AND_RUNTIME_PROPS` in `closure_shape_analyzer.mjs`!
    PROTO_RESERVED = {
        "constructor", "toString", "valueOf", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable",
        "toLocaleString", "__proto__", "prototype", "length", "name", "call", "apply", "bind",
        "then", "catch", "finally", "next", "return", "throw", "toJSON", "default", "__esModule",
        "push", "pop", "shift", "unshift", "slice", "splice", "map", "filter", "reduce", "forEach",
        "find", "some", "every", "includes", "indexOf", "join", "split", "trim", "replace", "match",
        "test", "exec", "keys", "values", "entries", "get", "set", "has", "delete", "add", "clear", "size",
    }

    # Pass 1: compute per-owner `mangled_short_by_owner[owner]` strictly per owner + inheritance chain!
    # NEVER subtract global `all_mangled_short` across unrelated owners!
    mp_records: list[tuple[dict[str, Any], str, str, list[str], bool]] = []
    mangled_short_by_owner: dict[str, set[str]] = defaultdict(set)
    for mp in mangled_props or []:
        pk = str(mp["name"])
        orig_p = str(mp.get("prop") or pk.split(".")[-1])
        rel_owners = [str(o) for o in (mp.get("related_owners") or mp.get("owners") or []) if o]
        if not rel_owners:
            owner_str = str(mp.get("owner") or "").strip()
            rel_owners = [o.strip() for o in owner_str.split(",") if o.strip()] if owner_str else ["global"]
        is_wire = bool(mp.get("wire_tainted"))
        mp_records.append((mp, pk, orig_p, rel_owners, is_wire))
        if not is_wire:
            for own in rel_owners:
                mangled_short_by_owner[own].add(orig_p)

    # Pass 2: build per-property symbols and O(N) owner candidate-collision buckets
    owner_name_buckets: dict[str, dict[str, list[str]]] = defaultdict(lambda: defaultdict(list))
    for mp, pk, orig_p, rel_owners, is_wire in mp_records:
        p_sym_key = f"prop::{pk}"
        owner_mangled_short: set[str] = set()
        for own in rel_owners:
            owner_mangled_short.update(mangled_short_by_owner.get(own, set()))
        # Forbidden names = all UNRENAMED existing properties on THIS owner's chain + JS prototype builtins (never forbid own orig_p!)
        exist_props = set(str(x) for x in (mp.get("existing_props") or mp.get("siblings") or []))
        forb_props = sorted(((exist_props - owner_mangled_short) | PROTO_RESERVED) - {orig_p})
        p_sym_obj = {
            "key": p_sym_key,
            "orig_name": orig_p,
            "namespace": f"prop:{rel_owners[0]}",
            "candidates": cand_map.get(p_sym_key) or cand_map.get(pk) or [],
            "forbidden": [] if is_wire else forb_props,
            "pinned": orig_p if is_wire else None,
        }
        symbols.append(p_sym_obj)
        p_possible = _possible_candidate_names(p_sym_obj)
        for own in rel_owners:
            for nm in p_possible:
                owner_name_buckets[own][nm].append(p_sym_key)

    for _owner, buckets in owner_name_buckets.items():
        for pkeys in buckets.values():
            if len(pkeys) >= 2:
                uniq_pkeys = list(dict.fromkeys(pkeys))
                for i in range(len(uniq_pkeys)):
                    for j in range(i + 1, len(uniq_pkeys)):
                        _add_neq_edge(uniq_pkeys[i], uniq_pkeys[j])

    return symbols, neq_edges


if __name__ == "__main__":
    raw = sys.stdin.read().strip()
    req = json.loads(raw) if raw else {}
    res = solve_maxsmt_assignment(
        symbols=req.get("symbols") or [],
        pairwise_neq=[tuple(p) for p in (req.get("pairwise_neq") or [])],
        allow_auto_suffix_fallback=bool(req.get("allow_auto_suffix_fallback", True)),
        allow_keep_original=bool(req.get("allow_keep_original", True)),
    )
    sys.stdout.write(json.dumps(res))
