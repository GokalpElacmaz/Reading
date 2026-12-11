# PDF and TeX conversion: measured changes

Measured on 5 October 2026 with `tools/verify-truth.js` and `tools/verify-tex.js`
over sixteen arXiv papers from a physics reading list (general relativity,
holography, cosmology, mathematical physics; 1993–2025; revtex, article,
JHEP and IOP classes). Fifteen have source on arXiv; one is PDF-only. No
recognition service was running: these are layout and conversion numbers, not
OCR accuracy. Raw reports are in `../.trace/truth-corpus-before.json` and
`../.trace/truth-corpus-final.json`.

| | Before | After |
| --- | --- | --- |
| arXiv stamp read by the app | 1 of 14 | 15 of 15 |
| Papers whose source builds | 14 of 15 | 15 of 15 |
| Display equations KaTeX accepts (source) | 796 of 841 | 955 of 955 |
| Cross-references that print a number (source) | 636 of 1000 | 955 of 1000 |
| PDF equation precision against the source | 57% | 79% |
| PDF equation recall against the source | 90% | 93% |
| PDF maths blocks that are pieces of one equation | 236 | 132 |
| Reader's words that are the paper's | 85% | 98% |
| Papers where the PDF reader finds the references | 6 of 14 | 16 of 16 |

"Before" ran on fourteen papers, because one source did not build; one of the
fourteen was scored against the wrong paper (below).

## Recognising arXiv papers

A PDF shared in from Safari is routed to its LaTeX by the stamp arXiv prints
down the margin. The stamp is set rotated, and the layout drops rotated margin
text, so the app searched the extracted prose for anything shaped like an
arXiv number. That found the stamp in one paper of fourteen. Worse, it found
citations: `1304.3054v2` cites "[arXiv:1206.4916]" in its abstract, and would
have been replaced by the paper it cites. Fourteen of the owner's own notes
cite an arXiv paper the same way and would have been replaced too.

`Layout.arxivStamp` now reads page one's raw text items and accepts only the
stamp's shape: `arXiv:<id> [<category>] <date>`, or a bare id set rotated. The
engine's `info` call returns it, so `LibraryProvider` checks the margin before
extracting at all, and a stamped paper never pays for a PDF extraction that
would be thrown away. Over 569 local PDFs it agrees with the old reading on all
61 real stamps and finds no stamp anywhere else.

## Downloading source

`fetchSourceFiles` read the whole e-print into memory and inflated it whole. A
submission is mostly figures, and a figure-heavy one can be hundreds of
megabytes. The download is now capped at 40 MB (by `Content-Length`, and while
streaming when there is none), and the archive is read as a stream: only
`.tex`, `.ltx`, `.bbl`, `.sty`, `.cls` and extensionless entries are kept, and
every other entry is decompressed a chunk at a time and dropped. A synthetic
archive with a 30 MB figure is read in 86 ms. GNU long names and pax paths are
honoured; the old reader filed deeply nested files under a truncated name, and
`\input` could not find them.

## The TeX converter

- **`\begin{document}` as shorthand.** `0812.0530v1` writes
  `\def\bd{\begin{document}}`, and the converter split the file at the copy
  inside the definition, so the paper did not build. The body now starts at the
  first `\begin{document}` at brace depth zero, or at a use of shorthand for it.
- **Shorthand with arguments.** `2112.04248v3` writes every equation as
  `\be{label} … \ee`, from `\newcommand{\be}[1]{\begin{equation}\label{#1}}`.
  Only argument-free shorthand was expanded, so 71 of its 93 equations were
  read as prose.
- **Macro harvesting.** `\def` with parameters (`\def\ft#1#2{…}`) and
  symbol-named macros (`\def\<{\langle}`) were not harvested, and `\let\a=\alpha`
  was only kept when it pointed at another author macro. amsmath's `\Tilde`,
  `\Hat` and the rest of the capitalised accents, which KaTeX lacks, are
  supplied. Together these took KaTeX acceptance from 796/841 to 955/955.
