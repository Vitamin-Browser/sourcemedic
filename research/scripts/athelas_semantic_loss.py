"""Source-grounded value supervision with bounded abstention and schema loss."""
import json

VERSION = "semantic-values-v1"


def weighted_target(manifest, pins=None):
    parts, spans = [], []
    size = 0
    pins = pins or {}
    def emit(text):
        nonlocal size
        parts.append(text)
        size += len(text)
    def walk(value, path=()):
        if isinstance(value, dict):
            emit("{")
            for index, (key, child) in enumerate(value.items()):
                if index:
                    emit(",")
                emit(json.dumps(str(key), ensure_ascii=True) + ":")
                walk(child, (*path, str(key)))
            emit("}")
        else:
            start = size
            emit(json.dumps(value, ensure_ascii=True))
            factor = None
            if len(path) == 2 and path[0] in ("bindings", "prop_renames", "functions", "globals"):
                original = path[1].split(":", 1)[-1] if path[0] == "bindings" else path[1].split(".")[-1]
                factor = 0.1 if value == original else 1.5
                if path[0] == "bindings" and path[1] in pins:
                    factor = 2.0
            if path == ("lifted_js",):
                factor = 1.5
            if factor is not None:
                spans.append({"start": start, "end": size, "weight": factor, "path": list(path)})
    walk(manifest)
    return "".join(parts), {"version": VERSION, "default": 0.15, "spans": spans, "normalize": "example"}


def reweight_rendered(model_input, weights, tokenizer, content, policy):
    if policy.get("version") != VERSION:
        raise ValueError("Unknown semantic loss policy")
    tokens = []
    for chunk in model_input.chunks:
        if not hasattr(chunk, "tokens"):
            raise ValueError("Semantic value supervision requires text-only rendered input")
        tokens.extend(chunk.tokens)
    active = [index for index, weight in enumerate(weights.tolist()) if weight > 0]
    pieces = [tokenizer.decode([tokens[index]]) for index in active]
    decoded = tokenizer.decode([tokens[index] for index in active])
    if "".join(pieces) != decoded:
        raise ValueError("Loss-mask token boundaries do not round-trip")
    offset = decoded.rfind(content)
    if offset < 0 or decoded.find(content) != offset:
        raise ValueError("Cannot uniquely align supervised JSON with rendered target")
    result = weights.clone()
    position = 0
    for index, piece in zip(active, pieces):
        start, end = position - offset, position + len(piece) - offset
        overlap = [float(span["weight"]) for span in policy["spans"]
            if start < span["end"] and end > span["start"]]
        factor = max(overlap) if overlap else float(policy["default"])
        result[index] *= factor
        position += len(piece)
    if policy.get("normalize") == "example":
        # Position zero is discarded by the cookbook's next-token shift.
        mass = result[1:].sum()
        if mass <= 0:
            raise ValueError("No supervised mass after next-token shift")
        result /= mass
    return result
