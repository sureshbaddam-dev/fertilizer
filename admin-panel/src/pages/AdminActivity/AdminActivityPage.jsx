import React, { useCallback, useEffect, useState } from 'react';
import { Activity, LogIn, ShieldAlert, Globe, RefreshCw, ListChecks } from 'lucide-react';
import { adminApiService } from '../../services/adminApiService';
import { formatISTDateTime, formatRelativeTimeIST } from '../../utils/adminDateUtils';
import PageHeader from '../../components/ui/PageHeader';
import Card from '../../components/ui/Card';
import Badge from '../../components/ui/Badge';
import Button from '../../components/ui/Button';
import Table from '../../components/ui/Table';
import Modal from '../../components/ui/Modal';
import StatCard from '../../components/ui/StatCard';
import { SearchInput, FilterSelect, Toolbar, inputClass } from '../../components/ui/Field';
import usePagedList from '../../hooks/usePagedList';
import { SIGN_IN_REASONS, ROLE_LABELS, humanizeAction, describeAgent, formatValue } from './activityView';

const TABS = [
  { id: 'signins', label: 'Sign-ins', icon: LogIn },
  { id: 'actions', label: 'Admin actions', icon: ListChecks },
];

const toIsoStart = (d) => (d ? new Date(`${d}T00:00:00`).toISOString() : '');
const toIsoEnd = (d) => (d ? new Date(`${d}T23:59:59.999`).toISOString() : '');

export default function AdminActivityPage() {
  const [tab, setTab] = useState('signins');
  const [summary, setSummary] = useState(null);
  const [summaryError, setSummaryError] = useState('');

  const loadSummary = useCallback(() => {
    setSummaryError('');
    adminApiService.getAdminActivitySummary().then(setSummary).catch((err) => setSummaryError(err?.response?.data?.message || 'Could not load the summary.'));
  }, []);
  useEffect(() => { loadSummary(); }, [loadSummary]);

  const admins = summary?.admins || [];
  const adminOptions = [{ value: '', label: 'All admins' }, ...admins.map((a) => ({ value: a._id, label: `${a.name} (${ROLE_LABELS[a.role] || a.role})` }))];

  return (
    <div className="space-y-5">
      <PageHeader
        icon={Activity}
        title="Admin Activity"
        description="Who signed in to the Admin Panel, from where, and what each admin changed. Passwords and tokens are never recorded."
        actions={<Button icon={RefreshCw} onClick={loadSummary}>Refresh</Button>}
      />

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <StatCard label="Successful sign-ins (24 h)" value={summary?.last24h.successfulSignIns ?? '—'} icon={LogIn} loading={!summary && !summaryError} />
        <StatCard
          label="Failed sign-ins (24 h)"
          value={summary?.last24h.failedSignIns ?? '—'}
          icon={ShieldAlert}
          tone={summary?.last24h.failedSignIns ? 'rose' : 'slate'}
          hint={summary?.lastFailedAt ? `Last failure ${formatRelativeTimeIST(summary.lastFailedAt)}` : 'No failures recorded'}
          loading={!summary && !summaryError}
        />
        <StatCard label="IP addresses with failures (24 h)" value={summary?.last24h.failedFromIps ?? '—'} icon={Globe} tone="amber" loading={!summary && !summaryError} />
      </div>
      {summaryError && <p role="alert" className="text-xs text-rose-600">{summaryError}</p>}

      <div role="tablist" aria-label="Activity type" className="flex gap-1 border-b border-slate-200">
        {TABS.map((t) => (
          <button
            key={t.id}
            role="tab"
            type="button"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
            className={`-mb-px flex items-center gap-2 border-b-2 px-3 py-2 text-sm font-semibold transition-colors ${tab === t.id ? 'border-teal-600 text-teal-700' : 'border-transparent text-slate-500 hover:text-slate-800'}`}
          >
            <t.icon className="h-4 w-4" aria-hidden="true" />{t.label}
          </button>
        ))}
      </div>

      {tab === 'signins' ? <SignInsTab adminOptions={adminOptions} /> : <ActionsTab adminOptions={adminOptions} summary={summary} />}
    </div>
  );
}

