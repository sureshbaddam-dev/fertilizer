import React, { useCallback, useEffect, useState } from 'react';
import { CalendarClock, RefreshCw, UserPlus, MessageSquarePlus, Gift, ArrowRightLeft, Phone, Mail } from 'lucide-react';
import { adminApiService } from '../../services/adminApiService';
import { formatISTDateTime, formatRelativeTimeIST } from '../../utils/adminDateUtils';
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
import { DEMO_STATUS, STATUS_FILTERS, PLAN_LABELS, nextStatuses, canGrantDemo, toDateTimeInput } from './demoView';

const apiError = (err, fallback) => err?.response?.data?.message || err?.message || fallback;

export default function DemoRequestsPage() {
  const [assignees, setAssignees] = useState([]);
  const [openId, setOpenId] = useState(null);
  const [counts, setCounts] = useState({});

  const fetchPage = useCallback(
    (params) => adminApiService.getDemoRequests(params).then((d) => {
      setCounts(d?.counts || {});
      return { items: d?.demoRequests || [], pagination: d?.pagination };
    }),
    []
  );
  const list = usePagedList(fetchPage, { initialFilters: { search: '', status: 'open', assigned: '', order: 'desc' } });

  useEffect(() => {
    adminApiService.getDemoAssignees().then(setAssignees).catch(() => setAssignees([]));
  }, []);

  const columns = [
    {
      key: 'shop', header: 'Shop',
      render: (d) => (
        <div className="min-w-0">
          <p className="font-medium text-slate-900">{d.shopName || d.userName}</p>
          <p className="text-xs text-slate-500">{d.userName}</p>
        </div>
      ),
    },
    {
      key: 'contact', header: 'Contact',
      render: (d) => (
        <div className="space-y-0.5 text-xs text-slate-600">
          <p className="flex items-center gap-1"><Phone className="h-3 w-3 text-slate-400" />{d.userMobile}</p>
          {d.userEmail && <p className="flex items-center gap-1 break-all"><Mail className="h-3 w-3 shrink-0 text-slate-400" />{d.userEmail}</p>}
        </div>
      ),
    },
    { key: 'requestedPlan', header: 'Asked for', render: (d) => <span className="whitespace-nowrap text-xs">{PLAN_LABELS[d.requestedPlan] || d.requestedPlan}</span> },
    { key: 'status', header: 'Status', render: (d) => <Badge tone={DEMO_STATUS[d.status]?.tone} dot>{DEMO_STATUS[d.status]?.label || d.status}</Badge> },
    {
      key: 'assignedTo', header: 'Assigned to',
      render: (d) => d.assignedTo ? <span className="text-xs text-slate-700">{d.assignedTo.adminName}</span> : <span className="text-xs text-slate-400">Unassigned</span>,
    },
    {
      key: 'createdAt', header: 'Requested',
      render: (d) => (
        <div className="whitespace-nowrap text-xs">
          <p className="text-slate-700">{formatISTDateTime(d.createdAt)}</p>
          {d.scheduledAt && d.status === 'SCHEDULED' && <p className="text-amber-700">Demo: {formatISTDateTime(d.scheduledAt)}</p>}
        </div>
      ),
    },
  ];

  const chips = [
    ['open', 'Open', (counts.PENDING || 0) + (counts.CONTACTED || 0) + (counts.SCHEDULED || 0)],
    ['PENDING', 'New', counts.PENDING || 0],
    ['SCHEDULED', 'Scheduled', counts.SCHEDULED || 0],
    ['', 'All', Object.values(counts).reduce((a, b) => a + b, 0)],
  ];

  return (
    <div className="space-y-5">
      <PageHeader
        icon={CalendarClock}
        title="Demo Requests"
        description="Free demo requests from shops. Track contact, scheduling and outcome; grant a demo subscription when ready."
        actions={<Button icon={RefreshCw} onClick={list.reload} disabled={list.loading}>Refresh</Button>}
      />

      <div className="flex flex-wrap gap-2">
        {chips.map(([value, label, count]) => (
          <button
            key={label}
            type="button"
            onClick={() => list.setFilter('status', value)}
            className={`rounded-full px-3 py-1 text-xs font-semibold ring-1 ring-inset transition-colors ${list.filters.status === value ? 'bg-navy-900 text-white ring-navy-900' : 'bg-white text-slate-600 ring-slate-200 hover:bg-slate-50'}`}
          >
            {label} <span className="ml-1 opacity-70">{count}</span>
          </button>
        ))}
      </div>

      <Card bodyClassName="">
        <Toolbar>
          <SearchInput value={list.filters.search} onChange={(v) => list.setFilter('search', v)} placeholder="Shop, owner, mobile or email" label="Search demo requests" />
          <FilterSelect label="Status" value={list.filters.status} onChange={(v) => list.setFilter('status', v)} options={STATUS_FILTERS} />
          <FilterSelect
            label="Assigned to"
            value={list.filters.assigned}
            onChange={(v) => list.setFilter('assigned', v)}
            options={[{ value: '', label: 'Anyone' }, { value: 'me', label: 'Assigned to me' }, { value: 'unassigned', label: 'Unassigned' }, ...assignees.map((a) => ({ value: a._id, label: a.name }))]}
          />
          <FilterSelect label="Order" value={list.filters.order} onChange={(v) => list.setFilter('order', v)} options={[{ value: 'desc', label: 'Newest first' }, { value: 'asc', label: 'Oldest first' }]} />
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
          onRowClick={(d) => setOpenId(d._id)}
          emptyTitle="No demo requests"
          emptyDescription={list.filters.status === 'open' ? 'Nothing is waiting. Choose “All” to see closed requests.' : 'Try other filters.'}
        />
      </Card>

      {openId && <DemoRequestDrawer id={openId} assignees={assignees} onClose={() => setOpenId(null)} onChanged={list.reload} />}
    </div>
  );
}

