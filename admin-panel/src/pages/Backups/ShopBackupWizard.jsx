import React, { useCallback, useState } from 'react';
import { Store, ShieldCheck, ArrowLeft, DatabaseBackup, CheckCircle2, AlertTriangle, Info } from 'lucide-react';
import Modal from '../../components/ui/Modal';
import Button from '../../components/ui/Button';
import Badge from '../../components/ui/Badge';
import ShopSearchPicker, { ShopCard } from '../../components/ShopSearchPicker';
import { adminApiService } from '../../services/adminApiService';
import { formatISTDateTime } from '../../utils/adminDateUtils';

const errorText = (err, fallback) => err?.response?.data?.message || err?.message || fallback;
const num = (n) => Number(n || 0).toLocaleString('en-IN');

/**
 * Back up one shop: find the shop, see what the backup will hold (counted from the live data), confirm, and see
 * the verified result. Nothing in the live database changes.
 */
export default function ShopBackupWizard({ isOpen, onClose, onCreated }) {
  const [shop, setShop] = useState(null);
  const [preview, setPreview] = useState(null);
  const [loading, setLoading] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  const [showExcluded, setShowExcluded] = useState(false);

  const search = useCallback((q) => adminApiService.searchBackupShops(q), []);
  const reset = () => { setShop(null); setPreview(null); setError(''); setResult(null); setShowExcluded(false); };
  const close = () => { if (running) return; reset(); onClose(); };

  const choose = async (s) => {
    setShop(s);
    setPreview(null);
    setError('');
    setLoading(true);
    try {
      setPreview(await adminApiService.previewShopBackup(s.shopId));
    } catch (err) {
      setError(errorText(err, 'The records could not be counted.'));
    } finally {
      setLoading(false);
    }
  };

  const run = async () => {
    setRunning(true);
    setError('');
    try {
      const meta = await adminApiService.createShopBackup(shop.shopId);
      setResult(meta);
      onCreated?.(meta);
    } catch (err) {
      setError(errorText(err, 'The backup failed.'));
    } finally {
      setRunning(false);
    }
  };

  const step = result ? 'done' : preview ? 'preview' : 'pick';
  const rows = (preview?.collections || []).filter((c) => c.found > 0 || c.collection === 'users');
  const emptyCount = (preview?.collections || []).length - rows.length;

  const footer = step === 'pick' ? (
    <Button onClick={close}>Cancel</Button>
  ) : step === 'preview' ? (
    <>
      <Button icon={ArrowLeft} onClick={() => { setPreview(null); setShop(null); }} disabled={running}>Choose another shop</Button>
      <Button variant="primary" icon={DatabaseBackup} onClick={run} loading={running} disabled={!preview?.totalRecords}>
        Back up these {num(preview?.totalRecords)} records
      </Button>
    </>
  ) : (
    <Button variant="primary" onClick={close}>Done</Button>
  );

  return (
    <Modal isOpen={isOpen} onClose={close} busy={running} size="xl" title="Back up one shop" description="Copies only this shop's records into the backup database, checks every chunk, and changes nothing in the live data." footer={footer}>
      <div className="space-y-4">
        {error && (
          <p role="alert" className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> {error}
          </p>
        )}

        {step === 'pick' && (
          <ShopSearchPicker label="Shop" search={search} selected={null} onSelect={choose} autoFocus />
        )}

        {shop && step !== 'pick' && <ShopCard shop={shop} />}
        {shop && loading && <p className="text-sm text-slate-500">Counting this shop's records…</p>}

        {step === 'preview' && (
          <>
            <div className="overflow-x-auto rounded-lg border border-slate-200">
              <table className="w-full text-left text-sm" data-testid="backup-preview">
                <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  <tr>
                    <th className="px-3 py-2">Data</th>
                    <th className="px-3 py-2 text-right">Found</th>
                    <th className="px-3 py-2 text-right">In the backup</th>
                    <th className="px-3 py-2 text-right">Left out</th>
                    <th className="px-3 py-2">Note</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {rows.map((c) => (
                    <tr key={c.collection}>
                      <td className="px-3 py-1.5 font-medium text-slate-800">{c.label}</td>
                      <td className="px-3 py-1.5 text-right tabular-nums">{num(c.found)}</td>
                      <td className="px-3 py-1.5 text-right tabular-nums font-semibold text-teal-700">{num(c.eligible)}</td>
                      <td className="px-3 py-1.5 text-right tabular-nums text-slate-500">{num(c.excluded)}</td>
                      <td className="px-3 py-1.5 text-xs text-slate-500">{c.note}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot className="border-t border-slate-200 bg-slate-50 font-semibold">
                  <tr>
                    <td className="px-3 py-2">Total</td>
                    <td className="px-3 py-2 text-right tabular-nums">{num(preview.totalRecords + preview.totalExcluded)}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-teal-700">{num(preview.totalRecords)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{num(preview.totalExcluded)}</td>
                    <td className="px-3 py-2 text-xs font-normal text-slate-500">Counted {formatISTDateTime(preview.countedAt)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
            <div className="space-y-1 text-xs text-slate-500">
              {emptyCount > 0 && <p>{emptyCount} other kinds of shop data have no records for this shop and are not listed.</p>}
              <p className="flex items-start gap-1.5"><Info className="mt-0.5 h-3.5 w-3.5 shrink-0" /> Records keep their original IDs and links. If the shop adds records before the backup starts, the backup includes them and the result shows the final count.</p>
              <button type="button" onClick={() => setShowExcluded((v) => !v)} className="font-semibold text-teal-700 hover:underline">
                {showExcluded ? 'Hide' : 'Show'} data that a shop backup never holds ({preview.notIncluded.length})
              </button>
              {showExcluded && (
                <ul className="ml-4 list-disc">
                  {preview.notIncluded.map((c) => <li key={c.collection}><span className="text-slate-700">{c.label}</span>: {c.reason}</li>)}
                </ul>
              )}
            </div>
          </>
        )}

        {step === 'done' && (
          <div className="space-y-3" data-testid="backup-result">
            <p className="flex items-center gap-2 text-sm font-semibold text-emerald-700"><CheckCircle2 className="h-5 w-5" /> Backup created</p>
            <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
              <div><dt className="text-xs text-slate-500">Backup ID</dt><dd className="font-mono text-xs">{result.backupId}</dd></div>
              <div><dt className="text-xs text-slate-500">Records</dt><dd className="font-semibold">{num(result.totalRecordsCount)}</dd></div>
              <div><dt className="text-xs text-slate-500">Size</dt><dd>{result.sizeFormatted}</dd></div>
              <div>
                <dt className="text-xs text-slate-500">Checksum check</dt>
                <dd>{result.verification?.status === 'PASSED' ? <Badge tone="success" dot><ShieldCheck className="h-3 w-3" /> Passed</Badge> : <Badge tone="danger">{result.verification?.status || 'Not checked'}</Badge>}</dd>
              </div>
            </dl>
            {preview && result.totalRecordsCount !== preview.totalRecords && (
              <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                The preview counted {num(preview.totalRecords)} records; the backup holds {num(result.totalRecordsCount)} because the shop's data changed in between.
              </p>
            )}
          </div>
        )}

        {step === 'pick' && (
          <p className="flex items-start gap-1.5 text-xs text-slate-500"><Store className="mt-0.5 h-3.5 w-3.5 shrink-0" /> Search by shop name, owner name, mobile number, e-mail or shop ID. Partial text and any letter case work.</p>
        )}
      </div>
    </Modal>
  );
}