- **Numbers.** Only equations were numbered, so "see Sec. 3" and "Fig. 2"
  printed a mangled label key. Sections (arabic, or revtex's `II A`),
  appendices, captioned figures and tables, and theorems with the counters the
  paper's `\newtheorem` lines declare are now numbered as LaTeX numbers them,
  and a `\label` names whatever was numbered last. Headings and captions carry
  their numbers. The remaining unresolved references in the corpus are all in
  commented-out text.
- **Titles.** Five of fifteen papers set their title by hand and had none;
  papers that put `\title` in the body printed it a second time as their first
  paragraph, and `\title{… $4D$ …}` was cut in half by the prose decoder. Plain
  TeX spacing (`\vskip 0.2in`, `\hbox to \hsize`) and starred commands
  (`\hspace*{0 cm}`) no longer leak their dimensions into the text.

## The PDF engine

- **One display, one picture.** A display set across both columns of a
  two-column paper is cut at the gutter and between rows. `2410.16145v2` had
  eight overlapping frames for one equation group on page 3. Frames on a page
  that overlap by more than 40% of the smaller are joined, compared against
  each original frame rather than their growing union, and never when both
  print their own equation number — rows of different displays can be framed
  generously enough to overlap. That took `2410.16145v2` from 42% precision to
  86% and `2502.03363v2` from 24% to 54%, with no paper's recall falling. An
  822-page textbook loses 141 maths blocks, which on inspection were the same
  display framed twice; joined text drops a piece already contained in another,
  so recognition is not checked against duplicated characters.
- **References.** A "References" head set at body size was read as a
  paragraph; APS journals print no head at all. Both are found now, the latter
  by a numbered list whose numbers climb — the last such list in the document,
  so a book's chapter bibliographies cannot end its progress early. Within the
  list each reference is one block.

## Second round: a wider check

The first set of sixteen was where the changes above were made, so twenty-one
more arXiv papers from the same reading list were added (7 to 125 pages:
letters, reviews, lecture notes), and the work below was checked on papers it
was not tuned on.

| | Before | After |
| --- | --- | --- |
| Display equations KaTeX accepts, 37 sources | 2613 of 2831 | 3014 of 3026 |
| Headings found, 36 papers | 448 of 765 | 571 of 765 |
| Headings the paper does not have, 36 papers | 160 | 109 |
| Reader's words that arrive, new 21 papers | 88% | 96% |
| Figures shown, 15 papers | 28 | 57 (of 95 captions) |
| Maths blocks that are not equations, 15 papers | 49 | 28 |

### The TeX converter

- **Macros the harvester never saw.** `\newcommand{\nc}{\newcommand}` and
  then thirty `\nc{\cL}{\mathcal{L}}` (2410.23338: 13 of 50 displays set);
  `\newcommand\<\langle`, a symbol name with an unbraced body (1602.07982:
  143 of 210); `\DeclarePairedDelimiter`. Definitions are now read in source
  order, so `\let\oldfrac\frac` followed by a `\frac` redefined through
  `\oldfrac` no longer loops KaTeX on every fraction (1908.04961: 18 of 77).
  A macro that can only run in TeX (`\@ifnextchar`, a `^`-delimited
  parameter) takes its plain branch or is dropped.
- **Packages KaTeX lacks**: physics (`\abs`, `\dv`, `\pdv`, `\expval`,
  `\comm`, …), dsfont, nicefrac, tensor, simplewick's `\contraction`.
- A control space ending a row (`d\omega\,.\ `), `\multicolumn` in an
  array, and `\ref` inside a formula each failed the equation around them.
- What remains failing is `tikzcd` and `picture` diagrams, and macros from
  style files the submission did not include.

### The PDF engine

- **Bold.** Computer Modern bold is `CMBX10`, cm-super's `SFBX1000`; neither
  says "Bold", so no LaTeX paper's bold heading carried a weight signal. Same
  for italic (`CMTI`, `CMSL`). Heading levels now follow the heading's number
  ("2.1" is a subsection), numbered heads are no longer read as list items,
  contents-page lines and enumerations are not heads, and a head run into its
  paragraph ("**Extended bulk thermodynamics.** The …") stays the paragraph's
  first words.
- **Running heads** set below the fixed 8.5% margin band (amsart on A4) or
  naming a two-page section are found by where they sit: the first line of
  page after page, at one height, smaller than the text.
- **References.** The last "References" head, not the first past the middle:
  lecture notes with a bibliography per chapter ended a 125-page course's
  progress at page 67.
- **Figures.** A plot was thrown away whenever a line overlapping its frame
  was not a short label — and its own "1.0" left of the axes, a row of tick
  labels welded across two panels, a three-word legend or the caption under
  it all counted. Its labels then fell into the text as "equations". Now
  label-shaped lines join the figure (axis rows by their share of numbers),
  axis titles just outside the frame are taken in, a caption bounds the frame,
  side-by-side panels are one figure, a caption through a drawing splits it
  into the figures above and below, and a sparse drawing holding a line of
  mathematics — drawn brackets and fraction bars — is the formula it is. A
  numbered display, a numbered heading or a bold heading beside a figure is
  never taken as its label.
- **Display rows** with no relation and no number, directly under or over a
  display and within its width, join it (a denominator, a row of limits).

### The equation matcher

`src/arxiv/match.ts`, which puts the author's LaTeX on PDF equations when a
source will not build, compared characters without expanding the author's
macros and only over the first 160 characters, and saw `⟨` and `〈` as
different. On a paper that defines its notation it matched almost nothing; on
the new set, scored equations not found went from 324 to 129 — most of that
the scorer now seeing correct detections.

### Not changed

- Old PDFs set in bitmap Type 3 fonts lose every "c" and "fi": the glyph for c
  is named `CR`, which pdf.js reads as a carriage return. Such papers nearly
  always have arXiv source.
- Fonts from mathabx (`TeX-matha`) carry no Unicode mapping, so their symbols
  extract as `" ` ´ p q`. Recognition reads those equations from the image.
- Recognition accuracy itself was not measured: running the model alongside
  the harness overloaded the machine it was measured on.

## Verifying

```sh
npm run typecheck
npm run verify:crops
node tools/verify-pipeline.js
npm run verify:page-recognition
node tools/verify-tex.js tools/fixtures/pipeline.tex
node tools/verify-truth.js tools/fixtures/pipeline.pdf --source tools/fixtures
node tools/verify-truth.js paper.pdf [more.pdf] --json .trace/truth.json
```

`verify-tex` now reads sources that `verify-truth` cached in `.trace/sources`,
so arXiv is asked once per paper. `verify-truth` reports the stamp as the app
reads it.

Layout version 17 makes every cached layout eligible for rebuilding, as
version 16 did: a paper with source is rebuilt from it in milliseconds with the
converter fixes, and a PDF is re-extracted — and, if it carries a stamp, now
read from its source instead. Recognitions are anchored to the old layout
before it is rewritten. A display whose frames were joined is a new block, so
its equation is recognised again.
