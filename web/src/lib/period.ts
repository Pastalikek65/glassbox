export type Period = { start: string; end: string };
export const allTime: Period = { start: '', end: '' };

function localDay(date: Date) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0')].join('-');
}

export function lastDays(days: number, now = new Date()): Period {
  const start = new Date(now);
  start.setDate(start.getDate() - days + 1);
  return { start: localDay(start), end: localDay(now) };
}

export function bounds({ start, end }: Period): Record<string, string> {
  if (!start || !end) return {};
  const first = new Date(start + 'T00:00:00');
  const next = new Date(end + 'T00:00:00');
  // Advance by one calendar day, including 23- and 25-hour days.
  next.setDate(next.getDate() + 1);
  return { from: first.toISOString(), until: next.toISOString() };
}
