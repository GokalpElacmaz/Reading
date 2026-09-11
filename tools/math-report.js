/*
 * The evidence behind the number `verify-math.js` prints.
 *
 * That tool answers "how many equations reach the reader". This one answers
 * the question you ask immediately afterwards — why that one didn't — by
 * laying out, for each equation, the picture that was recognised, what
 * UniMERNet read off it, what the repair rules did to that reading, what the
 * verifier said when it looked at the same picture, and every check that stood
 * between the reading and the page.
 *
 * All of it is one self-contained HTML file: the crops are embedded, and so is
 * a TeX rendering of each candidate, because a crop above a rendering of what
 * was made of it is the fastest way to tell a misread symbol from a badly
 * framed crop. Both look like "confidence 0" from outside.
 */

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const escape = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ESCAPES[c]);

/**
 * LaTeX split the way the repair rules see it: a command is one token, so
 * `\varphi` becoming `\phi` reads as one substitution rather than five
 * character edits.
 */
function tokenize(latex) {
  return String(latex ?? '').match(/\\[A-Za-z]+|\\.|\s+|[^\\\s]/g) ?? [];
}

/** Longest common subsequence over those tokens, as a list of edits. */
function diff(before, after) {
  const a = tokenize(before);
  const b = tokenize(after);
  // Quadratic, and the inputs are formulas: a long one is a few hundred
  // tokens. Anything past that is a runaway generation and not worth aligning.
  if (a.length > 900 || b.length > 900) {
    return [{ kind: 'same', text: after }];
  }
  const table = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i][j] =
        a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const edits = [];
  const push = (kind, text) => {
    const last = edits[edits.length - 1];
    if (last && last.kind === kind) last.text += text;
    else edits.push({ kind, text });
  };
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) push('same', a[i++]), j++;
    else if (table[i + 1][j] >= table[i][j + 1]) push('cut', a[i++]);
    else push('add', b[j++]);
  }
  while (i < a.length) push('cut', a[i++]);
  while (j < b.length) push('add', b[j++]);
  return edits;
}

function diffHtml(before, after) {
  if (String(before ?? '') === String(after ?? '')) {
    return `<code class="tex">${escape(after)}</code><span class="note">unchanged</span>`;
  }
  const body = diff(before, after)
    .map(({ kind, text }) =>
      kind === 'same'
        ? escape(text)
        : `<span class="${kind}">${escape(text)}</span>`
    )
    .join('');
  return `<code class="tex">${body}</code>`;
}

const tex = (s) => `<code class="tex">${escape(s)}</code>`;
const pct = (v) => (v == null ? '—' : (v * 100).toFixed(0) + '%');
const num = (v, digits = 2) => (v == null ? '—' : Number(v).toFixed(digits));

function pass(ok, label) {
  return `<span class="gate ${ok ? 'ok' : 'no'}">${ok ? '✓' : '✗'} ${escape(label)}</span>`;
}

function image(base64, mime, alt) {
  if (!base64) return '';
  return `<img src="data:${mime};base64,${base64}" alt="${escape(alt)}">`;
}

/** The visual check's four numbers, each against the threshold it must clear. */
function visualHtml(visual, thresholds = {}) {
  if (!visual) return '<span class="note">not run</span>';
  if (!visual.available) {
    return `<span class="note">unavailable — ${escape(visual.reason || 'no renderer')}</span>`;
  }
  const rows = [
    ['overall score', visual.score, thresholds.visualScore, false],
    ['ink of the crop explained', visual.original_coverage, thresholds.visualOriginalCoverage, false],
    ['ink of the rendering explained', visual.render_coverage, thresholds.visualRenderCoverage, false],
    ['width difference', visual.width_error, thresholds.visualWidthError, true],
  ];
  const cells = rows
    .map(([label, value, limit, lower]) => {
      const ok = limit == null ? null : lower ? value <= limit : value >= limit;
      return `<div class="metric ${ok === null ? '' : ok ? 'ok' : 'no'}">
        <b>${num(value)}</b><span>${escape(label)}</span>
        ${limit == null ? '' : `<i>${lower ? '≤' : '≥'} ${num(limit)}</i>`}
      </div>`;
    })
    .join('');
  return `<div class="metrics">${cells}</div>
    <p class="note">aligned at ×${num(visual.x_scale)} horizontal stretch, offset ${visual.x_shift}, ${visual.y_shift}px —
    ${visual.accepted ? 'the rendering accounts for the crop' : 'refused'}</p>`;
}

