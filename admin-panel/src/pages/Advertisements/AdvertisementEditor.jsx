import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Eye, Film, ImagePlus, RefreshCw, Save, Trash2, Undo2, Users, X } from 'lucide-react';
import Modal from '../../components/ui/Modal';
import Button from '../../components/ui/Button';
import { Field, inputClass } from '../../components/ui/Field';
import ShopSearchPicker, { ShopCard } from '../../components/ShopSearchPicker';
import { adminApiService } from '../../services/adminApiService';
import PlacePicker from './PlacePicker';
import AdPreview from './AdPreview';
import DeliverySection from './DeliverySection';
import {
  LIMITS, MAX_SHOPS, MEDIA_RULES, TARGET_MODES, adFormProblems, buildAdFormData, emptyAdForm,
  formFromAd, formatFileSize, previewAd, targetingFields,
} from './adForm';

const errorText = (err, fallback) => err?.response?.data?.message || err?.message || fallback;

/** Poster or video: the saved file (when editing) or a newly chosen one, with Replace and Remove. */
function MediaSlot({ kind, file, savedUrl, removed, error, onPick, onRemoveNew, onToggleSaved, disabled }) {
  const inputRef = useRef(null);
  const [preview, setPreview] = useState('');
  useEffect(() => {
    if (!file) { setPreview(''); return undefined; }
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  const rule = MEDIA_RULES[kind];
  const Icon = kind === 'image' ? ImagePlus : Film;
  const shown = file ? preview : (savedUrl && !removed ? adminApiService.mediaUrl(savedUrl) : '');

  return (
    <div className="rounded-lg border border-slate-200 p-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <p className="text-xs font-semibold text-slate-700">
          {kind === 'image' ? 'Poster image' : 'Video'} <span className="font-normal text-slate-500">({rule.describe})</span>
        </p>
        <div className="flex gap-1">
          {(file || (savedUrl && !removed)) && (
            <Button size="sm" variant="ghost" icon={RefreshCw} onClick={() => inputRef.current?.click()} disabled={disabled}>Replace</Button>
          )}
          {file && <Button size="sm" variant="ghost" icon={Trash2} onClick={onRemoveNew} disabled={disabled}>Remove</Button>}
          {!file && savedUrl && (
            <Button size="sm" variant="ghost" icon={removed ? Undo2 : Trash2} onClick={onToggleSaved} disabled={disabled}>
              {removed ? 'Keep' : 'Remove'}
            </Button>
          )}
        </div>
      </div>
      <input
        ref={inputRef}
        type="file"
        accept={rule.accept}
        className="hidden"
        aria-label={`Choose ${kind}`}
        onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) onPick(f); }}
      />
      {shown ? (
        <div className="space-y-1.5">
          {kind === 'image'
            ? <img src={shown} alt="Advertisement poster" className="max-h-44 rounded-md border border-slate-200 object-contain" />
            : <video src={shown} controls muted preload="metadata" className="max-h-44 rounded-md border border-slate-200" />}
          <p className="text-[11px] text-slate-500">{file ? `${file.name} · ${formatFileSize(file.size)} · new` : 'Saved file'}</p>
        </div>
      ) : (
        <button
          type="button"
          disabled={disabled}
          onClick={() => inputRef.current?.click()}
          className="flex w-full flex-col items-center gap-1 rounded-md border border-dashed border-slate-300 px-3 py-5 text-xs text-slate-500 hover:border-teal-500 hover:bg-teal-50/40 disabled:opacity-50"
        >
          <Icon className="h-5 w-5" aria-hidden="true" />
          {removed ? 'The saved file will be removed. Choose another' : `Choose ${kind === 'image' ? 'an image' : 'a video'}`}
        </button>
      )}
      {error && <p className="mt-1.5 text-[11px] font-medium text-rose-600" role="alert">{error}</p>}
    </div>
  );
}

/** Live count of the shops the current targeting reaches (asked from the server, never computed here). */
function useAudience(form) {
  const [state, setState] = useState({ loading: false, error: '', data: null });
  const key = JSON.stringify(targetingFields(form));
  const latest = useRef(0);
  useEffect(() => {
    const id = ++latest.current;
    const fields = JSON.parse(key);
    const empty = (fields.targetMode === 'LOCATIONS' && fields.targets === '[]') || (fields.targetMode === 'SHOPS' && fields.targetShopIds === '[]');
    if (empty) { setState({ loading: false, error: '', data: { matchingShops: 0, withRunningPlan: 0 } }); return undefined; }
    setState((s) => ({ ...s, loading: true }));
    const timer = setTimeout(async () => {
      try {
        const data = await adminApiService.getAdvertisementAudience(fields);
        if (id === latest.current) setState({ loading: false, error: '', data });
      } catch (err) {
        if (id === latest.current) setState({ loading: false, error: errorText(err, 'Could not count the shops.'), data: null });
      }
    }, 350);
    return () => clearTimeout(timer);
  }, [key]);
  return state;
}

