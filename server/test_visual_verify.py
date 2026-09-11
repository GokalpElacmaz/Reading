"""Fast deterministic checks for the geometric equation verifier."""

from PIL import Image

from visual_verify import _ink_mask, compare_masks, render_latex, verify_latex_image


def require(value, message: str) -> None:
    if not value:
        raise AssertionError(message)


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


if __name__ == "__main__":
    main()