function DemoRequestDrawer({ id, assignees, onClose, onChanged }) {
  const [demo, setDemo] = useState(null);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [statusNote, setStatusNote] = useState('');
  const [scheduledAt, setScheduledAt] = useState('');
  const [note, setNote] = useState('');
  const [granting, setGranting] = useState(false);

  const load = useCallback(() => {
    setError('');
    adminApiService.getDemoRequest(id).then(setDemo).catch((err) => setError(apiError(err, 'Could not load the request.')));
  }, [id]);
  useEffect(() => { load(); }, [load]);

  const run = async (fn) => {
    setBusy(true);
    setActionError('');
    try {
      const updated = await fn();
      if (updated) setDemo(updated);
      onChanged();
      return true;
    } catch (err) {
      setActionError(apiError(err, 'The change was not saved.'));
      if (err?.response?.status === 409) load();
      return false;
    } finally {
      setBusy(false);
    }
  };

  const changeStatus = async () => {
    const ok = await run(() => adminApiService.setDemoRequestStatus(id, {
      status,
      expectedStatus: demo.status,
      note: statusNote,
      scheduledAt: status === 'SCHEDULED' && scheduledAt ? new Date(scheduledAt).toISOString() : undefined,
    }));
    if (ok) { setStatus(''); setStatusNote(''); setScheduledAt(''); }
  };

  const options = demo ? nextStatuses(demo.status) : [];

  return (
    <Modal
      isOpen
      onClose={onClose}
      busy={busy}
      size="lg"
      title={demo ? (demo.shopName || demo.userName) : 'Demo request'}
      description={demo ? `Requested ${formatISTDateTime(demo.createdAt)} · ${PLAN_LABELS[demo.requestedPlan] || demo.requestedPlan}` : ''}
      footer={(
        <>
          <Button onClick={onClose} disabled={busy}>Close</Button>
          {demo && canGrantDemo(demo.status) && <Button variant="primary" icon={Gift} onClick={() => setGranting(true)} disabled={busy}>Grant demo</Button>}
        </>
      )}
    >
      {error ? <ErrorState message={error} onRetry={load} /> : !demo ? (
        <div className="space-y-3"><Skeleton className="h-5 w-1/2" /><Skeleton className="h-20 w-full" /><Skeleton className="h-32 w-full" /></div>
      ) : (
        <div className="space-y-5">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 rounded-lg bg-slate-50 p-3 text-xs sm:grid-cols-3">
            <div><dt className="text-slate-500">Status</dt><dd><Badge tone={DEMO_STATUS[demo.status]?.tone} dot>{DEMO_STATUS[demo.status]?.label}</Badge></dd></div>
            <div><dt className="text-slate-500">Owner</dt><dd className="font-medium text-slate-800">{demo.userName}</dd></div>
            <div><dt className="text-slate-500">Mobile</dt><dd className="font-medium text-slate-800">{demo.userMobile}</dd></div>
            <div className="col-span-2 sm:col-span-1"><dt className="text-slate-500">Email</dt><dd className="break-all font-medium text-slate-800">{demo.userEmail || '—'}</dd></div>
            <div><dt className="text-slate-500">Demo time</dt><dd className="font-medium text-slate-800">{demo.scheduledAt ? formatISTDateTime(demo.scheduledAt) : '—'}</dd></div>
            <div><dt className="text-slate-500">Granted</dt><dd className="font-medium text-slate-800">{demo.grantedAt ? `${formatISTDateTime(demo.grantedAt)} by ${demo.grantedByAdminName}` : '—'}</dd></div>
          </dl>

          {actionError && <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700">{actionError}</p>}

          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Assigned admin" htmlFor="demo-assign">
              <div className="flex gap-2">
                <select
                  id="demo-assign"
                  className={inputClass}
                  value={demo.assignedTo?.adminId || ''}
                  disabled={busy}
                  onChange={(e) => run(() => adminApiService.assignDemoRequest(id, e.target.value))}
                >
                  <option value="">Unassigned</option>
                  {assignees.map((a) => <option key={a._id} value={a._id}>{a.name} ({a.role.replace('_', ' ')})</option>)}
                </select>
                <UserPlus className="mt-2.5 h-4 w-4 shrink-0 text-slate-400" aria-hidden="true" />
              </div>
            </Field>

            {options.length > 0 && (
              <div className="space-y-2">
                <Field label="Change status" htmlFor="demo-status">
                  <select id="demo-status" className={inputClass} value={status} disabled={busy} onChange={(e) => setStatus(e.target.value)}>
                    <option value="">Choose…</option>
                    {options.map((s) => <option key={s} value={s}>{DEMO_STATUS[s].label}</option>)}
                  </select>
                </Field>
                {status === 'SCHEDULED' && (
                  <Field label="Demo date and time" htmlFor="demo-when">
                    <input id="demo-when" type="datetime-local" className={inputClass} value={scheduledAt || toDateTimeInput(demo.scheduledAt)} onChange={(e) => setScheduledAt(e.target.value)} />
                  </Field>
                )}
                {status && (
                  <>
                    <input aria-label="Reason or note (optional)" placeholder="Reason or note (optional)" className={inputClass} value={statusNote} maxLength={1000} onChange={(e) => setStatusNote(e.target.value)} />
                    <Button size="sm" variant="primary" icon={ArrowRightLeft} loading={busy} disabled={status === 'SCHEDULED' && !(scheduledAt || demo.scheduledAt)} onClick={changeStatus}>
                      Set to {DEMO_STATUS[status].label}
                    </Button>
                  </>
                )}
              </div>
            )}
          </div>

          <section>
            <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Internal notes</h4>
            <form
              className="mb-3 flex gap-2"
              onSubmit={async (e) => { e.preventDefault(); if (note.trim() && await run(() => adminApiService.addDemoRequestNote(id, note))) setNote(''); }}
            >
              <input aria-label="New internal note" placeholder="Add a note for other admins" className={inputClass} value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} />
              <Button type="submit" size="md" icon={MessageSquarePlus} disabled={busy || !note.trim()}>Add</Button>
            </form>
            {demo.notes.length === 0 ? <p className="text-xs text-slate-400">No notes yet.</p> : (
              <ul className="space-y-2">
                {[...demo.notes].reverse().map((n) => (
                  <li key={n._id} className="rounded-lg border border-slate-200 p-2.5">
                    <p className="whitespace-pre-wrap text-sm text-slate-800">{n.text}</p>
                    <p className="mt-1 text-[11px] text-slate-500">{n.adminName} · {formatRelativeTimeIST(n.createdAt)}</p>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section>
            <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Status history</h4>
            <ol className="space-y-2 border-l border-slate-200 pl-4">
              {[...demo.statusHistory].reverse().map((h, i) => (
                <li key={i} className="relative text-xs">
                  <span className="absolute -left-[21px] top-1 h-2.5 w-2.5 rounded-full bg-teal-500 ring-2 ring-white" aria-hidden="true" />
                  <p className="text-slate-800">
                    {h.from ? <>{DEMO_STATUS[h.from]?.label || h.from} → </> : null}<strong>{DEMO_STATUS[h.to]?.label || h.to}</strong>
                    {h.note && <span className="text-slate-500"> · {h.note}</span>}
                  </p>
                  <p className="text-[11px] text-slate-500">{h.adminName || 'Shop'} · {formatISTDateTime(h.at)}</p>
                </li>
              ))}
            </ol>
          </section>
        </div>
      )}

      <ConfirmDialog
        isOpen={granting}
        onClose={() => setGranting(false)}
        title="Grant a demo subscription?"
        description="The shop gets a demo subscription for the number of days set in Subscription settings, and this request is closed."
        confirmLabel="Grant demo"
        onConfirm={async () => {
          await adminApiService.approveDemoRequest(id);
          setGranting(false);
          load();
          onChanged();
        }}
      />
    </Modal>
  );
}
