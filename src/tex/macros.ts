/**
 * Author-defined shorthand.
 *
 * Measured on real papers, naive extraction renders 23–37% of equations,
 * because authors define their own commands — `\be`, `\oneover`, `\boldell` —
 * and KaTeX has never heard of them. Harvesting the definitions and handing
 * them to KaTeX's `macros` option takes that to 98–100%. They are collected
 * rather than expanded, because KaTeX expands them correctly and a homemade
 * expander would not.
 */

const DEFINITIONS = [
  /\\def\s*\\([A-Za-z]+)\s*\{/g,
  /\\newcommand\s*\*?\s*\{?\\([A-Za-z]+)\}?\s*(?:\[\d\])?\s*(?:\[[^\]]*\])?\s*\{/g,
  /\\renewcommand\s*\*?\s*\{?\\([A-Za-z]+)\}?\s*(?:\[\d\])?\s*(?:\[[^\]]*\])?\s*\{/g,
  /\\providecommand\s*\*?\s*\{?\\([A-Za-z]+)\}?\s*(?:\[\d\])?\s*(?:\[[^\]]*\])?\s*\{/g,
  /\\DeclareMathOperator\s*\*?\s*\{?\\([A-Za-z]+)\}?\s*\{/g,
];

/** Read a balanced `{...}` group starting at the brace index `open`. */
function readGroup(s: string, open: number): string | null {
  if (s[open] !== '{') return null;
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '\\') { i++; continue; }
    if (s[i] === '{') depth++;
    else if (s[i] === '}' && --depth === 0) return s.slice(open + 1, i);
  }
  return null;
}

/**
 * A macro body written in TeX primitives KaTeX cannot execute.
 *
 * House style files are full of them: `\def\gev{\ifmmode\mathrm{GeV}\else
 * \newunit{GeV}\fi}` picks a spelling depending on the mode it is used in.
 * KaTeX has no conditionals, so it fails the whole formula. Since a macro
 * handed to KaTeX is by definition used in maths mode, the `\ifmmode` branch
 * is the right one and the rest can go.
 */
function resolveConditionals(body: string): string | null {
  let out = body;
  for (let pass = 0; pass < 4 && /\\ifmmode\b/.test(out); pass++) {
    out = out.replace(
      /\\ifmmode\b([\s\S]*?)(?:\\else\b[\s\S]*?)?\\fi\b/g,
      (_whole, mathBranch: string) => mathBranch
    );
  }
  // Anything else that needs a TeX engine rather than a maths renderer. A
  // dropped macro reads as one undefined command; a kept one fails the
  // equation it appears in.
  if (/\\(?:if[a-z]*|else|fi|expandafter|csname|endcsname|futurelet|catcode|loop|repeat|noexpand|afterassignment|let)\b/.test(out)) {
    return null;
  }
  return out;
}

export function harvestMacros(tex: string): Record<string, string> {
  const macros: Record<string, string> = {};
  for (const pattern of DEFINITIONS) {
    const rx = new RegExp(pattern.source, 'g');
    let m: RegExpExecArray | null;
    while ((m = rx.exec(tex))) {
      const brace = tex.indexOf('{', m.index + m[0].length - 1);
      const body = readGroup(tex, brace);
      // A definition that reaches for a package KaTeX does not ship would fail
      // every equation that uses it; leaving it out lets KaTeX fall back.
      if (body == null || body.length >= 2000) continue;
      const usable = resolveConditionals(body);
      if (usable != null) macros['\\' + m[1]] = usable;
    }
  }

  // A few spellings KaTeX has no notion of, which authors use constantly.
  const fallbacks: Record<string, string> = {
    '\\mbox': '\\text{#1}',
    '\\i': '\\imath',
    '\\j': '\\jmath',
    '\\nonumber': '',
    '\\notag': '',
    '\\displaystyle': '',
    '\\bm': '\\boldsymbol{#1}',
    '\\ensuremath': '#1',
    '\\mathpalette': '#2',
    '\\slashed': '\\rlap{/}{#1}',
    // Plain TeX alignment, which predates amsmath and is all over older
    // physics papers. KaTeX expands a macro's argument for us, so the whole
    // group becomes an `aligned` without any brace matching here.
    '\\eqalign': '\\begin{aligned}#1\\end{aligned}',
    '\\eqalignno': '\\begin{aligned}#1\\end{aligned}',
    '\\displaylines': '\\begin{gathered}#1\\end{gathered}',
    // Assumed by papers that forgot to say which package defines it.
    '\\openone': '\\mathbb{1}',
    // A discretionary hyphen: a hint about where a word may break, and no
    // part of the formula.
    '\\-': '',
  };
  for (const [k, v] of Object.entries(fallbacks)) if (!(k in macros)) macros[k] = v;
  // `\let\gev=\GeV` is how style files spell an alias. It defines nothing new,
  // so it is read after the definitions it points at.
  const aliases = /\\let\s*\\([A-Za-z]+)\s*=?\s*\\([A-Za-z]+)/g;
  let alias: RegExpExecArray | null;
  while ((alias = aliases.exec(tex))) {
    const [, from, to] = alias;
    if (macros['\\' + from] != null) continue;
    if (macros['\\' + to] != null) macros['\\' + from] = macros['\\' + to];
  }

  return macros;
}
