"""Image-to-LaTeX for documents that have no author-provided TeX.

UniMERNet transcribes; KaTeX and rendered stroke coverage check the result.
With MATH_VISION_URL or Anthropic credentials, a vision model first checks the
crop against the full page, then judges transcription and context separately.
Without a vision model, the existing local corroboration policy still applies.
"""

import argparse
import base64
import io
import json
import os
import re
import select
import subprocess
import unicodedata
import threading
from collections import OrderedDict

import torch
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field, model_validator
from PIL import Image

from unimernet.common.config import Config
import unimernet.tasks as tasks
from unimernet.processors import load_processor
from visual_verify import render_latex_png, verify_latex_image
from page_verify import PageVerifier, nearby_rect, png_url, valid_rect


MAX_IMAGE_BYTES = 5 * 1024 * 1024
# The base checkpoint, not the tiny one. Recognition is the input to a check
# that costs a network round trip either way, so the better draft is worth the
# extra second it takes to produce.
CONFIG_PATH = os.environ.get("UNIMERNET_CONFIG", "server/unimernet_base.yaml")
VERIFIER_MODEL = os.environ.get("MATH_VERIFIER_MODEL", "claude-opus-5")
# The app discards anything below this, so returning less is the same as
# returning nothing.
MIN_CONFIDENCE = 0.86
# How much of the page's own text layer a recognition must account for before
# it is trusted without a model having looked at the image. High on purpose:
# the alternative to accepting is showing the reader the flattened glyphs,
# which is honest, and a wrong formula confidently typeset is not.
LOCAL_AGREEMENT = float(os.environ.get("MATH_LOCAL_AGREEMENT", "0.9"))
# How alike two independently framed readings of the same formula must be
# before their agreement counts as corroboration on its own.
CROP_CONSENSUS = float(os.environ.get("MATH_CROP_CONSENSUS", "0.95"))
# A scanned book's text layer is somebody else's OCR, so there is nothing local
# to check a reading against — and what the reader is shown instead is that
# same bad OCR ("!MF{M) = \JM - / T In cosh/?(JM + # )"). Off by default,
# because an unchecked reading is a guess and typesetting it says otherwise.
# Turn it on and a scan's equations are set from UniMERNet's reading alone,
# which is a far better recogniser of printed mathematics than whatever put
# that text layer there.
TRUST_UNCHECKED_SCANS = os.environ.get("MATH_TRUST_UNCHECKED_SCANS", "") not in ("", "0", "false")
# Read both crops in one batched generation when both readings are going to be
# needed whatever the first one says. server/test_batched_recognition.py checks
# that batching reads each crop exactly as reading it alone does.
BATCH_READINGS = os.environ.get("MATH_BATCH_READINGS", "1") not in ("", "0", "false")
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def choose_device() -> torch.device:
    requested = os.environ.get("UNIMERNET_DEVICE")
    if requested:
        return torch.device(requested)
    if torch.cuda.is_available():
        return torch.device("cuda")
    if torch.backends.mps.is_available():
        return torch.device("mps")
    return torch.device("cpu")


class Recognizer:
    def __init__(self) -> None:
        args = argparse.Namespace(cfg_path=CONFIG_PATH, options=None)
        cfg = Config(args)
        task = tasks.setup_task(cfg)
        self.device = choose_device()
        self.model = task.build_model(cfg).to(self.device).eval()
        self.processor = load_processor(
            "formula_image_eval",
            cfg.config.datasets.formula_rec_eval.vis_processor.eval,
        )
        self.lock = threading.Lock()

    def predict(self, image: Image.Image) -> str:
        tensor = self.processor(image.convert("RGB")).unsqueeze(0).to(self.device)
        with self.lock, torch.inference_mode():
            result = self.model.generate({"image": tensor})
        return clean_latex(result["pred_str"][0])

    def predict_many(self, images: list[Image.Image]) -> list[str]:
        """Several crops in one generation. The processor sizes every crop to
        the same input, so they stack; if they ever do not, they are read in
        turn."""
        tensors = [self.processor(image.convert("RGB")) for image in images]
        if len({tuple(tensor.shape) for tensor in tensors}) != 1:
            return [self.predict(image) for image in images]
        batch = torch.stack(tensors).to(self.device)
        with self.lock, torch.inference_mode():
            result = self.model.generate({"image": batch})
        return [clean_latex(value) for value in result["pred_str"]]


