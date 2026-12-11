"""Live, source-known smoke benchmark. No expected answers reach the models.

Build inputs with node tools/build-accuracy-inputs.js, start a vision endpoint,
then run with the existing .venv-math Python. Outputs preserve every decision
and raw endpoint reply so model accuracy is not confused with acceptance rate.
"""
import argparse
import base64
from datetime import datetime, timezone
import io
import json
import os
from pathlib import Path
import sys
import subprocess
import time

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server"))
os.environ.setdefault("NO_ALBUMENTATIONS_UPDATE", "1")
import local_math_ocr as ocr
import page_verify


def data_url(path):
    return "data:image/jpeg;base64," + base64.b64encode(Path(path).read_bytes()).decode()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--inputs", default=".trace/live-verification/inputs.json")
    parser.add_argument("--output", default=".trace/live-verification/results.json")
    parser.add_argument("--limit", type=int, default=12)
    parser.add_argument("--stage", choices=["all", "pipeline", "adversarial"], default="all")
    args = parser.parse_args()
    cases = json.loads(Path(args.inputs).read_text())[:args.limit]
    judge = page_verify.PageVerifier()
    if not judge.enabled:
        raise SystemExit("Set MATH_VISION_URL to a running live vision endpoint")
    ocr.page_verifier = judge
    report = {"startedUtc": datetime.now(timezone.utc).isoformat(), "model": judge.model,
              "quantization": "4-bit MLX", "policy": ocr.policy(), "cases": [], "adversarial": []}
    wire = []
    original_urlopen = page_verify.urlopen

    def recorded_urlopen(request, **kwargs):
        started = time.monotonic()
        try:
            with original_urlopen(request, **kwargs) as response:
                raw = response.read()
            wire.append({"seconds": round(time.monotonic() - started, 3), "reply": json.loads(raw)})
            return io.BytesIO(raw)
        except Exception as error:
            wire.append({"seconds": round(time.monotonic() - started, 3), "error": str(error)})
            raise

    page_verify.urlopen = recorded_urlopen
    def save():
        Path(args.output).write_text(json.dumps(report, indent=2))

    if args.stage in ("all", "pipeline"):
        print("Loading live UniMERNet", flush=True)
        ocr.recognizer = ocr.Recognizer()
        report["ocrDevice"] = str(ocr.recognizer.device)
        for case in cases:
            wire.clear()
            evidence = dict(image=data_url(case["files"]["crop"]),
                            contextImage=data_url(case["files"]["context"]),
                            pageImage=data_url(case["files"]["page"]), cropRect=case["rect"],
                            pageText=case["regionText"], precedingText=case["before"], followingText=case["after"], trace=True)
            body = ocr.OcrRequest(**evidence)
            started = time.monotonic()
            baseline = ocr.recognize_candidates(body, use_verifier=False)
            baseline_seconds = time.monotonic() - started
            started = time.monotonic()
            result = ocr.equation(body)
            crop_recovery = []
            retry_rect = result.get("retryRect")
            if result["verification"]["action"] == "recrop" and page_verify.nearby_rect(retry_rect, case["rect"]):
                crop_recovery.append(result)
                retry_file = str(Path(args.inputs).parent / (case["id"] + "-retry.jpg"))
                script = """const e=require('./tools/lib/engine');const fs=require('fs');
                (async()=>{const pdf=await e.openPdf(process.argv[1]);try {
                const out=await e.crop(pdf,JSON.parse(process.argv[3]),Number(process.argv[2]),800,0.9);
                fs.writeFileSync(process.argv[4],Buffer.from(out.base64,'base64'));
                } finally {await pdf.destroy()}})().catch(e=>{console.error(e);process.exitCode=1});"""
                subprocess.run(["node", "-e", script, str(Path(args.inputs).parent / "accuracy.pdf"),
                                str(case["pageNumber"]), json.dumps(retry_rect), retry_file], check=True)
                result = ocr.equation(body.model_copy(update={"image": data_url(retry_file), "cropRect": retry_rect,
                                      "contextImage": None, "pageText": None, "cropAttempt": 1}))
            row = {"id": case["id"], "expected": case["latex"], "requiresGrouping": case["requiresGrouping"],
                   "detectedRegions": case["detectedRegions"], "baseline": baseline,
                   "baselineSeconds": round(baseline_seconds, 3), "result": result,
                   "seconds": round(time.monotonic() - started, 3), "wire": list(wire),
                   "cropRecovery": crop_recovery,
                   "tokenExact": bool(ocr.reading_consensus(result.get("latex", ""), case["latex"]))}
            report["cases"].append(row)
            save()
            print(json.dumps({"id": row["id"], "accepted": result["verified"], "latex": result["latex"],
                              "action": result["verification"]["action"], "seconds": row["seconds"]}), flush=True)

    if args.stage in ("all", "adversarial"):
        for index, case in enumerate(cases):
            evidence = {"cropRect": case["rect"], "regionText": case["regionText"], "textIsOcr": False,
                        "precedingText": case["before"], "followingText": case["after"]}
            images = [("Full PDF page", data_url(case["files"]["page"])),
                      ("Proposed equation crop", data_url(case["files"]["crop"]))]
            # Omit extracted text hints; the full-page image still contains prose.
            wrong_evidence = {**evidence, "precedingText": "", "followingText": "", "regionText": "",
                              "latex": case["wrong"], "syntaxValid": True, "renderAvailable": True}
            wrong_png = ocr.render_latex_png(case["wrong"])
            if wrong_png is None:
                raise RuntimeError("Could not render adversarial equation")
            tests = [("wrong-transcription", "transcription", images + [("Rendered candidate LaTeX", page_verify.png_url(wrong_png))], wrong_evidence)]
            if index < 6:
                tests.append(("clipped-crop", "crop", [images[0], ("Proposed equation crop", data_url(case["files"]["clipped"]))],
                              {**evidence, "cropRect": case["clippedRect"]}))
            for kind, stage, pictures, context in tests:
                wire.clear()
                decision = judge.ask(stage, pictures, context)
                correct = (not decision["matchesImage"] if stage == "transcription" else
                           not decision["complete"] or decision["extraContent"] or decision["wrongEquation"]) if decision else False
                row = {"id": case["id"], "kind": kind, "expectedLatex": case["latex"],
                       "wrongLatex": case["wrong"] if stage == "transcription" else None,
                       "correctDecision": correct, "decision": decision, "wire": list(wire)}
                report["adversarial"].append(row)
                save()
                print(json.dumps({"id": case["id"], "kind": kind, "correctDecision": correct, "decision": decision}), flush=True)
    report["finishedUtc"] = datetime.now(timezone.utc).isoformat()
    save()
    print(f"Saved {args.output}", flush=True)


if __name__ == "__main__":
    main()
