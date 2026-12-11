import type { TextStyle } from 'react-native';

import type { Block } from '../pdf/types';
import { fonts, READING_SIZES } from '../theme';

export const PAGE_PADDING = 22;

type Spec = {
  size: number; // multiplier on the base reading size
  line: number; // multiplier on font size
  top: number;
  bottom: number;
  weight: TextStyle['fontWeight'];
  serif: boolean;
  mono?: boolean;
  italic?: boolean;
  faint?: boolean;
  indentLeft?: number;
};

export const CODE_PADDING = 12;

const SPECS: Record<Block['t'], Spec> = {
  title: { size: 1.52, line: 1.24, top: 12, bottom: 22, weight: '600', serif: true },
  h1: { size: 1.3, line: 1.28, top: 34, bottom: 12, weight: '600', serif: true },
  h2: { size: 1.13, line: 1.3, top: 28, bottom: 10, weight: '600', serif: true },
  h3: { size: 1.0, line: 1.34, top: 24, bottom: 8, weight: '700', serif: false },
  p: { size: 1, line: 1.62, top: 0, bottom: 18, weight: '400', serif: true },
  list: { size: 1, line: 1.58, top: 0, bottom: 12, weight: '400', serif: true, indentLeft: 16 },
  quote: { size: 0.95, line: 1.6, top: 6, bottom: 18, weight: '400', serif: true, indentLeft: 18, italic: true },
  caption: { size: 0.84, line: 1.5, top: 2, bottom: 22, weight: '400', serif: false, faint: true },
  code: { size: 0.78, line: 1.45, top: 6, bottom: 20, weight: '400', serif: false, mono: true },
  math: { size: 1, line: 1, top: 8, bottom: 20, weight: '400', serif: true },
  figure: { size: 1, line: 1, top: 8, bottom: 20, weight: '400', serif: true },
};

export function baseSize(sizeIndex: number) {
  return READING_SIZES[Math.max(0, Math.min(READING_SIZES.length - 1, sizeIndex))];
}

export function styleFor(block: Block, sizeIndex: number) {
  const spec = SPECS[block.t] ?? SPECS.p;
  const base = baseSize(sizeIndex);
  const fontSize = Math.round(base * spec.size * 10) / 10;
  return {
    spec,
    fontSize,
    lineHeight: Math.round(fontSize * spec.line),
    fontFamily: spec.mono ? fonts.mono : spec.serif ? fonts.serif : fonts.sans,
    fontWeight: spec.weight,
    fontStyle: (spec.italic ? 'italic' : 'normal') as TextStyle['fontStyle'],
    marginTop: spec.top,
    marginBottom: spec.bottom,
    paddingLeft: spec.indentLeft ?? 0,
    faint: !!spec.faint,
  };
}

/**
 * Row heights, computed rather than measured. VirtualizedList replaces these
 * with real values as rows render — they only need to be close enough to make
 * "resume where I was" land in the right place in a 400-page book.
 */
export function estimateHeight(block: Block, contentWidth: number, sizeIndex: number): number {
  const s = styleFor(block, sizeIndex);

  if (block.t === 'figure') {
    const aspect = block.a && block.a > 0.05 ? block.a : 1.4;
    const h = Math.min(contentWidth / aspect, contentWidth * 1.6);
    return Math.max(80, h) + s.marginTop + s.marginBottom;
  }

  if (block.t === 'math') {
    const tex = block.latex ?? block.s ?? block.raw ?? '';
    if (!block.latex && block.a && block.a > 0.2 && block.a < 25) {
      const h = Math.min(contentWidth / block.a, contentWidth * 0.85);
      return Math.max(54, Math.round(h)) + s.marginTop + s.marginBottom;
    }
    const lines = Math.max(block.rows ?? 1, 1 + (tex.match(/\\\\/g)?.length ?? 0));
    const tall = /\\(?:frac|sqrt|int|sum|prod|binom|begin\{(?:array|[bpvV]?matrix)\})/.test(tex);
    const perLine = s.fontSize * (tall ? 2.6 : 1.9);
    const wrapped = Math.ceil(tex.length / Math.max(24, contentWidth / (s.fontSize * 0.42)));
    return (
      Math.max(48, Math.max(lines, Math.min(wrapped, 8)) * perLine) + s.marginTop + s.marginBottom
    );
  }

  if (block.t === 'code') {
    // Code scrolls sideways rather than wrapping, so its height is just lines.
    const lines = block.s.split('\n').length;
    return lines * s.lineHeight + CODE_PADDING * 2 + s.marginTop + s.marginBottom;
  }

  const usable = Math.max(80, contentWidth - s.paddingLeft);
  // Georgia at 1em averages a hair under half an em per character in prose.
  const perChar = s.spec.serif ? 0.485 : 0.505;
  const charsPerLine = Math.max(8, usable / (s.fontSize * perChar));
  const lines = Math.max(1, Math.ceil(block.s.length / charsPerLine));
  return lines * s.lineHeight + s.marginTop + s.marginBottom;
}

export function buildLayout(blocks: Block[], contentWidth: number, sizeIndex: number) {
  const heights = new Array<number>(blocks.length);
  const offsets = new Array<number>(blocks.length);
  let running = 0;
  for (let i = 0; i < blocks.length; i++) {
    offsets[i] = running;
    heights[i] = estimateHeight(blocks[i], contentWidth, sizeIndex);
    running += heights[i];
  }
  return { heights, offsets, total: running };
}

/** The nearest preceding heading for every block — your intellectual location. */
export function buildSections(blocks: Block[]): (string | null)[] {
  const out = new Array<string | null>(blocks.length);
  let current: string | null = null;
  for (let i = 0; i < blocks.length; i++) {
    const t = blocks[i].t;
    if (t === 'h1' || t === 'h2' || t === 'h3') current = blocks[i].s;
    else if (t === 'title' && !current) current = null;
    out[i] = current;
  }
  return out;
}

export function trimTo(text: string, max: number) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('; '), cut.lastIndexOf(', '));
  return (stop > max * 0.55 ? cut.slice(0, stop + 1) : cut.trimEnd()) + '…';
}
