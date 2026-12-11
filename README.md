# Reading

A personal reading environment for the phone. You lie down, open one thing, see
six readings, tap one, and you are back inside the argument.

It is not a library app. There is no inbox to clear, no tagging, no streak, no
goal, no daily check-in. The only thing it asks you to do is read.

## The idea

Two versions of you collaborate. **Curious-you** finds papers, books and essays
and throws them in. **Tired-lying-down-you** is offered three or six attractive
doors and picks one. Everything the system needs — where you stopped, how far you
got, what has gone dormant — is produced automatically by the act of reading.

## The six doors

The home screen is a shelf of six, and the rule is simple enough to hold in your
head:

| Slot | What it is | Why |
| --- | --- | --- |
| 2 × **Continue** | your most-progressed unfinished readings, touched within two weeks | momentum |
| 2 × **New** | recently captured, not meaningfully started | novelty |
| 2 × **Resurface** | real progress, long silence | nothing disappears |

Two details matter:

- **Progress stops at the references.** A paper that is "96% read" with six pages
  of bibliography left does not monopolise a slot forever — the extractor finds
  where the content ends and measures against that.
- **The shelf is stable.** It is regenerated only after two minutes of real
  reading, a new capture, or twelve hours. Staring at the screen never reshuffles
  it. Pull down to force a new six.

`src/library/shelf.ts` — deterministic, no ranking model, ~120 lines.

## Re-entry, sized to the gap

| Gap | What you get |
| --- | --- |
| under 2 days | straight into the text |
| 2–14 days | the section you were in, and the last paragraph you actually read |
| over 14 days | the above, plus a second paragraph and the passages you marked |

The re-entry card quotes **the real sentences from the document**, never a
generated summary. There is also a "start from these paragraphs instead" button,
because rereading is often better than being told what you read.

`src/reading/ReEntry.tsx`

## Reading

- Reflowed text at a comfortable width — you should almost never pinch to zoom.
- **Original page** is one tap away (`p.17` in the top bar, or tap any figure),
  with pinch-zoom, because sometimes the formatting is the information.
- Exact resume position: block and character offset, plus the original page.
- Long-press a paragraph to highlight it.
- Tap the title to **switch** to anything else you have open. Switching is
  expected behaviour, not a failure.
- Four text sizes behind `Aa`. A hairline progress line at the very top edge —
  continuation, not a scoreboard.

## Capture

- `+` on the home screen opens the file picker (multi-select).
- Or share a PDF to **Reading** from Safari, Mail, or Files. The app registers as
  a PDF viewer, so it appears in the iOS share sheet and in "Open in".

Nothing else. No collection, no tags, no priority. Re-importing the same file
finds your existing progress rather than making a duplicate.

## Equations

A paper's equations are the paper. Everything below exists so that a display
equation arrives on the phone as *type* — scaling with the reader's text size,
selectable, searchable — and never as a photograph of somebody's page.

There are two routes, and which one a document takes decides almost everything
about how it reads.

### When arXiv has the source: read the LaTeX, not the PDF

About forty per cent of a physics reading list is arXiv preprints, and arXiv
serves the author's original `.tex`. That is not something to recognise. It is
the document. So when the source is there, **the entire reading view is built
from it** and the PDF is only kept for the original-page view.

A PDF shared in from Safari or Files is recognised by the stamp arXiv prints
down its margin — `arXiv:2003.12291v3 [gr-qc] 18 Oct 2020`. That stamp is set
rotated, so the layout discards it; the engine reads it off page one's raw
text layer instead, before any extraction, and only in the stamp's own shape.
An abstract that says "as argued in [arXiv:1206.4916]" names somebody else's
paper, and taking it for this one replaced the whole document with the one it
cited. Across 569 PDFs on one laptop the stamp is read on all 61 that carry
one, and no other PDF is given an arXiv number.