function stepHtml(step, thresholds) {
  const title = {
    input: 'What was sent',
    'ocr-tight': '1 · UniMERNet reads the tight crop',
    'ocr-context': '2 · UniMERNet reads the wider crop',
    'fast-path': 'Fast path — is the tight reading already settled?',
    'verifier-request': '3 · What the verifier was asked',
    'verifier-response': '4 · What the verifier said',
    'verifier-parsed': '5 · The verifier’s answer, parsed and repaired',
    'verifier-number': 'Equation number peeled off the correction',
    'verifier-gate': 'The verifier’s answer was not taken',
    corroboration: '6 · Corroboration, with no model that saw the page',
  }[step.step] ?? step.step;

  const body = [];
  if (step.step === 'input') {
    body.push(`<dl>
      <dt>crop</dt><dd>${escape(step.size)}</dd>
      <dt>text layer for this region</dt><dd>${
        step.pageText ? `<code>${escape(step.pageText)}</code>` : '<span class="note">empty</span>'
      }</dd>
      <dt>is that text layer trustworthy?</dt><dd>${
        step.trustedText
          ? 'yes — the author’s own characters, read out of the file'
          : step.pageTextIsOcr
            ? 'no — this is a scan, and its text layer is somebody else’s OCR'
            : 'no — the region carries no text'
      }</dd>
      <dt>verifier</dt><dd>${
        step.verifier
          ? escape(step.verifier)
          : '<span class="no-key">none configured — stage 3–5 did not run</span>'
      }</dd>
    </dl>`);
  } else if (step.step === 'ocr-tight' || step.step === 'ocr-context') {
    if (step.skipped) {
      body.push(`<p class="note">skipped — ${escape(step.reason)}</p>`);
    } else {
      body.push(`<dl>
        <dt>read</dt><dd>${tex(step.reading)}</dd>
        <dt>after repair</dt><dd>${diffHtml(step.reading, step.repaired)}</dd>
        <dt>after peeling the number</dt><dd>${diffHtml(step.repaired, step.latex)}${
          step.number ? `<span class="note">number (${escape(step.number)}) set aside</span>` : ''
        }</dd>
      </dl>`);
    }
  } else if (step.step === 'fast-path') {
    if (step.reason) {
      body.push(`<p class="note">not taken — ${escape(step.reason)}</p>`);
    } else {
      body.push(
        `<p>${pass(step.katex, 'KaTeX sets it')} ${pass(
          step.agreement >= (thresholds.localAgreement ?? 0.9),
          `accounts for ${pct(step.agreement)} of the page’s characters (needs ${pct(
            thresholds.localAgreement
          )})`
        )} ${pass(!!(step.visual && step.visual.accepted), 'its rendering matches the crop')}</p>` +
          (step.missing
            ? `<p class="note">characters the page prints that this reading misses: <code class="missing">${escape(
                step.missing
              )}</code></p>`
            : '') +
          `<p class="note">${
            step.settled
              ? 'settled — the second, wider crop was not recognised at all, saving an inference'
              : 'not settled, so the wider crop was read too'
          }</p>`
      );
    }
  } else if (step.step === 'verifier-request') {
    if (step.enabled === false) {
      body.push(`<p class="no-key">${escape(step.reason)}</p>`);
    } else {
      body.push(`<details><summary>system prompt</summary><pre>${escape(step.system)}</pre></details>
        <details open><summary>the drafts it was given, and the page’s characters</summary><pre>${escape(
          step.instruction
        )}</pre></details>
        <p class="note">plus the ${escape(String(step.imageBytes))}-byte crop above</p>`);
    }
  } else if (step.step === 'verifier-response') {
    if (step.failed) {
      body.push(`<p class="no-key">the call failed — ${escape(step.failed)}</p>`);
    } else {
      if (step.thinking) {
        body.push(
          `<details><summary>its reasoning</summary><pre>${escape(step.thinking)}</pre></details>`
        );
      }
      body.push(`<pre>${escape(step.reply)}</pre>`);
      body.push(
        `<p class="note">stop reason ${escape(step.stopReason)}${
          step.usage ? ` · ${step.usage.input} in, ${step.usage.output} out` : ''
        }</p>`
      );
    }
  } else if (step.step === 'verifier-parsed') {
    body.push(`<dl>
      <dt>latex it returned</dt><dd>${tex(step.latex)}</dd>
      <dt>after repair</dt><dd>${diffHtml(step.latex, step.repaired)}</dd>
      <dt>it says</dt><dd>confidence ${num(step.confidence)}, ${
        step.changed ? 'changed from the draft' : 'unchanged from the draft'
      }</dd>
      <dt>plausible?</dt><dd>${pass(
        step.plausible,
        step.plausible ? 'not prose, not a runaway, braces balanced' : 'rejected as implausible'
      )}</dd>
    </dl>`);
  } else if (step.step === 'verifier-number') {
    body.push(diffHtml(step.before, step.after));
  } else if (step.step === 'verifier-gate') {
    body.push(
      step.reason
        ? `<p class="note">${escape(step.reason)}</p>`
        : `<p>${pass(step.corroborated, 'still says what the page says')} ${pass(
            step.confident,
            `confident enough (needs ${num(thresholds.confidence)})`
          )} ${pass(step.visual, 'its rendering matches the crop')}</p>`
    );
  } else if (step.step === 'corroboration') {
    body.push(`<p>chose ${tex(step.chosen)}</p>
      <p>${
        step.agreement == null
          ? '<span class="gate no">✗ no trusted text layer to check it against</span>'
          : pass(
              step.agreementPasses,
              `accounts for ${pct(step.agreement)} of the page’s characters (needs ${pct(
                thresholds.localAgreement
              )})`
            )
      } ${pass(
        step.consensusPasses,
        step.consensus == null
          ? 'only one crop was read, so no two-crop consensus'
          : `the two crops agree ${pct(step.consensus)} (needs ${pct(thresholds.cropConsensus)})`
      )} ${pass(step.visual, 'its rendering matches the crop')}</p>
      ${
        step.trustUncheckedScans
          ? '<p class="note">MATH_TRUST_UNCHECKED_SCANS is on: a scan may be accepted on the reading alone</p>'
          : ''
      }`);
  } else {
    body.push(`<pre>${escape(JSON.stringify(step, null, 2))}</pre>`);
  }

  return `<section class="step"><h4>${escape(title)}</h4>${body.join('\n')}</section>`;
}

