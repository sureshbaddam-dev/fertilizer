import React, { useCallback, useEffect, useState } from 'react';
import { ArrowLeftRight, ArrowRight, RefreshCw, Search, ShieldCheck, AlertTriangle, Info, Undo2, X, CheckCircle2 } from 'lucide-react';
import { adminApiService } from '../../services/adminApiService';
import { formatISTDateTime } from '../../utils/adminDateUtils';
import PageHeader from '../../components/ui/PageHeader';
import Card from '../../components/ui/Card';
import Badge from '../../components/ui/Badge';
import Button from '../../components/ui/Button';
import Table from '../../components/ui/Table';
import Modal from '../../components/ui/Modal';
import StatCard from '../../components/ui/StatCard';
import ConfirmDialog from '../../components/ui/ConfirmDialog';
import ErrorState from '../../components/ui/ErrorState';
import { Skeleton } from '../../components/ui/Skeleton';
import { Field, inputClass } from '../../components/ui/Field';
import usePagedList from '../../hooks/usePagedList';

const STATUS = {
  RUNNING: { label: 'Running', tone: 'info' },
  COMPLETED: { label: 'Completed', tone: 'success' },
  FAILED: { label: 'Failed', tone: 'danger' },
  UNDONE: { label: 'Undone', tone: 'neutral' },
};
const apiError = (err, fallback) => err?.response?.data?.message || err?.message || fallback;
const shopName = (u) => (u.businessName && u.businessName !== 'N/A' ? u.businessName : u.ownerName);
const num = (n) => Number(n || 0).toLocaleString('en-IN');

