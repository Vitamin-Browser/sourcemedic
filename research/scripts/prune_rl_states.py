"""Delete superseded full-state checkpoints of one RL run (4.4 GB each), keeping the newest state and every sampler.

  prune_rl_states.py PREFIX [--apply]       e.g. athelas-oss-source-v3-t3-rl2   (dry run unless --apply)

Only `weights/<PREFIX>-step<N>-state` training checkpoints of the account's athelas run are considered; samplers, the final `<PREFIX>-state` and other
projects' checkpoints are never listed for deletion. The newest step state is kept so that the run can be resumed.
"""
import re
import sys
from pathlib import Path

sys.path[:0] = [str(Path(__file__).resolve().parent), str(Path(__file__).resolve().parents[1])]
import tinker  # noqa: E402
import train_sft  # noqa: E402

prefix, apply = sys.argv[1], '--apply' in sys.argv
if not prefix.startswith('athelas-oss-source-v3-t3-'):
    raise SystemExit('refusing: prefix must start with athelas-oss-source-v3-t3-')
train_sft.load_api_key()
rest = tinker.ServiceClient().create_rest_client()
states = []
for c in rest.list_user_checkpoints(limit=1000).result().checkpoints:
    m = re.fullmatch(r'weights/' + re.escape(prefix) + r'-step(\d+)-state', c.checkpoint_id)
    if m and c.checkpoint_type == 'training':
        states.append((int(m.group(1)), c))
states.sort(key=lambda x: x[0])
for step, c in states[:-1]:
    print(('deleting' if apply else 'would delete'), c.checkpoint_id, round(c.size_bytes / 1e9, 1), 'GB')
    if apply:
        rest.delete_checkpoint_from_tinker_path(c.tinker_path).result()
print('kept', states[-1][1].checkpoint_id if states else None)