function candidateHtml(candidate, thresholds) {
  return `<article class="candidate ${candidate.katex ? '' : 'rejected'}">
    <h4>${escape(candidate.source)}</h4>
    ${tex(candidate.latex || '(empty)')}
    ${
      candidate.render
        ? `<figure class="render">${image(
            candidate.render,
            'image/png',
            'the candidate rendered'
          )}<figcaption>rendered — compare with the crop above</figcaption></figure>`
        : '<p class="note">this candidate could not be rendered, so the visual check had nothing to compare</p>'
    }
    <p>${pass(candidate.katex, candidate.katex ? 'KaTeX sets it' : 'KaTeX refuses it')}
      ${
        candidate.confidence != null
          ? pass(
              candidate.confidence >= (thresholds.confidence ?? 0.86),
              `confidence ${num(candidate.confidence)}`
            )
          : ''
      }
      ${
        candidate.agreement != null
          ? pass(
              candidate.agreement >= (thresholds.localAgreement ?? 0.9),
              `accounts for ${pct(candidate.agreement)} of the page’s characters`
            )
          : '<span class="note">nothing local to check it against</span>'
      }
      ${candidate.preference != null ? `<span class="note">preference ${num(candidate.preference)}</span>` : ''}
      ${candidate.prose ? `<span class="note">${pct(candidate.prose)} of it is words</span>` : ''}
    </p>
    ${
      candidate.missing
        ? `<p class="note">characters the page prints that this misses: <code class="missing">${escape(
            candidate.missing
          )}</code></p>`
        : ''
    }
    ${visualHtml(candidate.visual, thresholds)}
  </article>`;
}

