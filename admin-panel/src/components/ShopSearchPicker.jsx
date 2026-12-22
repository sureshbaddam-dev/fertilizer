import React, { useEffect, useRef, useState } from 'react';
import { Search, Store, X, Loader2 } from 'lucide-react';
import Badge from './ui/Badge';
import { inputClass } from './ui/Field';

const SUBSCRIPTION_TONES = {
  ACTIVE: { label: 'Active', tone: 'success' },
  DEMO: { label: 'Demo', tone: 'info' },
  EXPIRED: { label: 'Expired', tone: 'danger' },
  PAUSED: { label: 'Paused', tone: 'warning' },
  CANCELLED: { label: 'Cancelled', tone: 'neutral' },
  NO_PLAN: { label: 'No plan', tone: 'neutral' },
};

export const SubscriptionBadge = ({ status }) => {
  const v = SUBSCRIPTION_TONES[status] || { label: status || 'Unknown', tone: 'neutral' };
  return <Badge tone={v.tone} dot>{v.label}</Badge>;
};

const errorText = (err) => err?.response?.data?.message || err?.message || 'The search failed.';

/** The details of one shop, as the server's shop directory returns them. */
export function ShopCard({ shop, onClear, clearLabel = 'Change', tone = 'teal', children }) {
  const ring = tone === 'amber' ? 'border-amber-200 bg-amber-50' : 'border-teal-200 bg-teal-50';
  return (
    <div className={`rounded-lg border px-3 py-2.5 ${ring}`} data-testid="selected-shop">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-2 text-sm font-semibold text-slate-900">
            <Store className="h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
            <span className="truncate">{shop.shopName || 'Shop without a name'}</span>
            <SubscriptionBadge status={shop.subscriptionStatus} />
            {shop.isActive === false && <Badge tone="danger">Account disabled</Badge>}
          </p>
          <p className="mt-0.5 text-xs text-slate-600">
            {shop.ownerName || 'Owner not recorded'}
            {shop.mobile ? ` · ${shop.mobile}` : ''}
            {shop.email ? ` · ${shop.email}` : ''}
          </p>
          <p className="mt-0.5 font-mono text-[11px] text-slate-500">Shop ID {shop.shopId}</p>
        </div>
        {onClear && (
          <button type="button" onClick={onClear} className="shrink-0 rounded-md px-2 py-1 text-xs font-semibold text-slate-600 hover:bg-white/70">
            {clearLabel}
          </button>
        )}
      </div>
      {children}
    </div>
  );
}

/**
 * One search box that finds a shop by shop name, owner name, mobile, e-mail or shop ID (the server matches;
 * partial and any case). Shows at most one selected shop.
 *
 * search(query) -> Promise<{ items, total }>
 */
export default function ShopSearchPicker({ search, selected, onSelect, onClear, label = 'Find a shop', placeholder = 'Shop name, owner, mobile, e-mail or shop ID', autoFocus = false, disabled = false }) {
  const [query, setQuery] = useState('');
  const [result, setResult] = useState({ items: [], total: 0 });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const latest = useRef(0);

  useEffect(() => {
    const q = query.trim();
    const reqId = ++latest.current;
    if (!q) { setResult({ items: [], total: 0 }); setError(''); setLoading(false); return undefined; }
    setLoading(true);
    const timer = setTimeout(async () => {
      try {
        const data = await search(q);
        if (reqId === latest.current) { setResult({ items: data?.items || [], total: data?.total || 0 }); setError(''); }
      } catch (err) {
        if (reqId === latest.current) { setResult({ items: [], total: 0 }); setError(errorText(err)); }
      } finally {
        if (reqId === latest.current) setLoading(false);
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [query, search]);

  if (selected) return <ShopCard shop={selected} onClear={disabled ? undefined : onClear} />;

  return (
    <div>
      <label className="block text-xs font-semibold text-slate-700">
        {label}
        <span className="relative mt-1 block">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden="true" />
          <input
            type="search"
            autoFocus={autoFocus}
            disabled={disabled}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={placeholder}
            className={`${inputClass} pl-9`}
          />
          {loading && <Loader2 className="absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 animate-spin text-slate-400" aria-hidden="true" />}
        </span>
      </label>
      <ul className="mt-2 max-h-64 divide-y divide-slate-100 overflow-y-auto rounded-lg border border-slate-200 bg-white" aria-label="Matching shops">
        {error ? (
          <li className="px-3 py-3 text-center text-xs font-medium text-rose-600" role="alert">{error}</li>
        ) : result.items.length === 0 ? (
          <li className="px-3 py-3 text-center text-xs text-slate-400">
            {!query.trim() ? 'Type at least part of a name, number or e-mail' : loading ? 'Searching…' : 'No matching shops'}
          </li>
        ) : (
          result.items.map((s) => (
            <li key={s.shopId}>
              <button type="button" onClick={() => { onSelect(s); setQuery(''); }} className="w-full px-3 py-2 text-left hover:bg-slate-50">
                <span className="flex flex-wrap items-center gap-2 text-sm font-medium text-slate-800">
                  {s.shopName || 'Shop without a name'}
                  <SubscriptionBadge status={s.subscriptionStatus} />
                </span>
                <span className="block text-xs text-slate-500">
                  {s.ownerName || '—'}{s.mobile ? ` · ${s.mobile}` : ''}{s.email ? ` · ${s.email}` : ''}
                </span>
                <span className="block font-mono text-[10px] text-slate-400">{s.shopId}</span>
              </button>
            </li>
          ))
        )}
      </ul>
      {result.total > result.items.length && (
        <p className="mt-1 text-[11px] text-slate-500">Showing {result.items.length} of {result.total} matches. Type more to narrow the list.</p>
      )}
    </div>
  );
}
