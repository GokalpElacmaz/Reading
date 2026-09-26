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

from collections import OrderedDict
from dataclasses import asdict, dataclass
import io
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import threading

import numpy as np
from PIL import Image
from scipy.ndimage import distance_transform_edt


LATEX = os.environ.get("MATH_LATEX_BIN", shutil.which("pdflatex") or "")
PDFTOPPM = os.environ.get("MATH_PDFTOPPM_BIN", shutil.which("pdftoppm") or "")
TARGET_INK_HEIGHT = 112
MAX_WORK_WIDTH = 2400
# A stroke explains another when it passes within this many working pixels.
STROKE_RADIUS = 3.2
X_SCALES = (0.90, 0.94, 0.97, 1.0, 1.03, 1.06, 1.10)
X_SHIFTS = (-10, -6, -3, 0, 3, 6, 10)
Y_SHIFTS = (-5, -2, 0, 2, 5)
# Where the crop's mask is placed on the working canvas.
FIXED_X, FIXED_Y = 12, 8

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


# OCR output is inserted only into a local, network-disabled TeX process.
# Disable the commands that could read/write arbitrary paths or execute
# programs even if a malicious PDF induces them in the OCR output.
_FORBIDDEN = re.compile(
    r"\\(?:input|include|openin|openout|read|write|special|usepackage|documentclass|begin\s*\{document|end\s*\{document|csname)\b",
    re.IGNORECASE,
)
_PREAMBLE = r"""\documentclass[12pt]{article}
\usepackage{amsmath,amssymb,mathtools}
\pdfpagewidth=16in\pdfpageheight=4in
\setlength{\oddsidemargin}{-0.8in}\setlength{\topmargin}{-0.9in}
\setlength{\textwidth}{15.5in}\setlength{\textheight}{3.5in}
\pagestyle{empty}
\begin{document}
"""


def _tex_document(formulas: list[str]) -> str:
    """One formula per page, each page set exactly as a document of its own."""
    pages = "\n\\newpage\n".join(r"\noindent\(\displaystyle " + latex + r"\)" for latex in formulas)
    return _PREAMBLE + pages + "\n\\end{document}\n"


def _renderable(latex: str) -> bool:
    return bool(LATEX and PDFTOPPM and latex and len(latex) <= 12_000 and not _FORBIDDEN.search(latex))


def _crop_rendered(png: Path) -> Image.Image | None:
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


def _compile(formulas: list[str], first_page_only: bool = False) -> list[Image.Image | None] | None:
    """Typeset the formulas in one TeX run, one per page.

    None when the run failed as a whole, or when its pages do not line up one
    to one with the formulas — a formula that TeX refuses halts the run, and
    one that runs past its page shifts every page after it.
    """
    allowance = 8 + 2 * (len(formulas) - 1)
    try:
        with tempfile.TemporaryDirectory(prefix="reading-math-") as tmp:
            root = Path(tmp)
            (root / "formula.tex").write_text(_tex_document(formulas), encoding="utf-8")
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
                timeout=allowance,
                check=False,
            )
            pdf = root / "formula.pdf"
            if compiled.returncode or not pdf.exists():
                return None
            command = [PDFTOPPM, "-f", "1"]
            if first_page_only:
                command += ["-l", "1"]
            command += ["-r", "240", "-gray", "-png", str(pdf), str(root / "formula")]
            rastered = subprocess.run(
                command,
                cwd=tmp,
                env=env,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=allowance,
                check=False,
            )
            pages = sorted(root.glob("formula-*.png"), key=lambda page: int(page.stem.rsplit("-", 1)[1]))
            if rastered.returncode or len(pages) != len(formulas):
                return None
            return [_crop_rendered(page) for page in pages]
    except (OSError, subprocess.SubprocessError, ValueError):
        return None


_rendered: OrderedDict[str, Image.Image | None] = OrderedDict()
_rendered_lock = threading.Lock()
_RENDERED_KEPT = 256


def render_latex_many(formulas: list[str]) -> list[Image.Image | None]:
    """Render formulas to tightly cropped grayscale images, in one TeX run.

    A candidate is compared in up to three forms — as read, against the crop
    with its margin number cut off, and with the number typeset beside it —
    and each form used to be a pdflatex run of its own, about 300 ms apiece.
    Renderings are also kept: the same candidate is asked for again by the
    next variant, the other crop's reading, and the trace.
    """
    found: dict[str, Image.Image | None] = {}
    with _rendered_lock:
        for latex in formulas:
            if latex in _rendered:
                _rendered.move_to_end(latex)
                found[latex] = _rendered[latex]
    wanted = [latex for latex in dict.fromkeys(formulas) if latex not in found]
    typeset = [latex for latex in wanted if _renderable(latex)]
    for latex in wanted:
        if latex not in typeset:
            found[latex] = None
    if typeset:
        images = _compile(typeset) if len(typeset) > 1 else None
        if images is None:
            # A run each, first page only: exactly the single render.
            images = []
            for latex in typeset:
                single = _compile([latex], first_page_only=True)
                images.append(single[0] if single else None)
        with _rendered_lock:
            for latex, image in zip(typeset, images):
                found[latex] = image
                _rendered[latex] = image
                _rendered.move_to_end(latex)
            while len(_rendered) > _RENDERED_KEPT:
                _rendered.popitem(last=False)
    return [found[latex] for latex in formulas]


