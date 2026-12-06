"""Sampling with token log-probabilities and temperature, for failure mining, repair data and calibration (H5b).

`SourceSampler` (research/source_reconstruction.py) is greedy and returns text only; it is left untouched
(its hash is part of recorded run specifications). This subclass adds n-sample temperature sampling and the
per-token log-probabilities of the sampled tokens, plus the confidence features derived from them.
"""
import math
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / 'research'))
sys.path.insert(0, str(ROOT / 'research/scripts'))
from source_reconstruction import SourceSampler  # noqa: E402

NAME_FIELD = re.compile(r'"suggested_name"\s*:\s*"((?:[^"\\]|\\.)*)"')
SOURCE_FIELD = re.compile(r'"source"\s*:\s*"')


class ConfidenceSampler(SourceSampler):
    def __init__(self, checkpoint='base', max_tokens=8192):
        super().__init__(checkpoint, max_tokens)
        from tinker_cookbook.tokenizer_utils import get_tokenizer
        from train_sft import DEFAULT_MODEL
        self.tokenizer = get_tokenizer(DEFAULT_MODEL)

    def sample_many(self, messages, n=1, temperature=0.0, top_p=1.0, max_tokens=None):
        from tinker import types
        prompt = self.renderer.build_generation_prompt(messages, effort=0)
        params = types.SamplingParams(max_tokens=max_tokens or self.max_tokens, temperature=temperature, top_p=top_p, stop=self.renderer.get_stop_sequences())
        result = self.sampler.sample(prompt=prompt, num_samples=n, sampling_params=params).result(timeout=420)
        out = []
        for sequence in result.sequences:
            tokens = list(sequence.tokens)
            parsed, _ = self.renderer.parse_response(tokens)
            value = parsed.get('content', '')
            raw = '\n'.join(part.get('text', '') for part in value if part.get('type') == 'text') if isinstance(value, list) else str(value)
            logprobs = [float(x) for x in sequence.logprobs] if getattr(sequence, 'logprobs', None) is not None else None
            out.append({'raw': raw, 'tokens': len(tokens), 'logprobs': logprobs, 'token_text': [self._piece(t) for t in tokens], 'stop_reason': str(getattr(sequence, 'stop_reason', ''))})
        return out

    def _piece(self, token):
        try:
            return self.tokenizer.decode([token])
        except Exception:
            return ''


def confidence_features(sample):
    """Scalar features of one sampled answer from its token log-probabilities (no verifier, no reference)."""
    lps, pieces = sample.get('logprobs'), sample.get('token_text')
    if not lps:
        return None
    n = len(lps)
    text = ''.join(pieces)
    # Character spans of the name value and of the source value inside the decoded response.
    spans, offset = [], 0
    for piece in pieces:
        spans.append((offset, offset + len(piece)))
        offset += len(piece)

    def window(start, end):
        picked = [lps[i] for i, (a, b) in enumerate(spans) if b > start and a < end]
        return picked
    name = NAME_FIELD.search(text)
    name_lps = window(name.start(1), name.end(1)) if name else []
    source = SOURCE_FIELD.search(text)
    source_lps = window(source.end(), len(text)) if source else lps
    mean = lambda xs: sum(xs) / len(xs) if xs else float('nan')
    return {
        'tokens': n,
        'mean_logprob': mean(lps),
        'min_logprob': min(lps),
        'source_mean_logprob': mean(source_lps),
        'source_min_logprob': min(source_lps) if source_lps else float('nan'),
        'name_mean_logprob': mean(name_lps),
        'name_min_logprob': min(name_lps) if name_lps else float('nan'),
        'frac_below_p50': sum(x < math.log(0.5) for x in source_lps) / max(1, len(source_lps)),
        'frac_below_p10': sum(x < math.log(0.1) for x in source_lps) / max(1, len(source_lps)),
        'seq_logprob': sum(lps),
    }
