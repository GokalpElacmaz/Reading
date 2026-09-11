"""Geometric verification of an image-to-LaTeX transcription.

The OCR model says *what* an equation is.  This module asks a narrower,
deterministic question: after rendering that answer, does its ink account for
all of the ink in the PDF crop, and vice versa?  Bidirectional coverage is
important: a truncated answer can match its prefix almost perfectly while
leaving the right-hand side of the original unexplained.

Exact pixels are intentionally not compared. PDF fonts, Computer Modern,
antialiasing, stroke weight and kerning differ. Both images are reduced to
ink masks, normalized by height, and compared using distance-to-nearest-stroke
under a small search over horizontal font stretch and translation.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass
import io
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

import numpy as np
from PIL import Image
from scipy.ndimage import distance_transform_edt


LATEX = os.environ.get("MATH_LATEX_BIN", shutil.which("pdflatex") or "")
PDFTOPPM = os.environ.get("MATH_PDFTOPPM_BIN", shutil.which("pdftoppm") or "")
TARGET_INK_HEIGHT = 112
MAX_WORK_WIDTH = 2400

# Deliberately conservative defaults. They can be calibrated against a corpus
# without changing the app/server protocol.
MIN_ORIGINAL_COVERAGE = float(os.environ.get("MATH_VISUAL_ORIGINAL_COVERAGE", "0.72"))
MIN_RENDER_COVERAGE = float(os.environ.get("MATH_VISUAL_RENDER_COVERAGE", "0.70"))
MIN_VISUAL_SCORE = float(os.environ.get("MATH_VISUAL_SCORE", "0.74"))
MAX_WIDTH_ERROR = float(os.environ.get("MATH_VISUAL_WIDTH_ERROR", "0.24"))


@dataclass(frozen=True)
class VisualMatch:
    available: bool
    accepted: bool
    score: float = 0.0
    original_coverage: float = 0.0
    render_coverage: float = 0.0
    width_error: float = 1.0
    x_scale: float = 1.0
    x_shift: int = 0
    y_shift: int = 0
    reason: str = ""

    def json(self) -> dict:
        return asdict(self)


def _tex_document(latex: str) -> str:
    # OCR output is inserted only into a local, network-disabled TeX process.
    # Disable the commands that could read/write arbitrary paths or execute
    # programs even if a malicious PDF induces them in the OCR output.
    return r"""\documentclass[12pt]{article}
