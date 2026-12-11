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

/** Commands that define a command, by the shape of what follows them. */
const DEFINERS: Record<string, 'def' | 'new' | 'provide' | 'operator'> = {
  def: 'def', gdef: 'def', edef: 'def', xdef: 'def',
  newcommand: 'new', renewcommand: 'new', DeclareRobustCommand: 'new',
  providecommand: 'provide', DeclareMathOperator: 'operator',
};

/**
 * Where a definition's name ends and its body begins. The body itself is read
 * by `definitionBody`, because it need not be braced: `\newcommand\<\langle`
 * is as good as `\newcommand{\<}{\langle}`.
 */
function definitionPattern(command: string, kind: 'def' | 'new' | 'provide' | 'operator'): RegExp {
  const name = command.replace(/[^A-Za-z]/g, '');
  // A word, or a control symbol such as `\<`.
  const target = '\\\\([A-Za-z]+|[^A-Za-z@\\s\\\\{}])';
  // `\def\ft#1#2{…}` writes its parameters before the body.
  if (kind === 'def') return new RegExp(`\\\\${name}\\s*${target}\\s*(?:#\\d\\s*)*(?=[{\\\\])`, 'g');
  if (kind === 'operator') return new RegExp(`\\\\${name}\\s*\\*?\\s*\\{?\\s*${target}\\s*\\}?\\s*(?=\\{)`, 'g');
  return new RegExp(`\\\\${name}\\s*\\*?\\s*\\{?\\s*${target}\\s*\\}?\\s*(?:\\[\\d\\])?\\s*(?:\\[[^\\]]*\\])?\\s*(?=[{\\\\])`, 'g');
}

/** A braced body, or a single control sequence standing in for one. */
function definitionBody(tex: string, at: number): string | null {
  if (tex[at] === '{') return readGroup(tex, at);
  const m = tex.slice(at, at + 60).match(/^\\(?:[A-Za-z]+|[^A-Za-z\s])/);
  return m ? m[0] : null;
}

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
  // `\@ifnextchar^{…}{…}` peeks at what follows, which a macro handed to
  // KaTeX cannot do. The second branch is the plain use.
  const BRANCH = '\\{((?:[^{}]|\\{(?:[^{}]|\\{[^{}]*\\})*\\})*)\\}';
  out = out
    .replace(new RegExp(`\\\\@ifnextchar\\s*\\S\\s*${BRANCH}\\s*${BRANCH}`, 'g'), (_w, _a, b: string) => b)
    .replace(new RegExp(`\\\\@ifstar\\s*${BRANCH}\\s*${BRANCH}`, 'g'), (_w, _a, b: string) => b);
  if (/\\@[A-Za-z]/.test(out)) return null;
  // Anything else that needs a TeX engine rather than a maths renderer. A
  // dropped macro reads as one undefined command; a kept one fails the
  // equation it appears in.
  if (/\\(?:if[a-z]*|else|fi|expandafter|csname|endcsname|futurelet|catcode|loop|repeat|noexpand|afterassignment|let)\b/.test(out)) {
    return null;
  }
  return out;
}