class LatexVerifier:
    """Claude, shown the printed formula and the draft transcription of it.

    Deliberately not a second recogniser. It is given UniMERNet's answer and
    asked to correct it against the image, which is a much easier job than
    reading the formula cold and keeps it anchored to what is on the page
    rather than to what an equation of that shape usually says.
    """

    def __init__(self) -> None:
        self.client = None
        self.enabled = False
        if not (os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("ANTHROPIC_AUTH_TOKEN")):
            return
        try:
            import anthropic
        except ImportError:
            return
        self.client = anthropic.Anthropic()
        self.enabled = True

    SYSTEM = (
        "You transcribe printed mathematics into LaTeX for a reading app that "
        "renders with KaTeX.\n"
        "You are given an image of one formula as it appears in a paper, and a "
        "draft transcription produced by an OCR model. Compare them character "
        "by character and return the LaTeX that matches the image.\n"
        "\n"
        "- The image is the authority. Where the draft disagrees with it, the "
        "image wins.\n"
        "- Be exact about the things OCR gets wrong: which Greek variant is "
        "set (\\phi vs \\varphi, \\rho vs \\varrho, \\epsilon vs "
        "\\varepsilon), primes, bars, hats, tildes, sub- and superscripts and "
        "their nesting, upright vs italic (\\mathrm, \\mathbf, \\mathcal, "
        "\\mathbb), the limits on integrals and sums, and matched delimiter "
        "sizes.\n"
        "- Transcribe only the formula. Leave out the equation number printed "
        "in the margin, and any surrounding prose.\n"
        "- Use only commands KaTeX supports. Multi-line formulas use "
        "\\begin{aligned}…\\end{aligned}; do not use \\begin{align}.\n"
        "- If the image is not legible enough to be sure, say so with a low "
        "confidence rather than guessing.\n"
        "\n"
        "Return the bare formula body: no dollar signs, no \\[ \\], no "
        "explanation."
    )

    SCHEMA = {
        "type": "object",
        "properties": {
            "latex": {
                "type": "string",
                "description": "The formula as KaTeX-renderable LaTeX, no delimiters.",
            },
            "confidence": {
                "type": "number",
                "description": "0 to 1: how sure you are this matches the image exactly.",
            },
            "changed": {
                "type": "boolean",
                "description": "True if this differs from the draft in any way.",
            },
        },
        "required": ["latex", "confidence", "changed"],
        "additionalProperties": False,
    }

    def verify(
        self,
        image_bytes: bytes,
        media_type: str,
        drafts: list[str],
        page_text: str = "",
        trace: "Trace | None" = None,
    ) -> dict | None:
        if not self.client:
            return None
        encoded = base64.standard_b64encode(image_bytes).decode("ascii")
        instruction = (
            "Candidate transcriptions from tight and context crops. "
            "Return the formula matching the image; correct both if needed:\n"
            + "\n".join(f"{i + 1}. {draft or '(empty)'}" for i, draft in enumerate(drafts))
            + (
                "\n\nThe PDF's own text layer for this region reads:\n"
                f"{page_text}\n"
                "Its structure is worthless — a fraction arrives as three "
                "separate lines — but its characters were read out of the "
                "file rather than off the page, so where it and the image "
                "agree on a symbol, that symbol is right."
                if page_text
                else ""
            )
        )
        if trace:
            trace.step(
                "verifier-request",
                enabled=True,
                model=VERIFIER_MODEL,
                system=self.SYSTEM,
                instruction=instruction,
                imageBytes=len(image_bytes),
            )
        try:
            response = self.client.messages.create(
                model=VERIFIER_MODEL,
                max_tokens=4096,
                system=self.SYSTEM,
                thinking={"type": "adaptive"},
                output_config={"format": {"type": "json_schema", "schema": self.SCHEMA}},
                messages=[
                    {
                        "role": "user",
                        "content": [
                            {
                                "type": "image",
                                "source": {
                                    "type": "base64",
                                    "media_type": media_type,
                                    "data": encoded,
                                },
                            },
                            {"type": "text", "text": instruction},
                        ],
                    }
                ],
            )
        except Exception as error:  # noqa: BLE001 - the draft is still usable
            print(f"[verify] {type(error).__name__}: {error}")
            if trace:
                trace.step("verifier-response", failed=f"{type(error).__name__}: {error}")
            return None

        text = next((b.text for b in response.content if b.type == "text"), "")
        if trace:
            trace.step(
                "verifier-response",
                stopReason=response.stop_reason,
                thinking="\n".join(
                    b.thinking for b in response.content if getattr(b, "type", "") == "thinking"
                ),
                reply=text,
                usage={
                    "input": getattr(response.usage, "input_tokens", None),
                    "output": getattr(response.usage, "output_tokens", None),
                },
            )
        if response.stop_reason == "refusal":
            return None
        try:
            value = json.loads(text)
        except json.JSONDecodeError:
            return None

        raw_latex = str(value.get("latex", ""))
        latex = repair_latex(raw_latex)
        confidence = float(value.get("confidence", 0) or 0)
        plausible = any(plausible_correction(draft, latex) for draft in drafts)
        if trace:
            trace.step(
                "verifier-parsed",
                latex=raw_latex,
                repaired=latex,
                confidence=confidence,
                changed=bool(value.get("changed")),
                plausible=plausible,
            )
        if not plausible:
            return None
        return {"latex": latex, "confidence": max(0.0, min(1.0, confidence))}


def clean_latex(value: str) -> str:
    latex = value.strip()
    for left, right in (("$$", "$$"), ("\\[", "\\]"), ("\\(", "\\)")):
        if latex.startswith(left) and latex.endswith(right):
            latex = latex[len(left) : -len(right)].strip()
    return latex


# ---------------------------------------------------------------------------
# Repair: making a good reading survive KaTeX
# ---------------------------------------------------------------------------

# A recognition model writes LaTeX for a full TeX engine, and the reader has
# KaTeX. Most of what KaTeX threw out was not a misread formula at all — it was
# a correct one carrying \eqno, a trailing run of spacing macros, or an align
# environment KaTeX has no top-level form of. Those are mechanical, and fixing
# them is the difference between an equation the reader sees and a line of
# flattened glyphs.

_DROP = re.compile(
    r"\\(?:nonumber|notag|eqno|hfill|hfil|noalign|allowbreak|nobreak|limits(?=\s*$))\b"
    r"|\\(?:label|hspace\*?|vspace\*?|raisebox|phantom|vphantom|hphantom)\s*\{[^{}]*\}"
)
_SUBSTITUTIONS = (
    (re.compile(r"\\mbox\b"), r"\\text"),
    (re.compile(r"\\bm\b"), r"\\boldsymbol"),
    (re.compile(r"\\mathds\b"), r"\\mathbb"),
    (re.compile(r"\\slash\b"), "/"),
    # KaTeX typesets a formula, not a document: the environments that *declare*
    # one are not part of the maths and it refuses them.
    (re.compile(r"\\(?:begin|end)\s*\{(?:equation|displaymath|math)\*?\}"), " "),
    # KaTeX has aligned/gathered, but no top-level align or eqnarray.
    (re.compile(r"\\begin\{(?:align|eqnarray|split|multline)\*?\}"), r"\\begin{aligned}"),
    (re.compile(r"\\end\{(?:align|eqnarray|split|multline)\*?\}"), r"\\end{aligned}"),
    (re.compile(r"\\begin\{gather\*?\}"), r"\\begin{gathered}"),
    (re.compile(r"\\end\{gather\*?\}"), r"\\end{gathered}"),
)
# A run of spacing left at the end of a formula: the model's rendering of the
# gap the page leaves before the margin number. It is also where a truncated
# generation stops, leaving a bare backslash that KaTeX refuses outright.
_TRAILING_SPACE = re.compile(r"(?:\\[,;:!>]|\\q?quad|\\ |\\\\|\\hfill|\\cdot(?=\s*$)|\s)+$")
_ENVIRONMENT = re.compile(r"\\(begin|end)\s*\{([A-Za-z*]+)\}")


def _balance_delimiters(latex: str) -> str:
    """\\left with no \\right is a parse error; the delimiters alone are not."""
    if latex.count("\\left") == latex.count("\\right"):
        return latex
    latex = re.sub(r"\\left\s*\.", "", latex)
    latex = re.sub(r"\\right\s*\.", "", latex)
    if latex.count("\\left") == latex.count("\\right"):
        return latex
    # Every delimiter a \left or \right can carry, opening and closing: a
    # `\right)` with no `\left` is the common half of this, and leaving the
    # closing forms out meant it was the half that stayed broken.
    return re.sub(r"\\(?:left|right)(?=\s*[\\(){}\[\]|./<>])", "", latex)


def _balance_braces(latex: str) -> str:
    depth = 0
    keep = []
    for i, ch in enumerate(latex):
        escaped = i > 0 and latex[i - 1] == "\\"
        if ch == "{" and not escaped:
            depth += 1
        elif ch == "}" and not escaped:
            if depth == 0:
                continue  # a closing brace that never opened
            depth -= 1
        keep.append(ch)
    return "".join(keep) + "}" * depth


def _balance_environments(latex: str) -> str:
    open_stack: list[str] = []
    for kind, name in _ENVIRONMENT.findall(latex):
        if kind == "begin":
            open_stack.append(name)
        elif open_stack and open_stack[-1] == name:
            open_stack.pop()
    for name in reversed(open_stack):
        latex += "\\end{%s}" % name
    return latex