function DateFilters({ list }) {
  return (
    <>
      <input type="date" aria-label="From date" className={`${inputClass} h-9 text-xs sm:w-40`} value={list.filters.fromDay} onChange={(e) => list.setFilter('fromDay', e.target.value)} />
      <span className="hidden text-xs text-slate-400 sm:inline">to</span>
      <input type="date" aria-label="To date" className={`${inputClass} h-9 text-xs sm:w-40`} value={list.filters.toDay} onChange={(e) => list.setFilter('toDay', e.target.value)} />
    </>
  );
}

const withDates = (params) => {
  const { fromDay, toDay, ...rest } = params;
  return { ...rest, ...(fromDay ? { from: toIsoStart(fromDay) } : {}), ...(toDay ? { to: toIsoEnd(toDay) } : {}) };
};

function SignInsTab({ adminOptions }) {
  const fetchPage = useCallback(
    (params) => adminApiService.getAdminSignIns(withDates(params)).then((d) => ({ items: d?.events || [], pagination: d?.pagination })),
    []
  );
  const list = usePagedList(fetchPage, { initialFilters: { search: '', outcome: '', adminId: '', fromDay: '', toDay: '' }, pageSize: 25 });

  const columns = [
    { key: 'createdAt', header: 'Time', render: (e) => <span className="whitespace-nowrap text-xs">{formatISTDateTime(e.createdAt)}</span> },
    {
      key: 'outcome', header: 'Result',
      render: (e) => e.outcome === 'SUCCESS'
        ? <Badge tone="success" dot>Signed in</Badge>
        : <Badge tone="danger" dot title={e.reason}>{SIGN_IN_REASONS[e.reason] || 'Failed'}</Badge>,
    },
    {
      key: 'admin', header: 'Admin',
      render: (e) => e.adminId ? (
        <div>
          <p className="font-medium text-slate-900">{e.adminName}</p>
          <p className="text-xs text-slate-500">{ROLE_LABELS[e.adminRole] || e.adminRole}</p>
        </div>
      ) : <span className="text-xs text-slate-500">Unknown account</span>,
    },
    { key: 'identifier', header: 'Signed in as', render: (e) => <span className="break-all font-mono text-xs text-slate-600">{e.identifier || '—'}</span> },
    { key: 'ipAddress', header: 'IP address', render: (e) => <span className="font-mono text-xs">{e.ipAddress || '—'}</span> },
    { key: 'userAgent', header: 'Device', render: (e) => <span className="text-xs text-slate-500" title={e.userAgent}>{describeAgent(e.userAgent) || '—'}</span> },
  ];

  return (
    <Card bodyClassName="">
      <Toolbar>
        <SearchInput value={list.filters.search} onChange={(v) => list.setFilter('search', v)} placeholder="Name, e-mail, mobile or IP" label="Search sign-ins" />
        <FilterSelect label="Result" value={list.filters.outcome} onChange={(v) => list.setFilter('outcome', v)} options={[{ value: '', label: 'All results' }, { value: 'SUCCESS', label: 'Successful' }, { value: 'FAILED', label: 'Failed' }]} />
        <FilterSelect label="Admin" value={list.filters.adminId} onChange={(v) => list.setFilter('adminId', v)} options={adminOptions} />
        <DateFilters list={list} />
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
        emptyTitle="No sign-ins recorded"
        emptyDescription="Sign-ins are recorded from this version on and kept for 180 days."
      />
    </Card>
  );
}

