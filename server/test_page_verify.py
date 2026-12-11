"""Replay judge decisions to test routing independently of model accuracy."""

import json
import unittest
from unittest.mock import Mock, patch

import local_math_ocr as ocr
from page_verify import PageVerifier, nearby_rect, parse_decision
from test_recognition_policy import Readings, image_url
from visual_verify import VisualMatch


RECT = {"x": 0.1, "y": 0.3, "w": 0.4, "h": 0.1}
GOOD_CROP = {"complete": True, "extraContent": False, "wrongEquation": False,
             "confidence": 0.98, "suggestedRect": None, "reason": "Complete equation."}
GOOD_TRANSCRIPTION = {"matchesImage": True, "context": "consistent", "confidence": 0.96,
                      "correctedLatex": None, "reason": "Symbols match."}


class PageVerificationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.url = image_url("x=1")

    def evaluate(self, decisions, **kwargs):
        judge = Mock(enabled=True, model="test-vision")
        judge.ask.side_effect = decisions
        candidate = {"latex": "x=1", "draft": "x=1", "verified": True,
                     "confidence": 0.94, "number": None}
        body = ocr.OcrRequest(image=self.url, pageImage=self.url, cropRect=RECT,
                              precedingText="Let x be the unit value.", **kwargs)
        with patch.object(ocr, "page_verifier", judge), \
             patch.object(ocr, "recognize_candidates", return_value=candidate) as recognize:
            result = ocr.equation(body)
        return result, judge, recognize

    def test_complete_equation_checks_page_crop_and_render(self):
        result, judge, _ = self.evaluate([GOOD_CROP, GOOD_TRANSCRIPTION])
        self.assertTrue(result["verified"])
        self.assertTrue(result["verification"]["checks"]["syntax"])
        self.assertEqual(len(judge.ask.call_args_list[0].args[1]), 2)
        self.assertEqual(len(judge.ask.call_args_list[1].args[1]), 3)
        self.assertIn("unit value", judge.ask.call_args_list[1].args[2]["precedingText"])

    def test_page_pipeline_integrates_with_existing_candidate_selection(self):
        judge = Mock(enabled=True, model="test-vision")
        judge.ask.side_effect = [GOOD_CROP, GOOD_TRANSCRIPTION]
        body = ocr.OcrRequest(image=self.url, contextImage=self.url, pageImage=self.url,
                              cropRect=RECT, pageText="x=1")
        old_verifier = Mock(enabled=True)
        with patch.object(ocr, "page_verifier", judge), \
             patch.object(ocr, "recognizer", Readings("x=1", "x=1")), \
             patch.object(ocr, "verifier", old_verifier):
            result = ocr.equation(body)
        self.assertTrue(result["verified"])
        old_verifier.verify.assert_not_called()

    def test_clipped_crop_requests_reframe_before_ocr(self):
        fixed = {**RECT, "h": 0.15}
        crop = {**GOOD_CROP, "complete": False, "suggestedRect": fixed}
        result, judge, recognize = self.evaluate([crop])
        self.assertFalse(result["verified"])
        self.assertEqual(result["verification"]["action"], "recrop")
        self.assertEqual(result["retryRect"], fixed)
        recognize.assert_not_called()
        self.assertEqual(judge.ask.call_count, 1)

    def test_second_failed_crop_stops(self):
        crop = {**GOOD_CROP, "complete": False, "suggestedRect": {**RECT, "h": 0.15}}
        result, _, recognize = self.evaluate([crop], cropAttempt=1)
        self.assertEqual(result["verification"]["action"], "review")
        self.assertIsNone(result["retryRect"])
        recognize.assert_not_called()

    def test_extra_content_and_wrong_equation_block_ocr(self):
        for flag in ("extraContent", "wrongEquation"):
            result, _, recognize = self.evaluate([{**GOOD_CROP, flag: True}])
            self.assertFalse(result["verified"])
            recognize.assert_not_called()

    def test_context_objection_never_rewrites_math_or_uses_local_acceptance(self):
        decision = {**GOOD_TRANSCRIPTION, "context": "inconsistent", "correctedLatex": "x=2"}
        result, judge, _ = self.evaluate([GOOD_CROP, decision])
        self.assertFalse(result["verified"])
        self.assertEqual(result["latex"], "x=1")
        self.assertEqual(judge.ask.call_count, 2)

    def test_unknown_context_does_not_claim_semantic_verification(self):
        result, _, _ = self.evaluate([GOOD_CROP, {**GOOD_TRANSCRIPTION, "context": "unknown"}])
        self.assertTrue(result["verified"])
        self.assertEqual(result["verification"]["checks"]["context"], "unknown")

    def test_correction_is_rendered_and_judged_again(self):
        correction = {**GOOD_TRANSCRIPTION, "matchesImage": False, "correctedLatex": "x={1}"}
        result, judge, _ = self.evaluate([GOOD_CROP, correction, GOOD_TRANSCRIPTION])
        self.assertTrue(result["verified"])
        self.assertEqual(result["latex"], "x={1}")
        self.assertEqual(judge.ask.call_args_list[2].args[2]["latex"], "x={1}")

    def test_correction_budget_and_syntax_gate(self):
        correction = {**GOOD_TRANSCRIPTION, "matchesImage": False, "correctedLatex": r"\notACommand{1}"}
        result, judge, _ = self.evaluate([GOOD_CROP, correction, GOOD_TRANSCRIPTION])
        self.assertFalse(result["verified"])
        self.assertFalse(result["verification"]["checks"]["syntax"])
        self.assertEqual(judge.ask.call_count, 3)

    def test_model_cannot_override_failed_visual_gate(self):
        with patch.object(ocr, "verify_latex_image", return_value=VisualMatch(available=True, accepted=False)):
            result, _, _ = self.evaluate([GOOD_CROP, GOOD_TRANSCRIPTION])
        self.assertFalse(result["verified"])

    def test_unavailable_judge_is_retryable(self):
        for decisions in ([None], [GOOD_CROP, None]):
            result, _, _ = self.evaluate(decisions)
            self.assertFalse(result["verified"])
            self.assertEqual(result["verification"]["action"], "retry")

    def test_invalid_page_rect_is_rejected(self):
        for rect in ({**RECT, "x": float("nan")}, {**RECT, "w": 1}, {"x": 0.1}):
            with self.assertRaises(ValueError):
                ocr.OcrRequest(image=self.url, pageImage=self.url, cropRect=rect)

    def test_recrop_must_stay_near_the_target(self):
        for rect in ({**RECT, "y": 0.8}, {"x": 0, "y": 0, "w": 1, "h": 1}, RECT):
            self.assertIsNone(nearby_rect(rect, RECT))

    def test_malformed_model_decisions_fail_closed(self):
        for value in ([], {}, {**GOOD_CROP, "complete": "true"},
                      {**GOOD_CROP, "confidence": float("nan")}, {**GOOD_CROP, "confidence": True}):
            with self.assertRaises(ValueError):
                parse_decision(json.dumps(value), "crop")

    def test_qwen_transport_sends_multiple_images_and_parses_decision(self):
        with patch.dict("os.environ", {"MATH_VISION_URL": "http://localhost:8001/v1/chat/completions"}):
            judge = PageVerifier()
        response = Mock()
        response.read.return_value = json.dumps({"choices": [{"finish_reason": "stop", "message": {
            "content": json.dumps(GOOD_CROP)}}]}).encode()
        transport = Mock()
        transport.__enter__ = Mock(return_value=response)
        transport.__exit__ = Mock(return_value=False)
        with patch("page_verify.urlopen", return_value=transport) as request:
            result = judge.ask("crop", [("Page", self.url), ("Crop", self.url)], {"cropRect": RECT})
        payload = json.loads(request.call_args.args[0].data)
        self.assertEqual(sum(item["type"] == "image_url" for item in payload["messages"][1]["content"]), 2)
        self.assertEqual(result, GOOD_CROP)

    def test_anthropic_transport_and_malformed_reply(self):
        client = Mock()
        client.with_options.return_value = client
        response = Mock(stop_reason="end_turn", content=[Mock(type="text", text=json.dumps(GOOD_CROP))])
        client.messages.create.return_value = response
        with patch.dict("os.environ", {"MATH_VISION_URL": ""}):
            judge = PageVerifier(client, "test-model")
        self.assertEqual(judge.ask("crop", [("Page", self.url), ("Crop", self.url)], {}), GOOD_CROP)
        content = client.messages.create.call_args.kwargs["messages"][0]["content"]
        self.assertEqual(sum(item["type"] == "image" for item in content), 2)
        client.with_options.assert_called_once_with(max_retries=0)
        response.content[0].text = '{"complete": "yes"}'
        self.assertIsNone(judge.ask("crop", [], {}))


if __name__ == "__main__":
    unittest.main()
