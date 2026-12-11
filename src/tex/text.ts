/**
 * TeX prose into the characters a phone can show.
 *
 * The source is markup, not text: `\'e` is an accent applied to a letter, `~`
 * is a space that will not break, `---` is a dash the width of an m, and
 * `\textbf{...}` is a font instruction wrapped around words we still want.
 * None of that survives a naive strip, so it is decoded rather than deleted.
 */

/** Read a balanced `{...}` group whose opening brace is at `open`. */
export function readGroup(s: string, open: number): { body: string; end: number } | null {
  if (s[open] !== '{') return null;
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '\\') { i++; continue; }
    if (s[i] === '{') depth++;
    else if (s[i] === '}' && --depth === 0) return { body: s.slice(open + 1, i), end: i + 1 };
  }
  return null;
}

/** Skip whitespace, then read the next argument — `{group}`, or one token. */
export function readArgument(s: string, from: number): { body: string; end: number } | null {
  let i = from;
  while (i < s.length && /\s/.test(s[i])) i++;
  if (i >= s.length) return null;
  if (s[i] === '{') return readGroup(s, i);
  if (s[i] === '\\') {
    let j = i + 1;
    while (j < s.length && /[A-Za-z]/.test(s[j])) j++;
    if (j === i + 1) j++; // \\, \&, \_ …
    return { body: s.slice(i, j), end: j };
  }
  return { body: s[i], end: i + 1 };
}

/** Skip an optional `[...]` argument if one is next. */
export function skipOptional(s: string, from: number): number {
  let i = from;
  while (i < s.length && /\s/.test(s[i])) i++;
  if (s[i] !== '[') return from;
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    if (s[j] === '[') depth++;
    else if (s[j] === ']' && --depth === 0) return j + 1;
  }
  return from;
}

// TeX writes the accent first and the letter after: \'{e}, \'e, \"o, \c{c}.
const ACCENTS: Record<string, Record<string, string>> = {
  "'": { a: 'á', e: 'é', i: 'í', o: 'ó', u: 'ú', y: 'ý', c: 'ć', n: 'ń', s: 'ś', z: 'ź', A: 'Á', E: 'É', I: 'Í', O: 'Ó', U: 'Ú', C: 'Ć', N: 'Ń', S: 'Ś', Z: 'Ź' },
  '`': { a: 'à', e: 'è', i: 'ì', o: 'ò', u: 'ù', A: 'À', E: 'È', I: 'Ì', O: 'Ò', U: 'Ù' },
  '"': { a: 'ä', e: 'ë', i: 'ï', o: 'ö', u: 'ü', y: 'ÿ', A: 'Ä', E: 'Ë', I: 'Ï', O: 'Ö', U: 'Ü' },
  '^': { a: 'â', e: 'ê', i: 'î', o: 'ô', u: 'û', A: 'Â', E: 'Ê', I: 'Î', O: 'Ô', U: 'Û' },
  '~': { a: 'ã', n: 'ñ', o: 'õ', A: 'Ã', N: 'Ñ', O: 'Õ' },
  c: { c: 'ç', s: 'ş', g: 'ğ', C: 'Ç', S: 'Ş', G: 'Ğ', e: 'ę', a: 'ą' },
  v: { c: 'č', s: 'š', z: 'ž', r: 'ř', e: 'ě', n: 'ň', d: 'ď', t: 'ť', C: 'Č', S: 'Š', Z: 'Ž', R: 'Ř', E: 'Ě' },
  u: { g: 'ğ', a: 'ă', G: 'Ğ', A: 'Ă' },
  '.': { z: 'ż', e: 'ė', c: 'ċ', Z: 'Ż', I: 'İ' },
  '=': { a: 'ā', e: 'ē', i: 'ī', o: 'ō', u: 'ū', A: 'Ā', E: 'Ē', O: 'Ō' },
  H: { o: 'ő', u: 'ű', O: 'Ő', U: 'Ű' },
  r: { a: 'å', u: 'ů', A: 'Å' },
  k: { a: 'ą', e: 'ę', A: 'Ą', E: 'Ę' },
};

