import React, { useEffect, useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import Button from './Button';

/**
 * A confirmation dialog. With `requiredText` the admin must type that exact text first (for actions that
 * delete or overwrite). `onConfirm` may be async; an error it throws is shown in the dialog, which stays open.
 */
export default function ConfirmDialog({
  isOpen,
  onClose,
  onConfirm,
  title,
  description,
  children,
  confirmLabel = 'Confirm',
  requiredText = '',
  tone = 'primary',
  isConfirmDisabled = false,
}) {
  const [typed, setTyped] = useState('');
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (isOpen) {
      setTyped('');
      setError('');
      setIsBusy(false);
    }
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return undefined;
    const onKey = (e) => { if (e.key === 'Escape' && !isBusy) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, isBusy, onClose]);

  if (!isOpen) return null;
  const isTypedOk = !requiredText || typed.trim() === requiredText;

  const submit = async (e) => {
    e.preventDefault();
    if (!isTypedOk || isBusy || isConfirmDisabled) return;
    setIsBusy(true);
    setError('');
    try {
      await onConfirm();
    } catch (err) {
      setError(err?.response?.data?.message || err?.message || 'The action failed.');
      setIsBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4" role="presentation">
      <form
        onSubmit={submit}
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        className="flex max-h-[90vh] w-full max-w-lg flex-col rounded-xl bg-white shadow-raised"
      >
        <header className="flex items-start justify-between gap-3 border-b border-slate-100 px-5 py-4">
          <div className="flex items-start gap-3">
            {tone === 'danger' && (
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-rose-50 text-rose-600">
                <AlertTriangle className="h-4 w-4" aria-hidden="true" />
              </span>
            )}
            <div>
              <h3 id="confirm-dialog-title" className="text-base font-semibold text-slate-900">{title}</h3>
              {description && <p className="mt-1 text-sm text-slate-500">{description}</p>}
            </div>
          </div>
          <button type="button" onClick={onClose} disabled={isBusy} className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600" aria-label="Close">
            <X className="h-4 w-4" />
          </button>
        </header>

        <div className="space-y-4 overflow-y-auto px-5 py-4 text-sm text-slate-700">
          {children}
          {requiredText && (
            <label className="block">
              <span className="text-xs font-medium text-slate-600">
                Type <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-slate-900">{requiredText}</code> to confirm
              </span>
              <input
                autoFocus
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm focus:border-teal-600 focus:outline-none focus:ring-2 focus:ring-teal-600/20"
                autoComplete="off"
                spellCheck="false"
              />
            </label>
          )}
          {error && <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700">{error}</p>}
        </div>

        <footer className="flex justify-end gap-2 border-t border-slate-100 px-5 py-3.5">
          <Button onClick={onClose} disabled={isBusy}>Cancel</Button>
          <Button type="submit" variant={tone === 'danger' ? 'danger' : 'primary'} loading={isBusy} disabled={!isTypedOk || isConfirmDisabled}>
            {confirmLabel}
          </Button>
        </footer>
      </form>
    </div>
  );
}
