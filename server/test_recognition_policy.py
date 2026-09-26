"""Regression cases for evidence selection; no model or API key is needed.

Use real rendered equations for scan cases. OCR is replayed so failures in
policy can be isolated from model sampling and network availability.
"""

import base64
import io
import unittest
from unittest.mock import patch

import local_math_ocr as ocr
from visual_verify import VisualMatch, render_latex


class Readings:
    def __init__(self, tight, context):
        self.values = [tight, context]

    def predict(self, image):
        return self.values.pop(0)

    def predict_many(self, images):
        return [self.predict(image) for image in images]


def image_url(latex):
    image = render_latex(latex)
    if image is None:
        raise RuntimeError("The regression suite requires pdflatex and pdftoppm")
    output = io.BytesIO()
    image.save(output, format="PNG")
    return "data:image/png;base64," + base64.b64encode(output.getvalue()).decode()


class RecognitionPolicyTests(unittest.TestCase):
    def evaluate(self, original, tight, context, **fields):
        image = image_url(original)
        body = ocr.OcrRequest(image=image, contextImage=image, trace=True, **fields)
        with patch.object(ocr, "recognizer", Readings(tight, context)), \
             patch.object(ocr, "verifier", None), \
             patch.object(ocr, "TRUST_UNCHECKED_SCANS", False):
            return ocr.equation(body)

    def test_identical_scan_readings_keep_their_evidence(self):
        for formula in (r"x^2+y^2=r^2", r"x=1"):
            with self.subTest(formula=formula):
                result = self.evaluate(formula, formula, formula, pageTextIsOcr=True)
                self.assertTrue(result["verified"])
                self.assertTrue(result["visual"]["accepted"])
                self.assertEqual(result["latex"], formula)

    def test_agreeing_truncated_readings_still_fail_the_image_check(self):
        result = self.evaluate(r"E=mc^2+\Delta E", r"E=mc^2", r"E=mc^2", pageTextIsOcr=True)
        self.assertFalse(result["verified"])

    def test_structural_disagreement_is_not_consensus(self):
        pairs = [
            (r"a-b=c+d", r"b-a=c+d"),
            (r"x^2+y^2=r^2", r"x_2+y_2=r_2"),
            (r"\frac{a}{b}", r"\frac{b}{a}"),
            (r"\phi=x+y", r"\varphi=x+y"),
            (r"f'(x)=x+y", r"f(x)=x+y"),
            (r"A=x+y", r"a=x+y"),
            (r"a+(b-c)", r"(a+b)-c"),
        ]
        for a, b in pairs:
            with self.subTest(a=a, b=b):
                self.assertEqual(ocr.reading_consensus(a, b), 0)
        self.assertEqual(ocr.reading_consensus("", ""), 0)

    def test_spacing_can_agree_without_merging_command_names(self):
        self.assertEqual(ocr.reading_consensus(r"\left(x+y\right)\,dx", "(x + y)dx"), 1)
        self.assertEqual(ocr.reading_consensus(r"\dfrac{a}{b}", r"\frac{a}{b}"), 1)
        self.assertEqual(ocr.reading_consensus(r"\alpha x", r"\alphax"), 0)

    def test_visual_similarity_does_not_override_structural_disagreement(self):
        # Global shape alone can miss a changed subscript. The policy still
        # needs textual corroboration even when the image gate passes.
        match = VisualMatch(available=True, accepted=True, score=0.98)
        with patch.object(ocr, "verify_latex_image", return_value=match):
            result = self.evaluate("x^2+y^2=r^2", "x^2+y^2=r^2", "x_2+y_2=r_2", pageTextIsOcr=True)
        self.assertFalse(result["verified"])

    def test_eligible_candidate_beats_higher_scoring_rejected_candidate(self):
        bad, good = "a+b=c+d", "a+b=c+e"
        def compare(image, candidate, number):
            return VisualMatch(available=True, accepted=candidate == good,
                               score=0.73 if candidate == bad else 0.75)
        with patch.object(ocr, "verify_latex_image", side_effect=compare), \
             patch.object(ocr, "page_agreement", side_effect=lambda candidate, text: 1.0 if candidate == bad else 0.9):
            result = self.evaluate(good, bad, good, pageText="a+b=c+e", forceRecheck=True)
        self.assertTrue(result["verified"])
        self.assertEqual(result["latex"], good)

    def test_one_reading_does_not_corroborate_a_scan(self):
        formula = "x=1"
        body = ocr.OcrRequest(image=image_url(formula), pageTextIsOcr=True)
        with patch.object(ocr, "recognizer", Readings(formula, formula)), \
             patch.object(ocr, "verifier", None), \
             patch.object(ocr, "TRUST_UNCHECKED_SCANS", False):
            self.assertFalse(ocr.equation(body)["verified"])


if __name__ == "__main__":
    unittest.main()