export function harvestMacros(tex: string): Record<string, string> {
  // `\newcommand{\nc}{\newcommand}` and then `\nc{\cL}{\mathcal{L}}` thirty
  // times: the definer can itself be shorthand, and a paper written that way
  // had none of its notation defined.
  const definers = { ...DEFINERS };
  for (const m of tex.matchAll(/\\(?:newcommand|def|let)\s*\{?\\([A-Za-z]+)\}?\s*=?\s*\{?\\(def|newcommand|renewcommand|providecommand|DeclareMathOperator)\}?(?![A-Za-z])/g)) {
    if (!definers[m[1]]) definers[m[1]] = DEFINERS[m[2]];
  }

  // Every definition and alias, in the order the source makes them, because
  // `\let\oldfrac\frac` means the `\frac` of that moment — not the one the
  // next line redefines in terms of `\oldfrac`.
  type Event = { at: number; name: string; body: string; kind: 'def' | 'provide' | 'let' };
  const events: Event[] = [];
  for (const [command, kind] of Object.entries(definers)) {
    const rx = definitionPattern(command, kind);
    let m: RegExpExecArray | null;
    while ((m = rx.exec(tex))) {
      const body = definitionBody(tex, m.index + m[0].length);
      // A definition that reaches for a package KaTeX does not ship would fail
      // every equation that uses it; leaving it out lets KaTeX fall back.
      if (body == null || body.length >= 2000) continue;
      const usable = resolveConditionals(body);
      if (usable == null) continue;
      const value = kind === 'operator' ? `\\operatorname{${usable}}` : usable;
      events.push({ at: m.index, name: '\\' + m[1], body: value, kind: kind === 'provide' ? 'provide' : 'def' });
    }
  }
  // mathtools: `\DeclarePairedDelimiter{\abs}{\lvert}{\rvert}`.
  for (const m of tex.matchAll(/\\DeclarePairedDelimiter\s*\{?\\([A-Za-z]+)\}?\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g)) {
    events.push({ at: m.index!, name: '\\' + m[1], body: `\\left${m[2].trim()} #1 \\right${m[3].trim()}`, kind: 'def' });
  }
  for (const m of tex.matchAll(/\\let\s*\\([A-Za-z]+)\s*=?\s*\\([A-Za-z]+)/g)) {
    events.push({ at: m.index!, name: '\\' + m[1], body: '\\' + m[2], kind: 'let' });
  }
  events.sort((a, b) => a.at - b.at);

  const macros: Record<string, string> = {};
  for (const e of events) {
    if (e.kind === 'provide' && e.name in macros) continue;
    // `\let\a=\alpha` points at a built-in, which KaTeX knows by name.
    macros[e.name] = e.kind === 'let' ? macros[e.body] ?? e.body : e.body;
  }

  // `\def\DIfF^#1{…}` reads a parameter delimited by `^`, which no KaTeX
  // macro can express; neither can anything that calls it.
  const delimited = [...tex.matchAll(/\\def\s*\\([A-Za-z]+)(?![A-Za-z])\s*[^\s{#\\]/g)].map((m) => m[1]);
  for (const [name, body] of Object.entries(macros)) {
    if (delimited.some((d) => new RegExp(`\\\\${d}(?![A-Za-z])`).test(body))) delete macros[name];
  }
  breakCycles(macros);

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
    // amsmath's accents for nesting (`\Hat{\Hat{A}}`), which KaTeX lacks.
    // They set the same accent.
    '\\Hat': '\\hat{#1}',
    '\\Check': '\\check{#1}',
    '\\Tilde': '\\tilde{#1}',
    '\\Acute': '\\acute{#1}',
    '\\Grave': '\\grave{#1}',
    '\\Dot': '\\dot{#1}',
    '\\Ddot': '\\ddot{#1}',
    '\\Breve': '\\breve{#1}',
    '\\Bar': '\\bar{#1}',
    '\\Vec': '\\vec{#1}',
    // The Polish ł is a text command; in a formula LaTeX complains and the
    // author, who never noticed, meant the letter.
    '\\l': 'l',
    '\\normalcolor': '',
    '\\slash': '/',
    '\\discretionary': '#3',
    // simplewick draws a contraction line over the operators that follow;
    // without it the operators still read.
    '\\contraction': '\\vphantom{#2#3#4}',
    // Packages KaTeX does not ship, used all over physics: physics, dsfont,
    // nicefrac/xfrac, tensor. Close spellings of the same output.
    '\\abs': '\\left\\lvert #1 \\right\\rvert',
    '\\norm': '\\left\\lVert #1 \\right\\rVert',
    '\\dd': '\\mathrm{d}',
    '\\dv': '\\frac{\\mathrm{d}#1}{\\mathrm{d}#2}',
    '\\pdv': '\\frac{\\partial #1}{\\partial #2}',
    '\\Tr': '\\operatorname{Tr}',
    '\\tr': '\\operatorname{tr}',
    '\\order': '\\mathcal{O}\\left(#1\\right)',
    '\\expval': '\\left\\langle #1 \\right\\rangle',
    '\\ev': '\\left\\langle #1 \\right\\rangle',
    '\\comm': '\\left[#1,#2\\right]',
    '\\acomm': '\\left\\{#1,#2\\right\\}',
    '\\mel': '\\left\\langle #1 \\middle| #2 \\middle| #3 \\right\\rangle',
    '\\ip': '\\left\\langle #1 \\middle| #2 \\right\\rangle',
    '\\op': '\\left| #1 \\middle\\rangle\\!\\middle\\langle #2 \\right|',
    '\\dyad': '\\left| #1 \\middle\\rangle\\!\\middle\\langle #1 \\right|',
    '\\grad': '\\nabla',
    '\\curl': '\\nabla\\times',
    '\\divergence': '\\nabla\\cdot',
    '\\laplacian': '\\nabla^2',
    '\\cross': '\\times',
    '\\vdot': '\\cdot',
    '\\vb': '\\mathbf{#1}',
    '\\qty': '\\left(#1\\right)',
    '\\mqty': '\\begin{matrix}#1\\end{matrix}',
    '\\eval': '\\left.#1\\right|',
    '\\mathds': '\\mathbb{#1}',
    '\\nicefrac': '{}^{#1}\\!/\\!{}_{#2}',
    '\\sfrac': '{}^{#1}\\!/\\!{}_{#2}',
    '\\tensor': '{#1}#2',
    '\\indices': '#1',
    '\\upmu': '\\mu',
    '\\textsc': '\\text{#1}',
    // Commonly defined with tricks KaTeX cannot run (see `delimited`).
    '\\diff': '\\mathrm{d}',
  };
  for (const [k, v] of Object.entries(fallbacks)) if (!(k in macros)) macros[k] = v;
  return macros;
}

/** Names of the author's macros a body refers to. */
function references(body: string, macros: Record<string, string>): string[] {
  const out: string[] = [];
  for (const m of body.matchAll(/\\([A-Za-z]+|[^A-Za-z\s])/g)) if (('\\' + m[1]) in macros) out.push('\\' + m[1]);
  return out;
}

/**
 * A macro that reaches itself sends KaTeX into "too many expansions" and
 * fails every formula that uses it. The usual cause is a redefined built-in:
 * `\let\oldfrac\frac` then `\renewcommand{\frac}{…\oldfrac…}`, harmless in
 * TeX and a loop here, since `\oldfrac` can only name `\frac`. Dropping the
 * redefinition keeps the built-in, which is what the author wrapped.
 */
function breakCycles(macros: Record<string, string>) {
  for (let pass = 0; pass < 16; pass++) {
    let cycle: string[] | null = null;
    const state = new Map<string, number>();
    const stack: string[] = [];
    const visit = (name: string): boolean => {
      state.set(name, 1);
      stack.push(name);
      for (const next of references(macros[name] ?? '', macros)) {
        if (state.get(next) === 1) {
          cycle = stack.slice(stack.indexOf(next));
          return true;
        }
        if (!state.has(next) && visit(next)) return true;
      }
      stack.pop();
      state.set(name, 2);
      return false;
    };
    for (const name of Object.keys(macros)) if (!state.has(name) && visit(name)) break;
    if (!cycle) return;
    const found: string[] = cycle;
    // An alias that is nothing but a built-in's name marks the built-in that
    // was redefined; without one, the whole loop goes.
    const builtin = found.map((n) => macros[n]).find((b) => /^\\[A-Za-z]+$/.test(b) && found.includes(b));
    if (builtin) {
      delete macros[builtin];
    } else {
      for (const n of found) delete macros[n];
    }
  }
}

