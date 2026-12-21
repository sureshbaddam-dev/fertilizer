import React from 'react';
import { Skeleton } from './Skeleton';

const ICON_TONES = {
  teal: 'bg-teal-50 text-teal-700 ring-teal-100',
  blue: 'bg-blue-50 text-blue-700 ring-blue-100',
  amber: 'bg-amber-50 text-amber-700 ring-amber-100',
  rose: 'bg-rose-50 text-rose-700 ring-rose-100',
  slate: 'bg-slate-100 text-slate-600 ring-slate-200',
};

/** One figure with its label and an optional hint line. Shows a placeholder while loading. */
export default function StatCard({ label, value, hint, icon: Icon, tone = 'teal', loading = false, footer }) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-card">
      <div className="flex items-start justify-between gap-3">
        <p className="text-xs font-medium text-slate-500">{label}</p>
        {Icon && (
          <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ring-1 ${ICON_TONES[tone] || ICON_TONES.teal}`}>
            <Icon className="h-4 w-4" aria-hidden="true" />
          </span>
        )}
      </div>
      {loading ? (
        <Skeleton className="mt-2 h-7 w-24" />
      ) : (
        <p className="mt-1 text-xl font-semibold tracking-tight text-slate-900">{value}</p>
      )}
      {hint && !loading && <p className="mt-1 text-xs text-slate-500">{hint}</p>}
      {footer && !loading && <div className="mt-3">{footer}</div>}
    </div>
  );
}
