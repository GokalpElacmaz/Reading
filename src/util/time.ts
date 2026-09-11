export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** The gap after which the app stops assuming you remember where you were. */
export const LONG_GAP = 14 * DAY;

export function agoShort(ts: number | null | undefined, now = Date.now()): string {
  if (!ts) return 'never';
  const d = Math.max(0, now - ts);
  if (d < 45 * MINUTE) return 'just now';
  if (d < 6 * HOUR) return `${Math.round(d / HOUR)}h ago`;
  if (d < DAY) return 'today';
  if (d < 2 * DAY) return 'yesterday';
  if (d < 7 * DAY) return `${Math.round(d / DAY)} days ago`;
  if (d < 14 * DAY) return 'last week';
  if (d < 60 * DAY) return `${Math.round(d / DAY)} days ago`;
  if (d < 365 * DAY) return `${Math.round(d / (30 * DAY))} months ago`;
  return `${Math.round(d / (365 * DAY))} years ago`;
}

export function awayFor(ts: number | null | undefined, now = Date.now()): string {
  if (!ts) return 'never opened';
  const days = Math.round((now - ts) / DAY);
  if (days < 60) return `away for ${days} days`;
  const months = Math.round(days / 30);
  return `away for ${months} months`;
}

export function daysSince(ts: number | null | undefined, now = Date.now()): number {
  if (!ts) return Infinity;
  return (now - ts) / DAY;
}

/** Rough minutes of reading left, at a calm ~200 wpm. */
export function minutesLeft(charsLeft: number): number {
  return Math.max(1, Math.round(charsLeft / 5.6 / 200));
}