def _trim_tail(latex: str) -> str:
    """Strip the run of spacing, row breaks and half-written commands a
    generation leaves behind. One pass is not enough: a bare backslash at the
    very end blocks the spacing pattern, and removing it exposes more."""
    while True:
        trimmed = _TRAILING_SPACE.sub("", latex)
        trimmed = re.sub(r"\\+$", "", trimmed).rstrip()
        if trimmed == latex:
            return latex
        latex = trimmed


def repair_latex(value: str) -> str:
    """Normalise a recognition into something KaTeX will typeset."""
    latex = clean_latex(value)
    if not latex:
        return latex
    latex = _DROP.sub(" ", latex)
    for pattern, replacement in _SUBSTITUTIONS:
        latex = pattern.sub(replacement, latex)
    latex = _trim_tail(latex)
    latex = _balance_delimiters(latex)
    latex = _balance_environments(latex)
    latex = _balance_braces(latex)

    # Alignment marks and row breaks are meaningful, but only inside an
    # environment. A multi-row formula recognised without one is common and is
    # exactly the kind of equation worth keeping.
    if ("&" in latex or "\\\\" in latex) and "\\begin{" not in latex:
        latex = "\\begin{aligned}" + latex + "\\end{aligned}"
    return latex


# ---------------------------------------------------------------------------
# Corroboration against the page's own text layer
# ---------------------------------------------------------------------------

# The characters a PDF's text layer holds for an equation come out of the file
# rather than out of pixels: the structure is lost (a fraction arrives as three
# separate lines) but the symbols are the author's own. That makes it a real
# check on a recognition — not of how the formula is built, but of what is in
# it — and it is the only check available when no verifier model is configured.

_SYMBOL = {
    "alpha": "α", "beta": "β", "gamma": "γ", "delta": "δ", "epsilon": "ε",
    "varepsilon": "ε", "zeta": "ζ", "eta": "η", "theta": "θ", "vartheta": "θ",
    "iota": "ι", "kappa": "κ", "lambda": "λ", "mu": "μ", "nu": "ν", "xi": "ξ",
    "pi": "π", "rho": "ρ", "varrho": "ρ", "sigma": "σ", "varsigma": "ς",
    "tau": "τ", "upsilon": "υ", "phi": "φ", "varphi": "φ", "chi": "χ",
    "psi": "ψ", "omega": "ω", "Gamma": "Γ", "Delta": "Δ", "Theta": "Θ",
    "Lambda": "Λ", "Xi": "Ξ", "Pi": "Π", "Sigma": "Σ", "Upsilon": "Υ",
    "Phi": "Φ", "Psi": "Ψ", "Omega": "Ω",
    "int": "∫", "iint": "∫", "oint": "∫", "sum": "Σ", "prod": "Π",
    "sqrt": "√", "partial": "∂", "nabla": "∇", "infty": "∞", "pm": "±",
    "mp": "∓", "times": "×", "div": "÷", "approx": "≈",
    "simeq": "≃", "sim": "∼", "equiv": "≡", "leq": "≤", "le": "≤",
    "geq": "≥", "ge": "≥", "neq": "≠", "ne": "≠", "propto": "∝",
    "rightarrow": "→", "to": "→", "leftarrow": "←", "in": "∈",
    "subset": "⊂", "cup": "∪", "cap": "∩", "forall": "∀", "exists": "∃",
    "langle": "⟨", "rangle": "⟩", "dot": "˙", "ddot": "¨", "hat": "^",
    "tilde": "~", "bar": "¯", "prime": "′",
    # Letters that are commands on one side and a character on the other:
    # the page holds ℓ, which decomposes to "l", where the LaTeX says \ell.
    "ell": "l", "hbar": "h", "imath": "i", "jmath": "j", "wp": "p",
}
# A function name is set in upright letters, so the page's text layer holds it
# as letters — "exp", "cosh" — while the LaTeX holds it as a command. Without
# these every operator in the formula counts as a disagreement, and a paper
# that writes partition functions disagrees with itself on every line.
_SYMBOL.update(
    {
        name: name
        for name in (
            "exp log ln lg sin cos tan cot sec csc sinh cosh tanh coth arcsin "
            "arccos arctan max min sup inf lim limsup liminf det dim ker deg "
            "gcd arg hom Pr tr Tr Re Im mod bmod pmod"
        ).split()
    }
)
# Minus, dash and star variants are one character as far as agreement goes;
# the combining marks NFKD leaves behind are not characters at all.
# The same symbol, spelled differently on the two sides. Angle brackets alone
# come in four encodings; the extractor reads a capital delta out of the file
# as INCREMENT (∆) where the LaTeX says \Delta (Δ); a sum sign may arrive as
# either the operator or the Greek letter. None of these is a disagreement
# about the formula, and treating them as one cost whole equations.
_EQUIVALENT = str.maketrans(
    {
        "\u2212": "-", "\u2013": "-", "\u2014": "-",
        "\u2217": "*", "\u00d7": "*",
        "\u2329": "\u27e8", "\u3008": "\u27e8", "\u2039": "\u27e8", "<": "\u27e8",
        "\u232a": "\u27e9", "\u3009": "\u27e9", "\u203a": "\u27e9", ">": "\u27e9",
        "\u2206": "\u0394", "\u2211": "\u03a3", "\u220f": "\u03a0",
        "\u2019": "\u2032", "\u00b4": "\u2032",
        # Greek variant letterforms have their own code points, and a physics
        # paper is full of them: the page gives ϵ and ϕ where the LaTeX gives
        # \epsilon and \phi.
        "\u03f5": "\u03b5", "\u03d5": "\u03c6", "\u03d1": "\u03b8",
        "\u03f1": "\u03c1", "\u03d6": "\u03c0", "\u03f0": "\u03ba",
        "\u03c2": "\u03c3", "\u03d0": "\u03b2",
    }
)
_COMMAND = re.compile(r"\\([A-Za-z]+)\s*")
# Control characters are in here because TeX's big-delimiter font arrives as
# them, and a bracket is not a character the recognition can be asked to hold.
_NOISE = re.compile(
    r"[\s{}$&\\,;:!~^_()\[\]|'\"`.\u00b7\u2026\u22ef\u22ee\u22f0\u22f1"
    r"\u0300-\u036f\x00-\x1f\x7f]"
)
# Equation labels are stripped from a recognition, so they must be stripped
# from the page text too or every numbered equation looks like a disagreement.
_PRINTED_LABEL = re.compile(r"\(\s*\d+(?:\.\d+)?\s*[a-z]?\s*\)")


def signature(value: str) -> str:
    """The characters that survive typesetting, as a bag. Shared in spirit with
    the app's arXiv matcher (src/arxiv/match.ts), which lines up the same two
    kinds of thing.

    Compatibility decomposition first, because the two sides spell the same
    symbol differently by construction: extraction gives `R³` and `hⁱʲ` as
    single characters where the LaTeX says `R^{3}` and `h^{ij}`, and without
    NFKD every script in the document counts as a disagreement.
    """
    text = unicodedata.normalize("NFKD", value)
    text = _COMMAND.sub(lambda m: _SYMBOL.get(m.group(1), " "), text)
    return _NOISE.sub("", text.translate(_EQUIVALENT)).lower()