def render_latex(latex: str) -> Image.Image | None:
    """Render a formula to a tightly cropped grayscale image."""
    return render_latex_many([latex])[0]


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


def _match(original_coverage: float, render_coverage: float, width_error: float, x_scale: float, dx: int, dy: int) -> VisualMatch:
    harmonic = (
        2 * original_coverage * render_coverage / (original_coverage + render_coverage)
        if original_coverage + render_coverage
        else 0.0
    )
    score = harmonic * max(0.0, 1.0 - 0.55 * width_error)
    return VisualMatch(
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


def compare_masks(original: np.ndarray, rendered: np.ndarray) -> VisualMatch:
    """Align two prepared masks and return the best bidirectional match.

    The search tries 245 alignments. Each used to place the rendering on a new
    canvas and take two fresh distance transforms, 490 in all, although only
    the placement changes between them. Here the crop's transform is taken
    once per stretch and the rendering's reach once per stretch, and each
    alignment only reads them at an offset — the same numbers, about 750 ms
    faster. `server/test_visual_verify.py` holds the old search as the
    reference and checks the two agree exactly.

    Offsets hold because the crop's mask sits FIXED_X pixels in from the left
    edge: ink of the rendering cut off by that edge could only have explained
    crop pixels within STROKE_RADIUS of it, and there are none. Any placement
    that would be cut off on another edge uses the direct computation.
    """
    original = _resize_mask(original, TARGET_INK_HEIGHT)
    reach = int(np.ceil(STROKE_RADIUS)) + 1
    best: VisualMatch | None = None
    # Horizontal stretch absorbs font/kerning differences, but is constrained
    # so a missing tail cannot simply be stretched to the original width.
    for x_scale in X_SCALES:
        candidate = _resize_mask(rendered, TARGET_INK_HEIGHT, x_scale)
        work_w = min(MAX_WORK_WIDTH, max(original.shape[1], candidate.shape[1]) + 24)
        work_h = TARGET_INK_HEIGHT + 16
        fixed = _place(original, work_w, work_h, FIXED_X, FIXED_Y)
        fixed_count = int(fixed.sum())
        near_fixed = distance_transform_edt(~fixed) <= STROKE_RADIUS if fixed_count else None
        near_candidate = (
            distance_transform_edt(~np.pad(candidate, reach)) <= STROKE_RADIUS if candidate.any() else None
        )
        expected_x = FIXED_X + (original.shape[1] - candidate.shape[1]) // 2
        width_error = abs(original.shape[1] - candidate.shape[1]) / max(
            original.shape[1], candidate.shape[1], 1
        )
        height, width = candidate.shape
        for dx in X_SHIFTS:
            for dy in Y_SHIFTS:
                x, y = expected_x + dx, FIXED_Y + dy
                if x + width > work_w or y < 0 or y + height > work_h:
                    moving = _place(candidate, work_w, work_h, x, y)
                    original_coverage = _coverage(fixed, moving, STROKE_RADIUS)
                    render_coverage = _coverage(moving, fixed, STROKE_RADIUS)
                else:
                    left = max(0, x)
                    visible = candidate[:, left - x :]
                    moving_count = int(visible.sum())
                    if not fixed_count or not moving_count:
                        original_coverage = render_coverage = 0.0
                    else:
                        # Crop ink within reach of the rendering's strokes.
                        ox, oy = x - reach, y - reach
                        cx0, cy0 = max(0, ox), max(0, oy)
                        cx1 = min(work_w, ox + near_candidate.shape[1])
                        cy1 = min(work_h, oy + near_candidate.shape[0])
                        hits = int(
                            (fixed[cy0:cy1, cx0:cx1] & near_candidate[cy0 - oy : cy1 - oy, cx0 - ox : cx1 - ox]).sum()
                        )
                        original_coverage = hits / fixed_count
                        # Rendering ink within reach of the crop's strokes.
                        explained = int((near_fixed[y : y + height, left : x + width] & visible).sum())
                        render_coverage = explained / moving_count
                match = _match(original_coverage, render_coverage, width_error, x_scale, dx, dy)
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
    forms = list(dict.fromkeys(variant for variant, _ in variants))
    renderings = dict(zip(forms, render_latex_many(forms)))
    matches: list[VisualMatch] = []
    for variant, reference_mask in variants:
        rendered = renderings[variant]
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