The source is downloaded with a 40 MB cap and read as a stream: a submission
is mostly figures, so every entry that is not `.tex`, `.bbl`, `.sty` or `.cls`
is decompressed a chunk at a time and dropped rather than held in memory. A
submission over the cap is read from its PDF instead.

`src/tex/` does the conversion — source files in, the same `ExtractedDoc` the
pdf.js engine produces out, so the reader, search, re-entry and progress all
work unchanged:

- **Assembly.** `\input` and `\include` are spliced in document order (a
  submission may be twenty files, and the tar hands them over in filesystem
  order). The `.bbl` is spliced in where `\bibliography` stands, because that
  is what LaTeX itself reads there and without it the references — and the mark
  for where the content ends — simply vanish.
- **Macros.** Authors define their own shorthand, so `\def`, `\newcommand` and
  `\let` aliases are harvested and handed to KaTeX, which expands them
  correctly. Bodies written in TeX primitives KaTeX cannot execute
  (`\ifmmode…\else…\fi` is everywhere in house style files) are resolved to
  their maths branch. Definitions that abbreviate a whole environment —
  `\be … \ee`, or `\be{eq:label}` from `\newcommand{\be}[1]{\begin{equation}\label{#1}}`
  — are rewritten before the walk, because `\be` only opens an equation when
  the author said it did. Even `\begin{document}` can be shorthand in older
  papers. Shorthand that wraps a reference (`\def\eq#1{Eq.~(\ref{#1})}`) is
  expanded in prose too, and no-argument shorthand is spelled out in the plain
  text search and re-entry quote, so `\cD'(\bbR^n)` reads `D'(ℝⁿ)` there.
- **Structure.** Sections become headings, `itemize` becomes lists, `verbatim`
  keeps its line breaks, theorems open with what they are, tables are set as
  KaTeX `array`s, and figures contribute their caption (the picture itself is
  an EPS or a PDF in the tarball, which the reader cannot draw — its page is one
  tap away). A title set by hand — `{\LARGE\bf …}`, a run of `\centerline`,
  a `\section*` in a centred block — is still the title.
- **Numbers.** Sections, figures, tables and theorems are numbered the way
  LaTeX numbers them: `2.1` in an article and `II A` in revtex, letters after
  `\appendix`, a figure only once it has a caption, and theorem counters as
  the paper's own `\newtheorem` lines share them. A `\label` names whatever
  was numbered last, as in LaTeX, so "see Sec. 3", "Fig. 2" and "Lemma 4.1"
  print the numbers on the page rather than the label's key.
- **Prose.** Accents, dashes, quotes and ties are decoded to real characters.
  `\cite` becomes the number the bibliography gives it. `\eqref` becomes the
  equation's printed number, resolved after the whole document is read, since
  "see Eq. (12)" usually appears before equation 12 does.
- **Equations.** Every display environment becomes a `math` block holding the
  author's own TeX, normalised only where KaTeX and LaTeX genuinely differ:
  `align` becomes `aligned`, plain TeX's `\eqno(3)` becomes `\tag{3}` and its
  `\eqalignno` becomes an `aligned`, and a picture pasted into a formula is
  dropped rather than failing the equation around it.
- **Inline notation is set as text where it can be.** Most `$…$` in a physics
  paper is one symbol — `$x$`, `$\alpha$`, `$H_0$`, `$T^{-1}$` — and a symbol is
  a character. Those go into the paragraph's own `Text`, all-or-nothing per run.
  Only notation with structure a font cannot carry becomes a real maths run.
  This is a performance decision as much as a typographic one: the alternative
  is a `WebView` behind nearly every paragraph, which is the difference between
  a list that scrolls and one that does not. Measured over eight papers it
  removes 78% of them.

A paper converts in tens of milliseconds and is readable immediately.

### When there is only a PDF: recognise, then check

No LaTeX exists inside a PDF to recover — it is the compiled output, glyphs at
coordinates. `H₀²` is not "H with a superscript", it is three characters in
three fonts at three positions, and the fraction bar is a filled rectangle. So
the PDF is extracted as described below, and each display equation goes through
`server/local_math_ocr.py`:

1. **UniMERNet base** transcribes the formula from a crop framed on the
   equation, and again from a wider one reaching into the lines above and below
   when that first reading is not already settled. It is trained on real
   printed mathematics and gets structure right — fractions, limits, matrices,
   scripts — far better than a general model reading cold.
2. **The reading is repaired**, because a recogniser writes for a full TeX
   engine and the reader has KaTeX. `\eqno`, a top-level `align`, a truncated
   command, an unmatched `\left`, the margin number typeset back into the body
   — none of those are a misread formula, and all of them used to lose one.
3. **Claude, given the same image, that transcription and the page's own text
   layer**, decides what the LaTeX actually is. This is where the special
   characters get settled: a draft that sets `\rho` where the page shows
   `\varrho`, drops a prime, or invents a subscript is only catchable by
   something that can see both the page and the answer.

This is slow — seconds per formula, and a paper can have hundreds — so the app
says so rather than spinning: the prose is readable from the first moment, a
line at the foot of the reader counts the equations off, and each one is
replaced in place as its own result lands.

What it spends that time on matters as much as how fast it is. **Display
equations go first, all of them, before any inline notation**, because that is
what the reader is waiting on. And almost no inline notation is sent at all:
`ρ + p`, `Y = −HR`, `k ≠ 0`, `Ψ₂ = −M/R³` is what inline maths in a physics
paper looks like, and every character of it — superscripts included — is
already in the text layer. Only what a font cannot carry is worth a picture: a
built-up fraction, a radical, an integral with limits. The old rule admitted
anything with two non-word characters in it, which came to 609 runs out of 730
across two papers: 609 fifteen-second requests, queued ahead of the equations,
to recover notation that was already correct. A 27-page preprint asks for 191
recognitions now instead of 497, and the second crop is skipped when the first
reading already accounts for the page.

### What makes a recognition trustworthy enough to typeset

A wrong formula, confidently set, is worse than no formula at all, so nothing
reaches the reader unchecked. What was missing was that "checked" only ever
meant "a model looked at the picture" — and with no key configured, that meant
nothing was ever accepted and every equation in every source-less PDF stayed a
line of flattened glyphs.

A PDF is not only a picture of a page. Its text layer holds the author's own
characters for the very region being recognised: `MW(r) = M − ρR =    , (4)`.
The structure is gone — that is the whole reason recognition exists — but the
characters came out of the file rather than off the page, and that is enough to
check *what is in* a formula, if not how it is built. So a reading is accepted
when it will typeset **and** accounts for essentially every character the page
prints there (`page_agreement`, 0.9 by default), or when the two independently
framed crops read the same formula as each other. Both are weaker statements
than "a model saw it", and both are far stronger than "the OCR returned
something".

Most of the work in that comparison is knowing when two spellings are the same
symbol. Extraction reads `R³` and `hⁱʲ` as single characters where the LaTeX
says `R^{3}` and `h^{ij}`; it reads a capital delta out of the file as
INCREMENT where the LaTeX says `\Delta`; angle brackets come in four encodings
and the two sides rarely choose the same one; a function name is letters on the
page and a command in the formula. Every one of those counted as a
disagreement, and each of them cost whole equations — a correlator-heavy paper
disagreed with itself on every line.

It also catches what a model on its own does not. A crop that framed a running
head instead of the equation comes back as confident LaTeX for the wrong
subject, and scores 0.33 against what the page says is there.

Until an equation's LaTeX arrives — or if it never does — it is shown as the
characters the page set: `(∂_t-Δ)^s u(x,t) = f(u(x,t))`. Not typesetting, but
every symbol is there and it wraps.

### Why there are no equation crops

An earlier version of this app cut display equations out of the PDF and showed
them as images. It does not any more, and the reasons are worth writing down,
because the idea is tempting:

- A crop cannot be resized with the rest of the text, so it must be scaled by
  guesswork against the body type — and guessed wrong it is either unreadably
  small or wider than the column.
- It is not text, so it cannot be searched, selected, quoted in a re-entry card
  or read aloud.
- It has to be rendered, one region at a time, through the same WebView that is
  doing everything else. A paper with two hundred equations spends minutes
  producing them, during which the document is a column of empty grey boxes —
  which is exactly what "the equations are not rendered at all and the loading
  takes forever" looks like.

Images are still right for figures — a diagram has no textual form. A formula
does.

## Turning a PDF into phone-native text

This is the technical heart, and it lives in `assets/pdfjs/engine.txt`, which
runs pdf.js inside a single hidden WebView. The rest of the app is native React
Native — the reader is a `FlatList`, not a web page.

The pipeline, per document:

1. **Lines** — glyph runs are grouped into lines by baseline, with spaces
   reinserted from x-gaps.
2. **Furniture** — running heads and folios are found by looking for short
   strings that repeat in the top/bottom margins of three or more pages, then
   dropped. (Books change their running head every chapter, so this has to be a
   low absolute threshold, not a fraction of the document.)
3. **Columns** — two-column papers set both columns on one baseline grid, so
   grouping by y alone welds them together ("I. INTRODUCTION modifies the
   quasilocal…"). The gutter is found by measuring which vertical band almost no
   *text run* crosses — measured over runs, not assembled rows, because a welded
   row already covers the gutter and hides it — and rows are cut there, but only
   at a genuine void, so a full-width abstract running through that band on
   ordinary word spaces survives. Detection happens once over a few body pages
   and is applied to all, since page one hides its own gutter behind the title.
   A page is then read as segments: full-width lines separate the columns
   beneath them, so a title, an abstract and a two-column body all come out in
   the right order. Rows of mathematics are cut too — at a wider void than
   prose needs, since a formula has real gaps inside it — because an equation
   welded to the tail of the other column's heading is a picture of two
   unrelated things, and that picture is what recognition has to read.
4. **Accents** — TeX sets an accent as its own glyph *before* the base letter,
   so extraction yields "G¨okalp", "Lemaˆıtre", "Erd˝os". These are recombined
   (including the dotless ı and ȷ TeX uses under accents).
5. **Fonts** — real font names (`NimbusRomNo9L-Medi`, `CMMI10`, `SFTT1000`) only
   reach pdf.js's `commonObjs` once a page's operator list has been built, so the
   engine pays that cost until the document stops introducing new faces. Without
   it there is no bold, no maths and no monospace detection at all.
6. **Headings** — from size ratio, weight, numbering patterns, and the PDF
   outline where one exists. Authors, affiliations and dates are set bold at
   body size and would otherwise read as a stack of headings, so anything on
   page one before the first real section is demoted back to text.
7. **Title and author** — PDF metadata is full of LaTeX placeholders ("My
   title", "Author"). Metadata is believed only when the first page actually
   says the same thing; otherwise the title is taken from the largest type on
   page one, and the lines it came from are removed so it is not printed twice.
8. **Paragraphs** — lines join unless the previous line ended short of *its own
   paragraph's* right edge, the next line is indented relative to *its own*
   paragraph's left edge, or the vertical gap opens up. Measuring against the
   paragraph rather than the page is what makes indented abstracts and block
   quotes survive. Hyphens at line ends are healed.
9. **Figures become pictures; equations do not.** Diagrams, plots and plates
   are emitted as regions of the real page and rendered to JPEG, because they
   have no textual form. Three things make them legible rather than tiny: the
   renderer crops each region to its non-white pixels; the region's aspect is
   its *physical* ratio, not the ratio of its page fractions (otherwise the box
   is a page-aspect too wide and `contain` letterboxes the content inside it);
   and it is drawn at the same visual scale as the prose around it — set in
   10pt type, read at 19pt, a figure wants 1.9× its printed size, capped at the
   column width.
   A display equation is also found here — its numerator, rule, denominator and
   superscripts arrive on separate baselines, so the whole run is taken together
   and framed by its own ink rather than by the column — but the region is only
   ever the *input* to recognition. What the reader shows is LaTeX. An *inline*
   fraction is not a display equation: its parts overlap the sentence they
   belong to, so those are left to the prose rather than pulled out.

   Three things decide whether that framing is any good. The rows *above* the
   one carrying the "=" belong to it: an exponent row is digits in the body
   font, and left out it is both missing from the picture and stranded in the
   reader as a two-character paragraph. A sentence set almost entirely in the
   maths font — "Let hᵢⱼ (i, j ∈ {t, r}) denote the metric induced on the" — is
   still a sentence, and is told apart by starting at the column edge and
   running on in words, where a display is set in from it. And a region holding
   four characters is not an equation; it is a glyph the equation above it shed,
   and its pixels are already inside that equation's own picture.

   One display is one picture. A formula set across both columns of a
   two-column paper (revtex's `widetext`) is cut at the gutter and between its
   rows like any other line, and used to arrive as a left half, a right half
   and rows whose frames overlap — eight requests to the recogniser, each for
   part of a formula. Frames that cover the same ink are joined into the frame
   round all of it, unless each prints its own equation number.
10. **Code** keeps its line breaks, and its indentation is rebuilt from the x
   positions — leading whitespace never survives text extraction.
11. **References** start at a "References" head, or — APS journals print
   none — where a numbered list `[1] … [2] … [3]` begins, the last such list
   in the document so that a book's chapter bibliographies cannot end its
   progress early. Inside it, each entry is one block: entries that shared a
   line are split and lines of one entry that became paragraphs are joined.
12. **Scans** — if there is no usable text layer, the document is marked and opens
   directly in the original-page view. Hybrid, not all-or-nothing.
13. **Scanned books that carry somebody else's OCR** are the hard middle case,
   and they are half of a real reading list: a chapter of statistical mechanics
   where every glyph claims to be Times-Roman and the text layer reads "T seP ^
   eßHs (2.2)". There is no maths font to find equations by, so none were found
   at all — the formulas were flattened into the prose and the page was the only
   way to read them. What scanning does not destroy is the typography: a display
   is indented away from the column edge, is short, carries almost no words, and
   usually ends with its number in the margin. That is enough to frame the
   region, and for a scan the picture is the only honest source of the formula
   anyway. Only used when the document has no maths fonts anywhere, so it can
   never disagree with the stronger signal.

### Verifying it

Both halves run headlessly, against real documents, using the exact code the
app ships — no second implementation to drift.

The layout half of the pdf.js engine is DOM-free, so it runs in node, and the
half that draws — the crops recognition reads — runs there too, given a canvas:

```bash
npm run verify:extract -- some-paper.pdf another.pdf --blocks 30
```

It prints block counts, paragraph-length distribution and the first blocks, and
warns when paragraph assembly regresses to one-block-per-line. Measured on
`Attention Is All You Need` (two-column, heavy maths), `Efficient Estimation of
Word Representations` and `Think Python` (244 pages, code listings).

The LaTeX converter is checked against arXiv submissions, and — the number that
actually matters — against the same bundled KaTeX the phone renders with:

```bash
npm run verify:tex -- 1706.03762 gr-qc/9310026 --blocks 20
```

Anything KaTeX rejects there is an equation that would arrive on the phone as a
line of symbols instead of typeset maths. Across eight papers spanning machine
learning, general relativity, particle physics, quantum information and
analysis — 1990s plain TeX through 2024 LaTeX:

```
all papers: display 417/417 (100.0%) · inline 1526/1533
```

Over fifteen more papers from a physics reading list, after the macro and
shorthand fixes in `docs/conversion-improvements.md`:

```
all papers: display 955/955 (100.0%) · inline 1265/1270
```

The PDF half had no such number, which is why it was the half that was broken.
It has one now, over the same engine, the same crops and the same service the
phone talks to:

```bash
npm run verify:math -- paper.pdf --limit 16 --crops /tmp/crops
```

It reports, for each equation it finds, the glyphs the page holds, what the
recogniser drafted, what was finally decided, and the two numbers that matter:
how many readings KaTeX accepts, and how many are corroborated well enough to
reach the reader. `--crops` writes out the pictures that were recognised, which
is the fastest way to see that a bad answer was a bad crop. `--cache` keeps the
model's replies so the framing and repair can be worked on without paying seven
seconds a formula again, and `--no-ocr` reports detection alone.

Over three source-less preprints — two-column general relativity, a
seventy-seven page bootstrap review, and a holographic thermodynamics paper —
sixteen equations each, spread through the document:

```
Generalized_McVittie      KaTeX 16/16 (100%)   reaches reader 16/16 (100%)
Conformal Bootstrap       KaTeX 16/16 (100%)   reaches reader 16/16 (100%)
Lifschitz / Stirling      KaTeX 16/16 (100%)   reaches reader 16/16 (100%)
all three                 KaTeX 48/48 (100%)   reaches reader 48/48 (100%)
```

The same measurement before this work, over the first fourteen equations of the
first paper: KaTeX accepted 8 of 14, and **none of them reached the reader**.

The zero was not a rounding artefact and not a sampling one. With no verifier
key configured, the only remaining route to acceptance required two separately
framed crops to produce byte-identical LaTeX, which essentially never happens —
so every equation in every source-less PDF showed as flattened glyphs, and,
before the fallback existed, as an empty row.

Read the second column for what it says: typeset, and accounting for every
character the page prints there. It is not a claim that all forty-eight are
transcribed perfectly — nothing here can make that claim without a person or a
model reading the page — but a reading that disagrees with the page's own
characters does not get through, and none of these do.

## Running it

```bash
npm install
```

The share-sheet import needs a native build, so use a dev build rather than Expo
Go:

```bash
npx expo run:ios
```

`npx expo start` works for everything except receiving files from other apps.

### Recognising equations in a PDF that has no source (optional)

Only documents that arrived without their LaTeX need this; an arXiv paper with
source never touches it. `server/local_math_ocr.py` runs UniMERNet and local
syntax/image checks behind one provider-neutral endpoint. An optional vision
model checks crop integrity against the full page before recognition, then
checks the transcription and its context. Point the app at it:

```bash
EXPO_PUBLIC_MATH_OCR_URL=http://YOUR_MAC_LAN_IP:8000/v1/equation npm start
```

On the simulator `localhost` works; from a real phone use the Mac's LAN
address and keep the phone on the same network. You can instead put this URL in
`.env`; after changing it, fully reload the app so Expo picks up the new value.
The Mac's address can change when switching Wi-Fi networks. Recognition only
has to be reachable while equations are being processed — the LaTeX is stored
with the document.

In a separate terminal, start the service with the base checkpoint (the default):

```bash
npm run ocr
```

Keep that terminal running. Once model loading finishes, check
`http://YOUR_MAC_LAN_IP:8000/health` for `"ready": true`. If a document shows
“recognition offline”, tap that status to retry after the service is ready.
Starting Expo alone does not start recognition.

For the optional Claude checking stage, run `ANTHROPIC_API_KEY=sk-ant-… npm run ocr`
instead. The key lives on the server and never ships in the app.

For a separately hosted Qwen3-VL vision model, configure its chat-completions
endpoint instead. This takes precedence over the Claude page verifier:

```bash
MATH_VISION_URL=http://127.0.0.1:8001/v1/chat/completions \
MATH_VISION_MODEL=Qwen/Qwen3-VL-4B-Instruct npm run ocr
```

The vision server must already be running and support multiple images. For
example, on a machine supported by vLLM, serve it in a separate environment:

```bash
vllm serve Qwen/Qwen3-VL-4B-Instruct --port 8001 --limit-mm-per-prompt '{"image":3}'
```

See the
[Qwen model card](https://huggingface.co/Qwen/Qwen3-VL-4B-Instruct) and
[vLLM multimodal documentation](https://docs.vllm.ai/en/latest/features/multimodal_inputs/).
This project does not install or download that model automatically. Use
`MATH_VISION_API_KEY` if the endpoint requires a bearer token; keep it server-side.

`GET /health` advertises `pageVerifier` when enabled. The app then supplies the
full page, normalized crop rectangle, and bounded preceding/following text.
The page image is reused for equations on the same page. Both background
recognition and manual rechecks use this path:

1. The vision model checks crop completeness, extra content, and target identity.
   A rejected crop can request one nearby corrected rectangle; the app renders
   it from the PDF and checks it again before OCR. Old crop glyphs are discarded.
2. UniMERNet reads the equation. KaTeX checks syntax and the existing renderer
   produces a comparison image.
3. The vision model compares the original crop with the rendered candidate,
   checking transcription separately from context. One image-grounded correction
   is allowed, and it must pass syntax, rendering, and a fresh vision check.
4. A contextual inconsistency leaves the result unverified; it never rewrites
   the author's equation. Unknown context is recorded as unknown and does not
   prevent accepting a visually verified transcription.

Explicit crop or transcription failures cannot be overridden by local OCR
consensus. Timeouts and malformed model replies remain retryable. After the
retry budget is exhausted, the reader keeps its existing unverified fallback.
Separate decisions, reasons, model name, and correction history are stored with
the recognition, without persisting page images. Confidence values are model
judgments, not calibrated probabilities. Existing verified cache entries are
preserved; manually recheck an equation to apply the new verifier to it.

`GET /health` reports which model is doing each stage, and the corroboration
threshold. Without a key the service still answers, and a reading that KaTeX
accepts and that accounts for the characters the page's own text layer holds is
still trusted — see [what makes a recognition trustworthy](#what-makes-a-
recognition-trustworthy-enough-to-typeset). What it will not do is promote a
draft merely because it is non-empty. The key buys the harder half: which Greek
variant is set, a dropped prime, an invented subscript — the things that are
right or wrong in the *characters*, which no amount of local checking can see.

A scanned book is the one case with nothing local to check against, since its
text layer is the very thing being replaced. Its equations are still found and
still recognised — and with no key configured they are only accepted when the
two crops agree with each other. If you would rather see UniMERNet's reading
than the scanner's:

```bash
MATH_TRUST_UNCHECKED_SCANS=1 .venv-math/bin/uvicorn server.local_math_ocr:app …
```

Off by default, and deliberately: an unchecked reading is a guess, and setting
it as type says otherwise. It is offered because on those pages the alternative
the reader is shown is not the author's characters but another recogniser's
worse ones, and UniMERNet reads printed mathematics far better than whatever
put that text layer there. `GET /health` says which way the service is set.

The environment and checkpoints live in the ignored `.venv-math/` and
`models/` directories; `unimernet_base` is about 1.3 GB and `unimernet_tiny`
(set `UNIMERNET_CONFIG=server/unimernet_tiny.yaml`) about 441 MB. Both run on
CPU, Apple Silicon MPS or CUDA.

The proxy contract is deliberately provider-neutral. Its base request is
`{ image: "data:image/jpeg;base64,…", mimeType: "image/jpeg" }`. When
`pageVerifier` is advertised, callers must also supply `pageImage`, `cropRect`
(`x`, `y`, `w`, `h`, normalized to the full page), and optionally
`precedingText`, `followingText`, and `cropAttempt` (0 or 1).
It returns `{ latex, confidence, verified }`, plus `verification` with separate
checks and an action (`accept`, `recrop`, `review`, or `retry`). `recrop` includes
`retryRect`; resend the corrected crop once with `cropAttempt: 1`.
Results below 0.86 confidence are discarded,
and KaTeX is the final syntax gate — an equation it cannot parse falls back to
the characters the page set rather than to a plausible-looking wrong formula.

Regression checks for the page-aware path (replayed model decisions, real local
equation rendering; no API key or model download required):

```bash
npm run typecheck
npm run verify:page-recognition
NO_ALBUMENTATIONS_UPDATE=1 .venv-math/bin/python -B -m unittest discover -s server -p 'test_page_verify.py' -v
```

Two things about this machine specifically:

> **CocoaPods needs a UTF-8 locale.** Without it `pod install` dies with
> `Unicode Normalization not appropriate for ASCII-8BIT`, and `expo run:ios`
> reports it only as "Something went wrong running `pod install`". Either export
> `LANG=en_US.UTF-8` in your shell profile, or prefix the command:
>
> ```bash
> LANG=en_US.UTF-8 npx expo run:ios --port 8082
> ```
>
> Port 8082 because 8081 is usually held by the Memory-Games dev server.

> **This project targets Expo SDK 57**, React Native 0.86 and React 19.2.3. Use
> the SDK 57 versioned Expo documentation when changing native or Expo APIs.
> `react-native-reanimated` is deliberately not installed because the app does
> not use it.

## Layout

```
app/
  index.tsx          the six doors
  read/[id].tsx      the reader
  library.tsx        all reading + full-text search
src/
  tex/               LaTeX source → the reading view (document, text, inline, macros)
  pdf/               engine host (hidden WebView), types
  reading/           typography, re-entry, switching, figures, original page
  library/           import, background processing, the shelf algorithm
  db/                SQLite: documents, highlights, shelf, FTS5 index
  math/              KaTeX assets, recognition client
assets/pdfjs/        vendored pdf.js 3.11 + engine.txt (the extractor)
assets/katex/        vendored KaTeX + fonts (offline typesetting)
server/              two-stage equation recognition, for PDFs with no source
tools/               headless harnesses: verify-extract (PDF layout),
                     verify-tex (LaTeX), verify-math (PDF equations)
```

## Known limits

- **Figures in a source-built paper are captions only.** The picture is an EPS
  or a PDF inside the submission, which the reader cannot draw. Its caption is
  set as prose and the page it was printed on is one tap away.
- **Page numbers in a source-built paper are estimates.** The LaTeX has no
  pages — those belong to the compiled PDF — so blocks are spread over the real
  page count. `p. 17` and "original page" land within a page or so, which is
  what they are for.
- **Multi-row equations lose their numbers.** KaTeX sets `\tag` on a display but
  not on the rows of an `aligned`, so a numbered `align` block shows no number
  rather than a misleading one. Single equations keep theirs, and `\eqref`
  resolves either way.
- **A scanned book's equations are recognised, but rarely corroborated.** The
  local check compares a reading against the page's own text layer, and on a
  scan that layer is itself somebody else's OCR — "T seP ^ eßHs (2.2)" agrees
  with nothing, correctly. Two crops reading the same formula still carries
  such a page on its own, but this is the case the verifier key earns its keep
  on: the picture is clean, and only something that can look at it can say what
  is printed there.
- Recognition for a source-less PDF is slow: seconds per equation, and a dense
  paper can take a long time. The prose is readable throughout and each
  equation lands in place as it finishes, but the whole document is not final
  for a while.
- An unverified recognition is a guess. Without the checking stage configured
  the app shows UniMERNet's draft — usually right, sometimes confidently wrong
  in a way only a look at the page would catch.
- Non-embedded base-14 fonts fall back to system fonts (no `standard_fonts/`
  bundled), which can shift the look of the Original Page view for a few old
  PDFs.
- Scanned PDFs are readable but not reflowable — there is no OCR.
- Multi-column author blocks on a title page read across rather than down.
