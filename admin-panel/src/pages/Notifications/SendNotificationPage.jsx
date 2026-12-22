import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Bell, Send, CheckCircle2, AlertTriangle, ImagePlus, Film, Trash2, RefreshCw, Paperclip, Users, User, X } from 'lucide-react';
import { adminApiService } from '../../services/adminApiService';
import { formatISTDateTime } from '../../utils/adminDateUtils';
import PageHeader from '../../components/ui/PageHeader';
import Card from '../../components/ui/Card';
import Button from '../../components/ui/Button';
import Badge from '../../components/ui/Badge';
import Table from '../../components/ui/Table';
import ConfirmDialog from '../../components/ui/ConfirmDialog';
import { Field, FilterSelect, Toolbar, inputClass } from '../../components/ui/Field';
import ShopSearchPicker, { ShopCard } from '../../components/ShopSearchPicker';
import {
  AUDIENCE_OPTIONS, CATEGORY_OPTIONS, MEDIA_RULES, TITLE_MAX, MESSAGE_MAX,
  checkMediaFile, formProblems, buildNotificationBody, describeTarget, categoryLabel, formatFileSize, newRequestId,
} from './notificationForm';

const EMPTY_FORM = {
  title: '', message: '', notificationType: 'SYSTEM_ANNOUNCEMENT', targetAudience: 'ALL_USERS',
  recipient: null, image: null, video: null, sendPush: true,
};
const errorText = (err, fallback) => err?.response?.data?.message || err?.message || fallback;
const PAGE_SIZE = 10;

/** A chosen image or video, with its preview and Replace / Remove buttons. */
function MediaSlot({ kind, file, error, onPick, onRemove, disabled }) {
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
  const label = kind === 'image' ? 'Image' : 'Short video';

  return (
    <div className="rounded-lg border border-slate-200 p-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <p className="text-xs font-semibold text-slate-700">{label} <span className="font-normal text-slate-500">(optional; {rule.describe})</span></p>
        {file && (
          <div className="flex gap-1">
            <Button size="sm" variant="ghost" icon={RefreshCw} onClick={() => inputRef.current?.click()} disabled={disabled}>Replace</Button>
            <Button size="sm" variant="ghost" icon={Trash2} onClick={onRemove} disabled={disabled}>Remove</Button>
          </div>
        )}
      </div>
      <input
        ref={inputRef}
        type="file"
        accept={rule.accept}
        className="hidden"
        aria-label={`Choose ${kind}`}
        onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) onPick(f); }}
      />
      {file && preview ? (
        <div className="space-y-1.5">
          {kind === 'image'
            ? <img src={preview} alt="Chosen promotion" className="max-h-48 rounded-md border border-slate-200 object-contain" />
            : <video src={preview} controls preload="metadata" className="max-h-48 rounded-md border border-slate-200" />}
          <p className="text-[11px] text-slate-500">{file.name} · {formatFileSize(file.size)}</p>
        </div>
      ) : (
        <button
          type="button"
          disabled={disabled}
          onClick={() => inputRef.current?.click()}
          className="flex w-full flex-col items-center gap-1 rounded-md border border-dashed border-slate-300 px-3 py-5 text-xs text-slate-500 hover:border-teal-500 hover:bg-teal-50/40 disabled:opacity-50"
        >
          <Icon className="h-5 w-5" aria-hidden="true" />
          Choose {kind === 'image' ? 'an image' : 'a video'}
        </button>
      )}
      {error && <p className="mt-1.5 text-[11px] font-medium text-rose-600" role="alert">{error}</p>}
    </div>
  );
}