def reading_consensus(a: str, b: str) -> float:
    """Conservative agreement between two LaTeX readings, including structure.

    A bag of glyphs suits the unordered PDF text layer, but it called a-b and
    b-a, or x^2 and x_2, identical. Two OCR readings retain order and syntax:
    require the same tokens, ignoring only explicit spacing and sizing.
    This is corroboration alongside the image check, not proof of correctness.
    """
    ignored = {r"\left", r"\right", r"\displaystyle", r"\textstyle",
               r"\,", r"\;", r"\:", r"\!", r"\ ", r"\quad", r"\qquad"}
    aliases = {r"\dfrac": r"\frac", r"\tfrac": r"\frac"}

    def tokens(value: str) -> list[str]:
        return [aliases.get(token, token)
                for token in re.findall(r"\\[a-zA-Z]+|\\.|[^\s]", value)
                if token not in ignored]

    first, second = tokens(a), tokens(b)
    return 1.0 if first and first == second else 0.0


def page_agreement(latex: str, page_text: str) -> float:
    """How much of what the page prints is present in the recognition, 0..1.

    Deliberately asymmetric. Extraction routinely loses part of an equation —
    the contents of a fraction land on their own lines and may be missing here
    entirely — so a recognition holding *more* than the text layer is normal
    and must not be punished. A recognition missing what the page plainly shows
    is the failure this catches: a crop that framed the wrong thing, a model
    that gave up after two symbols, a hallucinated formula of the right shape
    and the wrong content.
    """
    page = signature(_PRINTED_LABEL.sub(" ", page_text))
    if len(page) < 4:
        return 0.0
    counts: dict[str, int] = {}
    for ch in signature(latex):
        counts[ch] = counts.get(ch, 0) + 1
    shared = 0
    for ch in page:
        if counts.get(ch, 0) > 0:
            counts[ch] -= 1
            shared += 1
    return shared / len(page)


def page_shortfall(latex: str, page_text: str) -> str:
    """The characters the page prints that the reading does not account for.

    `page_agreement` says how much was missed; this says *what*, which is the
    difference between "0.83, rejected" and "it dropped both primes". Nothing
    in the pipeline reads it — it exists so the trace report can show the
    disagreement itself rather than a number standing in for it, and every
    entry in `_SYMBOL` and `_EQUIVALENT` above was put there after seeing a
    character in this string that was never a disagreement at all.
    """
    counts: dict[str, int] = {}
    for ch in signature(latex):
        counts[ch] = counts.get(ch, 0) + 1
    missing = []
    for ch in signature(_PRINTED_LABEL.sub(" ", page_text)):
        if counts.get(ch, 0) > 0:
            counts[ch] -= 1
        else:
            missing.append(ch)
    return "".join(missing)

# The margin number is not part of the formula, and a recogniser has no way to
# know that: it reads "(3)" as the last thing on the line and writes it in.
# Typeset back into the body it lands in the middle of the equation instead of
# the margin, which is one of the most visible ways a recognised equation looks
# wrong. Digits arrive spaced ("( 1 2 )"), sometimes wrapped in \mathrm, and
# sometimes inside the array the model wrapped the whole line in.
_NUMBER_AT_END = re.compile(r"\\?\(\s*([\d\s]+(?:\.[\d\s]+)?\s*[a-z]?)\s*\\?\)\s*$")
_DECORATION_AT_END = re.compile(
    r"(?:\\(?:q?quad|hfill|hfil|,|;|:|!|>|\ )|~|\s|\\\\)+$"
)
_TEXT_GROUP_AT_END = re.compile(r"\\(?:mathrm|textrm|text|mbox|mathit)\s*\{([^{}]*)\}\s*$")
_SINGLE_ARRAY = re.compile(
    r"^\s*\\begin\{array\}\s*\{[^{}]*\}\s*\{?(.*?)\}?\s*\\end\{array\}\s*$", re.S
)


def unwrap_single_array(latex: str) -> str:
    r"""`\begin{array}{r}{x}\end{array}` around one line is the model's habit,
    not the author's. Left in place it right-aligns a centred equation."""
    match = _SINGLE_ARRAY.match(latex)
    if not match:
        return latex
    body = match.group(1)
    if "\\\\" in body or "&" in body or "\\begin{" in body:
        return latex
    return _balance_braces(body.strip())


def _trailing_group(latex: str) -> tuple[int, str] | None:
    """The balanced `{...}` a formula ends with, if it ends with one."""
    if not latex.rstrip().endswith("}"):
        return None
    text = latex.rstrip()
    depth = 0
    for i in range(len(text) - 1, -1, -1):
        if text[i] == "}" and (i == 0 or text[i - 1] != "\\"):
            depth += 1
        elif text[i] == "{" and (i == 0 or text[i - 1] != "\\"):
            depth -= 1
            if depth == 0:
                return i, text[i + 1 : -1]
    return None


def separate_equation_number(value: str) -> tuple[str, str | None]:
    """Peel the printed label off the end of a formula, however it is dressed."""
    latex = unwrap_single_array(clean_latex(value))
    number = None

    tag = re.search(r"\\tag\*?\s*\{\s*([^{}]+?)\s*\}", latex)
    if tag:
        number = tag.group(1).strip()
        latex = latex[: tag.start()] + latex[tag.end() :]

    # Dotted labels such as (1.2) are overwhelmingly equation numbers, and OCR
    # often inserts them before the final symbol instead of at the end.
    dotted = re.search(r"(?:\\?\(\s*)?(\d+(?:\.\d+)+[a-z]?)(?:\s*\\?\))", latex)
    if dotted:
        number = number or dotted.group(1)
        latex = latex[: dotted.start()] + latex[dotted.end() :]

    # Then strip from the end, alternating between spacing, a wrapped label and
    # the label itself, until nothing at the end is decoration any more.
    for _ in range(8):
        before = latex
        latex = _DECORATION_AT_END.sub("", latex)

        at_end = _NUMBER_AT_END.search(latex)
        if at_end:
            number = number or re.sub(r"\s+", "", at_end.group(1))
            latex = latex[: at_end.start()]

        # A label may be wrapped once more for spacing: `\qquad {\mathrm{(5)}}`.
        bare = _trailing_group(latex)
        if bare and _TEXT_GROUP_AT_END.search(bare[1].strip() + " "):
            latex = latex[: bare[0]] + bare[1]

        wrapped = _TEXT_GROUP_AT_END.search(latex)
        if wrapped:
            inner = wrapped.group(1)
            labelled = re.search(r"\(\s*([\d\s]+(?:\.[\d\s]+)?\s*[a-z]?)\s*\)", inner)
            # Only a label or leftover spacing may be dropped this way. Real
            # words at the end of a formula ("where", "for all x") are the
            # author's and stay.
            if labelled or not re.search(r"[A-Za-z]{2,}", re.sub(r"\s+", "", inner)):
                if labelled:
                    number = number or re.sub(r"\s+", "", labelled.group(1))
                latex = latex[: wrapped.start()]

        if latex == before:
            break

    return clean_latex(_trim_tail(_balance_braces(latex))), number


