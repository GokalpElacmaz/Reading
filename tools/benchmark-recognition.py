"""Compare the local PDF-only endpoint with a saved pre-change implementation.

Both runs share one warmed recognizer, use no remote verifier, and receive
their own extracted text and crops. The input manifest has before/after lists
of {page, pageText, image, contextImage}, with image paths relative to the repo.
This reports accepted results, not an independent mathematical accuracy score.
"""

import argparse
import base64
import importlib.util
import json
import os
from pathlib import Path
import sys
import time

os.environ.setdefault("NO_ALBUMENTATIONS_UPDATE", "1")
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server"))

from PIL import Image
import local_math_ocr as current
import visual_verify


class MeteredRecognizer:
    def __init__(self, recognizer):
        self.inner = recognizer
        self.calls = []

    def predict(self, image):
        start = time.perf_counter()
        result = self.inner.predict(image)
        self.calls.append({"crops": 1, "seconds": time.perf_counter() - start})
        return result

    def predict_many(self, images):
        start = time.perf_counter()
        result = self.inner.predict_many(images)
        self.calls.append({"crops": len(images), "seconds": time.perf_counter() - start})
        return result


def data_url(path):
    return "data:image/jpeg;base64," + base64.b64encode((ROOT / path).read_bytes()).decode()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", required=True, help="saved local_math_ocr.py")
    parser.add_argument("--inputs", default=".trace/recognition-fixture-inputs.json")
    parser.add_argument("--output", default=".trace/recognition-performance.json")
    parser.add_argument("--repeats", type=int, default=3)
    args = parser.parse_args()
    spec = importlib.util.spec_from_file_location("baseline_math_ocr", args.baseline)
    baseline = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(baseline)
    baseline.ROOT = str(ROOT)  # KaTeX uses the working project's installation.
    inputs = json.loads(Path(args.inputs).read_text())
    inner = current.Recognizer()
    print(f"Device: {inner.device}; warming recognition", flush=True)
    with Image.open(ROOT / inputs["before"][0]["image"]) as image:
        inner.predict(image)
    model = MeteredRecognizer(inner)
    report = {"device": str(inner.device), "remoteVerifier": False,
              "renderCache": "cold per request", "repeats": args.repeats, "results": []}
    for run in range(args.repeats * len(inputs["before"])):
        index = run % len(inputs["before"])
        order = [("before", baseline), ("after", current)]
        if (index + run // len(inputs["before"])) % 2:
            order.reverse()
        for label, module in order:
            item = inputs[label][index]
            module.recognizer = model
            module.verifier = None
            model.calls.clear()
            # Give both versions the cost of rendering a new equation. Sharing
            # this cache would reward whichever version happened to run second.
            visual_verify._rendered.clear()
            request = module.OcrRequest(image=data_url(item["image"]),
                contextImage=data_url(item["contextImage"]), pageText=item["pageText"])
            start = time.perf_counter()
            result = module.equation(request)
            row = {"version": label, "page": item["page"],
                   "seconds": time.perf_counter() - start,
                   "cropsRead": sum(call["crops"] for call in model.calls),
                   "ocrSeconds": sum(call["seconds"] for call in model.calls),
                   "latex": result["latex"], "verified": result["verified"],
                   "visual": result.get("visual")}
            report["results"].append(row)
            print(json.dumps(row), flush=True)
            Path(args.output).write_text(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
