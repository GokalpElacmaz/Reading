# PDF fallback: measured changes

Measured on 22 September 2026 using the local UniMERNet base checkpoint, CPU,
and `tools/fixtures/pipeline.pdf`. The recognition endpoint received PDF crops
and extracted glyphs only. No arXiv retrieval, Jev, or remote verifier was used.
The fixture's TeX was used separately as an answer key.

## Complete equation crops

`markInlineMath` used vertical overlap alone to associate a short mathematical
line with a sentence. In the two-column fixture, prose in the left column
claimed four mathematical rows in the right column: the summation's upper and
lower limits, numerator, and denominator. Only `= . (2)` remained in the
equation's text. Neighbour clamping then cut the image down to its middle.

The association now also requires horizontal proximity. The existing vertical
test is retained, and a half-glyph allowance preserves scripts at a sentence's
edge. A regression checks both a genuine inline fraction and the unrelated
display in the other column. The full fixture checks every mathematical row
and the top/bottom of the resulting crop.

The improvement is upstream of recognition: the first OCR pass can now see
the complete equation and satisfy the existing text and image checks.

| Fixture equation | Before: median seconds / OCR crops | After: median seconds / OCR crops | Result |
| --- | --- | --- | --- |
| Single-column energy/integral | 1.880 / 1 | 1.886 / 1 | Same accepted transcription |
| Two-column summation | 4.411 / 2 | 1.963 / 1 | Rejected before; correct summation accepted after |

Each version was run three times per equation with the same warmed recognizer.
Execution order alternated, and the verification rendering cache was cleared
before each request. The affected case used **55.5% less endpoint time**.
Raw timings and returned LaTeX are in
`../.trace/recognition-performance.json`. These are two synthetic equations,
not a claim about whole-paper latency or recognition accuracy across a corpus.

The independent source comparison found both display equations after the fix,
versus one full equation and one fragment before. Prose and heading metrics
were unchanged. Its third expected math block is the fixture's table, which
the TeX converter represents as an array; the PDF extractor still does not
recover that as a math block. Source comparison reports are in
`../.trace/truth-pdf-before.json` and `../.trace/truth-pdf-after.json`.

## Corroboration that preserves mathematical structure

The previous consensus function compared character counts. It reported full
agreement for `a-b=c+d` versus `b-a=c+d`, and for superscripts versus subscripts.
It now compares ordered LaTeX tokens, preserving braces, scripts, accents,
case, and symbol commands. Only explicit spacing, delimiter sizing, and
fraction-style aliases are normalized. This is deliberately conservative:
some equivalent LaTeX spellings will require other evidence to be accepted.

The endpoint also deduplicated identical candidate strings before computing
consensus. Two matching OCR readings consequently became one observation and
failed to corroborate scanned text. Observations are now kept separately from
the deduplicated candidate work. Identical readings can corroborate each other,
including short formulas, while the existing rendered-image gate still rejects
matching but truncated readings. Agreement from one recognizer is evidence,
not a guarantee that either reading is correct.

Candidate selection now gives priority to candidates that pass all acceptance
gates. Previously a higher text-overlap score could select a candidate whose
image check failed and discard another candidate that passed. No acceptance
threshold was lowered.

## Reuse parsed page drawings

Each crop previously called `PDFPageProxy.cleanup()`, discarding data needed by
the next crop of the same page. The renderer now retains one page per document,
cleans it up on page changes or render failures, and releases raster canvases
after each render. Closing the PDF destroys the final page's resources.

For 32 crops per pass, five alternating before/after passes measured medians of
221.44 ms and 215.50 ms: **2.7% less rendering time** on this small fixture.
All 160 compared JPEGs were byte-identical when given the same rectangles.
This is a small measured gain; the larger recognition gain above comes from
fixing the crop. The report is `../.trace/crop-performance.json`.

## Updating existing documents and verifying the changes

Layout version 16 makes cached layouts eligible for extraction with the fixed
geometry. Recognition policy revision 2 distinguishes new decisions from old
cached rejections. Existing verified results are still subject to the existing
anchor-matching rules; this change does not globally erase them.

Restart the local OCR service to load the new policy, and reload the app to
install the changed engine asset. Cached PDF layouts rebuild when processed.

Run from the repository root:

```sh
npm run typecheck
npm run verify:crops
node tools/verify-pipeline.js
NO_ALBUMENTATIONS_UPDATE=1 .venv-math/bin/python -B -m unittest discover -s server -p 'test_recognition_policy.py' -v
.venv-math/bin/python -B server/test_visual_verify.py
node tools/verify-tex.js tools/fixtures/pipeline.tex
node tools/verify-truth.js tools/fixtures/pipeline.pdf --source tools/fixtures
```

The older verification scripts needed explicit standalone compiler options for
the installed TypeScript 6. The truth harness now accepts local TeX without an
arXiv ID and exits unsuccessfully if it scores no documents, so an empty report
cannot be mistaken for successful validation.

The local comparison inputs and pre-change implementations are retained under
the ignored `.trace/` directory. With those artifacts present, rerun:

```sh
npm run verify:crops -- --baseline .trace/pdf-baseline/assets/pdfjs/engine.txt
HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 NO_ALBUMENTATIONS_UPDATE=1 .venv-math/bin/python -B tools/benchmark-recognition.py --baseline .trace/pdf-baseline/server/local_math_ocr.py
```
