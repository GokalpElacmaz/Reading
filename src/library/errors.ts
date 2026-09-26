export type PipelineStage = 'import' | 'pdf-open' | 'layout' | 'tex-build' | 'ocr' | 'figure';

export type PipelineFailure = {
  stage: PipelineStage;
  code: string;
  message: string;
  retryable: boolean;
};

export function encodeFailure(stage: PipelineStage, error: unknown, code = 'failed'): string {
  const message = String((error as any)?.message ?? error ?? 'Unknown error');
  return JSON.stringify({ stage, code, message, retryable: true } satisfies PipelineFailure);
}

export function decodeFailure(value: string | null | undefined): PipelineFailure | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as PipelineFailure;
    if (parsed?.stage && parsed?.message) return parsed;
  } catch {}
  return { stage: 'layout', code: 'legacy', message: value, retryable: true };
}
