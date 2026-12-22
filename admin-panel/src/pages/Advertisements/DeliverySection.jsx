import React from 'react';
import { Clock, Plus, Trash2 } from 'lucide-react';
import Button from '../../components/ui/Button';
import { Field, inputClass } from '../../components/ui/Field';
import {
  DELIVERY_MODES, MAX_SLOTS, MAX_WINDOW_MINUTES, MIN_WINDOW_MINUTES, POPUP_GAP_MINUTES, WEEKDAYS, timezoneOptions,
} from './adForm';

/**
 * How the advertisement pops up: once per shop, or at set daily times (each time open for a window, on chosen days
 * of the week, in a time zone, up to a daily limit per shop). `locked`: a running advertisement keeps its mode.
 */
export default function DeliverySection({ form, setForm, error, disabled, locked }) {
  const scheduled = form.deliveryMode === 'SCHEDULED';
  const update = (patch) => setForm((f) => ({ ...f, ...patch }));
  const setSlot = (i, value) => setForm((f) => ({ ...f, slots: f.slots.map((s, j) => (j === i ? value : s)) }));
  const removeSlot = (i) => setForm((f) => {
    const slots = f.slots.filter((_, j) => j !== i);
    return { ...f, slots, dailyLimit: String(Math.max(1, Math.min(Number(f.dailyLimit) || 1, slots.length))) };
  });
  const addSlot = () => setForm((f) => ({ ...f, slots: [...f.slots, ''] }));
  const toggleDay = (d) => setForm((f) => ({
    ...f, weekdays: f.weekdays.includes(d) ? f.weekdays.filter((x) => x !== d) : [...f.weekdays, d].sort((a, b) => a - b),
  }));
  const limitChoices = Array.from({ length: Math.max(1, form.slots.length) }, (_, i) => i + 1);

  return (
    <section className="space-y-3" data-testid="delivery-section">
      <div>
        <p className="mb-1.5 text-xs font-semibold text-slate-700">How it pops up</p>
        <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="How it pops up">
          {DELIVERY_MODES.map((m) => (
            <label key={m.value} className={`rounded-lg border px-3 py-2 text-xs ${locked ? 'cursor-not-allowed opacity-80' : 'cursor-pointer'} ${form.deliveryMode === m.value ? 'border-teal-500 bg-teal-50/60 ring-1 ring-teal-500' : 'border-slate-200 hover:bg-slate-50'}`}>
              <span className="flex items-center gap-2 font-semibold text-slate-800">
                <input type="radio" name="deliveryMode" value={m.value} checked={form.deliveryMode === m.value}
                  onChange={() => update({ deliveryMode: m.value })} className="accent-teal-600" disabled={disabled || locked} />
                {m.label}
              </span>
              <span className="mt-0.5 block text-[11px] text-slate-500">{m.hint}</span>
            </label>
          ))}
        </div>
        {locked && <p className="mt-1 text-[11px] text-slate-600">Pause the advertisement to change how it is delivered.</p>}
      </div>

      {scheduled && (
        <div className="space-y-3 rounded-lg border border-slate-200 p-3" data-testid="schedule-editor">
          <div>
            <p className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-slate-700">
              <Clock className="h-3.5 w-3.5 text-teal-700" aria-hidden="true" /> Times of day ({form.slots.length} of {MAX_SLOTS})
            </p>
            <div className="flex flex-wrap items-center gap-2">
              {form.slots.map((slot, i) => (
                <div key={i} className="flex items-center gap-1 rounded-lg border border-slate-200 bg-white pl-1">
                  <input type="time" step={60} value={slot} onChange={(e) => setSlot(i, e.target.value)}
                    aria-label={`Time ${i + 1}`} className="rounded-md border-0 px-1.5 py-1 text-xs text-slate-800 focus:ring-1 focus:ring-teal-500" disabled={disabled} />
                  <button type="button" onClick={() => removeSlot(i)} disabled={disabled || form.slots.length === 1}
                    aria-label={`Remove time ${slot || i + 1}`} className="rounded-md p-1.5 text-slate-500 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-40">
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              ))}
              <Button size="sm" variant="ghost" icon={Plus} onClick={addSlot} disabled={disabled || form.slots.length >= MAX_SLOTS}>Add time</Button>
            </div>
            <p className="mt-1 text-[11px] text-slate-500">
              Times at least {POPUP_GAP_MINUTES} minutes apart, in the time zone below. A shop never gets two popups (from any campaigns) less than {POPUP_GAP_MINUTES} minutes apart.
            </p>
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Each time stays open (minutes)" htmlFor="ad-window" hint={`${MIN_WINDOW_MINUTES}–${MAX_WINDOW_MINUTES}. Shops that open VEDIXA in this time get it; after it, never.`}>
              <input id="ad-window" type="number" min={MIN_WINDOW_MINUTES} max={MAX_WINDOW_MINUTES} step={5} value={form.windowMinutes}
                onChange={(e) => update({ windowMinutes: e.target.value })} className={inputClass} disabled={disabled} />
            </Field>
            <Field label="Daily limit per shop" htmlFor="ad-daily" hint="How many of these times one shop can get in a day.">
              <select id="ad-daily" value={form.dailyLimit} onChange={(e) => update({ dailyLimit: e.target.value })} className={inputClass} disabled={disabled}>
                {limitChoices.map((n) => (
                  <option key={n} value={String(n)}>{n === limitChoices.length && n > 1 ? `${n} a day (every time)` : `${n} a day`}</option>
                ))}
              </select>
            </Field>
            <Field label="Time zone" htmlFor="ad-tz" hint="The times above are in this zone.">
              <select id="ad-tz" value={form.timezone} onChange={(e) => update({ timezone: e.target.value })} className={inputClass} disabled={disabled}>
                {timezoneOptions(form.timezone).map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
              </select>
            </Field>
          </div>

          <div>
            <p className="mb-1.5 text-xs font-semibold text-slate-700">Days of the week</p>
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="Days of the week">
              {WEEKDAYS.map((d) => {
                const on = form.weekdays.includes(d.value);
                return (
                  <label key={d.value} className={`flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs ${on ? 'border-teal-500 bg-teal-50/60 font-semibold text-teal-900' : 'border-slate-200 text-slate-600 hover:bg-slate-50'}`}>
                    <input type="checkbox" checked={on} onChange={() => toggleDay(d.value)} className="accent-teal-600" disabled={disabled} />
                    {d.label}
                  </label>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {error && <p className="text-[11px] font-medium text-rose-600" role="alert" data-testid="schedule-error">{error}</p>}
    </section>
  );
}
