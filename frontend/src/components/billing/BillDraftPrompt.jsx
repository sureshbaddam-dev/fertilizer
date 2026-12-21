import { useEffect, useRef } from 'react';
import { FileClock } from 'lucide-react';
import { useT } from '../../i18n';

/**
 * Offers an unsaved bill that was left behind by a refresh, a reloaded tab or a closed browser.
 * Nothing is saved, restored or deleted without a choice; "Later" keeps the bill stored.
 */
export default function BillDraftPrompt({ draft, isBusy, onRestore, onLater, onDiscard }) {
  const t = useT();
  const restoreRef = useRef(null);
  const onLaterRef = useRef(onLater);
  useEffect(() => {
    onLaterRef.current = onLater;
  }, [onLater]);

  const draftId = draft?.id;
  useEffect(() => {
    if (!draftId) return undefined;
    restoreRef.current?.focus();
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onLaterRef.current();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [draftId]);

  if (!draft) return null;

  const { customer, items } = draft.content;
  const savedAt = new Date(draft.savedAt).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  const secondary = 'px-4 py-2 rounded-xl border border-slate-200 bg-white text-xs font-bold hover:bg-slate-50 cursor-pointer disabled:opacity-50';

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-900/50 p-4" data-testid="bill-draft-prompt">
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="bill-draft-title"
        aria-describedby="bill-draft-body"
        className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl space-y-4 font-sans"
      >
        <div className="flex items-start gap-3">
          <div className="rounded-xl bg-emerald-50 p-2 text-emerald-700 border border-emerald-200 shrink-0">
            <FileClock className="h-5 w-5" />
          </div>
          <div className="space-y-1 min-w-0">
            <h2 id="bill-draft-title" className="text-sm font-extrabold text-slate-900">{t('draft.title')}</h2>
            <p id="bill-draft-body" className="text-xs text-slate-600">{t('draft.body')}</p>
            <p className="text-xs font-bold text-slate-800 break-words" data-testid="bill-draft-summary">
              {customer.name || t('billing.generalCustomer')} • {t('draft.items', { n: items.length })} • {savedAt}
            </p>
          </div>
        </div>
        <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
          <button type="button" disabled={isBusy} onClick={onDiscard} className={`${secondary} text-red-600`} data-testid="bill-draft-discard">
            {t('draft.discard')}
          </button>
          <button type="button" disabled={isBusy} onClick={onLater} className={`${secondary} text-slate-700`} data-testid="bill-draft-later">
            {t('draft.later')}
          </button>
          <button
            ref={restoreRef}
            type="button"
            disabled={isBusy}
            onClick={onRestore}
            className="px-4 py-2 rounded-xl bg-[#047857] hover:bg-[#036448] text-xs font-bold text-white cursor-pointer disabled:opacity-50"
            data-testid="bill-draft-restore"
          >
            {isBusy ? t('draft.restoring') : t('draft.restore')}
          </button>
        </div>
      </div>
    </div>
  );
}
