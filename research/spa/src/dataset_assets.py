"""Resolve a corpus image after moving the dataset or checking out the project elsewhere."""

from pathlib import Path


def resolve_dataset_image(value: object, dataset_path: Path) -> Path | None:
    raw = str(value or "").strip()
    if not raw:
        return None

    image = Path(raw).expanduser()
    root = Path(__file__).resolve().parents[1]
    if image.is_absolute():
        candidates = [image]
        # Older corpora stored paths under an absolute checkout directory.
        for index, part in enumerate(image.parts):
            if part == dataset_path.parent.name or part == "data" or part.startswith("data_"):
                relative = Path(*image.parts[index:])
                candidates.extend([root / relative, dataset_path.parent.joinpath(*relative.parts[1:])])
    else:
        candidates = [dataset_path.parent / image, root / image]
    for candidate in candidates:
        if candidate.is_file():
            return candidate

    raise FileNotFoundError(f"Dataset image does not exist: {raw} (dataset: {dataset_path})")