def prose_share(latex: str) -> float:
    """The fraction of a reading that is words rather than notation."""
    total = len(re.sub(r"[^A-Za-z]", "", signature(latex)))
    return prose_weight(latex) / total if total else 0.0


def prose_weight(latex: str) -> int:
    r"""How much of a candidate is words rather than notation. A crop that
    caught a running head or a sentence comes back as long \mathrm runs."""
    total = 0
    for group in re.findall(r"\\(?:mathrm|textrm|text|mbox|operatorname)\s*\{([^{}]*)\}", latex):
        letters = re.sub(r"[^A-Za-z]", "", group)
        if len(letters) > 3:
            total += len(letters)
    return total


def has_context_prose(latex: str) -> bool:
    r"""True when OCR copied a neighbouring sentence into the formula.

    A wider crop may correctly recover a denominator or an aligned row, but it
    must not turn paragraph transitions such as ``where`` into display maths.
    These words are structural prose in a paper, not mathematical identifiers.
    """
    words = re.sub(r"\\(?:mathrm|textrm|text|mbox|operatorname)\s*", " ", latex)
    words = re.sub(r"[{}\\_^]", " ", words)
    return bool(
        re.search(
            r"\b(?:where|thus|therefore|hence|considered|corresponding|following)\b",
            words,
            re.IGNORECASE,
        )
    )


def plausible_correction(draft: str, candidate: str) -> bool:
    r"""Reject hallucinations and prose; KaTeX remains the final syntax gate.

    Brackets are deliberately not counted. `x \in [0, \infty)` is a balanced
    formula with one bracket in it, and half the analysis papers on the shelf
    open an interval that way.
    """
    if not candidate or len(candidate) > max(12_000, len(draft) * 3):
        return False
    if candidate.count("{") != candidate.count("}"):
        return False
    lowered = candidate.lower()
    if any(word in lowered for word in ("here is", "formula:", "explanation", "```")):
        return False
    return True


_KATEX_ONCE = (
    "const k=require('katex');let s='';"
    "process.stdin.on('data',d=>s+=d);"
    "process.stdin.on('end',()=>{try{k.renderToString(s,{displayMode:true,"
    "throwOnError:true,strict:'ignore',trust:false});process.exit(0)}catch(e){process.exit(1)}});"
)
# The same package and options, answering one JSON-encoded formula per line.
_KATEX_WORKER = (
    "const k=require('katex');"
    "require('readline').createInterface({input:process.stdin}).on('line',l=>{let ok=0;"
    "try{k.renderToString(JSON.parse(l),{displayMode:true,throwOnError:true,strict:'ignore',"
    "trust:false});ok=1}catch(e){}process.stdout.write(ok+'\\n')});"
)


def _katex_valid_once(latex: str) -> bool:
    try:
        result = subprocess.run(
            ["node", "-e", _KATEX_ONCE],
            input=latex,
            text=True,
            capture_output=True,
            timeout=10,
            check=False,
            cwd=ROOT,
        )
        return result.returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


class KatexChecker:
    """The app's KaTeX as the final syntax gate, kept running.

    A fresh `node` for each check cost 56 ms, and one equation asks several
    times over: the fast path, each candidate, the verifier's correction. The
    answers are also remembered, since those questions repeat.
    """

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.process: subprocess.Popen | None = None
        self.answers: OrderedDict[str, bool] = OrderedDict()

    def _stop(self) -> None:
        if self.process is not None:
            try:
                self.process.kill()
            except OSError:
                pass
        self.process = None

    def _ask(self, latex: str) -> bool | None:
        for _ in range(2):
            try:
                if self.process is None or self.process.poll() is not None:
                    self.process = subprocess.Popen(
                        ["node", "-e", _KATEX_WORKER],
                        stdin=subprocess.PIPE,
                        stdout=subprocess.PIPE,
                        stderr=subprocess.DEVNULL,
                        text=True,
                        bufsize=1,
                        cwd=ROOT,
                    )
                assert self.process.stdin and self.process.stdout
                self.process.stdin.write(json.dumps(latex) + "\n")
                self.process.stdin.flush()
                ready, _, _ = select.select([self.process.stdout], [], [], 10)
                if not ready:
                    raise TimeoutError("KaTeX did not answer")
                reply = self.process.stdout.readline().strip()
                if reply in ("0", "1"):
                    return reply == "1"
                raise OSError(f"unexpected KaTeX reply {reply!r}")
            except (OSError, ValueError, TimeoutError, AssertionError):
                self._stop()
        return None

    def valid(self, latex: str) -> bool:
        with self.lock:
            if latex in self.answers:
                self.answers.move_to_end(latex)
                return self.answers[latex]
            answer = self._ask(latex)
            if answer is None:
                answer = _katex_valid_once(latex)
            self.answers[latex] = answer
            while len(self.answers) > 4096:
                self.answers.popitem(last=False)
            return answer


_katex = KatexChecker()


def katex_valid(latex: str) -> bool:
    """Use the same KaTeX package as the app as the final syntax gate."""
    return _katex.valid(latex)


class Trace:
    """A recording of one recognition: every intermediate value, in order.

    Off unless asked for, and the app never asks — the phone wants the answer,
    not the working. `tools/verify-math.js --report` turns it on, and it is the
    only way to see what a wrong equation was wrong *at*: a crop that framed
    the wrong thing, a draft that was already right and was then corrected
    away, or a check that refused a perfectly good reading. Each of those looks
    identical from outside — an equation that did not reach the reader.
    """

    def __init__(self, enabled: bool) -> None:
        self.enabled = enabled
        self.steps: list[dict] = []
        self.candidates: list[dict] = []
        self.decision: dict | None = None

    def step(self, name: str, **fields) -> None:
        if self.enabled:
            self.steps.append({"step": name, **fields})

    def candidate(self, source: str, **fields) -> None:
        if self.enabled:
            self.candidates.append({"source": source, **fields})

    def decide(self, branch: str, **fields) -> None:
        if self.enabled:
            self.decision = {"branch": branch, **fields}

    def json(self) -> dict | None:
        if not self.enabled:
            return None
        return {
            "steps": self.steps,
            "candidates": self.candidates,
            "decision": self.decision,
            # Every number the report shows is compared against one of these,
            # so they travel with the recording rather than being duplicated
            # in the tool that prints it.
            "thresholds": policy(),
        }