function ActionsTab({ adminOptions, summary }) {
  const [selected, setSelected] = useState(null);
  const fetchPage = useCallback(
    (params) => adminApiService.getAdminActions(withDates(params)).then((d) => ({ items: d?.logs || [], pagination: d?.pagination })),
    []
  );
  const list = usePagedList(fetchPage, { initialFilters: { search: '', action: '', targetType: '', adminId: '', fromDay: '', toDay: '' }, pageSize: 25 });

  const columns = [
    { key: 'createdAt', header: 'Time', render: (l) => <span className="whitespace-nowrap text-xs">{formatISTDateTime(l.createdAt)}</span> },
    {
      key: 'admin', header: 'Admin',
      render: (l) => (
        <div>
          <p className="font-medium text-slate-900">{l.adminName}</p>
          <p className="text-xs text-slate-500">{ROLE_LABELS[l.adminRole] || l.adminRole}</p>
        </div>
      ),
    },
    { key: 'action', header: 'Action', render: (l) => <Badge tone="teal">{humanizeAction(l.action)}</Badge> },
    {
      key: 'details', header: 'Details',
      render: (l) => (
        <div className="max-w-md">
          <p className="truncate text-sm text-slate-700" title={l.details}>{l.details}</p>
          {l.targetName && <p className="text-xs text-slate-500">{humanizeAction(l.targetType)}: {l.targetName}</p>}
        </div>
      ),
    },
    { key: 'ipAddress', header: 'IP address', render: (l) => <span className="font-mono text-xs">{l.ipAddress || '—'}</span> },
  ];

  return (
    <>
      <Card bodyClassName="">
        <Toolbar>
          <SearchInput value={list.filters.search} onChange={(v) => list.setFilter('search', v)} placeholder="Admin, details, target or IP" label="Search admin actions" />
          <FilterSelect label="Action" value={list.filters.action} onChange={(v) => list.setFilter('action', v)} options={[{ value: '', label: 'All actions' }, ...(summary?.actions || []).map((a) => ({ value: a, label: humanizeAction(a) }))]} />
          <FilterSelect label="Target" value={list.filters.targetType} onChange={(v) => list.setFilter('targetType', v)} options={[{ value: '', label: 'All targets' }, ...(summary?.targetTypes || []).map((t) => ({ value: t, label: humanizeAction(t) }))]} />
          <FilterSelect label="Admin" value={list.filters.adminId} onChange={(v) => list.setFilter('adminId', v)} options={adminOptions} />
          <DateFilters list={list} />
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
          onRowClick={setSelected}
          emptyTitle="No admin actions found"
        />
      </Card>
      {selected && (
        <Modal isOpen onClose={() => setSelected(null)} size="lg" title={humanizeAction(selected.action)} description={`${selected.adminName} · ${formatISTDateTime(selected.createdAt)}`}>
          <div className="space-y-3 text-xs">
            <p className="text-sm text-slate-800">{selected.details}</p>
            <dl className="grid grid-cols-2 gap-2 rounded-lg bg-slate-50 p-3">
              <div><dt className="text-slate-500">Target</dt><dd className="font-medium">{humanizeAction(selected.targetType)}{selected.targetName ? `: ${selected.targetName}` : ''}</dd></div>
              <div><dt className="text-slate-500">Role</dt><dd className="font-medium">{ROLE_LABELS[selected.adminRole] || selected.adminRole}</dd></div>
              <div><dt className="text-slate-500">IP address</dt><dd className="font-mono">{selected.ipAddress || '—'}</dd></div>
              <div><dt className="text-slate-500">Device</dt><dd>{describeAgent(selected.userAgent) || '—'}</dd></div>
            </dl>
            {['oldValue', 'newValue'].map((key) => formatValue(selected[key]) && (
              <div key={key}>
                <p className="mb-1 font-semibold text-slate-600">{key === 'oldValue' ? 'Before' : 'After'}</p>
                <pre className="max-h-60 overflow-auto rounded-lg bg-navy-950 p-3 font-mono text-[11px] text-slate-100">{formatValue(selected[key])}</pre>
              </div>
            ))}
            <p className="text-[11px] text-slate-400">Values whose names look like passwords, tokens or keys are hidden.</p>
          </div>
        </Modal>
      )}
    </>
  );
}
