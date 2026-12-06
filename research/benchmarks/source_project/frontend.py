"""Optional string-array front-end for one learner prompt (plan section 15.7).

    from frontend import resolve_prompt
    user, info = resolve_prompt(user)          # user unchanged unless info['applied']

Runs `resolve_prompt.mjs` in a node subprocess. Deterministic, no model call. The resolved prompt is only used when decoder calls were resolved and the behavior-equivalence
check on the selection pools found no mismatch; any failure (missing node, timeout, bad output) returns the original prompt with `applied: False`, so the front-end can never
make a prompt worse than not using it by raising.
"""
import json
import os
import subprocess
from pathlib import Path

TOOL = Path(__file__).resolve().parent / 'resolve_prompt.mjs'
DEFAULT_NODE = os.environ.get('SOURCEMEDIC_NODE', 'node')


def resolve_prompt(user, node=None, check=True, unflatten=False, unminify=False, simplify=False, timeout=120):
    flags = ([] if check else ['--no-check']) + (['--unflatten'] if unflatten else []) + (['--unminify'] if unminify else []) + (['--simplify'] if simplify else [])
    command = [node or DEFAULT_NODE, '--max-old-space-size=2048', str(TOOL)] + flags
    try:
        done = subprocess.run(command, input=json.dumps(user), capture_output=True, text=True, timeout=timeout, check=True)
        info = json.loads(done.stdout.strip().splitlines()[-1])
    except (OSError, subprocess.SubprocessError, ValueError, IndexError) as error:
        return user, {'applied': False, 'reason': f'frontend_unavailable:{type(error).__name__}', 'calls': None, 'equivalence': None}
    resolved = info.pop('user', user)
    return (resolved if info.get('applied') else user), info
