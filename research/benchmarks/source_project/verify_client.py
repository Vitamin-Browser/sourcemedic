"""Python client for verify_server.mjs: a pool of persistent Node workers (plan C3)."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import queue
import subprocess

HERE = Path(__file__).resolve().parent
NODE_DEFAULT = '/tmp/sourcemedic-supported-node/node-v24.15.0-linux-x64/bin/node'


class Worker:
    def __init__(self, node=NODE_DEFAULT):
        self.process = subprocess.Popen([node, str(HERE / 'verify_server.mjs')], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, cwd=HERE.parent.parent, bufsize=1)

    def call(self, request):
        self.process.stdin.write(json.dumps(request) + '\n')
        self.process.stdin.flush()
        line = self.process.stdout.readline()
        if not line:
            raise RuntimeError('verification worker exited')
        return json.loads(line)

    def prepare(self, case_id, row, decoder_gate=None, allow_async=False, probe_pack=None, model_compiler_cache=False):
        request = {'op': 'prepare', 'id': case_id, 'row': row}
        if decoder_gate:
            request['decoderGate'] = decoder_gate
        if allow_async:
            request['allowAsync'] = True
        if probe_pack:
            request['probePack'] = probe_pack
        if model_compiler_cache:
            request['modelCompilerCache'] = True
        return self.call(request)

    def check(self, case_id, raw, feedback=True, max_tokens=None, names=False):
        return self.call({'op': 'check', 'id': case_id, 'raw': raw, 'feedback': feedback, 'maxTokens': max_tokens, 'names': names})

    def close(self):
        try:
            self.process.stdin.close()
            self.process.wait(timeout=10)
        except Exception:
            self.process.kill()


class Pool:
    """Run fn(worker, item) over items with N persistent workers; a worker that dies is replaced."""

    def __init__(self, size=8, node=NODE_DEFAULT):
        self.node, self.idle = node, queue.Queue()
        for _ in range(size):
            self.idle.put(Worker(node))
        self.size = size

    def map(self, fn, items):
        def task(item):
            worker = self.idle.get()
            try:
                return fn(worker, item)
            except Exception as error:  # restart a poisoned worker, report the failure
                worker.close()
                worker = Worker(self.node)
                return {'error': 'worker_failure: ' + str(error)[:160], 'item': item.get('id') if isinstance(item, dict) else None}
            finally:
                self.idle.put(worker)
        with ThreadPoolExecutor(max_workers=self.size) as executor:
            return list(executor.map(task, items))

    def close(self):
        while not self.idle.empty():
            self.idle.get().close()
