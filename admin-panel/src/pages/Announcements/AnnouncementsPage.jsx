import React, { useCallback, useEffect, useState } from 'react';
import { Megaphone, Plus, RefreshCw, Send, EyeOff, Pencil, X, Store, Users, Clock } from 'lucide-react';
import { adminApiService } from '../../services/adminApiService';
import { formatISTDateTime } from '../../utils/adminDateUtils';
import PageHeader from '../../components/ui/PageHeader';
import Card from '../../components/ui/Card';
import Badge from '../../components/ui/Badge';
import Button from '../../components/ui/Button';
import Table from '../../components/ui/Table';
import Modal from '../../components/ui/Modal';
import ConfirmDialog from '../../components/ui/ConfirmDialog';
import ErrorState from '../../components/ui/ErrorState';
import { Skeleton } from '../../components/ui/Skeleton';
import { Field, SearchInput, FilterSelect, Toolbar, inputClass } from '../../components/ui/Field';
import usePagedList from '../../hooks/usePagedList';

const STATUS = {
  DRAFT: { label: 'Draft', tone: 'neutral' },
  SCHEDULED: { label: 'Scheduled', tone: 'info' },
  PUBLISHED: { label: 'Published', tone: 'success' },
  UNPUBLISHED: { label: 'Unpublished', tone: 'warning' },
};
const CATEGORIES = [
  { value: 'SYSTEM_ANNOUNCEMENT', label: 'Announcement' },
  { value: 'MAINTENANCE', label: 'Maintenance' },
  { value: 'IMPORTANT', label: 'Important' },
  { value: 'PROMOTIONAL', label: 'Offer' },
  { value: 'GENERAL', label: 'General' },
];
const categoryLabel = (v) => CATEGORIES.find((c) => c.value === v)?.label || v;
const apiError = (err, fallback) => err?.response?.data?.message || err?.message || fallback;
const toLocalInput = (value) => {
  if (!value) return '';
  const d = new Date(value);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};

export default function AnnouncementsPage() {
  const [editing, setEditing] = useState(null); // 'new' | announcement
  const [viewing, setViewing] = useState(null);
  const fetchPage = useCallback(
    (params) => adminApiService.getAnnouncements(params).then((d) => ({ items: d?.announcements || [], pagination: d?.pagination })),
    []
  );
  const list = usePagedList(fetchPage, { initialFilters: { search: '', status: '' } });

  const columns = [
    {
      key: 'title', header: 'Announcement',
      render: (a) => (
        <div className="max-w-md">
          <p className="font-medium text-slate-900">{a.title}</p>
          <p className="truncate text-xs text-slate-500">{a.message}</p>
        </div>
      ),
    },
    { key: 'category', header: 'Type', render: (a) => <span className="text-xs">{categoryLabel(a.category)}</span> },
    {
      key: 'audience', header: 'Audience',
      render: (a) => <span className="whitespace-nowrap text-xs">{a.audience === 'ALL' ? 'All shops' : `${a.targetCount} selected shop${a.targetCount === 1 ? '' : 's'}`}</span>,
    },
    { key: 'status', header: 'Status', render: (a) => <Badge tone={STATUS[a.status]?.tone} dot>{STATUS[a.status]?.label}</Badge> },
    {
      key: 'reach', header: 'Read', align: 'right',
      render: (a) => (a.status === 'PUBLISHED' || a.status === 'UNPUBLISHED')
        ? <span className="whitespace-nowrap text-xs">{a.readCount} of {a.recipientCount}</span>
        : <span className="text-xs text-slate-400">—</span>,
    },
    {
      key: 'when', header: 'When',
      render: (a) => (
        <span className="whitespace-nowrap text-xs">
          {a.status === 'SCHEDULED' ? <>Publishes {formatISTDateTime(a.scheduledAt)}</> : a.publishedAt ? formatISTDateTime(a.publishedAt) : `Created ${formatISTDateTime(a.createdAt)}`}
        </span>
      ),
    },
  ];

  return (
    <div className="space-y-5">
      <PageHeader
        icon={Megaphone}
        title="Announcements"
        description="Messages shown in the shops' notification bell, with a browser notification where the shop allowed it."
        actions={(
          <>
            <Button icon={RefreshCw} onClick={list.reload} disabled={list.loading}>Refresh</Button>
            <Button variant="primary" icon={Plus} onClick={() => setEditing('new')}>New announcement</Button>
          </>
        )}
      />
      <Card bodyClassName="">
        <Toolbar>
          <SearchInput value={list.filters.search} onChange={(v) => list.setFilter('search', v)} placeholder="Search title or message" label="Search announcements" />
          <FilterSelect label="Status" value={list.filters.status} onChange={(v) => list.setFilter('status', v)} options={[{ value: '', label: 'All statuses' }, ...Object.entries(STATUS).map(([value, s]) => ({ value, label: s.label }))]} />
        </Toolbar>
        <Table
          columns={columns}
          rows={list.items}
          loading={list.loading}
          error={list.error}
          onRetry={list.reload}
          page={list.page}
          pageSize={list.pageSize}
          total={list.total}
          onPageChange={list.setPage}
          onRowClick={(a) => setViewing(a._id)}
          emptyTitle="No announcements yet"
          emptyDescription="Write one with “New announcement”. It stays a draft until you publish it."
        />
      </Card>
      {editing && (
        <AnnouncementForm
          announcement={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(a) => { setEditing(null); list.reload(); setViewing(a._id); }}
        />
      )}
      {viewing && (
        <AnnouncementDetail
          id={viewing}
          onClose={() => setViewing(null)}
          onEdit={(a) => { setViewing(null); setEditing(a); }}
          onChanged={list.reload}
        />
      )}
    </div>
  );
}

