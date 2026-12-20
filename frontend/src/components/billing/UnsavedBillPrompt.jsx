import { useEffect, useRef } from 'react';
import { AlertTriangle } from 'lucide-react';
import { useT } from '../../i18n';
import { idleDurationUnit } from '../../utils/preferences';

/**
 * Asked before leaving a page that holds an unsaved bill (idle screen timeout or the Select Customer
 * button). Keeping the bill is the default; nothing is saved or discarded without a choice.
 */
export default function UnsavedBillPrompt({ isOpen, seconds, onStay, onLeave }) {
  const t = useT();
  const stayRef = useRef(null);

  useEffect(() => {
    if (!isOpen) return undefined;
    stayRef.current?.focus();
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onStay();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [isOpen, onStay]);

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-900/50 p-4" data-testid="unsaved-bill-prompt">
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="unsaved-bill-title"
        aria-describedby="unsaved-bill-body"
        className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl space-y-4 font-sans"
      >
        <div className="flex items-start gap-3">
          <div className="rounded-xl bg-amber-50 p-2 text-amber-600 border border-amber-200 shrink-0">
            <AlertTriangle className="h-5 w-5" />
          </div>
          <div className="space-y-1">
            <h2 id="unsaved-bill-title" className="text-sm font-extrabold text-slate-900">{t('idle.unsavedTitle')}</h2>
            <p id="unsaved-bill-body" className="text-xs text-slate-600">
              {t('idle.unsavedBody', { duration: seconds ? t(`idle.duration.${idleDurationUnit(seconds).unit}`, { n: idleDurationUnit(seconds).n }) : '–' })}
            </p>
          </div>
        </div>
        <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
          <button
            type="button"
            onClick={onLeave}
            className="px-4 py-2 rounded-xl border border-slate-200 bg-white text-xs font-bold text-slate-700 hover:bg-slate-50 cursor-pointer"
            data-testid="unsaved-bill-leave"
          >
            {t('idle.leave')}
          </button>
          <button
            ref={stayRef}
            type="button"
            onClick={onStay}
            className="px-4 py-2 rounded-xl bg-[#047857] hover:bg-[#036448] text-xs font-bold text-white cursor-pointer"
            data-testid="unsaved-bill-stay"
          >
            {t('idle.stay')}
          </button>
        </div>
      </div>
    </div>
  );
}
