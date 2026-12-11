/**
 * The shape the extraction engine produces. This is what the reader renders —
 * a flat list of blocks, each one traceable back to a page in the original PDF.
 */

export type BlockType =
  | 'title'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'p'
  | 'list'
  | 'quote'
  | 'caption'
  | 'code'
  | 'math'
  | 'figure';

export type Block = {
  /** Block kind; drives typography. */
  t: BlockType;
  /** Text content. Empty for `figure`. */
  s: string;
  /** For a maths block: the glyphs as the page set them. Used to match the
   *  block against source LaTeX; pending equations remain visually empty. */
  raw?: string;
  /**
   * How many baselines `raw` was read off. A display equation sets its
   * numerator, rule, denominator and scripts on separate baselines, so `raw`
   * for anything above one row is those rows concatenated — correct as a bag
   * of characters, meaningless as a formula. The reader will typeset a
   * one-row `raw` while recognition is pending, and only show the characters
   * for the rest.
   */
  rows?: number;
  /** The TeX for a `math` block. From the author's source, or recognised. */
  latex?: string;
  /** True when `latex` is the author's own source, not a recognition. */
  latexFromSource?: boolean;
  /** Provider confidence for `latex`, from 0 to 1. */
  latexConfidence?: number;
  /** Ordered text/math runs for prose containing inline notation. */
  runs?: InlineRun[];
  /** 1-based page in the original PDF this block starts on. */
  p: number;
  /**
   * For `figure` blocks: the region of the page to render, in fractions of the
   * page box (0..1). Everything the text layer could not represent — diagrams,
   * tables, display equations — comes through here.
   */
  r?: { x: number; y: number; w: number; h: number };
  /** Tight glyph-seed box of a `math` block for connected-component contour selection. */
  seed?: { x: number; y: number; w: number; h: number };
  /** Neighbouring prose/column line boxes excluded during contour masking of `math` blocks. */
  forbid?: Array<{ x: number; y: number; w: number; h: number }>;
  /** For `figure` blocks: aspect ratio (w/h) so the reader can reserve space. */
  a?: number;
  /** Set on the block that begins the references/bibliography tail. */
  ref?: boolean;
  /** Why the extractor placed and classified this block as it did. */
  origin?: {
    page: number;
    band?: { left: number; right: number };
    confidence: number;
    reason: string;
  };
};

export type InlineRun =
  | { t: 'text'; s: string }
  | {
      t: 'math';
      source: string;
      latex?: string;
      /** Validated KaTeX form for simple symbols (\Lambda, D, g) used when the
       *  host paragraph is already rendered in KaTeX for uniform typography. */
      tex?: string;
      latexConfidence?: number;
      /** Page and region of the run in the PDF. Absent when the run came from
       *  the author's LaTeX, where there is nothing to look at. */
      p?: number;
      r?: { x: number; y: number; w: number; h: number };
    };

/** Width the engine renders a figure region to, before cropping to its ink. */
export const FIGURE_RENDER_PX = 1100;

/**
 * Version of the stored `doc.json` layout format.
 *
 * There is exactly one of these. It used to be written out by hand in three
 * places — the TeX builder, the pdf.js engine and the reader that validates
 * what it loads — and they drifted apart (6, 8 and 10), so `readLayout` began
 * rejecting every layout on disk. Nothing reported an error: the reader simply
 * fell back to the plain-text form of each equation, and a paper full of
 * correct LaTeX rendered as a column of flattened symbols. The engine's copy is
 * injected from this constant at install time (`engineAssets.ts`), so the three
 * can no longer disagree.
 */
export const LAYOUT_VERSION = 20;

export type ExtractedDoc = {
  /** Author macros from arXiv source, for typesetting matched equations. */
  macros?: Record<string, string>;
  /** Where this layout came from: `'tex'` for the author's own source,
   *  absent for the pdf.js extractor. */
  source?: string;
  /** False only for a directly imported TeX document with no backing PDF. */
  originalAvailable?: boolean;
  version: number;
  /** Body text size in PDF points — the yardstick for scaling equations. */
  bodySize: number;
  /** Page width in PDF points. */
  pageWidth: number;
  title: string | null;
  author: string | null;
  /** The submission number from arXiv's margin stamp, read off the raw text
   *  layer because the layout drops rotated margin text. */
  arxivId?: string | null;
  pageCount: number;
  blocks: Block[];
  /** Cumulative character count at the start of each block. */
  offsets: number[];
  charCount: number;
  /**
   * Character count up to where the real content ends (i.e. excluding
   * references/bibliography), so a 96%-read paper is not held hostage by six
   * pages of citations.
   */
  contentCharCount: number;
  /** Index of the first block belonging to the references tail, or -1. */
  referencesAt: number;
  /** True when the PDF has no usable text layer (a scan) — read the original. */
  scanned: boolean;
  /**
   * True when the text layer was not written by a typesetter: a scanned book
   * with somebody else's OCR under it, where no glyph on any page claims a
   * maths face. Its characters are a guess, so a recognition cannot be checked
   * against them — and the equations have to be found by their typography.
   */
  ocrText?: boolean;
  diagnostics?: {
    twoColumnPages: number[];
    lowConfidencePages: number[];
  };
};

export type ExtractProgress = { page: number; total: number };
