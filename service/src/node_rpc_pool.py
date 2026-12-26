#!/usr/bin/env python3
"""A thread-safe pool of warm `src/ast_rpc_daemon.mjs` workers: one Node process per worker,
so a call costs a line of JSON instead of a Node start.
"""

from __future__ import annotations

import atexit
from collections import deque
import json
import os
from pathlib import Path
import queue
import subprocess
import threading
import time
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
DAEMON_SCRIPT = ROOT / "src" / "ast_rpc_daemon.mjs"


def _node_max_old_space_mb() -> int:
    raw = os.environ.get("SOURCEMEDIC_NODE_MAX_MB", "").strip()
    if raw:
        try:
            return max(128, int(raw))
        except ValueError:
            pass
    return 512


def _default_pool_size(requested: int | None = None) -> int:
    raw = os.environ.get("SOURCEMEDIC_RPC_WORKERS", "").strip()
    if raw:
        try:
            return max(1, int(raw))
        except ValueError:
            pass
    return max(1, int(requested)) if requested is not None else 3


class _RpcWorker:
    def __init__(self) -> None:
        self._next_id = 1
        self._proc = None

    def _spawn(self) -> None:
        cmd = ["node", f"--max-old-space-size={_node_max_old_space_mb()}", str(DAEMON_SCRIPT)]
        proc = subprocess.Popen(
            cmd,
            cwd=str(ROOT),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
        )
        requests = queue.Queue()
        errors = deque(maxlen=8)
        self._proc = proc
        self._requests = requests
        self._errors = errors

        def exchange_lines() -> None:
            assert proc.stdin is not None and proc.stdout is not None
            try:
                while (job := requests.get()) is not None:
                    payload, reply = job
                    try:
                        proc.stdin.write(payload + "\n")
                        proc.stdin.flush()
                        line = proc.stdout.readline()
                        reply.put(line if line else RuntimeError("RPC worker closed its output"))
                    except (OSError, ValueError) as error:
                        reply.put(error)
                        return
            finally:
                proc.stdin.close()
                proc.stdout.close()

        def drain_errors() -> None:
            assert proc.stderr is not None
            with proc.stderr:
                for line in proc.stderr:
                    errors.append(line.rstrip()[-500:])

        threading.Thread(target=exchange_lines, name="ast-rpc-io", daemon=True).start()
        threading.Thread(target=drain_errors, name="ast-rpc-stderr", daemon=True).start()

    def call(self, method: str, params: dict[str, Any], timeout: float) -> dict[str, Any]:
        if self._proc is None or self._proc.poll() is not None:
            self.close()
            self._spawn()
        request_id = self._next_id
        self._next_id += 1
        payload = json.dumps({"id": request_id, "method": method, "params": params}, ensure_ascii=False)
        try:
            payload.encode("utf-8")
        except UnicodeEncodeError:
            payload = json.dumps({"id": request_id, "method": method, "params": params}, ensure_ascii=True)
        reply = queue.Queue(maxsize=1)
        self._requests.put((payload, reply))
        try:
            line = reply.get(timeout=max(0.0, timeout))
            if isinstance(line, Exception):
                raise line
            response = json.loads(line)
            if response.get("id") != request_id:
                raise RuntimeError("Mismatched AST worker response ID")
        except (queue.Empty, OSError, ValueError, RuntimeError) as error:
            detail = "\n".join(self._errors.copy())
            self.close()
            if isinstance(error, queue.Empty):
                raise TimeoutError(f"AST RPC {method!r} timed out" + (f": {detail}" if detail else "")) from error
            raise RuntimeError(f"AST RPC {method!r} failed: {error}" + (f"\n{detail}" if detail else "")) from error
        if not response.get("ok"):
            raise RuntimeError(response.get("error", "rpc_failed"))
        return response["result"]

    def close(self) -> None:
        proc, self._proc = self._proc, None
        if proc is None:
            return
        self._requests.put(None)
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=1)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


class NodeRpcPool:
    """Thread-safe pool of warm `ast_rpc_daemon.mjs` workers."""

    def __init__(self, size: int = 4, timeout: float = 120.0) -> None:
        if timeout <= 0:
            raise ValueError("RPC timeout must be positive")
        self._timeout = timeout
        self._pool: queue.Queue[_RpcWorker] = queue.Queue()
        self._workers: list[_RpcWorker] = []
        for _ in range(max(1, int(size))):
            w = _RpcWorker()
            self._workers.append(w)
            self._pool.put(w)
        atexit.register(self.close)

    def call(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        deadline = time.monotonic() + self._timeout
        try:
            worker = self._pool.get(timeout=self._timeout)
        except queue.Empty as error:
            raise TimeoutError(f"No AST worker became available for {method!r}") from error
        try:
            return worker.call(method, params, deadline - time.monotonic())
        finally:
            self._pool.put(worker)

    def close(self) -> None:
        for w in self._workers:
            w.close()
        self._workers.clear()


_GLOBAL_POOL: NodeRpcPool | None = None
_GLOBAL_LOCK = threading.Lock()


def get_rpc_pool(size: int | None = None) -> NodeRpcPool:
    global _GLOBAL_POOL
    with _GLOBAL_LOCK:
        if _GLOBAL_POOL is None:
            _GLOBAL_POOL = NodeRpcPool(size=_default_pool_size(size))
        return _GLOBAL_POOL
