import React, { useEffect, useState } from 'react';
import { Eye, MousePointerClick, Send, Store } from 'lucide-react';
import Modal from '../../components/ui/Modal';
import StatCard from '../../components/ui/StatCard';
import Badge from '../../components/ui/Badge';
import Table from '../../components/ui/Table';
import ErrorState from '../../components/ui/ErrorState';
import { adminApiService } from '../../services/adminApiService';
import { formatISTDateTime } from '../../utils/adminDateUtils';
import { STATUS_VIEW, share } from './adForm';

const errorText = (err, fallback) => err?.response?.data?.message || err?.message || fallback;

const HISTORY_LABELS = { CREATED: 'Created', EDITED: 'Edited', ACTIVATED: 'Activated', PAUSED: 'Paused', ENDED: 'Ended' };

/** One campaign's figures. Every number is counted once per shop on the server. */
export default function AdvertisementAnalytics({ adId, onClose }) {
  const [state, setState] = useState({ loading: true, error: '', data: null });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    adminApiService.getAdvertisementAnalytics(adId)
      .then((data) => { if (alive) setState({ loading: false, error: '', data }); })
      .catch((err) => { if (alive) setState({ loading: false, error: errorText(err, 'Could not load the figures.'), data: null }); });
    return () => { alive = false; };
  }, [adId, attempt]);

  const d = state.data;
  const status = d ? STATUS_VIEW[d.displayStatus] || { label: d.displayStatus, tone: 'neutral' } : null;

  return (
    <Modal isOpen onClose={onClose} size="xl" title={d ? `Figures: ${d.title}` : 'Figures'}
      description={d ? `${formatISTDateTime(d.startAt)} to ${formatISTDateTime(d.endAt)}` : undefined}
    >
      {state.error ? <ErrorState message={state.error} onRetry={() => { setState({ loading: true, error: '', data: null }); setAttempt((n) => n + 1); }} /> : (
        <div className="space-y-4" data-testid="ad-analytics">
          {status && <Badge tone={status.tone} dot>{status.label}</Badge>}
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <StatCard label="Targeted shops" icon={Store} loading={state.loading} value={d?.targetedNow ?? 0}
              hint={d ? `${d.targetedWithRunningPlan} with a running plan${d.targetedAtActivation ? ` · ${d.targetedAtActivation} at activation` : ''}` : ''} />
            <StatCard label="Delivered" icon={Send} tone="blue" loading={state.loading} value={d?.delivered ?? 0}
              hint={d ? `Popup given to ${d.popupsGiven} shops` : ''} />
            <StatCard label="Unique views" icon={Eye} tone="amber" loading={state.loading} value={d ? share(d.uniqueViews, d.delivered) : 0}
              hint={d ? `${d.dismissed} closed the popup` : ''} />
            <StatCard label="Unique View Details clicks" icon={MousePointerClick} tone="rose" loading={state.loading} value={d ? share(d.uniqueClicks, d.uniqueViews) : 0}
              hint="Share of shops that viewed it" />
          </div>

          <div className="rounded-xl border border-slate-200">
            <p className="border-b border-slate-100 px-4 py-2.5 text-xs font-semibold text-slate-700">By district</p>
            <Table
              loading={state.loading}
              rows={d?.byDistrict || []}
              rowKey={(r) => r.district || '(none)'}
              emptyTitle="Not delivered to any shop yet"
              columns={[
                { key: 'district', header: 'District', render: (r) => r.district ? r.district.replace(/\b\p{L}/gu, (c) => c.toUpperCase()) : <span className="text-slate-400">Not saved</span> },
                { key: 'delivered', header: 'Delivered', align: 'right' },
                { key: 'views', header: 'Views', align: 'right' },
                { key: 'clicks', header: 'Clicks', align: 'right' },
              ]}
            />
          </div>

          {d?.history?.length > 0 && (
            <div className="rounded-xl border border-slate-200">
              <p className="border-b border-slate-100 px-4 py-2.5 text-xs font-semibold text-slate-700">History</p>
              <ol className="divide-y divide-slate-100 text-xs">
                {[...d.history].reverse().map((h, i) => (
                  <li key={`${h.at}-${i}`} className="flex flex-wrap items-center gap-2 px-4 py-2">
                    <span className="font-semibold text-slate-800">{HISTORY_LABELS[h.action] || h.action}</span>
                    {h.note && <span className="text-slate-500">({h.note})</span>}
                    <span className="text-slate-500">by {h.adminName || 'an admin'}</span>
                    <span className="ml-auto font-mono text-[11px] text-slate-400">{formatISTDateTime(h.at)}</span>
                  </li>
                ))}
              </ol>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
