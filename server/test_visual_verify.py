"""Fast deterministic checks for the geometric equation verifier."""

import time

import numpy as np
from PIL import Image
from scipy.ndimage import distance_transform_edt

import visual_verify
from visual_verify import (
    VisualMatch,
    _compile,
    _coverage,
    _ink_mask,
    _place,
    _resize_mask,
    compare_masks,
    render_latex,
    render_latex_many,
    verify_latex_image,
)


def require(value, message: str) -> None:
    if not value:
        raise AssertionError(message)


def reference_compare_masks(original: np.ndarray, rendered: np.ndarray) -> VisualMatch:
    """The alignment search as it was before it was made incremental: a new
    canvas and two distance transforms for every alignment. Kept only as the
    reference the fast search must agree with exactly."""
    original = _resize_mask(original, visual_verify.TARGET_INK_HEIGHT)
    best = None
    for x_scale in (0.90, 0.94, 0.97, 1.0, 1.03, 1.06, 1.10):
        candidate = _resize_mask(rendered, visual_verify.TARGET_INK_HEIGHT, x_scale)
        work_w = min(visual_verify.MAX_WORK_WIDTH, max(original.shape[1], candidate.shape[1]) + 24)
        work_h = visual_verify.TARGET_INK_HEIGHT + 16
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
                match = visual_verify._match(original_coverage, render_coverage, width_error, x_scale, dx, dy)
                if best is None or match.score > best.score:
                    best = match
    return best or VisualMatch(available=True, accepted=False, reason="no alignment")


def check_fast_search_is_exact() -> None:
    formulas = [
        r"E=mc^2+\Delta E",
        r"E=mc^2",
        r"\int_0^1 x^3\,dx",
        r"\frac{\partial^2 \phi}{\partial t^2} - \nabla^2 \phi + m^2 \phi = \lambda \phi^3",
        r"x",
        r"\sum_{n=0}^{\infty} \frac{(-1)^n}{2n+1} = \frac{\pi}{4} \qquad \mathrm{(3.2)}",
    ]
    masks = [_ink_mask(image) for image in render_latex_many(formulas)]
    rng = np.random.default_rng(7)
    for _ in range(6):
        noise = rng.random((rng.integers(20, 80), rng.integers(40, 900))) > 0.8
        noise[0, 0] = noise[-1, -1] = True
        masks.append(noise)
    # Wider than the working canvas, so placements clip on the right.
    masks.append(rng.random((12, 400)) > 0.5)
    pairs = [(a, b) for a in masks for b in masks]
    started = time.perf_counter()
    reference = [reference_compare_masks(a, b) for a, b in pairs]
    slow = time.perf_counter() - started
    started = time.perf_counter()
    fast = [compare_masks(a, b) for a, b in pairs]
    quick = time.perf_counter() - started
    for index, (expected, actual) in enumerate(zip(reference, fast)):
        require(expected == actual, f"pair {index}: fast search {actual} differs from reference {expected}")
    print(f" fast search matches the reference on {len(pairs)} pairs ({slow / quick:.0f}x faster)")


def check_one_run_renders_like_many() -> None:
    formulas = [r"E=mc^2+\Delta E", r"\int_0^1 x^3\,dx", r"a \qquad\mathrm{(12)}", r"\badcommand{x}", r"\frac{1}{2}"]
    visual_verify._rendered.clear()
    together = render_latex_many(formulas)
    for latex, image in zip(formulas, together):
        alone = _compile([latex], first_page_only=True)
        alone = alone[0] if alone else None
        require((image is None) == (alone is None), f"{latex}: availability differs")
        if image is not None:
            require(
                np.array_equal(np.asarray(image), np.asarray(alone)),
                f"{latex}: rendered in one run differs from rendered alone",
            )
    print(f" one TeX run renders {len(formulas)} formulas exactly as separate runs do")


def main() -> None:
    full = render_latex(r"E=mc^2+\Delta E")
    same = render_latex(r"E=mc^2+\Delta E")
    short = render_latex(r"E=mc^2")
    wrong = render_latex(r"\int_0^1 x^3\,dx")
    require(all(image is not None for image in (full, same, short, wrong)), "LaTeX renderer unavailable")

    exact = compare_masks(_ink_mask(full), _ink_mask(same))
    truncated = compare_masks(_ink_mask(full), _ink_mask(short))
    different = compare_masks(_ink_mask(full), _ink_mask(wrong))
    require(exact.accepted and exact.score > 0.95, f"exact rejected: {exact}")
    require(not truncated.accepted, f"truncated accepted: {truncated}")
    require(not different.accepted, f"different accepted: {different}")

    # PDF crops may have a different raster size. Uniform resizing must not
    # change the decision.
    scaled = full.resize((full.width * 2, full.height * 2), Image.Resampling.BICUBIC)
    scale_match = verify_latex_image(scaled, r"E=mc^2+\Delta E")
    require(scale_match.accepted, f"scaled match rejected: {scale_match}")

    # Journals put equation numbers against the far margin rather than at a
    # fixed \qquad distance. The independently identified number may be
    # removed for body comparison, but that must not allow a truncated body.
    label = render_latex(r"\mathrm{(1.1)}")
    numbered = Image.new("L", (full.width + label.width + 260, max(full.height, label.height)), 255)
    numbered.paste(full, (0, (numbered.height - full.height) // 2))
    numbered.paste(label, (numbered.width - label.width, (numbered.height - label.height) // 2))
    numbered_match = verify_latex_image(numbered, r"E=mc^2+\Delta E", "1.1")
    numbered_short = verify_latex_image(numbered, r"E=mc^2", "1.1")
    require(numbered_match.accepted, f"margin-number match rejected: {numbered_match}")
    require(not numbered_short.accepted, f"number hid truncated body: {numbered_short}")

    print("visual verification ok")
    print(" exact   ", exact)
    print(" truncated", truncated)
    print(" different", different)
    print(" scaled   ", scale_match)
    print(" numbered ", numbered_match)
    print(" number+short", numbered_short)
    check_fast_search_is_exact()
    check_one_run_renders_like_many()


if __name__ == "__main__":
    main()