/** Create (saved = null) or edit an advertisement. Saving never publishes: activation is a separate step. */
export default function AdvertisementEditor({ isOpen, saved, onClose, onSaved }) {
  const [form, setForm] = useState(() => (saved ? formFromAd(saved) : emptyAdForm()));
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [showPreview, setShowPreview] = useState(false);
  const [places, setPlaces] = useState({ loading: true, error: '', tree: null });
  const [previewUrls, setPreviewUrls] = useState({ image: '', video: '' });
  const audience = useAudience(form);
  const problems = useMemo(() => adFormProblems(form), [form]);
  const shown = (k) => (touched ? problems[k] : '');

  useEffect(() => {
    let alive = true;
    adminApiService.getAdvertisementPlaces()
      .then((tree) => { if (alive) setPlaces({ loading: false, error: '', tree }); })
      .catch((err) => { if (alive) setPlaces({ loading: false, error: errorText(err, 'Could not load places.'), tree: null }); });
    return () => { alive = false; };
  }, []);

  // Object URLs for the preview of newly chosen files
  useEffect(() => {
    const image = form.image ? URL.createObjectURL(form.image) : '';
    const video = form.video ? URL.createObjectURL(form.video) : '';
    setPreviewUrls({ image, video });
    return () => { if (image) URL.revokeObjectURL(image); if (video) URL.revokeObjectURL(video); };
  }, [form.image, form.video]);

  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));
  const pick = (kind) => (file) => setForm((f) => ({ ...f, [kind]: file }));

  const submit = async () => {
    setTouched(true);
    setError('');
    if (Object.keys(problems).length) { setError('Fix the highlighted fields first.'); return; }
    setBusy(true);
    try {
      const body = buildAdFormData(form, { saved });
      const result = saved
        ? await adminApiService.updateAdvertisement(saved._id, body)
        : await adminApiService.createAdvertisement(body);
      onSaved(result, saved ? 'saved' : 'created');
    } catch (err) {
      setError(errorText(err, 'The advertisement could not be saved.'));
    } finally {
      setBusy(false);
    }
  };

  const text = (key, label, opts = {}) => (
    <Field label={label} htmlFor={`ad-${key}`} error={shown(key)} hint={opts.hint} className={opts.className}>
      {opts.rows ? (
        <textarea id={`ad-${key}`} rows={opts.rows} value={form[key]} onChange={set(key)} maxLength={LIMITS[key]} className={inputClass} disabled={busy} placeholder={opts.placeholder} />
      ) : (
        <input id={`ad-${key}`} value={form[key]} onChange={set(key)} maxLength={LIMITS[key]} className={inputClass} disabled={busy} placeholder={opts.placeholder} />
      )}
    </Field>
  );

  const count = audience.data;
  const footer = (
    <>
      <Button variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
      <Button icon={Eye} onClick={() => setShowPreview(true)} disabled={busy}>Preview</Button>
      <Button variant="primary" icon={Save} loading={busy} onClick={submit}>{saved ? 'Save changes' : 'Save as draft'}</Button>
    </>
  );

  return (
    <>
      <Modal isOpen={isOpen} onClose={onClose} busy={busy || showPreview} size="xl" title={saved ? 'Edit advertisement' : 'New advertisement'}
        description={saved ? 'Changes to a running advertisement reach shops within about a minute.' : 'Saved as a draft. Shops see it only after you activate it.'}
        footer={footer}
      >
        <div className="space-y-5">
          <section className="grid gap-3 sm:grid-cols-2">
            {text('title', 'Title', { placeholder: 'e.g. 10% off on DAP this Kharif' })}
            {text('companyName', 'Company', { placeholder: 'Advertiser name' })}
            {text('productName', 'Product (optional)')}
            {text('offerDetails', 'Offer (optional)', { placeholder: 'e.g. Buy 10 bags, get 1 free' })}
            {text('description', 'Description (optional)', { rows: 3, className: 'sm:col-span-2' })}
            {text('detailsUrl', 'Advertiser link (optional)', { placeholder: 'https://', hint: 'Shown under View Details; opens in a new tab. Only https:// addresses.', className: 'sm:col-span-2' })}
          </section>

          <section className="grid gap-3 sm:grid-cols-2">
            <MediaSlot kind="image" file={form.image} savedUrl={saved?.image?.url} removed={form.removeImage} error={problems.image}
              onPick={pick('image')} onRemoveNew={() => setForm((f) => ({ ...f, image: null }))}
              onToggleSaved={() => setForm((f) => ({ ...f, removeImage: !f.removeImage }))} disabled={busy} />
            <MediaSlot kind="video" file={form.video} savedUrl={saved?.video?.url} removed={form.removeVideo} error={problems.video}
              onPick={pick('video')} onRemoveNew={() => setForm((f) => ({ ...f, video: null }))}
              onToggleSaved={() => setForm((f) => ({ ...f, removeVideo: !f.removeVideo }))} disabled={busy} />
            <p className="text-[11px] text-slate-500 sm:col-span-2">A poster or a video is needed before activating. Videos never play by themselves and start muted.</p>
          </section>

          <section className="grid gap-3 sm:grid-cols-4">
            <Field label="Starts" htmlFor="ad-start" error={shown('startAt')}>
              <input id="ad-start" type="datetime-local" value={form.startAt} onChange={set('startAt')} className={inputClass} disabled={busy} />
            </Field>
            <Field label="Ends" htmlFor="ad-end" error={shown('endAt')}>
              <input id="ad-end" type="datetime-local" value={form.endAt} onChange={set('endAt')} className={inputClass} disabled={busy} />
            </Field>
            <Field label="Priority (1–10)" htmlFor="ad-priority" error={shown('priority')} hint="Higher shows first.">
              <input id="ad-priority" type="number" min={1} max={10} step={1} value={form.priority} onChange={set('priority')} className={inputClass} disabled={busy} />
            </Field>
            <Field label="Shop limit" htmlFor="ad-max" error={shown('maxShops')} hint="0 = no limit.">
              <input id="ad-max" type="number" min={0} step={1} value={form.maxShops} onChange={set('maxShops')} className={inputClass} disabled={busy} />
            </Field>
          </section>

          <DeliverySection form={form} setForm={setForm} error={shown('schedule')} disabled={busy} locked={saved?.status === 'ACTIVE'} />

          <section className="space-y-3">
            <div>
              <p className="mb-1.5 text-xs font-semibold text-slate-700">Who sees it</p>
              <div className="grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Who sees it">
                {TARGET_MODES.map((m) => (
                  <label key={m.value} className={`cursor-pointer rounded-lg border px-3 py-2 text-xs ${form.targetMode === m.value ? 'border-teal-500 bg-teal-50/60 ring-1 ring-teal-500' : 'border-slate-200 hover:bg-slate-50'}`}>
                    <span className="flex items-center gap-2 font-semibold text-slate-800">
                      <input type="radio" name="targetMode" value={m.value} checked={form.targetMode === m.value} onChange={() => setForm((f) => ({ ...f, targetMode: m.value }))} className="accent-teal-600" disabled={busy} />
                      {m.label}
                    </span>
                    <span className="mt-0.5 block text-[11px] text-slate-500">{m.hint}</span>
                  </label>
                ))}
              </div>
            </div>

            {form.targetMode === 'LOCATIONS' && (
              <PlacePicker tree={places.tree} loading={places.loading} error={places.error} targets={form.targets} onChange={(targets) => setForm((f) => ({ ...f, targets }))} disabled={busy} />
            )}

            {form.targetMode === 'SHOPS' && (
              <div className="space-y-2">
                <ShopSearchPicker
                  label={`Add a shop (${form.shops.length} of ${MAX_SHOPS})`}
                  search={(q) => adminApiService.searchNotificationRecipients(q)}
                  selected={null}
                  disabled={busy || form.shops.length >= MAX_SHOPS}
                  onSelect={(shop) => setForm((f) => (f.shops.some((s) => s.shopId === shop.shopId) ? f : { ...f, shops: [...f.shops, shop] }))}
                />
                {form.shops.map((shop) => (
                  <ShopCard key={shop.shopId} shop={shop} clearLabel="Remove" onClear={() => setForm((f) => ({ ...f, shops: f.shops.filter((s) => s.shopId !== shop.shopId) }))} />
                ))}
              </div>
            )}

            {shown('targeting') && <p className="text-[11px] font-medium text-rose-600" role="alert">{shown('targeting')}</p>}

            <div className="flex items-center gap-2 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-700" data-testid="eligible-count" aria-live="polite">
              <Users className="h-4 w-4 text-teal-700" aria-hidden="true" />
              {audience.loading ? 'Counting shops…'
                : audience.error ? <span className="text-rose-600">{audience.error}</span>
                  : count ? (
                    <span>
                      <strong className="text-slate-900">{count.matchingShops}</strong> {count.matchingShops === 1 ? 'shop matches' : 'shops match'} now;
                      {' '}<strong className="text-slate-900">{count.withRunningPlan}</strong> of them have a running plan and can get the popup.
                    </span>
                  ) : '—'}
            </div>
          </section>

          {error && (
            <div className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700" role="alert">
              <X className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" /> {error}
            </div>
          )}
        </div>
      </Modal>

      {showPreview && (
        <AdPreview
          ad={previewAd(form, { saved, imageUrl: previewUrls.image, videoUrl: previewUrls.video })}
          mediaUrl={(u) => (u.startsWith('blob:') ? u : adminApiService.mediaUrl(u))}
          onClose={() => setShowPreview(false)}
        />
      )}
    </>
  );
}

