"""Reading two crops in one batch must read each exactly as reading it alone.

The endpoint batches the tight and context crops when both readings are needed
anyway. That is only a speed-up if nothing about the readings changes, so this
loads the real model and compares, crop pair by crop pair.

    .venv-math/bin/python server/test_batched_recognition.py crops/   # from the repo root

`crops/` is what `node tools/verify-math.js paper.pdf --no-ocr --crops crops/`
writes: `<stem>.jpg` and `<stem>-context.jpg` for each equation.
"""

import os
import sys
import time
from pathlib import Path

from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from local_math_ocr import Recognizer  # noqa: E402


def main(directory: str) -> None:
    root = Path(directory)
    pairs = []
    for context in sorted(root.glob("*-context.jpg")):
        tight = context.with_name(context.name.replace("-context.jpg", ".jpg"))
        if tight.exists():
            pairs.append((Image.open(tight).copy(), Image.open(context).copy(), tight.stem))
    if not pairs:
        raise SystemExit(f"no crop pairs in {directory}")

    recognizer = Recognizer()
    recognizer.predict(pairs[0][0])  # warm the device up before timing anything

    started = time.perf_counter()
    alone = [(recognizer.predict(tight), recognizer.predict(context)) for tight, context, _ in pairs]
    alone_seconds = time.perf_counter() - started

    started = time.perf_counter()
    together = [tuple(recognizer.predict_many([tight, context])) for tight, context, _ in pairs]
    batch_seconds = time.perf_counter() - started

    differences = [
        (stem, expected, actual)
        for (_, _, stem), expected, actual in zip(pairs, alone, together)
        if expected != actual
    ]
    print(f"device {recognizer.device} · {len(pairs)} crop pairs")
    print(f"one at a time {alone_seconds / len(pairs):.2f} s/pair · batched {batch_seconds / len(pairs):.2f} s/pair")
    for stem, expected, actual in differences:
        print(f"  {stem}: alone {expected!r}\n  {' ' * len(stem)}  batch {actual!r}")
    if differences:
        raise SystemExit(f"{len(differences)} of {len(pairs)} pairs read differently in a batch")
    print("batched reading matches reading alone")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "crops")