\usepackage{amsmath,amssymb,mathtools}
\pdfpagewidth=16in\pdfpageheight=4in
\setlength{\oddsidemargin}{-0.8in}\setlength{\topmargin}{-0.9in}
\setlength{\textwidth}{15.5in}\setlength{\textheight}{3.5in}
\pagestyle{empty}
\begin{document}
\noindent\(\displaystyle %s\)
\end{document}
""" % latex


def render_latex(latex: str) -> Image.Image | None:
    """Render a formula to a tightly cropped grayscale image."""
    forbidden = re.compile(
        r"\\(?:input|include|openin|openout|read|write|special|usepackage|documentclass|begin\s*\{document|end\s*\{document|csname)\b",
        re.IGNORECASE,
    )
    if not LATEX or not PDFTOPPM or not latex or len(latex) > 12_000 or forbidden.search(latex):
        return None
    try:
        with tempfile.TemporaryDirectory(prefix="reading-math-") as tmp:
            root = Path(tmp)
            (root / "formula.tex").write_text(_tex_document(latex), encoding="utf-8")
            env = {
                "PATH": os.environ.get("PATH", ""),
                "HOME": tmp,
                "TEXMFOUTPUT": tmp,
                "openin_any": "p",
                "openout_any": "p",
            }
            compiled = subprocess.run(
                [LATEX, "-no-shell-escape", "-interaction=batchmode", "-halt-on-error", "formula.tex"],
                cwd=tmp,
                env=env,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=8,
                check=False,
            )
            pdf = root / "formula.pdf"
            if compiled.returncode or not pdf.exists():
                return None
            rastered = subprocess.run(
                [PDFTOPPM, "-f", "1", "-singlefile", "-r", "240", "-gray", "-png", str(pdf), str(root / "formula")],
                cwd=tmp,
                env=env,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=8,
                check=False,
            )
            png = root / "formula.png"
            if rastered.returncode or not png.exists():
                return None
            with Image.open(png) as image:
                gray = image.convert("L")
                values = np.asarray(gray, dtype=np.uint8)
                ink = values < 242
                ys, xs = np.nonzero(ink)
                if len(xs) < 8:
                    return None
                # Touching the artificial page boundary means the candidate
                # was not fully rendered; do not use a clipped reference.
                if xs.min() <= 2 or ys.min() <= 2 or xs.max() >= gray.width - 3 or ys.max() >= gray.height - 3:
                    return None
                box = (
                    max(0, int(xs.min()) - 12),
                    max(0, int(ys.min()) - 12),
                    min(gray.width, int(xs.max()) + 13),
                    min(gray.height, int(ys.max()) + 13),
                )
                return gray.crop(box).copy()
    except (OSError, subprocess.SubprocessError, ValueError):
        return None


def _ink_mask(image: Image.Image) -> np.ndarray | None:
    """Turn dark-on-light or light-on-dark input into a cropped ink mask."""
    gray = np.asarray(image.convert("L"), dtype=np.float32)
    if gray.ndim != 2 or min(gray.shape) < 2:
        return None
    border = np.concatenate((gray[0], gray[-1], gray[:, 0], gray[:, -1]))
    background = float(np.median(border))
    delta = np.abs(gray - background)
    # JPEG ringing is generally below 12. Keep antialiased strokes while
    # excluding compression noise and slightly textured paper.
    strong = delta >= max(12.0, float(np.percentile(delta, 78)) * 0.35)
    ys, xs = np.nonzero(strong)
    if len(xs) < 8:
        return None
    y0, y1 = max(0, int(ys.min()) - 2), min(gray.shape[0], int(ys.max()) + 3)
    x0, x1 = max(0, int(xs.min()) - 2), min(gray.shape[1], int(xs.max()) + 3)
    return strong[y0:y1, x0:x1]


def _resize_mask(mask: np.ndarray, height: int, x_scale: float = 1.0) -> np.ndarray:
    scale = height / max(1, mask.shape[0])
    width = min(MAX_WORK_WIDTH, max(1, round(mask.shape[1] * scale * x_scale)))
    image = Image.fromarray(mask.astype(np.uint8) * 255)
    resized = image.resize((width, height), Image.Resampling.BILINEAR)
    return np.asarray(resized) >= 72


def _place(mask: np.ndarray, width: int, height: int, x: int, y: int) -> np.ndarray:
    canvas = np.zeros((height, width), dtype=bool)
    left, top = max(0, x), max(0, y)
    right, bottom = min(width, x + mask.shape[1]), min(height, y + mask.shape[0])
    if right > left and bottom > top:
        canvas[top:bottom, left:right] = mask[top - y : bottom - y, left - x : right - x]
    return canvas


def _coverage(source: np.ndarray, target: np.ndarray, radius: float) -> float:
    count = int(source.sum())
    if not count or not target.any():
        return 0.0
    distance = distance_transform_edt(~target)
    return float((distance[source] <= radius).mean())


def compare_masks(original: np.ndarray, rendered: np.ndarray) -> VisualMatch:
    """Align two prepared masks and return the best bidirectional match."""
    original = _resize_mask(original, TARGET_INK_HEIGHT)
    best: VisualMatch | None = None
    # Horizontal stretch absorbs font/kerning differences, but is constrained
    # so a missing tail cannot simply be stretched to the original width.
    for x_scale in (0.90, 0.94, 0.97, 1.0, 1.03, 1.06, 1.10):
        candidate = _resize_mask(rendered, TARGET_INK_HEIGHT, x_scale)
        work_w = min(MAX_WORK_WIDTH, max(original.shape[1], candidate.shape[1]) + 24)
        work_h = TARGET_INK_HEIGHT + 16
        fixed = _place(original, work_w, work_h, 12, 8)
        expected_x = 12 + (original.shape[1] - candidate.shape[1]) // 2
        for dx in (-10, -6, -3, 0, 3, 6, 10):
            for dy in (-5, -2, 0, 2, 5):
                moving = _place(candidate, work_w, work_h, expected_x + dx, 8 + dy)
                original_coverage = _coverage(fixed, moving, 3.2)
                render_coverage = _coverage(moving, fixed, 3.2)
                width_error = abs(original.shape[1] - candidate.shape[1]) / max(
                    original.shape[1], candidate.shape[1], 1
                )
                harmonic = (
                    2 * original_coverage * render_coverage / (original_coverage + render_coverage)
                    if original_coverage + render_coverage
                    else 0.0
                )
                score = harmonic * max(0.0, 1.0 - 0.55 * width_error)
                match = VisualMatch(
                    available=True,
                    accepted=(
                        score >= MIN_VISUAL_SCORE
                        and original_coverage >= MIN_ORIGINAL_COVERAGE
                        and render_coverage >= MIN_RENDER_COVERAGE
                        and width_error <= MAX_WIDTH_ERROR
                    ),
                    score=round(score, 4),
                    original_coverage=round(original_coverage, 4),
                    render_coverage=round(render_coverage, 4),
                    width_error=round(width_error, 4),
                    x_scale=x_scale,
                    x_shift=dx,
                    y_shift=dy,
                    reason="",
                )
                if best is None or match.score > best.score:
                    best = match
    return best or VisualMatch(available=True, accepted=False, reason="no alignment")


def _without_right_margin_number(mask: np.ndarray) -> np.ndarray | None:
    """Remove a small final ink cluster separated by an equation-number gap."""
    occupied = np.flatnonzero(mask.any(axis=0))
    if len(occupied) < 2:
        return None
    gaps = np.diff(occupied)
    at = int(np.argmax(gaps))
    gap = int(gaps[at] - 1)
    cut = int(occupied[at] + 1)
    suffix_width = int(occupied[-1] - occupied[at + 1] + 1)
    if (
        gap < max(10, round(mask.shape[1] * 0.04))
        or suffix_width > mask.shape[1] * 0.20
        or cut < mask.shape[1] * 0.25
    ):
        return None
    body = mask[:, :cut]
    return body if body.any() else None


def verify_latex_image(original: Image.Image, latex: str, number: str | None = None) -> VisualMatch:
    """Render ``latex`` and compare it with an original PDF equation crop."""
    original_mask = _ink_mask(original)
    if original_mask is None:
        return VisualMatch(available=True, accepted=False, reason="insufficient ink")
    # Some detector rectangles contain the printed number and some stop before
    # it. Compare both legal interpretations and keep the stronger one.
    variants: list[tuple[str, np.ndarray]] = [(latex, original_mask)]
    if number and all(ch.isalnum() or ch in ".-" for ch in number):
        body_mask = _without_right_margin_number(original_mask)
        if body_mask is not None:
            variants.append((latex, body_mask))
        variants.append((rf"{latex}\qquad\mathrm{{({number})}}", original_mask))
    matches: list[VisualMatch] = []
    for variant, reference_mask in variants:
        rendered = render_latex(variant)
        if rendered is None:
            continue
        rendered_mask = _ink_mask(rendered)
        if rendered_mask is not None:
            matches.append(compare_masks(reference_mask, rendered_mask))
    if not matches:
        return VisualMatch(available=False, accepted=False, reason="render unavailable")
    return max(matches, key=lambda match: match.score)


def render_latex_png(latex: str) -> bytes | None:
    """The candidate as a picture, for the trace report.

    The comparison above works on ink masks, which are not something a person
    can read. Seeing the crop and a rendering of what was made of it, one above
    the other, is the fastest way to tell a misread symbol from a badly framed
    crop — so the report asks for the picture separately rather than trying to
    reconstruct it from the masks.
    """
    image = render_latex(latex)
    if image is None:
        return None
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()