def policy() -> dict:
    """Everything that decides whether a reading is accepted. The app keeps
    this with each rejection and only asks again when it changes."""
    visual = visual_thresholds()
    return {
        "revision": 3,
        "pageVerification": "crop, syntax, transcription, context; one recrop and one correction",
        "confidence": MIN_CONFIDENCE,
        "localAgreement": LOCAL_AGREEMENT,
        "cropConsensus": CROP_CONSENSUS,
        "verifierAgreement": 0.55,
        "visualScore": visual["score"],
        "visualOriginalCoverage": visual["original"],
        "visualRenderCoverage": visual["render"],
        "visualWidthError": visual["width"],
        "trustUncheckedScans": TRUST_UNCHECKED_SCANS,
    }


def visual_thresholds() -> dict:
    import visual_verify

    return {
        "score": visual_verify.MIN_VISUAL_SCORE,
        "original": visual_verify.MIN_ORIGINAL_COVERAGE,
        "render": visual_verify.MIN_RENDER_COVERAGE,
        "width": visual_verify.MAX_WIDTH_ERROR,
    }


class OcrRequest(BaseModel):
    image: str
    contextImage: str | None = None
    pageImage: str | None = None
    cropRect: dict[str, float] | None = None
    precedingText: str = Field(default="", max_length=2400)
    followingText: str = Field(default="", max_length=2400)
    cropAttempt: int = Field(default=0, ge=0, le=1)
    mimeType: str = "image/jpeg"
    # What the PDF's own text layer holds for this region: the author's
    # characters, flattened. Optional, and worth a great deal when present.
    pageText: str | None = None
    # …unless the layer is itself a recognition. A scanned book carries
    # somebody else's OCR, and checking one guess against another proves
    # nothing about either.
    pageTextIsOcr: bool = False
    # User tapped an equation that looked wrong. Do not let the usual settled
    # fast path skip the independently framed context reading.
    forceRecheck: bool = False
    # Return the working as well as the answer. Diagnostics only: it makes the
    # response large, renders every candidate to a picture, and is what the
    # report tool asks for.
    trace: bool = False

    @model_validator(mode="after")
    def validate_page_evidence(self):
        if (self.pageImage is None) != (self.cropRect is None):
            raise ValueError("pageImage and cropRect must be supplied together")
        if self.cropRect is not None and not valid_rect(self.cropRect):
            raise ValueError("cropRect must be a normalized page rectangle")
        return self


app = FastAPI(title="Reading Math OCR")
recognizer: Recognizer | None = None
verifier: LatexVerifier | None = None
page_verifier: PageVerifier | None = None


@app.on_event("startup")
def load_model() -> None:
    global recognizer, verifier, page_verifier
    recognizer = Recognizer()
    verifier = LatexVerifier()
    page_verifier = PageVerifier(verifier.client, VERIFIER_MODEL)


@app.get("/health")
def health() -> dict:
    return {
        "ready": recognizer is not None,
        "ocr": f"UniMERNet ({os.path.basename(CONFIG_PATH)})",
        "verifier": VERIFIER_MODEL if verifier and verifier.enabled else None,
        "pageVerifier": page_verifier.model if page_verifier and page_verifier.enabled else None,
        "corroboration": f"page text layer, agreement >= {LOCAL_AGREEMENT}",
        "visualVerification": "rendered LaTeX, bidirectional stroke coverage",
        "scannedPages": "draft trusted" if TRUST_UNCHECKED_SCANS else "verifier or two-crop consensus only",
        "policy": policy(),
    }


def decode_image(value: str) -> tuple[bytes, Image.Image]:
    prefix = "base64,"
    marker = value.find(prefix)
    if marker < 0:
        raise HTTPException(400, "image must be a base64 data URL")
    try:
        raw_value = base64.b64decode(value[marker + len(prefix) :], validate=True)
    except ValueError as error:
        raise HTTPException(400, "invalid base64 image") from error
    if not raw_value or len(raw_value) > MAX_IMAGE_BYTES:
        raise HTTPException(413, "image is empty or too large")
    try:
        parsed = Image.open(io.BytesIO(raw_value))
        if parsed.width * parsed.height > 16_000_000:
            raise ValueError("image exceeds pixel budget")
        parsed.load()
    except Exception as error:
        raise HTTPException(400, "invalid image") from error
    return raw_value, parsed

