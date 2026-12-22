import React, { useCallback, useEffect, useState } from 'react';
import { ArrowLeft, ArrowRight, CheckCircle2, AlertTriangle, RotateCcw, Info, ShieldCheck } from 'lucide-react';
import Modal from '../../components/ui/Modal';
import Button from '../../components/ui/Button';
import Badge from '../../components/ui/Badge';
import ShopSearchPicker, { ShopCard } from '../../components/ShopSearchPicker';
import { adminApiService } from '../../services/adminApiService';
import { formatISTDateTime } from '../../utils/adminDateUtils';

const errorText = (err, fallback) => err?.response?.data?.message || err?.message || fallback;
const num = (n) => Number(n || 0).toLocaleString('en-IN');

const TOTALS = [
  { key: 'inBackup', label: 'In the backup', tone: 'text-slate-900' },
  { key: 'existing', label: 'Already present', tone: 'text-slate-600' },
  { key: 'toAdd', label: 'Missing: will be added', tone: 'text-teal-700' },
  { key: 'conflicts', label: 'Conflicts: skipped', tone: 'text-rose-700' },
  { key: 'unresolved', label: 'Unresolved links: skipped', tone: 'text-amber-700' },
  { key: 'skipped', label: 'Not needed: skipped', tone: 'text-slate-500' },
];

function TotalsGrid({ totals, addedLabel }) {
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
      {TOTALS.map((t) => (
        <div key={t.key} className="rounded-lg border border-slate-200 px-3 py-2">
          <p className="text-[11px] text-slate-500">{t.key === 'toAdd' && addedLabel ? addedLabel : t.label}</p>
          <p className={`text-lg font-bold tabular-nums ${t.tone}`}>{num(totals?.[t.key])}</p>
        </div>
      ))}
    </div>
  );
}

