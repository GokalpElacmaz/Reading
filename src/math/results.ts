import type { ExtractedDoc } from '../pdf/types';
import { recognitionFile, writeText } from '../storage/paths';

// Version 3 adds rendered-image completeness verification. Version 2 results
// may have been accepted from text/crop consensus even when the OCR omitted a
// valid-looking tail, so PDF recognitions must pass through the stronger gate.
// Author-provided TeX is stored separately and is never invalidated here.
export const RECOGNITION_VERSION = 5;

export type RecognitionResult = {
  latex: string;
  draft: string;
  confidence: number;
  verified: boolean;
  number: string | null;
};

type RecognitionStore = {
  version: number;
  results: Record<string, RecognitionResult>;
};

export function recognitionKey(block: number, run?: number) {
  return run == null ? `b:${block}` : `b:${block}:r:${run}`;
}

function readStore(docId: string): RecognitionStore {
  const file = recognitionFile(docId);
  if (!file.exists || !file.size) return { version: RECOGNITION_VERSION, results: {} };
  try {
    const value = JSON.parse(file.textSync()) as RecognitionStore;
    if (value.version === RECOGNITION_VERSION && value.results) return value;
  } catch {
    // A corrupt optional recognition cache must never affect readable text.
  }
  return { version: RECOGNITION_VERSION, results: {} };
}

export function getRecognition(docId: string, block: number, run?: number) {
  return readStore(docId).results[recognitionKey(block, run)] ?? null;
}

export function saveRecognition(
  docId: string,
  block: number,
  result: RecognitionResult,
  run?: number
) {
  const store = readStore(docId);
  store.results[recognitionKey(block, run)] = result;
  writeText(recognitionFile(docId), JSON.stringify(store));
}

/** Apply only visually verified PDF results. Author-provided TeX is untouched. */
export function applyRecognitions(docId: string, doc: ExtractedDoc) {
  const results = readStore(docId).results;
  doc.blocks.forEach((block, blockIndex) => {
    if (block.t === 'math' && !block.latexFromSource) {
      const result = results[recognitionKey(blockIndex)];
      if (result?.verified) {
        block.latex = result.latex;
        block.latexConfidence = result.confidence;
      }
    }
    block.runs?.forEach((run, runIndex) => {
      if (run.t !== 'math' || run.latex) return;
      const result = results[recognitionKey(blockIndex, runIndex)];
      if (result?.verified) {
        run.latex = result.latex;
        run.latexConfidence = result.confidence;
      }
    });
  });
}

/** Remove pre-versioning OCR embedded in PDF layouts; exact TeX is preserved. */
export function discardLegacyRecognitions(doc: ExtractedDoc) {
  if (doc.source === 'tex') return;
  doc.blocks.forEach((block) => {
    if (block.t === 'math' && block.latex && !block.latexFromSource) {
      delete block.latex;
      delete block.latexConfidence;
    }
    block.runs?.forEach((run) => {
      if (run.t === 'math' && run.latexConfidence != null) {
        delete run.latex;
        delete run.latexConfidence;
      }
    });
  });
}