def recognize_candidates(body: OcrRequest, use_verifier: bool = True) -> dict:
    # A page-aware judge replaces the older crop-only correction pass.
    active_verifier = verifier if use_verifier else None
    raw, image = decode_image(body.image)
    if recognizer is None:
        raise HTTPException(503, "model is still loading")

    trace = Trace(body.trace)
    page_text = (body.pageText or "").strip()
    trusted_text = bool(page_text) and not body.pageTextIsOcr
    trace.step(
        "input",
        size=f"{image.width}x{image.height}",
        pageText=page_text,
        pageTextIsOcr=body.pageTextIsOcr,
        trustedText=trusted_text,
        forceRecheck=body.forceRecheck,
        verifier=VERIFIER_MODEL if active_verifier and active_verifier.enabled else None,
    )

    # Both readings are needed whatever the first one says when a verifier will
    # weigh them both, when the reader asked for a recheck, or when there is no
    # trusted text layer to settle the tight reading against. Then the two
    # crops are read in one batch instead of one after the other.
    context_raw: bytes | None = None
    context: Image.Image | None = None
    context_reading: str | None = None
    both_needed = bool(body.contextImage) and bool(
        body.forceRecheck or (active_verifier and active_verifier.enabled) or not trusted_text
    )
    if both_needed and BATCH_READINGS:
        context_raw, context = decode_image(body.contextImage)
        tight_reading, context_reading = recognizer.predict_many([image, context])
    else:
        tight_reading = recognizer.predict(image)
    tight_repaired = repair_latex(tight_reading)
    first_draft, first_number = separate_equation_number(tight_repaired)
    trace.step(
        "ocr-tight",
        reading=tight_reading,
        repaired=tight_repaired,
        latex=first_draft,
        number=first_number,
    )
    drafts = [first_draft]
    # Keep the observations even when their strings match. Deduplicating the
    # candidate work must not erase evidence that both crops read identically.
    crop_drafts = [first_draft]
    verification_raw = raw
    visual_cache: dict[tuple[str, str | None], object] = {}
    picture_cache: dict[str, str | None] = {}

    def visual(candidate: str, number: str | None = None):
        key = (candidate, number)
        if key not in visual_cache:
            visual_cache[key] = verify_latex_image(image, candidate, number)
        return visual_cache[key]

    def picture(candidate: str) -> str | None:
        """The candidate rendered, so the report can put it under the crop.

        A second TeX run per candidate, which is why it happens only when the
        working was asked for.
        """
        if not trace.enabled or not candidate:
            return None
        if candidate not in picture_cache:
            png = render_latex_png(candidate)
            picture_cache[candidate] = (
                base64.standard_b64encode(png).decode("ascii") if png else None
            )
        return picture_cache[candidate]

    # The wider crop costs a second inference — the largest single cost in the
    # whole pipeline, paid once per equation in a paper that has hundreds. It
    # earns that when the tight reading is doubtful. When the tight reading
    # already accounts for every character the page prints and nothing further
    # is going to look at the picture, there is nothing left for it to settle.
    #
    # This test used to require, as well, that no context crop had been sent.
    # The app always sends one, so the tight reading was never allowed to
    # settle anything and every equation paid for the second inference.
    settled = False
    if not body.forceRecheck and not (active_verifier and active_verifier.enabled) and trusted_text:
        settled_katex = katex_valid(first_draft)
        settled_agreement = page_agreement(first_draft, page_text) if settled_katex else 0.0
        settled_visual = (
            visual(first_draft, first_number)
            if settled_katex and settled_agreement >= LOCAL_AGREEMENT
            else None
        )
        settled = bool(settled_visual and settled_visual.accepted)
        trace.step(
            "fast-path",
            katex=settled_katex,
            agreement=round(settled_agreement, 3),
            missing=page_shortfall(first_draft, page_text),
            visual=settled_visual.json() if settled_visual else None,
            settled=settled,
        )
    else:
        trace.step(
            "fast-path",
            settled=False,
            reason=(
                "the reader asked for a recheck"
                if body.forceRecheck
                else "a verifier is configured, so the wider crop is worth a second candidate"
                if active_verifier and active_verifier.enabled
                else "no trusted text layer to settle against"
            ),
        )
    if body.contextImage and not settled:
        if context is None or context_raw is None:
            context_raw, context = decode_image(body.contextImage)
        verification_raw = context_raw
        if context_reading is None:
            context_reading = recognizer.predict(context)
        context_repaired = repair_latex(context_reading)
        context_draft, context_number = separate_equation_number(context_repaired)
        crop_drafts.append(context_draft)
        trace.step(
            "ocr-context",
            size=f"{context.width}x{context.height}",
            reading=context_reading,
            repaired=context_repaired,
            latex=context_draft,
            number=context_number,
        )
        first_number = first_number or context_number
        if context_draft and context_draft not in drafts:
            drafts.append(context_draft)
    else:
        trace.step(
            "ocr-context",
            skipped=True,
            reason=(
                "the tight reading already settled it" if settled else "no context crop was sent"
            ),
        )
    draft = drafts[0]
    checked = (
        active_verifier.verify(
            verification_raw, body.mimeType, drafts, page_text if trusted_text else "", trace
        )
        if active_verifier and active_verifier.enabled
        else None
    )
    if not (active_verifier and active_verifier.enabled):
        trace.step(
            "verifier-request",
            enabled=False,
            reason="crop-only correction disabled; see page verification" if not use_verifier
            else "no crop-only verifier is configured",
        )

    if checked:
        before = checked["latex"]
        checked["latex"], checked_number = separate_equation_number(repair_latex(before))
        trace.step("verifier-number", before=before, after=checked["latex"], number=checked_number)
        first_number = first_number or checked_number

    # The model that saw the image decides, as long as what it returned will
    # typeset and still says what the page says. The agreement test here is a
    # hallucination guard, not a transcription check: it is deliberately loose,
    # because the correction is expected to differ from the text layer.
    if checked and katex_valid(checked["latex"]) and not has_context_prose(checked["latex"]):
        agreement = page_agreement(checked["latex"], page_text) if trusted_text else 0.0
        corroborated = not trusted_text or len(signature(page_text)) < 6 or agreement >= 0.55
        visual_match = visual(checked["latex"], first_number)
        trace.candidate(
            "verifier",
            latex=checked["latex"],
            katex=True,
            confidence=checked["confidence"],
            agreement=round(agreement, 3) if trusted_text else None,
            missing=page_shortfall(checked["latex"], page_text) if trusted_text else "",
            corroborated=corroborated,
            visual=visual_match.json(),
            render=picture(checked["latex"]),
        )
        if corroborated and checked["confidence"] >= MIN_CONFIDENCE and visual_match.accepted:
            trace.decide("verifier", accepted=True, latex=checked["latex"])
            return {
                "latex": checked["latex"],
                "draft": draft,
                "corrected": checked["latex"] != draft,
                "verified": True,
                "confidence": checked["confidence"],
                "agreement": round(agreement, 3),
                "visual": visual_match.json(),
                "number": first_number,
                "trace": trace.json(),
            }
        trace.step(
            "verifier-gate",
            passed=False,
            corroborated=corroborated,
            confident=checked["confidence"] >= MIN_CONFIDENCE,
            visual=visual_match.accepted,
        )
    elif checked:
        trace.candidate(
            "verifier",
            latex=checked["latex"],
            katex=False,
            confidence=checked["confidence"],
            render=picture(checked["latex"]),
        )
        trace.step("verifier-gate", passed=False, reason="KaTeX will not set the correction")

    # No verifier, or one that would not commit — and the page is still holding
    # evidence of its own. The text layer's characters came out of the file
    # rather than off the page, so a reading that accounts for all of them, and
    # that KaTeX will set, has been checked against the document itself. That
    # is a weaker statement than "a model looked at the picture" and a much
    # stronger one than "the OCR returned something".
    #
    # Of the two readings, the tight crop is the one framed on the formula, so
    # it is the default. The context crop displaces it only by accounting for
    # meaningfully more of what the page prints: it reaches into the lines
    # above and below, and what it finds there is as often a sentence as a
    # missing exponent.
    consensus_score = reading_consensus(*crop_drafts) if len(crop_drafts) == 2 else 0.0
    consensus = consensus_score >= CROP_CONSENSUS
    best = None
    for position, candidate in enumerate(drafts):
        source = "tight crop" if position == 0 else "context crop"
        if not candidate or not katex_valid(candidate) or has_context_prose(candidate):
            trace.candidate(
                source,
                latex=candidate,
                katex=False,
                contextProse=has_context_prose(candidate) if candidate else False,
                render=picture(candidate),
            )
            continue
        agreement = page_agreement(candidate, page_text) if trusted_text else 0.0
        visual_match = visual(candidate, first_number)
        # Only for choosing between the two crops. A formula may legitimately
        # name a lattice or end in "for all x"; what this discounts is a
        # reading that is mostly words, which is what a crop that caught a
        # heading or a sentence comes back as.
        preference = agreement + 0.35 * visual_match.score - 0.15 * prose_share(candidate)
        corroborated = consensus or (trusted_text and agreement >= LOCAL_AGREEMENT)
        admissible = visual_match.accepted and (
            corroborated or (not trusted_text and TRUST_UNCHECKED_SCANS)
        )
        trace.candidate(
            source,
            latex=candidate,
            katex=True,
            agreement=round(agreement, 3) if trusted_text else None,
            missing=page_shortfall(candidate, page_text) if trusted_text else "",
            prose=round(prose_share(candidate), 3),
            preference=round(preference, 3),
            admissible=admissible,
            visual=visual_match.json(),
            render=picture(candidate),
        )
        # A high text-overlap score must not let a failed image comparison
        # displace a candidate that actually passes every acceptance gate.
        if (best is None or (admissible and not best[4]) or
                (admissible == best[4] and preference > best[2] + (0.05 if position else 0))):
            best = (candidate, agreement, preference, visual_match, admissible)

    if best:
        candidate, agreement, _preference, visual_match, admissible = best
        # Two independently framed crops reading the same thing is its own
        # corroboration, and needs no text layer at all — which is what a
        # scanned page amounts to, since its "text" is somebody else's OCR.
        # Layout-only spacing differences may agree; changed scripts, symbol
        # order, delimiters, case or accents must not count as corroboration.
        # A scanned page has no honest local check left: its text layer is a
        # guess and cannot referee another one. Two crops reading the same
        # formula still can. Beyond that it takes a model that can look at the
        # picture — which is what the verifier key is for, and what
        # TRUST_UNCHECKED_SCANS says to do without one.
        corroborated = consensus or (trusted_text and agreement >= LOCAL_AGREEMENT)
        trace.step(
            "corroboration",
            chosen=candidate,
            consensus=round(consensus_score, 3) if len(crop_drafts) > 1 else None,
            consensusPasses=consensus,
            agreement=round(agreement, 3) if trusted_text else None,
            agreementPasses=bool(trusted_text and agreement >= LOCAL_AGREEMENT),
            visual=visual_match.accepted,
            trustUncheckedScans=TRUST_UNCHECKED_SCANS,
            corroborated=corroborated,
        )
        if admissible:
            trace.decide("local corroboration", accepted=True, latex=candidate)
            return {
                "latex": candidate,
                "draft": draft,
                "corrected": candidate != draft,
                "verified": True,
                # Never as sure as a model that saw the page: the floor the app
                # accepts, raised a little by a reading that accounts for every
                # character the page prints — and left at the floor for a scan
                # taken on trust.
                "confidence": (
                    round(min(0.94, MIN_CONFIDENCE + 0.08 * agreement), 3)
                    if corroborated
                    else MIN_CONFIDENCE
                ),
                "agreement": round(agreement, 3) if trusted_text else None,
                "visual": visual_match.json(),
                "number": first_number,
                "trace": trace.json(),
            }

    # Keep the draft for diagnostics and later re-verification, but never mark
    # it trustworthy merely because it is non-empty.
    trace.decide(
        "nothing corroborated",
        accepted=False,
        latex=draft,
        reason=(
            "no candidate KaTeX will set"
            if best is None
            else "the best reading was not corroborated, or its rendering did not match the crop"
        ),
    )
    return {
        "latex": draft,
        "draft": draft,
        "corrected": False,
        "verified": False,
        "confidence": 0,
        "agreement": round(page_agreement(draft, page_text), 3) if trusted_text else None,
        "visual": visual(draft, first_number).json() if draft else None,
        "number": first_number,
        "trace": trace.json(),
    }


