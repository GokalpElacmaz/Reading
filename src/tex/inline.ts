import { MATH_SYMBOLS } from './text';

/**
 * Inline notation that does not need a typesetter.
 *
 * Once a document is built from its LaTeX, nearly every paragraph in a physics
 * paper contains `$…$` somewhere. Routing all of them through KaTeX would put
 * a WebView behind almost every paragraph in the list — which is slow to open,
 * heavy to scroll, and completely unnecessary for the common case, because
 * most inline maths is one symbol: `$x$`, `$\alpha$`, `$H_0$`, `$T^{-1}$`.
 *
 * Those are returned as characters and set in the reader's own type, in the
 * same `Text` as the sentence around them. Only notation with structure a font
 * cannot carry — fractions, roots, integrals with limits, matrices — becomes a
 * real maths run.
 *
 * Conversion is all-or-nothing per run. Unicode has no subscript `f`, and
 * `W_fluid` half-converted reads worse than `W_fluid` untouched.
 */

const SUPERSCRIPT: Record<string, string> = {
  '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶',
  '7': '⁷', '8': '⁸', '9': '⁹', '+': '⁺', '-': '⁻', '−': '⁻', '=': '⁼',
  '(': '⁽', ')': '⁾', n: 'ⁿ', i: 'ⁱ', T: 'ᵀ', a: 'ᵃ', b: 'ᵇ', c: 'ᶜ',
  d: 'ᵈ', e: 'ᵉ', k: 'ᵏ', m: 'ᵐ', p: 'ᵖ', t: 'ᵗ', x: 'ˣ', y: 'ʸ',
  "'": '′', '*': '∗', '∗': '∗',
};

const SUBSCRIPT: Record<string, string> = {
  '0': '₀', '1': '₁', '2': '₂', '3': '₃', '4': '₄', '5': '₅', '6': '₆',
  '7': '₇', '8': '₈', '9': '₉', '+': '₊', '-': '₋', '−': '₋', '=': '₌',
  '(': '₍', ')': '₎', a: 'ₐ', e: 'ₑ', h: 'ₕ', i: 'ᵢ', j: 'ⱼ', k: 'ₖ',
  l: 'ₗ', m: 'ₘ', n: 'ₙ', o: 'ₒ', p: 'ₚ', r: 'ᵣ', s: 'ₛ', t: 'ₜ',
  u: 'ᵤ', v: 'ᵥ', x: 'ₓ',
};

/** Structure no sequence of characters can stand in for. */
const STRUCTURAL =
  /\\(?:[dt]?frac|sqrt|int|iint|iiint|oint|sum|prod|coprod|binom|choose|over|atop|begin|end|left|right|matrix|array|cases|substack|underbrace|overbrace|stackrel|overset|underset|xrightarrow|not|slash|dot|ddot|hat|bar|vec|tilde|widehat|widetilde|overline|underline|boxed|substack)\b|\\\\/;

/** Font switches that change how a symbol looks but not which symbol it is. */
const FONT = /^(?:math(?:rm|it|bf|sf|tt|cal|bb|frak)|text(?:rm|it|bf|sf|tt|normal)?|bm|boldsymbol|operatorname|mbox|rm|it|bf|sf|tt|displaystyle|textstyle|scriptstyle|nolimits|limits)$/;

/** Spacing commands, which read as one ordinary space or as nothing. */
const SPACING: Record<string, string> = {
  ',': ' ', ';': ' ', ':': ' ', ' ': ' ', '!': '', quad: ' ', qquad: ' ',
  thinspace: ' ', enspace: ' ', hspace: ' ',
};

/** The blackboard-bold letters Unicode actually has. */
const BLACKBOARD: Record<string, string> = {
  R: 'ℝ', N: 'ℕ', Z: 'ℤ', Q: 'ℚ', C: 'ℂ', P: 'ℙ', H: 'ℍ', E: '𝔼', F: '𝔽',
  A: '𝔸', B: '𝔹', D: '𝔻', G: '𝔾', K: '𝕂', S: '𝕊', T: '𝕋', V: '𝕍', '1': '𝟙',
};

/** Read a balanced `{…}` group; returns null when it is not balanced. */
function group(s: string, open: number): { body: string; end: number } | null {
  if (s[open] !== '{') return null;
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '\\') { i++; continue; }
    if (s[i] === '{') depth++;
    else if (s[i] === '}' && --depth === 0) return { body: s.slice(open + 1, i), end: i + 1 };
  }
  return null;
}

/** Map a script body onto its Unicode forms, or fail the whole run. */
function script(body: string, table: Record<string, string>): string | null {
  const plain = toUnicode(body);
  if (plain == null || !plain.length) return null;
  let out = '';
  for (const ch of plain) {
    const mapped = table[ch];
    if (!mapped) return null;
    out += mapped;
  }
  return out;
}

/**
 * The notation as characters, or null when it needs to be typeset. Exported
 * for the reader, which shows it while a recognised equation is still pending.
 */
export function toUnicode(tex: string): string | null {
  const s = tex.trim();
  if (!s) return '';
  if (s.length > 90 || STRUCTURAL.test(s)) return null;

  let out = '';
  let i = 0;
  while (i < s.length) {
    const c = s[i];

    if (c === '\\') {
      let j = i + 1;
      while (j < s.length && /[A-Za-z]/.test(s[j])) j++;
      let name = s.slice(i + 1, j);
      if (!name) { name = s[i + 1] ?? ''; j = i + 2; }

      if (name in SPACING) { out += SPACING[name]; i = j; continue; }
      if (name === 'mathbb') {
        // ℝ is a character; `R` set in blackboard bold is not the same thing.
        const g = group(s, skipSpace(s, j));
        const letter = g?.body.trim();
        if (!letter || !BLACKBOARD[letter]) return null;
        out += BLACKBOARD[letter];
        i = g!.end;
        continue;
      }
      if (FONT.test(name)) {
        // `\mathrm{d}` is a `d`; the upright shape is lost, the letter is not.
        const g = group(s, skipSpace(s, j));
        if (g) {
          const inner = toUnicode(g.body);
          if (inner == null) return null;
          out += inner;
          i = g.end;
        } else i = j;
        continue;
      }
      if (name in MATH_SYMBOLS) {
        const symbol = MATH_SYMBOLS[name];
        // A command that maps to nothing is a layout hint we just dropped; a
        // command that maps to a symbol is the symbol.
        if (symbol) out += symbol;
        i = j;
        continue;
      }
      if (name === '{' || name === '}' || name === '%' || name === '&' || name === '#') {
        out += name;
        i = j;
        continue;
      }
      // An author macro, or something we have no character for.
      return null;
    }

    if (c === '^' || c === '_') {
      const table = c === '^' ? SUPERSCRIPT : SUBSCRIPT;
      const at = skipSpace(s, i + 1);
      const g = group(s, at);
      const body = g ? g.body : s[at];
      if (body == null) return null;
      const mapped = script(body, table);
      if (mapped == null) return null;
      out += mapped;
      i = g ? g.end : at + 1;
      continue;
    }

    if (c === '{' || c === '}' || c === '$') { i++; continue; }
    if (c === '~') { out += ' '; i++; continue; }
    out += c;
    i++;
  }

  return out.replace(/\s+/g, ' ').trim();
}

function skipSpace(s: string, from: number): number {
  let i = from;
  while (i < s.length && /\s/.test(s[i])) i++;
  return i;
}
