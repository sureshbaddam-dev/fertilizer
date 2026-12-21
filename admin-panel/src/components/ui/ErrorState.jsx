import React from 'react';
import { ServerCrash, RefreshCw } from 'lucide-react';
import Button from './Button';

/** Shown when data could not be loaded, with a way to try again. */
export default function ErrorState({ title = 'Could not load this data', message, onRetry }) {
  return (
    <div role="alert" className="flex flex-col items-center justify-center px-6 py-10 text-center">
      <span className="flex h-10 w-10 items-center justify-center rounded-full bg-rose-50 text-rose-600">
        <ServerCrash className="h-5 w-5" aria-hidden="true" />
      </span>
      <p className="mt-3 text-sm font-semibold text-slate-800">{title}</p>
      {message && <p className="mt-1 max-w-md text-xs text-slate-500">{message}</p>}
      {onRetry && (
        <Button size="sm" className="mt-4" icon={RefreshCw} onClick={onRetry}>
          Try again
        </Button>
      )}
    </div>
  );
}
