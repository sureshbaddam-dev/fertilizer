import React, { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, MapPin, Plus, X } from 'lucide-react';
import Button from '../../components/ui/Button';
import { inputClass } from '../../components/ui/Field';
import { addPlace, hasPlace, placeKey, removePlace } from './adForm';

/**
 * Choose districts, mandals and villages/towns. The tree lists only places that shops have saved (with how many
 * shops are there). A place can also be typed, for areas where shops are expected to fill in their location.
 * Several districts can be chosen together.
 */
export default function PlacePicker({ tree, loading, error, targets, onChange, disabled }) {
  const [open, setOpen] = useState({});
  const [filter, setFilter] = useState('');
  const [typed, setTyped] = useState({ district: '', mandal: '', town: '' });

  const districts = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const all = tree?.districts || [];
    if (!q) return all;
    return all.filter((d) => d.label.toLowerCase().includes(q)
      || d.mandals.some((m) => m.label.toLowerCase().includes(q))
      || d.towns.some((t) => t.label.toLowerCase().includes(q)));
  }, [tree, filter]);

  const toggle = (place) => onChange(hasPlace(targets, place) ? removePlace(targets, place) : addPlace(targets, place));

  // A plain render helper (not a component), so ticking a box never remounts the list
  const check = ({ place, label, shops, strong }) => (
    <label key={placeKey(place)} className={`flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs hover:bg-slate-50 ${strong ? 'font-semibold text-slate-800' : 'text-slate-700'}`}>
      <input type="checkbox" className="h-3.5 w-3.5 accent-teal-600" checked={hasPlace(targets, place)} onChange={() => toggle(place)} disabled={disabled} />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <span className="shrink-0 text-[11px] font-normal text-slate-400">{shops} {shops === 1 ? 'shop' : 'shops'}</span>
    </label>
  );

  return (
    <div className="space-y-3">
      {targets.length > 0 && (
        <div className="flex flex-wrap gap-1.5" data-testid="chosen-places">
          {targets.map((t) => (
            <span key={placeKey(t)} className="inline-flex items-center gap-1 rounded-full bg-teal-50 px-2 py-0.5 text-[11px] font-semibold text-teal-800 ring-1 ring-teal-200">
              <MapPin className="h-3 w-3" aria-hidden="true" />
              {t.label}
              <button type="button" onClick={() => onChange(removePlace(targets, t))} disabled={disabled} className="rounded-full p-0.5 hover:bg-teal-100" aria-label={`Remove ${t.label}`}>
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      )}

      <div className="rounded-lg border border-slate-200">
        <div className="flex items-center justify-between gap-2 border-b border-slate-100 px-3 py-2">
          <p className="text-xs font-semibold text-slate-700">Places saved by shops</p>
          <input
            type="search"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter places"
            aria-label="Filter places"
            className="h-7 w-40 rounded-md border border-slate-300 px-2 text-xs focus:border-teal-600 focus:outline-none"
          />
        </div>
        <div className="max-h-64 overflow-y-auto p-2">
          {loading ? <p className="p-2 text-xs text-slate-500">Loading places…</p>
            : error ? <p className="p-2 text-xs text-rose-600">{error}</p>
              : districts.length === 0 ? (
                <p className="p-2 text-xs text-slate-500">
                  {tree?.districts?.length ? 'No place matches this filter.' : 'No shop has saved a district yet. Type a place below, or target all shops.'}
                </p>
              ) : districts.map((d) => {
                const isOpen = open[d.key] || Boolean(filter.trim());
                const hasChildren = d.mandals.length > 0 || d.towns.length > 0;
                return (
                  <div key={d.key} className="border-b border-slate-50 last:border-0">
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => setOpen((o) => ({ ...o, [d.key]: !o[d.key] }))}
                        className={`rounded p-0.5 text-slate-400 hover:bg-slate-100 ${hasChildren ? '' : 'invisible'}`}
                        aria-label={isOpen ? `Hide places in ${d.label}` : `Show places in ${d.label}`}
                      >
                        {isOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                      </button>
                      <div className="flex-1">{check({ place: { district: d.label }, label: `${d.label} district (all)`, shops: d.shops, strong: true })}</div>
                    </div>
                    {isOpen && hasChildren && (
                      <div className="ml-6 grid gap-x-4 pb-1 sm:grid-cols-2">
                        {d.mandals.length > 0 && (
                          <div>
                            <p className="px-1.5 pt-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">Mandals</p>
                            {d.mandals.map((m) => check({ place: { district: d.label, mandal: m.label }, label: m.label, shops: m.shops }))}
                          </div>
                        )}
                        {d.towns.length > 0 && (
                          <div>
                            <p className="px-1.5 pt-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">Villages / towns</p>
                            {d.towns.map((t) => check({ place: { district: d.label, town: t.label }, label: t.label, shops: t.shops }))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
        </div>
        {tree && (
          <p className="border-t border-slate-100 px-3 py-1.5 text-[11px] text-slate-500">
            {tree.shopsWithoutDistrict} of {tree.totalShops} shops have not saved a district; place targeting cannot reach them.
          </p>
        )}
      </div>

      <div className="rounded-lg border border-dashed border-slate-300 p-3">
        <p className="mb-2 text-xs font-semibold text-slate-700">Add a place by name</p>
        <div className="grid gap-2 sm:grid-cols-[1fr_1fr_1fr_auto]">
          {[['district', 'District (required)'], ['mandal', 'Mandal (optional)'], ['town', 'Village / town (optional)']].map(([k, ph]) => (
            <input key={k} value={typed[k]} maxLength={80} onChange={(e) => setTyped((t) => ({ ...t, [k]: e.target.value }))} placeholder={ph} aria-label={ph} className={inputClass} disabled={disabled} />
          ))}
          <Button
            icon={Plus}
            disabled={disabled || !typed.district.trim()}
            onClick={() => { onChange(addPlace(targets, typed)); setTyped({ district: '', mandal: '', town: '' }); }}
          >
            Add
          </Button>
        </div>
      </div>
    </div>
  );
}
