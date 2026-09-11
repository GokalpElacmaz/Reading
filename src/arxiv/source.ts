import { harvestMacros } from '../tex/macros';

/**
 * Equations lifted out of an arXiv submission, for the case where the source
 * is present but the document could not be built from it — a submission that
 * is only a `.bbl`, say, or one whose body never made it into the tarball.
 * The PDF is then extracted as usual and these are matched onto its maths
 * blocks by `match.ts`, so the equations are still the author's own.
 *
 * Measured on real papers: naive extraction renders 23–37% of equations,
 * because authors define their own shorthand and because LaTeX bodies carry
 * document plumbing that is not maths. Harvesting the macros, stripping the
 * plumbing and wrapping alignment bodies takes that to 98–100%.
 */

export type SourceEquation = {
  /** Body, normalised so KaTeX will accept it. */
  tex: string;
  /** Equation number if the source labelled one, e.g. "2.2" — used to line
   *  these up with the equations detected in the rendered PDF. */
  label: string | null;
  kind: string;
};

export type ArxivSource = {
  equations: SourceEquation[];
  /** Author-defined macros, in the shape KaTeX's `macros` option expects. */
  macros: Record<string, string>;
};

const ALIGNMENT = /align|eqnarray|multline|split/;

/**
 * KaTeX renders maths, not document structure. `\label` is a cross-reference,
 * and an align body's `&` only means anything inside an alignment environment.
 */
function normalise(body: string, kind: string): { tex: string; label: string | null } {
  let label: string | null = null;
  let t = body.replace(/\\label\s*\{([^{}]*)\}/g, (_, l) => {
    if (!label) label = String(l);
    return '';
  });
  t = t
    .replace(/\\(?:nonumber|notag|noalign)\b/g, '')
    .replace(/&\s*=\s*&/g, '&=')
    .replace(/&\s*(\\(?:approx|simeq|equiv|leq|geq|neq|sim))\s*&/g, '&$1')
    .trim();

  if (ALIGNMENT.test(kind) && /[&]|\\\\/.test(t)) t = `\\begin{aligned}${t}\\end{aligned}`;
  else if (/gather/.test(kind) && /\\\\/.test(t)) t = `\\begin{gathered}${t}\\end{gathered}`;
  return { tex: t, label };
}

const ENVIRONMENTS =
  /\\begin\{(equation\*?|align\*?|alignat\*?|eqnarray\*?|gather\*?|multline\*?|displaymath)\}([\s\S]*?)\\end\{\1\}/g;

export function parseSource(rawTex: string): ArxivSource {
  const tex = rawTex.replace(/(?<!\\)%.*/g, '');
  const macros = harvestMacros(tex);
  const body = tex.includes('\\begin{document}') ? tex.split('\\begin{document}').slice(1).join('') : tex;

  const equations: SourceEquation[] = [];
  const seen = new Set<string>();
  const push = (raw: string, kind: string) => {
    const { tex: normalised, label } = normalise(raw.trim(), kind);
    if (!normalised || seen.has(normalised)) return;
    seen.add(normalised);
    equations.push({ tex: normalised, label, kind });
  };

  let m: RegExpExecArray | null;
  const envs = new RegExp(ENVIRONMENTS.source, 'g');
  while ((m = envs.exec(body))) push(m[2], m[1]);

  // Author shorthand — \be … \ee and friends — but only when the macro really
  // does open an equation, otherwise \be might be anything.
  for (const [open, close] of [['be', 'ee'], ['ba', 'ea'], ['beq', 'eeq'], ['bea', 'eea']]) {
    const definition = macros['\\' + open] || '';
    if (!/begin\{(equation|align|eqnarray|gather)/.test(definition)) continue;
    const kind = definition.match(/begin\{(\w+)/)?.[1] ?? 'equation';
    const rx = new RegExp(`\\\\${open}\\b([\\s\\S]*?)\\\\${close}\\b`, 'g');
    while ((m = rx.exec(body))) push(m[1], kind);
  }

  const displayed = /\\\[([\s\S]*?)\\\]/g;
  while ((m = displayed.exec(body))) push(m[1], 'displaymath');

  return { equations, macros };
}
