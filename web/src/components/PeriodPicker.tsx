import { useState } from 'react';
import { CalendarDays, X } from 'lucide-react';
import { allTime, lastDays, type Period } from '../lib/period';

export interface PeriodProps {
  period: Period;
  onPeriod: (value: Period) => void;
}

export function PeriodPicker({ period, onPeriod }: PeriodProps) {
  const [draft, setDraft] = useState<Period | null>(null);
  const presets = [allTime, lastDays(1), lastDays(7), lastDays(30)];
  const selected = presets.findIndex(p => p.start === period.start && p.end === period.end);
  return <div className="period-picker">
    <div className="period-options" role="group" aria-label="Date range">
      {presets.map((p, i) => <button key={i} aria-pressed={selected === i}
        onClick={() => { setDraft(null); onPeriod(p); }}>{['All time', 'Today', '7 days', '30 days'][i]}</button>)}
      <button aria-expanded={!!draft} aria-pressed={selected < 0}
        onClick={() => setDraft(draft ? null : period.start ? period : lastDays(7))}>
        <CalendarDays size={14}/>{selected < 0 ? period.start + ' – ' + period.end : 'Custom'}
      </button>
    </div>
    {draft && <form onSubmit={e => { e.preventDefault(); onPeriod(draft); setDraft(null); }}>
      <label>From <input type="date" required value={draft.start} max={draft.end}
        onChange={e => setDraft({ ...draft, start: e.target.value })}/></label>
      <label>Through <input type="date" required value={draft.end} min={draft.start}
        onChange={e => setDraft({ ...draft, end: e.target.value })}/></label>
      <button type="submit">Apply</button>
      <button type="button" aria-label="Cancel date selection" onClick={() => setDraft(null)}><X size={15}/></button>
    </form>}
  </div>;
}