@app.post("/v1/equation")
def equation(body: OcrRequest) -> dict:
    judge = page_verifier
    if not judge or not judge.enabled:
        return recognize_candidates(body)

    checks = {"crop": None, "syntax": None, "transcription": None, "context": "unknown"}
    history = []
    result = {"latex": "", "draft": "", "verified": False, "confidence": 0, "number": None}

    def finish(action, reason, **extra):
        return {**result, "verification": {"checks": checks, "action": action,
                "reason": reason, "model": judge.model, "cropRect": body.cropRect,
                "cropAttempt": body.cropAttempt, "attempts": history}, **extra}

    if not body.pageImage or not body.cropRect:
        return finish("review", "Full page and crop coordinates are needed for verification.")
    # Validate supplied images even when the external model would accept URLs.
    # Only decoded, bounded data images leave this process.
    _, page = decode_image(body.pageImage)
    _, crop_image = decode_image(body.image)
    def image_url(image):
        output = io.BytesIO()
        image.convert("RGB").save(output, format="JPEG", quality=90)
        return "data:image/jpeg;base64," + base64.b64encode(output.getvalue()).decode("ascii")

    images = [("Full PDF page", image_url(page)), ("Proposed equation crop", image_url(crop_image))]
    evidence = {"cropRect": body.cropRect, "regionText": (body.pageText or "")[:2400],
                "textIsOcr": body.pageTextIsOcr, "precedingText": body.precedingText,
                "followingText": body.followingText}
    crop = judge.ask("crop", images, evidence)
    history.append({"stage": "crop", "decision": crop})
    if crop is None:
        return finish("retry", "The crop verifier was unavailable or returned an invalid decision.")
    checks["crop"] = crop
    crop_ok = crop["complete"] and not crop["extraContent"] and not crop["wrongEquation"] and crop["confidence"] >= MIN_CONFIDENCE
    if not crop_ok:
        rect = nearby_rect(crop.get("suggestedRect"), body.cropRect) if body.cropAttempt == 0 else None
        return finish("recrop" if rect else "review", crop["reason"], retryRect=rect)

    result = recognize_candidates(body, use_verifier=False)
    # The local recognizer's corroboration cannot bypass an explicit VLM failure.
    result["verified"] = False
    result["confidence"] = 0
    candidate = result["latex"]
    original_draft = result["draft"]
    for attempt in range(2):
        syntax = bool(candidate) and katex_valid(candidate) and not has_context_prose(candidate)
        checks["syntax"] = syntax
        rendered = render_latex_png(candidate) if syntax else None
        comparison_images = images + ([("Rendered candidate LaTeX", png_url(rendered))] if rendered else [])
        decision = judge.ask("transcription", comparison_images, {**evidence, "latex": candidate,
                             "syntaxValid": syntax, "renderAvailable": rendered is not None})
        history.append({"stage": "transcription", "latex": candidate, "decision": decision})
        if decision is None:
            return finish("retry", "The transcription verifier was unavailable or returned an invalid decision.")
        checks["transcription"] = decision
        checks["context"] = decision["context"]
        # A contextual objection never changes the printed equation.
        if decision["context"] == "inconsistent":
            return finish("review", decision["reason"])
        if syntax and decision["matchesImage"] and decision["confidence"] >= MIN_CONFIDENCE:
            visual = verify_latex_image(crop_image, candidate, result["number"])
            result["visual"] = visual.json()
            if rendered and visual.accepted:
                result.update(latex=candidate, draft=original_draft, verified=True,
                              confidence=decision["confidence"], corrected=candidate != original_draft)
                return finish("accept", decision["reason"])
        correction = decision.get("correctedLatex")
        if attempt == 0 and correction and correction != candidate and (not syntax or not decision["matchesImage"]):
            candidate, _ = separate_equation_number(repair_latex(correction))
            continue
        return finish("review", decision["reason"] or "The transcription could not be verified.")
    return finish("review", "The correction budget was exhausted.")
