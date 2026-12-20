import { useState } from 'react';
import { Sliders, Save, Timer } from 'lucide-react';
import { useSettings } from '../../contexts/SettingsContext';
import { toast } from '../../contexts/ToastContext';
import { useT } from '../../i18n';
import { getSafeErrorMessage } from '../../utils/apiError';
import { IDLE_SCREEN_SECONDS_OPTIONS, LANGUAGE_OPTIONS, THEME_OPTIONS, idleDurationUnit } from '../../utils/preferences';

const selectClass = 'w-full px-3 py-1.5 bg-white border border-gray-300 rounded-lg text-gray-900 font-medium disabled:bg-gray-100 disabled:text-gray-500';

export default function PreferencesPage() {
  const t = useT();
  const { preferences, patchSettings, isUpdating } = useSettings();
  // Edits stay a draft until saved; until then the page shows the saved values
  const [draft, setDraft] = useState(null);
  const form = draft ?? preferences;
  const isDirty = Boolean(draft) && Object.keys(preferences).some((k) => draft[k] !== preferences[k]);

  const change = (field, value) => setDraft((prev) => ({ ...(prev ?? preferences), [field]: value }));

  const handleSave = async (e) => {
    e.preventDefault();
    try {
      await patchSettings({
        theme: form.theme,
        language: form.language,
        idleScreenEnabled: form.idleScreenEnabled,
        idleScreenTimeoutSeconds: Number(form.idleScreenTimeoutSeconds),
      });
      setDraft(null);
      toast.success(t('prefs.saved'));
    } catch (err) {
      toast.error(t('prefs.saveFailed'), { description: getSafeErrorMessage(err, '') });
    }
  };

  return (
    <form onSubmit={handleSave} className="bg-white p-5 rounded-2xl border border-gray-100 shadow-2xs space-y-5 font-sans text-xs" data-testid="preferences-form">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-gray-100">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-2xl bg-emerald-50 text-emerald-700 flex items-center justify-center border border-emerald-100">
            <Sliders className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-base font-extrabold text-gray-900">{t('prefs.title')}</h2>
            {isDirty && <p className="text-[11px] font-semibold text-amber-700">{t('prefs.unsaved')}</p>}
          </div>
        </div>
        <button
          type="submit"
          disabled={isUpdating || !isDirty}
          className="px-4 py-2 bg-[#047857] hover:bg-[#036448] disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 shadow-2xs cursor-pointer"
          data-testid="preferences-save"
        >
          <Save className="w-4 h-4" />
          <span>{isUpdating ? t('prefs.saving') : t('prefs.save')}</span>
        </button>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="p-4 bg-gray-50 rounded-xl border border-gray-200/80 space-y-3">
          <h3 className="font-extrabold text-gray-900 text-xs">{t('prefs.display')}</h3>
          <div className="space-y-2">
            <div>
              <label htmlFor="pref-theme" className="font-semibold text-gray-700 block">{t('prefs.theme')}</label>
              <select id="pref-theme" value={form.theme} onChange={(e) => change('theme', e.target.value)} className={selectClass}>
                {THEME_OPTIONS.map((o) => <option key={o.value} value={o.value}>{t(o.labelKey)}</option>)}
              </select>
            </div>
            <div>
              <label htmlFor="pref-language" className="font-semibold text-gray-700 block">{t('prefs.language')}</label>
              <select id="pref-language" value={form.language} onChange={(e) => change('language', e.target.value)} className={selectClass}>
                {LANGUAGE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
              <p className="mt-1 text-[11px] text-gray-500">{t('prefs.languageHelp')}</p>
            </div>
          </div>
        </div>

        <div className="p-4 bg-gray-50 rounded-xl border border-gray-200/80 space-y-3">
          <h3 className="font-extrabold text-gray-900 text-xs flex items-center gap-1.5">
            <Timer className="w-4 h-4 text-emerald-700" />
            {t('prefs.idleScreen')}
          </h3>
          <div className="space-y-2">
            <label className="flex items-center gap-2 font-semibold text-gray-800 cursor-pointer">
              <input
                type="checkbox"
                checked={form.idleScreenEnabled}
                onChange={(e) => change('idleScreenEnabled', e.target.checked)}
                className="w-4 h-4 accent-[#047857]"
                data-testid="pref-idle-enabled"
              />
              <span>{t('prefs.idleScreenEnable')}</span>
            </label>
            <div>
              <label htmlFor="pref-idle-seconds" className="font-semibold text-gray-700 block">{t('prefs.idleScreenAfter')}</label>
              <select
                id="pref-idle-seconds"
                value={form.idleScreenTimeoutSeconds}
                disabled={!form.idleScreenEnabled}
                onChange={(e) => change('idleScreenTimeoutSeconds', Number(e.target.value))}
                className={selectClass}
              >
                {IDLE_SCREEN_SECONDS_OPTIONS.map((s) => {
                  const { unit, n } = idleDurationUnit(s);
                  return <option key={s} value={s}>{t(`prefs.${unit}`, { n })}</option>;
                })}
              </select>
            </div>
            <p className="text-[11px] text-gray-500">{t('prefs.idleScreenHelp')}</p>
          </div>
        </div>

        <div className="p-4 bg-gray-50 rounded-xl border border-gray-200/80 space-y-3 md:col-span-2">
          <h3 className="font-extrabold text-gray-900 text-xs">{t('prefs.formats')}</h3>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label htmlFor="pref-date-format" className="font-semibold text-gray-700 block">{t('prefs.dateFormat')}</label>
              <select id="pref-date-format" disabled className={selectClass}>
                <option>DD/MM/YYYY (e.g. 31/07/2026)</option>
              </select>
              <p className="mt-1 text-[11px] text-amber-700 font-semibold">{t('prefs.dateFormatNotApplied')}</p>
            </div>
            <div>
              <label htmlFor="pref-currency" className="font-semibold text-gray-700 block">{t('prefs.currency')}</label>
              <input id="pref-currency" type="text" value="₹ (INR - Indian Rupee)" disabled readOnly className="w-full px-3 py-1.5 bg-gray-100 border border-gray-300 rounded-lg font-bold text-gray-700" />
              <p className="mt-1 text-[11px] text-gray-500">{t('prefs.currencyFixed')}</p>
            </div>
          </div>
        </div>
      </div>
    </form>
  );
}