export default function SendNotificationPage() {
  const [form, setForm] = useState(EMPTY_FORM);
  const [mediaErrors, setMediaErrors] = useState({ image: '', video: '' });
  const [touched, setTouched] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [notice, setNotice] = useState(null);
  const requestId = useRef(newRequestId());

  const [historyQuery, setHistoryQuery] = useState({ page: 1, audience: '', type: '' });
  const [history, setHistory] = useState({ items: [], total: 0 });
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState('');

  const loadHistory = useCallback(async () => {
    setHistoryLoading(true);
    try {
      const data = await adminApiService.getNotificationsHistory({ ...historyQuery, limit: PAGE_SIZE });
      setHistory({ items: data?.items || [], total: data?.total || 0 });
      setHistoryError('');
    } catch (err) {
      setHistoryError(errorText(err, 'The history could not be loaded.'));
    } finally {
      setHistoryLoading(false);
    }
  }, [historyQuery]);
  useEffect(() => { loadHistory(); }, [loadHistory]);

  const set = (patch) => {
    setForm((f) => ({ ...f, ...patch }));
    requestId.current = newRequestId(); // a changed form is a new notification
  };
  const isPromo = form.notificationType === 'PROMOTIONAL';
  const isIndividual = form.targetAudience === 'SPECIFIC_USER';
  const problems = useMemo(() => formProblems(form), [form]);
  const canSend = Object.keys(problems).length === 0;
  const searchRecipients = useCallback((q) => adminApiService.searchNotificationRecipients(q), []);

  const chooseAudience = (value) => {
    // Leaving "Individual user" forgets the shop, so a broadcast can never carry one
    set({ targetAudience: value, recipient: value === 'SPECIFIC_USER' ? form.recipient : null });
  };
  const chooseCategory = (value) => {
    if (value !== 'PROMOTIONAL') setMediaErrors({ image: '', video: '' });
    set({ notificationType: value, ...(value !== 'PROMOTIONAL' ? { image: null, video: null } : {}) });
  };
  const pickMedia = (kind, file) => {
    const why = checkMediaFile(kind, file);
    setMediaErrors((e) => ({ ...e, [kind]: why }));
    if (!why) set({ [kind]: file });
  };

  const openConfirm = (e) => {
    e.preventDefault();
    setTouched(true);
    if (canSend) setConfirmOpen(true);
  };

  const send = async () => {
    const body = buildNotificationBody(form, { clientRequestId: requestId.current });
    const result = await adminApiService.sendAdminNotification(body); // errors stay in the dialog
    const n = result?.notification;
    setConfirmOpen(false);
    setNotice({
      tone: 'success',
      text: result?.duplicate
        ? `This notification was already sent (${formatISTDateTime(n?.createdAt)}); it was not sent again.`
        : `Sent to ${describeTarget(n)}: ${n?.deliveredCount ?? 0} shop${n?.deliveredCount === 1 ? '' : 's'}${n?.attachments?.length ? `, with ${n.attachments.map((a) => a.kind).join(' and ')}` : ''}.`,
    });
    setForm(EMPTY_FORM);
    setMediaErrors({ image: '', video: '' });
    setTouched(false);
    requestId.current = newRequestId();
    setHistoryQuery((q) => ({ ...q, page: 1 }));
    loadHistory();
  };

  const columns = [
    {
      key: 'title', header: 'Notification',
      render: (n) => (
        <div className="max-w-xs">
          <p className="font-semibold text-slate-900">{n.title}</p>
          <p className="line-clamp-2 text-xs text-slate-500">{n.message}</p>
        </div>
      ),
    },
    { key: 'notificationType', header: 'Category', render: (n) => <Badge tone={n.notificationType === 'PROMOTIONAL' ? 'violet' : 'neutral'}>{categoryLabel(n.notificationType)}</Badge> },
    {
      key: 'target', header: 'Sent to',
      render: (n) => (
        <span className="inline-flex items-center gap-1.5 text-xs">
          {n.targetAudience === 'SPECIFIC_USER' ? <User className="h-3.5 w-3.5 text-slate-400" /> : <Users className="h-3.5 w-3.5 text-slate-400" />}
          {describeTarget(n)}
        </span>
      ),
    },
    {
      key: 'attachments', header: 'Attachments',
      render: (n) => (n.attachments?.length ? (
        <div className="flex flex-col gap-0.5">
          {n.attachments.map((a) => (
            <a key={a.url} href={adminApiService.mediaUrl(a.url)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs font-medium text-teal-700 hover:underline">
              {a.kind === 'video' ? <Film className="h-3.5 w-3.5" /> : <ImagePlus className="h-3.5 w-3.5" />}
              {a.kind === 'video' ? 'Video' : 'Image'}{a.bytes ? ` · ${formatFileSize(a.bytes)}` : ''}
            </a>
          ))}
        </div>
      ) : <span className="text-xs text-slate-400">None</span>),
    },
    { key: 'deliveredCount', header: 'Shops', align: 'right', render: (n) => <span className="font-semibold tabular-nums">{n.deliveredCount}</span> },
    { key: 'sentByAdminName', header: 'Sent by', render: (n) => <span className="text-xs">{n.sentByAdminName || '—'}</span> },
    { key: 'createdAt', header: 'Date', render: (n) => <span className="whitespace-nowrap text-xs">{formatISTDateTime(n.createdAt)}</span> },
  ];

  const audienceHint = AUDIENCE_OPTIONS.find((a) => a.value === form.targetAudience)?.hint;
  const show = (field) => (touched ? problems[field] : '');

  return (
    <div className="max-w-5xl space-y-6">
      <PageHeader icon={Bell} title="Notifications" description="Send a message to shops' notification inbox in the shop app. Nothing is sent by WhatsApp, SMS or e-mail." />

      {notice && (
        <div role="status" className={`flex items-start justify-between gap-3 rounded-xl border px-4 py-3 text-sm ${notice.tone === 'danger' ? 'border-rose-200 bg-rose-50 text-rose-800' : 'border-emerald-200 bg-emerald-50 text-emerald-800'}`}>
          <span className="flex items-start gap-2">
            {notice.tone === 'danger' ? <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> : <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />}
            <span>{notice.text}</span>
          </span>
          <button onClick={() => setNotice(null)} aria-label="Dismiss" className="opacity-70 hover:opacity-100"><X className="h-4 w-4" /></button>
        </div>
      )}

      <Card title="New notification">
        <form onSubmit={openConfirm} className="space-y-4" noValidate>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Who receives it" htmlFor="audience" hint={audienceHint} error={show('targetAudience')}>
              <select id="audience" value={form.targetAudience} onChange={(e) => chooseAudience(e.target.value)} className={inputClass}>
                {AUDIENCE_OPTIONS.map((a) => <option key={a.value} value={a.value}>{a.label}</option>)}
              </select>
            </Field>
            <Field label="Category" htmlFor="category" hint={isPromo ? 'A promotion can carry one image and one short video.' : 'Only a Promotional offer can carry an image or video.'} error={show('notificationType')}>
              <select id="category" value={form.notificationType} onChange={(e) => chooseCategory(e.target.value)} className={inputClass}>
                {CATEGORY_OPTIONS.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
              </select>
            </Field>
          </div>

          {isIndividual && (
            <div className="rounded-lg border border-amber-200 bg-amber-50/50 p-3">
              <p className="mb-2 text-xs font-semibold text-amber-900">Only this one shop receives the notification.</p>
              <ShopSearchPicker
                label="Recipient shop"
                search={searchRecipients}
                selected={form.recipient}
                onSelect={(shop) => set({ recipient: shop })}
                onClear={() => set({ recipient: null })}
              />
              {show('recipient') && <p className="mt-1 text-[11px] font-medium text-rose-600" role="alert">{show('recipient')}</p>}
            </div>
          )}

          <Field label="Title" htmlFor="title" error={show('title')} hint={`${form.title.trim().length}/${TITLE_MAX}`}>
            <input id="title" value={form.title} maxLength={TITLE_MAX + 20} onChange={(e) => set({ title: e.target.value })} placeholder="e.g. Kharif season offer" className={inputClass} />
          </Field>
          <Field label="Message" htmlFor="message" error={show('message')} hint={`${form.message.trim().length}/${MESSAGE_MAX}`}>
            <textarea id="message" rows={4} value={form.message} onChange={(e) => set({ message: e.target.value })} placeholder="What should the shops know?" className={inputClass} />
          </Field>

          {isPromo && (
            <div>
              <p className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-slate-700"><Paperclip className="h-3.5 w-3.5" /> Promotion media</p>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <MediaSlot kind="image" file={form.image} error={mediaErrors.image || show('image')} onPick={(f) => pickMedia('image', f)} onRemove={() => { setMediaErrors((e) => ({ ...e, image: '' })); set({ image: null }); }} />
                <MediaSlot kind="video" file={form.video} error={mediaErrors.video || show('video')} onPick={(f) => pickMedia('video', f)} onRemove={() => { setMediaErrors((e) => ({ ...e, video: '' })); set({ video: null }); }} />
              </div>
              <p className="mt-1.5 text-[11px] text-slate-500">Files are stored in the media store (Cloudinary), not in the database. If the store cannot take them, nothing is sent.</p>
            </div>
          )}

          <label className="flex items-start gap-2 text-xs text-slate-700">
            <input type="checkbox" checked={form.sendPush} onChange={(e) => set({ sendPush: e.target.checked })} className="mt-0.5 h-4 w-4 rounded border-slate-300 text-teal-600" />
            <span>Also show a browser push alert on devices where the shop switched on notifications. The message is always placed in the shop's inbox.</span>
          </label>

          <div className="flex items-center justify-end gap-3 border-t border-slate-100 pt-4">
            {touched && !canSend && <span className="text-xs font-medium text-rose-600">Fix the highlighted fields first.</span>}
            <Button type="submit" variant="primary" icon={Send} disabled={isIndividual && !form.recipient}>
              {isIndividual ? 'Review and send to this shop' : 'Review and send'}
            </Button>
          </div>
        </form>
      </Card>

      <Card title="Sent notifications" bodyClassName="">
        <Toolbar>
          <FilterSelect
            label="Audience"
            value={historyQuery.audience}
            onChange={(v) => setHistoryQuery({ ...historyQuery, audience: v, page: 1 })}
            options={[{ value: '', label: 'All audiences' }, ...AUDIENCE_OPTIONS.map(({ value, label }) => ({ value, label }))]}
          />
          <FilterSelect
            label="Category"
            value={historyQuery.type}
            onChange={(v) => setHistoryQuery({ ...historyQuery, type: v, page: 1 })}
            options={[{ value: '', label: 'All categories' }, ...CATEGORY_OPTIONS]}
          />
        </Toolbar>
        <Table
          columns={columns}
          rows={history.items}
          loading={historyLoading}
          error={historyError}
          onRetry={loadHistory}
          emptyTitle="No notifications sent yet"
          page={historyQuery.page}
          pageSize={PAGE_SIZE}
          total={history.total}
          onPageChange={(page) => setHistoryQuery({ ...historyQuery, page })}
        />
      </Card>

      <ConfirmDialog
        isOpen={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        onConfirm={send}
        title={isIndividual ? 'Send to this shop only?' : `Send to ${AUDIENCE_OPTIONS.find((a) => a.value === form.targetAudience)?.label.toLowerCase()}?`}
        description="It appears in the shop app's notification inbox straight away and cannot be unsent."
        confirmLabel="Send notification"
      >
        <div className="space-y-2 text-sm">
          {isIndividual && form.recipient
            ? <ShopCard shop={form.recipient} tone="amber" />
            : <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700"><Users className="mr-1 inline h-3.5 w-3.5" /> Every shop in “{AUDIENCE_OPTIONS.find((a) => a.value === form.targetAudience)?.label}” at the moment of sending.</p>}
          <p><span className="text-slate-500">Category:</span> {categoryLabel(form.notificationType)}</p>
          <p className="font-semibold text-slate-900">{form.title.trim()}</p>
          <p className="whitespace-pre-line text-xs text-slate-600">{form.message.trim()}</p>
          {isPromo && (form.image || form.video) && (
            <p className="text-xs text-slate-600"><Paperclip className="mr-1 inline h-3.5 w-3.5" />{[form.image && `image ${form.image.name}`, form.video && `video ${form.video.name}`].filter(Boolean).join(', ')}</p>
          )}
          <p className="text-xs text-slate-500">Push alert: {form.sendPush ? 'yes' : 'no'}</p>
        </div>
      </ConfirmDialog>
    </div>
  );
}