/** Search and pick one shop. */
function ShopSelect({ label, value, onChange, exclude }) {
  const [search, setSearch] = useState('');
  const [results, setResults] = useState([]);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (search.trim().length < 2) { setResults([]); return undefined; }
    let alive = true;
    setLoading(true);
    const t = setTimeout(() => {
      adminApiService.getUsersList({ search: search.trim(), limit: 8 })
        .then((d) => { if (alive) setResults((d?.users || []).filter((u) => u._id !== exclude)); })
        .catch(() => { if (alive) setResults([]); })
        .finally(() => { if (alive) setLoading(false); });
    }, 300);
    return () => { alive = false; clearTimeout(t); };
  }, [search, exclude]);

  return (
    <Field label={label}>
      {value ? (
        <div className="flex items-center justify-between rounded-lg border border-teal-200 bg-teal-50 px-3 py-2">
          <span className="min-w-0">
            <span className="block truncate text-sm font-semibold text-slate-900">{value.label}</span>
            <span className="block truncate text-xs text-slate-600">{value.ownerName} · {value.mobile}</span>
          </span>
          <button type="button" onClick={() => onChange(null)} aria-label={`Change ${label.toLowerCase()}`} className="rounded p-1 text-slate-500 hover:bg-teal-100 hover:text-slate-800"><X className="h-4 w-4" /></button>
        </div>
      ) : (
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden="true" />
          <input className={`${inputClass} pl-9`} placeholder="Shop, owner or mobile (2+ letters)" value={search} onChange={(e) => setSearch(e.target.value)} aria-label={label} />
          {(results.length > 0 || loading) && (
            <ul className="absolute z-10 mt-1 max-h-60 w-full overflow-auto rounded-lg border border-slate-200 bg-white py-1 shadow-raised">
              {loading && <li className="px-3 py-2 text-xs text-slate-400">Searching…</li>}
              {results.map((u) => (
                <li key={u._id}>
                  <button
                    type="button"
                    onClick={() => { onChange({ _id: u._id, label: shopName(u), ownerName: u.ownerName, mobile: u.mobile }); setSearch(''); }}
                    className="block w-full px-3 py-2 text-left text-sm hover:bg-slate-50"
                  >
                    <span className="font-medium text-slate-900">{shopName(u)}</span> <span className="text-xs text-slate-500">{u.ownerName} · {u.mobile}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Field>
  );
}

function IssueList({ items, tone }) {
  if (!items?.length) return null;
  const danger = tone === 'danger';
  return (
    <ul className="space-y-2">
      {items.map((c, i) => (
        <li key={`${c.collection}-${c.type}-${i}`} className={`flex gap-2.5 rounded-lg px-3 py-2.5 text-sm ring-1 ring-inset ${danger ? 'bg-rose-50 text-rose-800 ring-rose-200' : 'bg-amber-50 text-amber-900 ring-amber-200'}`}>
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0">
            <span className="font-medium">{c.message}</span>
            {c.examples?.length > 0 && <span className="mt-0.5 block truncate text-xs opacity-80">For example: {c.examples.join(', ')}</span>}
          </span>
        </li>
      ))}
    </ul>
  );
}

function PreviewPanel({ preview, onCopy }) {
  const linked = preview.collections.reduce((s, c) => s + c.linked, 0);
  const columns = [
    { key: 'label', header: 'Data', render: (c) => <span className="font-medium text-slate-900">{c.label}</span> },
    { key: 'sourceCount', header: 'In source', align: 'right', render: (c) => num(c.sourceCount) },
    { key: 'toCopy', header: 'Will be copied', align: 'right', render: (c) => <span className={c.toCopy ? 'font-semibold text-teal-700' : 'text-slate-400'}>{num(c.toCopy)}</span> },
    {
      key: 'linked', header: 'Matched', align: 'right',
      render: (c) => (c.linked || c.skipped
        ? <span className="text-xs">{c.linked ? `${num(c.linked)} linked to existing` : `${num(c.skipped)} kept from destination`}</span>
        : <span className="text-slate-400">—</span>),
    },
    { key: 'destinationCount', header: 'In destination now', align: 'right', render: (c) => num(c.destinationCount) },
  ];

  return (
    <div className="space-y-5">
      <div className="grid gap-4 sm:grid-cols-3">
        <StatCard label="Records to copy" value={num(preview.totalToCopy)} icon={ArrowLeftRight} tone="teal" hint="New records in the destination" />
        <StatCard label="Matched masters" value={num(linked)} icon={CheckCircle2} tone="blue" hint="Same-named brands, units… reused" />
        <StatCard label="Conflicts" value={num(preview.conflicts.length)} icon={AlertTriangle} tone={preview.conflicts.length ? 'rose' : 'slate'} hint={preview.conflicts.length ? 'Must be resolved before copying' : 'None found'} />
      </div>

      <Card
        title={<span className="flex flex-wrap items-center gap-2">{preview.source.label} <ArrowRight className="h-4 w-4 text-slate-400" aria-label="to" /> {preview.destination.label}</span>}
        description={`From ${preview.source.ownerName} · ${preview.source.mobile} into ${preview.destination.ownerName} · ${preview.destination.mobile}`}
        bodyClassName=""
      >
        <Table columns={columns} rows={preview.collections} emptyTitle="Nothing to copy" />
      </Card>

      {preview.conflicts.length > 0 && (
        <Card title="Conflicts" description="The copy is blocked until these are resolved in the destination or source shop.">
          <IssueList items={preview.conflicts} tone="danger" />
        </Card>
      )}
      {preview.warnings.length > 0 && (
        <Card title="Check before copying" description="These do not block the copy; the records will exist twice in the destination.">
          <IssueList items={preview.warnings} tone="warning" />
        </Card>
      )}

      <Card>
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div className="space-y-2 text-sm text-slate-600">
            <p className="flex items-start gap-2"><ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-teal-600" aria-hidden="true" /> The source shop is only read, never changed. Copied records get new IDs in the destination.</p>
            <p className="flex items-start gap-2"><Info className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" aria-hidden="true" /> A backup of the destination shop is taken first. Not copied: {preview.notCopied.join('; ')}.</p>
          </div>
          <Button variant="primary" icon={ArrowLeftRight} disabled={!preview.canTransfer} onClick={onCopy} className="shrink-0">
            Copy {num(preview.totalToCopy)} records
          </Button>
        </div>
        {!preview.canTransfer && preview.totalToCopy === 0 && <p className="mt-3 text-xs font-medium text-slate-500">The source shop has nothing that would be copied.</p>}
      </Card>
    </div>
  );
}

function TransferDetail({ id, onClose, onChanged }) {
  const [t, setT] = useState(null);
  const [error, setError] = useState('');
  const [confirmUndo, setConfirmUndo] = useState(false);
  const load = useCallback(() => {
    setError('');
    adminApiService.getDataTransfer(id).then(setT).catch((err) => setError(apiError(err, 'Could not load the copy.')));
  }, [id]);
  useEffect(() => { load(); }, [load]);

  const rows = t?.collections || [];
  return (
    <Modal
      isOpen
      onClose={onClose}
      size="lg"
      title={t ? t.transferId : 'Shop data copy'}
      description={t ? `${t.sourceLabel} → ${t.destinationLabel}` : ''}
      footer={(
        <>
          <Button onClick={onClose}>Close</Button>
          {t?.canUndo && (
            <Button variant="danger" icon={Undo2} disabled={Boolean(t.undoBlockedReason)} onClick={() => setConfirmUndo(true)}>Undo copy</Button>
          )}
        </>
      )}
    >
      {error && <ErrorState title="Could not load" message={error} onRetry={load} />}
      {!t && !error && <div className="space-y-2"><Skeleton className="h-5 w-1/2" /><Skeleton className="h-24 w-full" /></div>}
      {t && (
        <div className="space-y-4 text-sm">
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div><dt className="text-xs text-slate-500">Status</dt><dd className="mt-0.5"><Badge tone={STATUS[t.status]?.tone} dot>{STATUS[t.status]?.label || t.status}</Badge></dd></div>
            <div><dt className="text-xs text-slate-500">Records</dt><dd className="mt-0.5 font-semibold text-slate-900">{num(t.totalCopied)}</dd></div>
            <div><dt className="text-xs text-slate-500">Started by</dt><dd className="mt-0.5 text-slate-800">{t.startedBy || '—'}</dd></div>
            <div><dt className="text-xs text-slate-500">When</dt><dd className="mt-0.5 text-slate-800">{formatISTDateTime(t.createdAt)}</dd></div>
            <div className="col-span-2"><dt className="text-xs text-slate-500">Safety backup of the destination</dt><dd className="mt-0.5 font-mono text-xs text-slate-800">{t.safetyBackupId || '—'}</dd></div>
            <div><dt className="text-xs text-slate-500">Atomic</dt><dd className="mt-0.5 text-slate-800">{t.usedTransaction ? 'Yes (transaction)' : 'No'}</dd></div>
            {t.undoneAt && <div><dt className="text-xs text-slate-500">Undone</dt><dd className="mt-0.5 text-slate-800">{formatISTDateTime(t.undoneAt)} · {t.undoneBy}</dd></div>}
          </dl>
          {t.errorMessage && <p className="rounded-lg bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700">{t.errorMessage}</p>}
          {t.canUndo && t.undoBlockedReason && <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs font-medium text-amber-900">{t.undoBlockedReason}</p>}
          <div className="overflow-hidden rounded-lg border border-slate-200">
            <table className="min-w-full divide-y divide-slate-100 text-sm">
              <thead className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                <tr><th className="px-3 py-2 text-left">Data</th><th className="px-3 py-2 text-right">Copied</th><th className="px-3 py-2 text-right">Linked</th></tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map((r) => (
                  <tr key={r.collection}><td className="px-3 py-1.5 text-slate-700">{r.label}</td><td className="px-3 py-1.5 text-right">{num(r.copied)}</td><td className="px-3 py-1.5 text-right text-slate-500">{num(r.linked)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      <ConfirmDialog
        isOpen={confirmUndo}
        onClose={() => setConfirmUndo(false)}
        tone="danger"
        title="Undo this copy?"
        description={t ? `Deletes the ${num(t.totalCopied)} records this copy added to ${t.destinationLabel}. The source shop is not affected.` : ''}
        requiredText="UNDO"
        confirmLabel="Undo copy"
        onConfirm={async () => {
          const updated = await adminApiService.undoDataTransfer(id, 'UNDO');
          setT(updated);
          setConfirmUndo(false);
          onChanged();
        }}
      />
    </Modal>
  );
}

export default function DataTransferPage() {
  const [source, setSource] = useState(null);
  const [destination, setDestination] = useState(null);
  const [preview, setPreview] = useState(null);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const [confirmCopy, setConfirmCopy] = useState(false);
  const [done, setDone] = useState(null);
  const [viewing, setViewing] = useState(null);

  const fetchPage = useCallback(
    (params) => adminApiService.getDataTransfers(params).then((d) => ({ items: d?.transfers || [], pagination: d?.pagination })),
    []
  );
  const history = usePagedList(fetchPage, { initialFilters: {} });

  // A preview belongs to one pair of shops
  useEffect(() => { setPreview(null); setPreviewError(''); }, [source?._id, destination?._id]);

  const runPreview = async () => {
    setPreviewing(true);
    setPreviewError('');
    setDone(null);
    try {
      setPreview(await adminApiService.previewDataTransfer({ sourceUserId: source._id, destinationUserId: destination._id }));
    } catch (err) {
      setPreviewError(apiError(err, 'Could not prepare the preview.'));
    } finally {
      setPreviewing(false);
    }
  };

  const columns = [
    { key: 'transferId', header: 'Copy', render: (t) => <span className="whitespace-nowrap font-mono text-xs text-slate-800">{t.transferId}</span> },
    {
      key: 'shops', header: 'From → to',
      render: (t) => <span className="text-xs"><span className="font-medium text-slate-800">{t.sourceLabel}</span> <span className="text-slate-400">→</span> <span className="font-medium text-slate-800">{t.destinationLabel}</span></span>,
    },
    { key: 'totalCopied', header: 'Records', align: 'right', render: (t) => num(t.totalCopied) },
    { key: 'status', header: 'Status', render: (t) => <Badge tone={STATUS[t.status]?.tone} dot>{STATUS[t.status]?.label || t.status}</Badge> },
    { key: 'startedBy', header: 'By', render: (t) => <span className="text-xs">{t.startedBy || '—'}</span> },
    { key: 'createdAt', header: 'When', render: (t) => <span className="whitespace-nowrap text-xs">{formatISTDateTime(t.createdAt)}</span> },
  ];

  return (
    <div className="space-y-5">
      <PageHeader
        icon={ArrowLeftRight}
        title="Shop Data Transfer"
        description="Copy one shop's products, customers, suppliers and history into another shop. The source shop is never changed."
        actions={<Button icon={RefreshCw} onClick={history.reload} disabled={history.loading}>Refresh</Button>}
      />

      <Card title="Choose shops" description="Copy only. Nothing is moved or deleted from the source.">
        <div className="grid gap-4 md:grid-cols-[1fr_auto_1fr] md:items-end">
          <ShopSelect label="Source shop (read only)" value={source} onChange={setSource} exclude={destination?._id} />
          <ArrowRight className="mx-auto hidden h-5 w-5 text-slate-400 md:mb-3 md:block" aria-hidden="true" />
          <ShopSelect label="Destination shop (receives copies)" value={destination} onChange={setDestination} exclude={source?._id} />
        </div>
        <div className="mt-4 flex justify-end">
          <Button variant="primary" icon={Search} loading={previewing} disabled={!source || !destination} onClick={runPreview}>Preview copy</Button>
        </div>
        {previewError && <p role="alert" className="mt-3 rounded-lg bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700">{previewError}</p>}
      </Card>

      {done && (
        <div role="status" className="flex items-start gap-2.5 rounded-xl bg-emerald-50 px-4 py-3 text-sm text-emerald-800 ring-1 ring-inset ring-emerald-200">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>Copied {num(done.totalCopied)} records ({done.transferId}). Safety backup of the destination: <span className="font-mono">{done.safetyBackupId}</span>.</span>
        </div>
      )}

      {previewing && !preview && <Card><div className="space-y-3"><Skeleton className="h-6 w-1/3" /><Skeleton className="h-40 w-full" /></div></Card>}
      {preview && <PreviewPanel preview={preview} onCopy={() => setConfirmCopy(true)} />}

      <Card title="Copy history" description="Every copy, with its safety backup. A copy can be undone until the destination shop starts using the copied data." bodyClassName="">
        <Table
          columns={columns}
          rows={history.items}
          loading={history.loading}
          error={history.error}
          onRetry={history.reload}
          page={history.page}
          pageSize={history.pageSize}
          total={history.total}
          onPageChange={history.setPage}
          onRowClick={(t) => setViewing(t._id)}
          emptyTitle="No copies yet"
          emptyDescription="Choose a source and destination shop above and preview the copy."
        />
      </Card>

      <ConfirmDialog
        isOpen={confirmCopy}
        onClose={() => setConfirmCopy(false)}
        title="Copy shop data?"
        description={preview ? `Adds ${num(preview.totalToCopy)} records to ${preview.destination.label}. ${preview.source.label} is not changed. A backup of the destination is taken first.` : ''}
        requiredText={preview?.confirmationText || 'COPY'}
        confirmLabel="Copy data"
        onConfirm={async () => {
          const transfer = await adminApiService.executeDataTransfer({ sourceUserId: source._id, destinationUserId: destination._id, confirmationText: preview.confirmationText });
          setConfirmCopy(false);
          setPreview(null);
          setDone(transfer);
          history.reload();
        }}
      />
      {viewing && <TransferDetail id={viewing} onClose={() => setViewing(null)} onChanged={history.reload} />}
    </div>
  );
}