/** Letters that stand alone, with no base to accent. */
const LETTERS: Record<string, string> = {
  ss: 'ß', ae: 'æ', AE: 'Æ', oe: 'œ', OE: 'Œ', o: 'ø', O: 'Ø', aa: 'å', AA: 'Å',
  l: 'ł', L: 'Ł', i: 'ı', j: 'ȷ', dh: 'ð', DH: 'Ð', th: 'þ', TH: 'Þ',
  ldots: '…', dots: '…', textellipsis: '…',
  textbackslash: '\\', textasciitilde: '~', textasciicircum: '^',
  textbullet: '•', textdegree: '°', degree: '°', textperiodcentered: '·',
  textemdash: '—', textendash: '–', textquotedblleft: '“', textquotedblright: '”',
  textquoteleft: '‘', textquoteright: '’', textregistered: '®', texttrademark: '™',
  copyright: '©', pounds: '£', textcopyright: '©', euro: '€', textmu: 'µ',
  ' ': ' ', ',': ' ', ';': ' ', ':': ' ', '!': '', '/': '',
  '%': '%', '&': '&', '_': '_', '#': '#', '$': '$', '{': '{', '}': '}',
};

/** Commands whose braces hold prose we want; the command itself just styles it. */
const TRANSPARENT = new Set([
  'textbf', 'textit', 'textrm', 'textsf', 'texttt', 'textsc', 'textsl', 'textup',
  'textnormal', 'emph', 'em', 'bf', 'it', 'sl', 'sc', 'rm', 'tt', 'underline',
  'mbox', 'hbox', 'text', 'textmd', 'uppercase', 'lowercase', 'MakeUppercase',
  'MakeLowercase', 'centerline', 'noindent', 'protect', 'ensuremath', 'boldmath',
  'sloppy', 'raggedright', 'small', 'footnotesize', 'large', 'Large', 'LARGE',
  'normalsize', 'scriptsize', 'tiny', 'huge', 'Huge', 'itshape', 'bfseries',
]);

/** Commands to remove along with the argument they carry. */
export const DISCARD_WITH_ARGUMENT = new Set([
  'label', 'index', 'vspace', 'hspace', 'setlength', 'includegraphics', 'graphicspath',
  'bibliographystyle', 'bibliography', 'pagestyle', 'thispagestyle', 'addcontentsline',
  'markboth', 'markright', 'hypersetup', 'affiliation', 'altaffiliation', 'thanks',
  'acknowledgments', 'pacs', 'keywords', 'preprint', 'date', 'newcounter',
  'setcounter', 'addtocounter', 'refstepcounter', 'color', 'textcolor', 'colorbox',
  'phantom', 'vphantom', 'hphantom', 'raisebox', 'scalebox', 'resizebox', 'caption',
  // The title is the document's own title block; printed here it would read
  // twice, the second time as the paper's first paragraph.
  'title', 'shorttitle', 'runningtitle', 'titlerunning', 'authorrunning', 'runningauthor',
]);

/** Commands that are pure layout and carry nothing. */
const DISCARD_BARE = new Set([
  'maketitle', 'tableofcontents', 'listoffigures', 'listoftables', 'newpage',
  'clearpage', 'cleardoublepage', 'pagebreak', 'linebreak', 'nobreak', 'hfill',
  'vfill', 'hrule', 'vrule', 'hline', 'centering', 'par', 'indent', 'bigskip',
  'medskip', 'smallskip', 'noalign', 'relax', 'quad', 'qquad', 'today',
  'columnwidth', 'textwidth', 'linewidth', 'newline', 'frenchspacing', 'flushleft',
]);

/** Spacing primitives whose argument is a bare dimension. */
const SKIPS = new Set(['vskip', 'hskip', 'kern', 'mkern', 'mskip', 'vglue', 'hglue', 'moveleft', 'moveright', 'raise', 'lower']);

const DIMENSION = /^\s*=?\s*-?\s*(?:\d*\.?\d+\s*(?:true\s*)?(?:pt|mm|cm|in|em|ex|bp|pc|sp|dd|cc|mu)|\d*\.?\d*\s*\\[A-Za-z@]+)/;
const STRETCH = /^\s*(?:plus|minus)\s*-?\s*\d*\.?\d+\s*(?:fil+|pt|mm|cm|in|em|ex|mu)?/;

/** The index just past a TeX dimension (and any `plus`/`minus` stretch) at `from`. */
function skipDimension(s: string, from: number): number {
  const m = s.slice(from, from + 40).match(DIMENSION);
  if (!m) return from;
  let i = from + m[0].length;
  for (let k = 0; k < 2; k++) {
    const st = s.slice(i, i + 30).match(STRETCH);
    if (!st) break;
    i += st[0].length;
  }
  return i;
}

export type CiteResolver = (keys: string[]) => string;
export type RefResolver = (key: string) => string;

/**
 * Decode a stretch of TeX prose. Anything mathematical must have been lifted
 * out already — this only sees words.
 */