function ShopPicker({ selected, onChange }) {
  const [search, setSearch] = useState('');
  const [results, setResults] = useState([]);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (search.trim().length < 2) { setResults([]); return undefined; }
    let alive = true;
    setLoading(true);
    const t = setTimeout(() => {
      adminApiService.getUsersList({ search: search.trim(), limit: 8 })
        .then((d) => { if (alive) setResults(d?.users || []); })
        .catch(() => { if (alive) setResults([]); })
        .finally(() => { if (alive) setLoading(false); });
    }, 300);
    return () => { alive = false; clearTimeout(t); };
  }, [search]);

  const add = (u) => {
    if (!selected.some((s) => s._id === u._id)) onChange([...selected, { _id: u._id, label: u.businessName && u.businessName !== 'N/A' ? u.businessName : u.ownerName, mobile: u.mobile }]);
    setSearch('');
  };

  return (
    <div className="space-y-2">
      <div className="relative">
        <input className={inputClass} placeholder="Search shop, owner or mobile (2+ letters)" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Find shops" />
        {(results.length > 0 || loading) && (
          <ul className="absolute z-10 mt-1 max-h-56 w-full overflow-auto rounded-lg border border-slate-200 bg-white py-1 shadow-raised">
            {loading && <li className="px-3 py-2 text-xs text-slate-400">Searching…</li>}
            {results.map((u) => (
              <li key={u._id}>
                <button type="button" onClick={() => add(u)} className="flex w-full items-center justify-between px-3 py-2 text-left text-sm hover:bg-slate-50">
                  <span><span className="font-medium text-slate-900">{u.businessName && u.businessName !== 'N/A' ? u.businessName : u.ownerName}</span> <span className="text-xs text-slate-500">{u.ownerName} · {u.mobile}</span></span>
                  <Plus className="h-3.5 w-3.5 text-teal-600" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {selected.length === 0 && <span className="text-xs text-slate-400">No shops chosen yet.</span>}
        {selected.map((s) => (
          <span key={s._id} className="inline-flex items-center gap-1 rounded-full bg-teal-50 px-2.5 py-1 text-xs font-medium text-teal-800 ring-1 ring-inset ring-teal-200">
            {s.label}
            <button type="button" aria-label={`Remove ${s.label}`} onClick={() => onChange(selected.filter((x) => x._id !== s._id))} className="rounded-full p-0.5 hover:bg-teal-100"><X className="h-3 w-3" /></button>
          </span>
        ))}
      </div>
    </div>
  );
}

function AnnouncementForm({ announcement, onClose, onSaved }) {
  const isNew = !announcement;
  const [form, setForm] = useState({
    title: announcement?.title || '',
    message: announcement?.message || '',
    category: announcement?.category || 'SYSTEM_ANNOUNCEMENT',
    audience: announcement?.audience || 'ALL',
    targets: (announcement?.targets || []).map((t) => ({ _id: t._id, label: t.shopName || t.ownerName, mobile: t.mobile })),
    schedule: Boolean(announcement?.scheduledAt && announcement?.status === 'SCHEDULED'),
    scheduledAt: toLocalInput(announcement?.status === 'SCHEDULED' ? announcement?.scheduledAt : null),
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));

  const submit = async (e) => {
    e.preventDefault();
    setError('');
    if (!form.title.trim() || !form.message.trim()) { setError('Write a title and a message.'); return; }
    if (form.audience === 'SELECTED' && form.targets.length === 0) { setError('Choose at least one shop.'); return; }
    if (form.schedule && !form.scheduledAt) { setError('Choose when to publish it.'); return; }
    const body = {
      title: form.title, message: form.message, category: form.category, audience: form.audience,
      targetUserIds: form.audience === 'SELECTED' ? form.targets.map((t) => t._id) : [],
      scheduledAt: form.schedule ? new Date(form.scheduledAt).toISOString() : null,
    };
    setSaving(true);
    try {
      const saved = isNew ? await adminApiService.createAnnouncement(body) : await adminApiService.updateAnnouncement(announcement._id, body);
      onSaved(saved);
    } catch (err) {
      setError(apiError(err, 'The announcement was not saved.'));
      setSaving(false);
    }
  };

  return (
    <Modal
      isOpen
      onClose={onClose}
      busy={saving}
      size="lg"
      title={isNew ? 'New announcement' : 'Edit announcement'}
      description="Saved as a draft or scheduled. Nothing reaches shops until it is published."
      footer={<><Button onClick={onClose} disabled={saving}>Cancel</Button><Button variant="primary" type="submit" form="ann-form" loading={saving}>{form.schedule ? 'Save and schedule' : 'Save draft'}</Button></>}
    >
      <form id="ann-form" onSubmit={submit} className="space-y-4">
        <Field label="Title" htmlFor="ann-title" hint={`${form.title.length}/120`}>
          <input id="ann-title" className={inputClass} maxLength={120} value={form.title} onChange={(e) => set('title', e.target.value)} />
        </Field>
        <Field label="Message" htmlFor="ann-msg" hint={`${form.message.length}/2000 · shown in the bell; the browser notification shows the start of it`}>
          <textarea id="ann-msg" rows={5} className={inputClass} maxLength={2000} value={form.message} onChange={(e) => set('message', e.target.value)} />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Type" htmlFor="ann-cat">
            <select id="ann-cat" className={inputClass} value={form.category} onChange={(e) => set('category', e.target.value)}>
              {CATEGORIES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
            </select>
          </Field>
          <fieldset>
            <legend className="mb-1 text-xs font-semibold text-slate-700">Send to</legend>
            <div className="flex gap-2">
              {[['ALL', 'All shops', Users], ['SELECTED', 'Selected shops', Store]].map(([value, label, Icon]) => (
                <label key={value} className={`flex flex-1 cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-sm ring-1 ring-inset ${form.audience === value ? 'bg-teal-50 text-teal-800 ring-teal-300' : 'text-slate-600 ring-slate-200 hover:bg-slate-50'}`}>
                  <input type="radio" name="audience" className="accent-teal-600" checked={form.audience === value} onChange={() => set('audience', value)} />
                  <Icon className="h-4 w-4" aria-hidden="true" />{label}
                </label>
              ))}
            </div>
          </fieldset>
        </div>
        {form.audience === 'SELECTED' && <ShopPicker selected={form.targets} onChange={(t) => set('targets', t)} />}
        <div className="rounded-lg bg-slate-50 p-3">
          <label className="flex items-center gap-2 text-sm text-slate-700">
            <input type="checkbox" className="accent-teal-600" checked={form.schedule} onChange={(e) => set('schedule', e.target.checked)} />
            <Clock className="h-4 w-4 text-slate-500" aria-hidden="true" /> Publish automatically at a set time
          </label>
          {form.schedule && (
            <input type="datetime-local" aria-label="Publish at" className={`${inputClass} mt-2`} value={form.scheduledAt} onChange={(e) => set('scheduledAt', e.target.value)} />
          )}
        </div>
        {error && <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700">{error}</p>}
      </form>
    </Modal>
  );
}

function AnnouncementDetail({ id, onClose, onEdit, onChanged }) {
  const [a, setA] = useState(null);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(null); // 'publish' | 'unpublish'
  const load = useCallback(() => {
    setError('');
    adminApiService.getAnnouncement(id).then(setA).catch((err) => setError(apiError(err, 'Could not load the announcement.')));
  }, [id]);
  useEffect(() => { load(); }, [load]);

  const canEdit = a && ['DRAFT', 'SCHEDULED', 'UNPUBLISHED'].includes(a.status);
  const canPublish = a && ['DRAFT', 'SCHEDULED', 'UNPUBLISHED'].includes(a.status);

  return (
    <Modal
      isOpen
      onClose={onClose}
      size="lg"
      title={a?.title || 'Announcement'}
      description={a ? `${categoryLabel(a.category)} · ${a.audience === 'ALL' ? 'All shops' : `${a.targetCount} selected shop(s)`}` : ''}
      footer={a && (
        <>
          <Button onClick={onClose}>Close</Button>
          {canEdit && <Button icon={Pencil} onClick={() => onEdit(a)}>Edit</Button>}
          {a.status === 'PUBLISHED' && <Button variant="danger" icon={EyeOff} onClick={() => setConfirm('unpublish')}>Unpublish</Button>}
          {canPublish && <Button variant="primary" icon={Send} onClick={() => setConfirm('publish')}>Publish now</Button>}
        </>
      )}
    >
      {error ? <ErrorState message={error} onRetry={load} /> : !a ? <div className="space-y-2"><Skeleton className="h-4 w-1/3" /><Skeleton className="h-24 w-full" /></div> : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={STATUS[a.status]?.tone} dot>{STATUS[a.status]?.label}</Badge>
            {a.status === 'SCHEDULED' && <span className="text-xs text-slate-600">Publishes {formatISTDateTime(a.scheduledAt)}</span>}
          </div>
          <p className="whitespace-pre-wrap rounded-lg border border-slate-200 p-3 text-sm text-slate-800">{a.message}</p>
          {(a.status === 'PUBLISHED' || a.status === 'UNPUBLISHED') && (
            <dl className="grid grid-cols-3 gap-3 rounded-lg bg-slate-50 p-3 text-xs">
              <div><dt className="text-slate-500">Shown to</dt><dd className="text-base font-semibold text-slate-900">{a.recipientCount} shop{a.recipientCount === 1 ? '' : 's'}</dd></div>
              <div><dt className="text-slate-500">Opened in the bell</dt><dd className="text-base font-semibold text-slate-900">{a.readCount}</dd></div>
              <div><dt className="text-slate-500">Browser push sent to</dt><dd className="text-base font-semibold text-slate-900">{a.pushDeviceCount} device{a.pushDeviceCount === 1 ? '' : 's'}</dd></div>
              <p className="col-span-3 text-[11px] text-slate-500">“Opened” counts shops that opened it from the bell on the website (from this version on). Browser push is sent, but its delivery is not confirmed. No WhatsApp or SMS is sent.</p>
            </dl>
          )}
          {a.audience === 'SELECTED' && (
            <div>
              <p className="mb-1 text-xs font-semibold text-slate-600">Shops</p>
              <div className="flex flex-wrap gap-1.5">{a.targets.map((t) => <Badge key={t._id}>{t.shopName || t.ownerName} · {t.mobile}</Badge>)}</div>
            </div>
          )}
          <div>
            <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">History</p>
            <ol className="space-y-1.5 text-xs">
              {[...a.history].reverse().map((h, i) => (
                <li key={i} className="flex justify-between gap-3"><span className="text-slate-800">{h.action.charAt(0) + h.action.slice(1).toLowerCase()}{h.note ? ` · ${h.note}` : ''} <span className="text-slate-500">by {h.adminName || '—'}</span></span><span className="shrink-0 text-slate-500">{formatISTDateTime(h.at)}</span></li>
              ))}
            </ol>
          </div>
        </div>
      )}
      <ConfirmDialog
        isOpen={Boolean(confirm)}
        onClose={() => setConfirm(null)}
        title={confirm === 'publish' ? 'Publish this announcement now?' : 'Unpublish this announcement?'}
        description={confirm === 'publish'
          ? (a?.audience === 'ALL' ? 'Every shop sees it in its notification bell, and browsers that allowed notifications get one.' : `The ${a?.targetCount} chosen shop(s) see it in their bell.`)
          : 'It disappears from shop bells. Its history and read count are kept, and it can be published again.'}
        confirmLabel={confirm === 'publish' ? 'Publish' : 'Unpublish'}
        tone={confirm === 'unpublish' ? 'danger' : 'primary'}
        onConfirm={async () => {
          const updated = confirm === 'publish' ? await adminApiService.publishAnnouncement(id) : await adminApiService.unpublishAnnouncement(id);
          setA(updated);
          setConfirm(null);
          onChanged();
        }}
      />
    </Modal>
  );
}
