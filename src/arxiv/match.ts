import type { Block } from '../pdf/types';
import type { SourceEquation } from './source';

/**
 * Lining up the author's LaTeX with the equations found in the rendered PDF.
 *
 * When a paper comes from arXiv we hold both: the exact source, and a set of
 * detected regions with the glyphs the extractor read out of them. Matching the
 * two replaces recognition entirely — no model, no waiting, and the equation is
 * the author's own rather than a guess at it.
 *
 * Both sides are reduced to a bag of the characters that survive typesetting —
 * letters, digits and operators — because everything else differs by
 * construction: the source says `\frac{a}{b}`, the PDF says `a b`.
 */

/**
 * The two sides spell the same symbol differently: the source writes `\tau`,
 * the PDF's glyphs come out as `τ`. Stripping commands wholesale left
 * Greek-heavy equations with almost nothing in common — 4% matched. Resolving
 * the commands to the characters they actually set is what makes the
 * comparison meaningful.
 */
const SYMBOL: Record<string, string> = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε',
  zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'θ', iota: 'ι', kappa: 'κ',
  lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', varrho: 'ρ',
  sigma: 'σ', varsigma: 'ς', tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'φ',
  chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
  Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  int: '∫', iint: '∫', oint: '∫', sum: '∑', prod: '∏', sqrt: '√',
  partial: '∂', nabla: '∇', infty: '∞', pm: '±', mp: '∓', times: '×',
  div: '÷', cdot: '·', approx: '≈', simeq: '≃', sim: '∼', equiv: '≡',
  leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠', propto: '∝',
  rightarrow: '→', to: '→', leftarrow: '←', in: '∈', subset: '⊂',
  cup: '∪', cap: '∩', forall: '∀', exists: '∃', langle: '⟨', rangle: '⟩',
};

const COMMAND = /\\([A-Za-z]+)\s*/g;
const NOISE = /[\s{}$&\\,;:!~^_()[\]|'"]/g;

function signature(value: string, limit = 160): string {
  return value
    .replace(COMMAND, (_, name: string) => SYMBOL[name] ?? ' ')
    .replace(NOISE, '')
    .toLowerCase()
    .slice(0, limit);
}

/**
 * How much two spellings of one formula share, 0..1: LaTeX against the glyphs
 * a page set, or LaTeX against LaTeX. Compatibility-decomposed first, because
 * extraction reads `R³` where the LaTeX says `R^{3}`.
 */
export function characterAgreement(a: string, b: string): number {
  return similarity(bag(a), bag(b));
}

/** How much of `part`'s characters `whole` accounts for, 0..1. */
export function characterContainment(part: string, whole: string): number {
  const small = bag(part);
  if (!small) return 0;
  const counts = new Map<string, number>();
  for (const ch of bag(whole)) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let shared = 0;
  for (const ch of small) {
    const n = counts.get(ch) ?? 0;
    if (n > 0) {
      counts.set(ch, n - 1);
      shared++;
    }
  }
  return shared / small.length;
}

function bag(value: string): string {
  return signature(value.normalize('NFKD'), Infinity);
}

/** Overlap of two character bags, 0..1 — order-insensitive and cheap. */
function similarity(a: string, b: string): number {
  if (!a || !b) return 0;
  const counts = new Map<string, number>();
  for (const ch of a) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let shared = 0;
  for (const ch of b) {
    const n = counts.get(ch) ?? 0;
    if (n > 0) {
      counts.set(ch, n - 1);
      shared++;
    }
  }
  return (2 * shared) / (a.length + b.length);
}

export type MatchResult = {
  /** block index -> source LaTeX */
  matched: Map<number, string>;
  /** Author macros, needed to typeset what the match produced. */
  macros: Record<string, string>;
};

/**
 * Best-first assignment rather than a sequential walk.
 *
 * The obvious approach — walk both lists together, since equations appear in
 * order — does not survive contact with real papers. The PDF picks up regions
 * the source has no equation for (figure captions, stray fragments), a
 * multi-file submission concatenates in filesystem order rather than document
 * order, and the two lists drift apart within a page or two. Scoring every
 * pair and taking the confident ones first is slower but order-independent,
 * and a high threshold is what keeps it honest: an equation with no good match
 * simply gets none, and falls through to recognition.
 */
export function matchSourceToBlocks(
  blocks: Block[],
  equations: SourceEquation[],
  macros: Record<string, string>,
  minimumSimilarity = 0.45
): MatchResult {
  const matched = new Map<number, string>();
  const sourceSignatures = equations.map((e) => signature(e.tex));

  const candidates: { block: number; source: number; score: number }[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (block.t !== 'math' || !block.raw) continue;
    const target = signature(block.raw);
    if (target.length < 8) continue;
    for (let j = 0; j < equations.length; j++) {
      const score = similarity(target, sourceSignatures[j]);
      if (score >= minimumSimilarity) candidates.push({ block: i, source: j, score });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const usedSource = new Set<number>();
  for (const c of candidates) {
    if (matched.has(c.block) || usedSource.has(c.source)) continue;
    matched.set(c.block, equations[c.source].tex);
    usedSource.add(c.source);
  }
  return { matched, macros };
}