export function texToPlain(
  input: string,
  resolvers: { cite?: CiteResolver; ref?: RefResolver } = {}
): string {
  let out = '';
  let i = 0;
  const s = input;

  while (i < s.length) {
    const c = s[i];

    if (c === '\\') {
      // A control word (\alpha) or a control symbol (\&, \\, \').
      let j = i + 1;
      while (j < s.length && /[A-Za-z]/.test(s[j])) j++;
      let name = s.slice(i + 1, j);
      if (!name) { name = s[i + 1] ?? ''; j = i + 2; }
      // `\hspace*{…}`, `\section*` — the star changes layout, not meaning.
      else if (s[j] === '*') j++;

      if (name === '\\') { out += ' '; i = skipOptional(s, j); continue; }

      // Plain TeX spacing takes a bare dimension, not a braced argument:
      // `\vskip 0.2in`, `\kern-2pt`, `\hbox to \hsize{…}`. Left alone the
      // dimension reads as a word of the paper.
      if (SKIPS.has(name)) { i = skipDimension(s, j); continue; }
      if ((name === 'hbox' || name === 'vbox' || name === 'vtop') && /^\s*(?:to|spread)\b/.test(s.slice(j, j + 12))) {
        j = skipDimension(s, j + s.slice(j).search(/(?:to|spread)\b/) + (/^\s*to/.test(s.slice(j)) ? 2 : 6));
      }

      if (ACCENTS[name]) {
        const arg = readArgument(s, j);
        if (arg) {
          const base = arg.body.replace(/^\\(i|j)$/, (_, l) => (l === 'i' ? 'i' : 'j')).trim();
          const mapped = ACCENTS[name][base];
          out += mapped ?? base;
          i = arg.end;
          continue;
        }
      }

      if (name === 'cite' || /^cite[a-z]*$/.test(name) || name === 'citep' || name === 'citet') {
        let k = skipOptional(s, j);
        k = skipOptional(s, k);
        const arg = readArgument(s, k);
        const keys = (arg?.body ?? '').split(',').map((x) => x.trim()).filter(Boolean);
        out += resolvers.cite ? resolvers.cite(keys) : '';
        i = arg ? arg.end : k;
        continue;
      }

      if (name === 'ref' || name === 'eqref' || name === 'autoref' || name === 'cref' || name === 'Cref') {
        const arg = readArgument(s, j);
        const key = (arg?.body ?? '').trim();
        const resolved = resolvers.ref ? resolvers.ref(key) : '';
        out += name === 'eqref' && resolved && !resolved.startsWith('(') ? `(${resolved})` : resolved;
        i = arg ? arg.end : j;
        continue;
      }

      if (name === 'href') {
        const url = readArgument(s, j);
        const label = url ? readArgument(s, url.end) : null;
        out += texToPlain(label?.body ?? url?.body ?? '', resolvers);
        i = label ? label.end : url ? url.end : j;
        continue;
      }
      if (name === 'url' || name === 'texttt' && false) {
        const arg = readArgument(s, j);
        out += arg?.body ?? '';
        i = arg ? arg.end : j;
        continue;
      }

      if (name === 'footnote' || name === 'footnotetext') {
        const k = skipOptional(s, j);
        const arg = readArgument(s, k);
        const body = texToPlain(arg?.body ?? '', resolvers).trim();
        if (body) out += ` (${body})`;
        i = arg ? arg.end : k;
        continue;
      }

      if (DISCARD_WITH_ARGUMENT.has(name)) {
        let k = skipOptional(s, j);
        const arg = readArgument(s, k);
        i = arg ? arg.end : k;
        continue;
      }

      if (TRANSPARENT.has(name)) {
        const k = skipOptional(s, j);
        const arg = readArgument(s, k);
        // `{\bf word}` has no argument — the switch runs to the end of its group,
        // which the caller already handed us, so simply drop the switch.
        if (arg && s[k] === '{') { out += texToPlain(arg.body, resolvers); i = arg.end; }
        else i = k;
        continue;
      }

      if (DISCARD_BARE.has(name)) {
        i = /[A-Za-z]/.test(s[i + 1] ?? '') ? j : j;
        while (i < s.length && s[i] === ' ') i++;
        continue;
      }

      if (LETTERS[name] != null) { out += LETTERS[name]; i = j; continue; }

      // Something we do not know. Keep its argument — it is far more often a
      // wrapper around words (\thanks aside, which is listed above) than a
      // symbol we can afford to print as a command name.
      const arg = readArgument(s, j);
      if (arg && s.slice(j).trimStart().startsWith('{')) {
        out += texToPlain(arg.body, resolvers);
        i = arg.end;
      } else {
        i = j;
      }
      continue;
    }

    if (c === '{' || c === '}') { i++; continue; }
    if (c === '~') { out += ' '; i++; continue; }
    if (c === '-' && s.startsWith('---', i)) { out += '—'; i += 3; continue; }
    if (c === '-' && s.startsWith('--', i)) { out += '–'; i += 2; continue; }
    if (c === '`' && s.startsWith('``', i)) { out += '“'; i += 2; continue; }
    if (c === "'" && s.startsWith("''", i)) { out += '”'; i += 2; continue; }
    if (c === '`') { out += '‘'; i++; continue; }

    out += c;
    i++;
  }

  return out.replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n');
}