function equationHtml(eq, docIndex) {
  const result = eq.result ?? {};
  const trace = result.trace ?? {};
  const thresholds = trace.thresholds ?? {};
  const verdict = eq.failed
    ? ['failed', 'the request failed']
    : result.verified
      ? ['reached', 'reaches the reader']
      : eq.katexError
        ? ['broken', 'KaTeX refuses it']
        : ['held', 'recognised, not trusted — the reader sees the flattened glyphs'];

  const id = `d${docIndex}-b${eq.index}`;
  return `<section class="equation" id="${id}">
    <header>
      <h3><a href="#${id}">block ${eq.index}</a> <span class="note">page ${eq.page} · ${escape(
        eq.px
      )}px</span></h3>
      <span class="verdict ${verdict[0]}">${escape(verdict[1])}</span>
    </header>

    <figure class="crop">
      ${image(eq.tight, 'image/jpeg', 'the tight crop sent to recognition')}
      <figcaption>the tight crop — what stage 1 was given</figcaption>
    </figure>
    <details class="context">
      <summary>the wider crop (${escape(eq.contextPx)}px), read only when the tight one is not settled</summary>
      <figure class="crop">${image(eq.context, 'image/jpeg', 'the context crop')}</figure>
    </details>

    ${
      eq.failed
        ? `<p class="no-key">${escape(eq.failed)}</p>`
        : `<div class="stages">${(trace.steps ?? []).map((s) => stepHtml(s, thresholds)).join('\n')}</div>

    <h4 class="rule">Every candidate, and every check it had to pass</h4>
    <div class="candidates">${(trace.candidates ?? [])
      .map((c) => candidateHtml(c, thresholds))
      .join('\n')}</div>

    <div class="decision ${result.verified ? 'ok' : 'no'}">
      <b>${escape(trace.decision?.branch ?? 'no decision recorded')}</b>
      ${trace.decision?.reason ? `<span>${escape(trace.decision.reason)}</span>` : ''}
      <p>the reader gets ${
        result.verified
          ? `this, typeset: ${tex(result.latex)}`
          : `<em>none of it</em> — the page's own flattened glyphs are shown instead`
      }</p>
      ${
        eq.katexError
          ? `<p class="note">KaTeX: ${escape(eq.katexError)}</p>`
          : ''
      }
    </div>`
    }
  </section>`;
}

function documentHtml(doc, docIndex) {
  return `<section class="document">
    <h2>${escape(doc.file)}</h2>
    <p class="note">${doc.pageCount} pages · ${doc.blocks} blocks · ${doc.detected} display equations detected${
      doc.sampled < doc.detected ? `, ${doc.sampled} traced here` : ''
    }${
      doc.ocrText
        ? ' · <b>the text layer is somebody else’s OCR</b>, so no reading can be checked against it'
        : ''
    }${doc.scanned ? ' · scanned' : ''}</p>
    ${doc.equations.map((eq) => equationHtml(eq, docIndex)).join('\n')}
  </section>`;
}