function CollectionTable({ collections, addedHeader = 'To add' }) {
  return (
    <div className="overflow-x-auto rounded-lg border border-slate-200">
      <table className="w-full text-left text-sm" data-testid="restore-comparison">
        <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
          <tr>
            <th className="px-3 py-2">Data</th>
            <th className="px-3 py-2 text-right">In backup</th>
            <th className="px-3 py-2 text-right">Already present</th>
            <th className="px-3 py-2 text-right">{addedHeader}</th>
            <th className="px-3 py-2 text-right">Conflicts</th>
            <th className="px-3 py-2 text-right">Unresolved</th>
            <th className="px-3 py-2 text-right">Skipped</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {collections.map((c) => (
            <tr key={c.collection}>
              <td className="px-3 py-1.5 font-medium text-slate-800">{c.label}</td>
              <td className="px-3 py-1.5 text-right tabular-nums">{num(c.totalInBackup)}</td>
              <td className="px-3 py-1.5 text-right tabular-nums text-slate-600">{num(c.existing)}</td>
              <td className={`px-3 py-1.5 text-right tabular-nums font-semibold ${c.toAdd ? 'text-teal-700' : 'text-slate-400'}`}>{num(c.toAdd)}</td>
              <td className={`px-3 py-1.5 text-right tabular-nums ${c.conflicts ? 'font-semibold text-rose-700' : 'text-slate-400'}`}>{num(c.conflicts)}</td>
              <td className={`px-3 py-1.5 text-right tabular-nums ${c.unresolved ? 'font-semibold text-amber-700' : 'text-slate-400'}`}>{num(c.unresolved)}</td>
              <td className="px-3 py-1.5 text-right tabular-nums text-slate-400">{num(c.skipped)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function IssueList({ title, detail, tone, help }) {
  if (!detail?.total) return null;
  const border = tone === 'danger' ? 'border-rose-200' : 'border-amber-200';
  return (
    <details className={`rounded-lg border ${border}`} open={detail.total <= 5}>
      <summary className="cursor-pointer px-3 py-2 text-sm font-semibold text-slate-800">
        {title} <Badge tone={tone}>{num(detail.total)}</Badge>
        <span className="ml-2 text-xs font-normal text-slate-500">{help}</span>
      </summary>
      <ul className="max-h-56 divide-y divide-slate-100 overflow-y-auto border-t border-slate-100 text-xs">
        {detail.items.map((i, n) => (
          <li key={`${i.collection}-${n}`} className="px-3 py-1.5">
            <span className="font-semibold text-slate-700">{i.label}:</span> {i.record}
            <span className="block text-slate-500">{i.reason}{i.destination ? ` (in the shop: ${i.destination})` : ''}</span>
          </li>
        ))}
        {detail.total > detail.items.length && <li className="px-3 py-1.5 text-slate-400">…and {num(detail.total - detail.items.length)} more</li>}
      </ul>
    </details>
  );
}

function Adjustments({ adjustments }) {
  if (!adjustments) return null;
  const lines = [];
  if (adjustments.batchStock?.length) lines.push(`Stock of ${adjustments.batchStock.length} existing batch${adjustments.batchStock.length === 1 ? '' : 'es'} follows the restored stock movements: ${adjustments.batchStock.slice(0, 4).map((b) => `${b.label} ${b.before} → ${b.after}`).join('; ')}${adjustments.batchStock.length > 4 ? '; …' : ''}.`);
  if (adjustments.addedBatchStockCorrected) lines.push(`${adjustments.addedBatchStockCorrected} added batch${adjustments.addedBatchStockCorrected === 1 ? ' has its' : 'es have their'} stock reduced by movements that are skipped, so stock matches the movements present.`);
  if (adjustments.numberSeriesRaised?.length) lines.push(`Invoice number series raised so new bills do not reuse restored numbers: ${adjustments.numberSeriesRaised.map((c) => `${c.label} ${c.from} → ${c.to}`).join('; ')}.`);
  const renumbered = Array.isArray(adjustments.renumberedReturns) ? adjustments.renumberedReturns : [];
  if (renumbered.length) lines.push(`${renumbered.length} purchase return${renumbered.length === 1 ? ' gets a' : 's get a'} new number because the original is already used: ${renumbered.slice(0, 4).map((r) => `${r.from} → ${r.to}`).join('; ')}${renumbered.length > 4 ? '; …' : ''}.`);
  if (adjustments.referencesAlreadyMissing) lines.push(`${adjustments.referencesAlreadyMissing} link${adjustments.referencesAlreadyMissing === 1 ? '' : 's'} already pointed at a deleted record when the backup was made; they are kept as they were.`);
  if (!lines.length) return null;
  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700">
      <p className="mb-1 font-semibold">Figures kept in line with the added records</p>
      <ul className="ml-4 list-disc space-y-0.5">{lines.map((l) => <li key={l}>{l}</li>)}</ul>
      <p className="mt-1 text-slate-500">Customer and supplier balances of the destination are recalculated after the restore.</p>
    </div>
  );
}

/**
 * Restores one shop from a backup into an existing shop, adding only what is missing. The comparison is computed
 * by the server from the backup and the destination's live data; the restore runs only after the admin types
 * RESTORE, and only if the destination still matches the comparison.
 */
export default function ShopRestoreWizard({ backup, onClose, onDone }) {
  const isShopBackup = backup?.scope === 'SHOP' || backup?.backupType === 'SHOP';
  const [source, setSource] = useState(null);
  const [destination, setDestination] = useState(null);
  const [pickingDestination, setPickingDestination] = useState(false);
  const [plan, setPlan] = useState(null);
  const [loading, setLoading] = useState(false);
  const [running, setRunning] = useState(false);
  const [typed, setTyped] = useState('');
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  const search = useCallback((q) => adminApiService.searchBackupShops(q), []);

  // A shop backup names its shop: start with that shop as the source and the destination
  useEffect(() => {
    let live = true;
    setSource(null); setDestination(null); setPlan(null); setResult(null); setTyped(''); setError(''); setPickingDestination(false);
    if (!backup || !isShopBackup || !backup.targetUserId) return undefined;
    const fallback = { shopId: backup.targetUserId, shopName: backup.targetShopName || 'Shop in this backup', ownerName: '', subscriptionStatus: '' };
    adminApiService.searchBackupShops(backup.targetUserId, { limit: 1 })
      .then((data) => {
        if (!live) return;
        const found = (data?.items || []).find((s) => s.shopId === backup.targetUserId);
        setSource(found || fallback);
        if (found) setDestination(found); else setPickingDestination(true);
      })
      .catch(() => { if (live) { setSource(fallback); setPickingDestination(true); } });
    return () => { live = false; };
  }, [backup, isShopBackup]);

  const compare = async () => {
    setLoading(true); setError(''); setPlan(null); setTyped('');
    try {
      setPlan(await adminApiService.previewShopRestore(backup.backupId, { sourceShopId: source.shopId, destinationShopId: destination.shopId }));
    } catch (err) {
      setError(errorText(err, 'The comparison could not be made.'));
    } finally {
      setLoading(false);
    }
  };

  const execute = async () => {
    setRunning(true); setError('');
    try {
      const res = await adminApiService.executeShopRestore(backup.backupId, {
        sourceShopId: source.shopId, destinationShopId: destination.shopId, confirmationText: typed.trim(), planHash: plan.planHash,
      });
      setResult(res);
      onDone?.(res);
    } catch (err) {
      setError(errorText(err, 'The restore failed.'));
      if (err?.response?.status === 409) setPlan(null); // stale comparison: make the admin compare again
    } finally {
      setRunning(false);
    }
  };

  const close = () => { if (!running) onClose(); };
  const step = result ? 'done' : plan ? 'compare' : 'choose';
  const sameShop = source && destination && source.shopId === destination.shopId;

  const footer = step === 'choose' ? (
    <>
      <Button onClick={close}>Cancel</Button>
      <Button variant="primary" icon={ArrowRight} onClick={compare} loading={loading} disabled={!source || !destination}>Compare with the shop</Button>
    </>
  ) : step === 'compare' ? (
    <>
      <Button icon={ArrowLeft} onClick={() => { setPlan(null); setTyped(''); setError(''); }} disabled={running}>Back</Button>
      <Button variant="danger" icon={RotateCcw} onClick={execute} loading={running} disabled={!plan.canRestore || typed.trim() !== plan.confirmationText}>
        Add {num(plan.totals.toAdd)} missing records
      </Button>
    </>
  ) : (
    <Button variant="primary" onClick={close}>Done</Button>
  );

  return (
    <Modal
      isOpen={Boolean(backup)}
      onClose={close}
      busy={running}
      size="xl"
      title="Restore missing records"
      description={`From backup ${backup?.backupId || ''}${backup?.createdAt ? ` (${formatISTDateTime(backup.createdAt)})` : ''}. Only records the shop does not have are added; nothing in the shop is changed or deleted.`}
      footer={footer}
    >
      <div className="space-y-4">
        {error && (
          <p role="alert" className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> {error}
          </p>
        )}

        {step === 'choose' && (
          <>
            <section>
              <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500">1. Shop in the backup</h3>
              {isShopBackup
                ? (source ? <ShopCard shop={source} /> : <p className="text-sm text-slate-500">Loading…</p>)
                : <ShopSearchPicker label="Which shop of this full backup?" search={search} selected={source} onSelect={(s) => { setSource(s); if (!destination) setDestination(s); }} onClear={() => setSource(null)} />}
            </section>
            <section>
              <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500">2. Add the missing records to</h3>
              {destination && !pickingDestination ? (
                <ShopCard shop={destination} onClear={() => { setPickingDestination(true); setDestination(null); }} clearLabel="Choose another shop" tone={sameShop ? 'teal' : 'amber'}>
                  <p className="mt-1.5 text-[11px] text-slate-600">
                    {sameShop
                      ? "The backup's own shop: lost records come back with their original IDs."
                      : "A different shop: records get new IDs, and the backup shop's account, plan and settings are not copied."}
                  </p>
                </ShopCard>
              ) : (
                <ShopSearchPicker label="Destination shop" search={search} selected={null} onSelect={(s) => { setDestination(s); setPickingDestination(false); }} />
              )}
            </section>
            <p className="flex items-start gap-1.5 text-xs text-slate-500">
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              The next step compares every record and shows what is already there, what is missing, and what cannot be added safely. Nothing is written until you confirm.
            </p>
          </>
        )}

        {step === 'compare' && (
          <>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div><p className="mb-1 text-[11px] font-semibold uppercase text-slate-500">From backup shop</p><ShopCard shop={source} /></div>
              <div><p className="mb-1 text-[11px] font-semibold uppercase text-slate-500">Into</p><ShopCard shop={destination} tone={plan.sameShop ? 'teal' : 'amber'} /></div>
            </div>
            <TotalsGrid totals={plan.totals} />
            <CollectionTable collections={plan.collections} />
            <IssueList title="Conflicts" tone="danger" detail={plan.conflicts} help="A record the shop already has in a different form. It is not overwritten and not added." />
            <IssueList title="Unresolved links" tone="warning" detail={plan.unresolved} help="Records that need a record that cannot be added. They are skipped so no broken links are created." />
            {plan.skippedReasons?.length > 0 && (
              <div className="text-xs text-slate-600">
                <p className="font-semibold text-slate-700">Skipped because they are not needed</p>
                <ul className="ml-4 list-disc">{plan.skippedReasons.map((s) => <li key={s.reason}>{s.reason} ({num(s.count)})</li>)}</ul>
              </div>
            )}
            <Adjustments adjustments={plan.adjustments} />
            {plan.canRestore ? (
              <div className="rounded-lg border border-rose-200 bg-rose-50/60 p-3">
                <p className="text-sm text-slate-800">
                  A safety backup of <strong>{destination.shopName || destination.ownerName}</strong> is taken first. Then {num(plan.totals.toAdd)} missing records are added.
                  Type <strong className="font-mono">{plan.confirmationText}</strong> to confirm.
                </p>
                <input
                  value={typed}
                  onChange={(e) => setTyped(e.target.value)}
                  aria-label="Type RESTORE to confirm"
                  autoComplete="off"
                  className="mt-2 w-48 rounded-lg border border-slate-300 px-3 py-1.5 font-mono text-sm focus:border-rose-500 focus:outline-none focus:ring-2 focus:ring-rose-500/20"
                />
              </div>
            ) : (
              <p className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
                <CheckCircle2 className="h-4 w-4" /> Nothing is missing: the shop already has every record of this backup that can be added.
              </p>
            )}
          </>
        )}

        {step === 'done' && (
          <div className="space-y-3" data-testid="restore-summary">
            <p className={`flex items-center gap-2 text-sm font-semibold ${result.warning ? 'text-amber-700' : 'text-emerald-700'}`}>
              {result.warning ? <AlertTriangle className="h-5 w-5" /> : <CheckCircle2 className="h-5 w-5" />}
              {result.status === 'COMPLETED' ? `${num(result.totals.toAdd)} missing records added to ${destination.shopName || destination.ownerName}` : `Restore ${result.status}`}
            </p>
            {result.warning && <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">{result.warning}</p>}
            <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
              <div><dt className="text-xs text-slate-500">Restore ID</dt><dd className="font-mono text-xs">{result.restoreId}</dd></div>
              <div><dt className="text-xs text-slate-500">Safety backup</dt><dd className="font-mono text-xs">{result.safetyBackupId}</dd></div>
              <div><dt className="text-xs text-slate-500">Written as</dt><dd className="text-xs">{result.usedTransaction ? <Badge tone="success" dot><ShieldCheck className="h-3 w-3" /> One transaction</Badge> : 'Batches, undone on error'}</dd></div>
              <div><dt className="text-xs text-slate-500">Balances recalculated</dt><dd className="text-xs">{num(result.balancesRecalculated?.customers)} customers, {num(result.balancesRecalculated?.suppliers)} suppliers</dd></div>
            </dl>
            <TotalsGrid totals={result.totals} addedLabel="Added" />
            <CollectionTable collections={result.collections} addedHeader="Added" />
            <IssueList title="Conflicts left as they were" tone="danger" detail={result.conflicts} help="Not added and not overwritten." />
            <IssueList title="Unresolved links left out" tone="warning" detail={result.unresolved} help="Not added." />
            <Adjustments adjustments={result.adjustments} />
          </div>
        )}
      </div>
    </Modal>
  );
}