/**
 * A readable one-line stand-in for an equation, used for search, re-entry
 * quotes and the moment before KaTeX has drawn it. Not a rendering — just the
 * symbols spelled with the characters they set.
 */
export const MATH_SYMBOLS: Record<string, string> = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε',
  zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'θ', iota: 'ι', kappa: 'κ',
  lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', varrho: 'ρ',
  sigma: 'σ', varsigma: 'ς', tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'φ',
  chi: 'χ', psi: 'ψ', omega: 'ω', Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ',
  Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ',
  Omega: 'Ω', int: '∫', iint: '∬', oint: '∮', sum: '∑', prod: '∏', sqrt: '√',
  partial: '∂', nabla: '∇', infty: '∞', pm: '±', mp: '∓', times: '×', div: '÷',
  cdot: '·', cdots: '⋯', ldots: '…', dots: '…', approx: '≈', simeq: '≃',
  sim: '∼', equiv: '≡', propto: '∝', leq: '≤', le: '≤', geq: '≥', ge: '≥',
  neq: '≠', ne: '≠', ll: '≪', gg: '≫', rightarrow: '→', to: '→', mapsto: '↦',
  leftarrow: '←', leftrightarrow: '↔', Rightarrow: '⇒', Leftarrow: '⇐',
  in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆', supset: '⊃', cup: '∪',
  cap: '∩', emptyset: '∅', forall: '∀', exists: '∃', neg: '¬', wedge: '∧',
  vee: '∨', langle: '⟨', rangle: '⟩', hbar: 'ℏ', ell: 'ℓ', Re: 'ℜ', Im: 'ℑ',
  dagger: '†', star: '⋆', ast: '∗', circ: '∘', otimes: '⊗', oplus: '⊕',
  perp: '⊥', parallel: '∥', angle: '∠', triangle: '△', prime: '′',
  left: '', right: '', big: '', Big: '', bigg: '', Bigg: '', displaystyle: '',
  quad: ' ', qquad: ' ', mathrm: '', mathbf: '', mathit: '', mathcal: '',
  mathbb: '', mathfrak: '', mathsf: '', boldsymbol: '', bm: '', operatorname: '',
  nonumber: '', notag: '', limits: '', nolimits: '',
};

/** `\frac{a}{b}` reads as `a/b`; everything else loses its braces. */
export function mathToPlain(tex: string): string {
  // Cross-references and equation numbers are not part of the formula, and a
  // stripped `\label{modelB}` would otherwise leave the word "modelB" sitting
  // in the middle of the sentence the search index holds.
  let out = tex
    .replace(/\\(?:label|tag|eqno|nonumber|notag|intertext)\s*\*?\s*(?:\{[^{}]*\}|\([^()]*\))?/g, ' ')
    // `\,` `\;` `\!` `\ ` are spacing, not punctuation: left alone they come
    // out as a run of stray commas.
    .replace(/\\[,;:!>]/g, ' ')
    .replace(/\\ /g, ' ')
    .replace(/\\([{}|])/g, '$1')
    .replace(/\\includegraphics\s*(?:\[[^\]]*\])?\s*\{[^{}]*\}/g, ' ')
    .replace(/\\(?:left|right|big|Big|bigg|Bigg)\s*([([\]){|.])/g, '$1');
  for (let pass = 0; pass < 3; pass++) {
    out = out.replace(/\\(?:d|t)?frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, '($1)/($2)');
  }
  out = out.replace(/\\sqrt\s*\{([^{}]*)\}/g, '√($1)');
  out = out.replace(/\\begin\{[^}]*\}|\\end\{[^}]*\}/g, ' ');
  out = out.replace(/\\([A-Za-z]+)\s*/g, (whole, name: string) =>
    name in MATH_SYMBOLS ? MATH_SYMBOLS[name] : ' '
  );
  return out
    .replace(/\\\\/g, ' ')
    .replace(/[{}$&\\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
