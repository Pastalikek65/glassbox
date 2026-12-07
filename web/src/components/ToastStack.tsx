import React from 'react';
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react';

export interface ToastItem {
  id: string;
  tone: 'info' | 'success' | 'warn' | 'error';
  title: string;
  detail?: string;
}

export function ToastStack({
  toasts,
  onDismiss,
}: {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
}) {
  if (toasts.length === 0) return null;

  return (
    <div
      role="region"
      aria-live="polite"
      aria-label="Notifications"
      className="fixed bottom-4 right-4 z-[60] flex flex-col gap-2 w-80 max-w-[calc(100vw-2rem)] pointer-events-none"
    >
      {toasts.map((t) => {
        const toneStyles =
          t.tone === 'success'
            ? 'border-emerald-500/35 bg-[#0b1514]/95 text-emerald-100'
            : t.tone === 'warn'
              ? 'border-amber-500/40 bg-[#17120a]/95 text-amber-100'
              : t.tone === 'error'
                ? 'border-rose-500/40 bg-[#190c10]/95 text-rose-100'
                : 'border-cyan-500/35 bg-[#0a121b]/95 text-slate-100';

        const Icon =
          t.tone === 'success'
            ? CheckCircle2
            : t.tone === 'warn'
              ? AlertTriangle
              : t.tone === 'error'
                ? XCircle
                : Info;

        const iconColor =
          t.tone === 'success'
            ? 'text-emerald-400'
            : t.tone === 'warn'
              ? 'text-amber-400'
              : t.tone === 'error'
                ? 'text-rose-400'
                : 'text-cyan-400';

        return (
          <div
            key={t.id}
            className={`pointer-events-auto rounded-xl border px-3.5 py-2.5 shadow-2xl backdrop-blur flex items-start gap-2.5 text-xs ${toneStyles}`}
          >
            <Icon className={`w-4 h-4 shrink-0 mt-0.5 ${iconColor}`} />
            <div className="flex-1 min-w-0">
              <div className="font-medium leading-snug">{t.title}</div>
              {t.detail && (
                <div className="text-[11px] opacity-80 mt-0.5 break-words">{t.detail}</div>
              )}
            </div>
            <button
              type="button"
              aria-label="Dismiss notification"
              onClick={() => onDismiss(t.id)}
              className="p-0.5 opacity-60 hover:opacity-100 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