const STYLE = `
:root { color-scheme: light; }
* { box-sizing: border-box; }
body { margin: 0; padding: 2rem 1.25rem 6rem; font: 15px/1.55 ui-sans-serif, -apple-system, system-ui, sans-serif;
  color: #17181c; background: #f6f6f4; }
main { max-width: 62rem; margin: 0 auto; }
h1 { font-size: 1.6rem; margin: 0 0 .35rem; }
h2 { font-size: 1.15rem; margin: 3rem 0 .25rem; }
h3 { font-size: 1rem; margin: 0; }
h4 { font-size: .82rem; margin: 0 0 .5rem; text-transform: uppercase; letter-spacing: .05em; color: #6a6d78; }
h4.rule { margin-top: 1.5rem; border-top: 1px solid #e2e2de; padding-top: 1rem; }
a { color: inherit; }
.lede { color: #52555f; max-width: 46rem; margin: 0 0 1.5rem; }
.summary { display: flex; flex-wrap: wrap; gap: .75rem; margin: 1rem 0 2rem; }
.summary div { background: #fff; border: 1px solid #e2e2de; border-radius: .5rem; padding: .6rem .9rem; }
.summary b { display: block; font-size: 1.35rem; font-variant-numeric: tabular-nums; }
.summary span { font-size: .78rem; color: #6a6d78; }
.equation { background: #fff; border: 1px solid #e2e2de; border-radius: .75rem; padding: 1.25rem; margin: 1rem 0 2rem; }
.equation > header { display: flex; align-items: baseline; justify-content: space-between; gap: 1rem; margin-bottom: 1rem; }
.verdict { font-size: .78rem; padding: .2rem .55rem; border-radius: 1rem; white-space: nowrap; }
.verdict.reached { background: #e4f4e8; color: #1d6b33; }
.verdict.held { background: #fdf0d9; color: #8a5a09; }
.verdict.broken, .verdict.failed { background: #fbe3e3; color: #973030; }
figure { margin: 0 0 .75rem; }
figure.crop { background: #fff; border: 1px solid #e8e8e4; border-radius: .4rem; padding: .5rem; }
figure.render { background: #fbfbf9; border: 1px dashed #ddddd8; border-radius: .4rem; padding: .5rem; margin: .6rem 0; }
img { display: block; max-width: 100%; height: auto; margin: 0 auto; }
figcaption { font-size: .75rem; color: #83868f; text-align: center; margin-top: .4rem; }
details.context { margin-bottom: 1rem; }
summary { cursor: pointer; font-size: .82rem; color: #6a6d78; }
.stages { display: grid; gap: .75rem; }
.step { border-left: 2px solid #e2e2de; padding: .1rem 0 .1rem .9rem; }
dl { display: grid; grid-template-columns: minmax(6rem, 11rem) 1fr; gap: .3rem .9rem; margin: 0; }
dt { font-size: .78rem; color: #83868f; }
dd { margin: 0; min-width: 0; }
code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .8rem; }
code.tex { display: block; background: #f4f4f1; border-radius: .3rem; padding: .35rem .5rem;
  white-space: pre-wrap; word-break: break-word; }
code.missing { background: #fbe3e3; padding: .1rem .3rem; border-radius: .2rem; word-break: break-all; }
pre { background: #f4f4f1; border-radius: .3rem; padding: .55rem .6rem; white-space: pre-wrap;
  word-break: break-word; max-height: 22rem; overflow: auto; margin: .3rem 0; }
.add { background: #d9f0df; border-radius: .15rem; }
.cut { background: #fbdcdc; text-decoration: line-through; border-radius: .15rem; }
.note { font-size: .78rem; color: #83868f; }
.no-key { font-size: .82rem; color: #8a5a09; background: #fdf0d9; border-radius: .3rem; padding: .35rem .5rem; }
.gate { display: inline-block; font-size: .78rem; padding: .15rem .45rem; border-radius: .25rem; margin: .1rem .2rem .1rem 0; }
.gate.ok { background: #e4f4e8; color: #1d6b33; }
.gate.no { background: #fbe3e3; color: #973030; }
.metrics { display: flex; flex-wrap: wrap; gap: .4rem; margin: .4rem 0; }
.metric { background: #f4f4f1; border-radius: .35rem; padding: .35rem .55rem; min-width: 7rem; }
.metric.ok { background: #eef7f0; } .metric.no { background: #fdeeee; }
.metric b { display: block; font-variant-numeric: tabular-nums; }
.metric span { font-size: .72rem; color: #6a6d78; display: block; }
.metric i { font-size: .7rem; color: #9a9da5; font-style: normal; }
.candidates { display: grid; gap: .75rem; grid-template-columns: repeat(auto-fit, minmax(19rem, 1fr)); }
.candidate { background: #fbfbf9; border: 1px solid #e8e8e4; border-radius: .5rem; padding: .8rem; min-width: 0; }
.candidate.rejected { border-color: #f0d5d5; }
.decision { margin-top: 1.25rem; border-radius: .5rem; padding: .8rem 1rem; }
.decision.ok { background: #eef7f0; } .decision.no { background: #fdf3e6; }
.decision b { text-transform: uppercase; font-size: .75rem; letter-spacing: .05em; }
.decision span { font-size: .78rem; color: #6a6d78; margin-left: .4rem; }
.decision p { margin: .5rem 0 0; }
`;

function renderReport(payload) {
  const equations = payload.documents.flatMap((d) => d.equations);
  const reached = equations.filter((e) => e.result?.verified).length;
  const settable = equations.filter((e) => e.result?.latex && !e.katexError).length;
  const verifier = payload.service?.verifier;

  return `<!doctype html>
<meta charset="utf-8">
<title>Recognition trace</title>
<style>${STYLE}</style>
<main>
<h1>What the recogniser was given, and what it did with it</h1>
<p class="lede">One card per equation, in the order the pipeline runs: the crop, what
UniMERNet read off it, what the repair rules changed, what the verifier said, and every
check a reading has to pass before it is typeset instead of the page's flattened glyphs.
Generated by <code>npm run verify:math -- … --report</code>.</p>

<div class="summary">
  <div><b>${equations.length}</b><span>equations traced</span></div>
  <div><b>${settable}</b><span>KaTeX will set</span></div>
  <div><b>${reached}</b><span>reach the reader</span></div>
  <div><b>${escape(payload.service?.ocr ?? 'unavailable')}</b><span>stage 1</span></div>
  <div><b>${escape(verifier ?? 'not configured')}</b><span>stage 2 — the model that looks at the crop</span></div>
</div>
${
  verifier
    ? ''
    : `<p class="no-key">No verifier key on the service, so nothing in this run looked at a
       picture and judged it. Everything below was decided by the local checks alone. Restart
       with <code>ANTHROPIC_API_KEY=… .venv-math/bin/uvicorn server.local_math_ocr:app …</code>
       to see stages 3–5.</p>`
}
${payload.documents.map(documentHtml).join('\n')}
</main>
`;
}

module.exports = { renderReport };
