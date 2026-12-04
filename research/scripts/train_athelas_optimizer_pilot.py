#!/usr/bin/env python3
"""Controlled optimizer ablation using the unchanged SFT renderer and schedule."""
import argparse
import hashlib
import json
from pathlib import Path
import runpy
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'scripts'), str(ROOT / 'src')]


def dimuon_service_factory(original_class, types):
    class TrainingProxy:
        def __init__(self, client): self.client = client
        def __getattr__(self, name): return getattr(self.client, name)
        def optim_step(self, parameters):
            return self.client.optim_step(types.DimuonParams(learning_rate=parameters.learning_rate,
                beta1=parameters.beta1, grad_clip_norm=parameters.grad_clip_norm))

    class FutureProxy:
        def __init__(self, future): self.future = future
        def result(self, *args, **kwargs): return TrainingProxy(self.future.result(*args, **kwargs))

    class ServiceProxy:
        def __init__(self, *args, **kwargs): self.client = original_class(*args, **kwargs)
        def __getattr__(self, name): return getattr(self.client, name)
        def create_lora_training_client(self, *args, **kwargs):
            kwargs['optimizer'] = types.DimuonOptimizerConfig()
            return FutureProxy(self.client.create_lora_training_client(*args, **kwargs))
        def create_training_client_from_state(self, *args, **kwargs):
            kwargs['optimizer'] = types.DimuonOptimizerConfig()
            return FutureProxy(self.client.create_training_client_from_state(*args, **kwargs))
        def create_training_client_from_state_with_optimizer(self, *args, **kwargs):
            return FutureProxy(self.client.create_training_client_from_state_with_optimizer(*args, **kwargs))
    return ServiceProxy


def main():
    parser = argparse.ArgumentParser(description=__doc__, add_help=False)
    parser.add_argument('--optimizer', choices=['adam', 'dimuon'], required=True)
    args, remainder = parser.parse_known_args()
    directory = Path(remainder[remainder.index('--output-dir') + 1])
    source = ROOT / 'scripts/train_sft.py'
    directory.mkdir(parents=True, exist_ok=True)
    manifest = {'optimizer': args.optimizer, 'facade_sha256': hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
        'sft_trainer_sha256': hashlib.sha256(source.read_bytes()).hexdigest()}
    path = directory / 'optimizer_manifest.json'
    if path.exists() and json.loads(path.read_text()) != manifest:
        raise ValueError('Optimizer or trainer changed; use a new experiment directory')
    path.write_text(json.dumps(manifest, indent=2))
    if args.optimizer == 'dimuon':
        import tinker
        from tinker import types
        tinker.ServiceClient = dimuon_service_factory(tinker.ServiceClient, types)
    sys.argv = [str(source), *remainder]
    runpy.run_path(str(source), run_name='__main__')


if __name__ == '__main__':
    main()
