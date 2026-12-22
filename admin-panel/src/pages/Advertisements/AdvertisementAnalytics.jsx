import React, { useEffect, useState } from 'react';
import { Eye, MousePointerClick, Send, Store } from 'lucide-react';
import Modal from '../../components/ui/Modal';
import StatCard from '../../components/ui/StatCard';
import Badge from '../../components/ui/Badge';
import Table from '../../components/ui/Table';
import ErrorState from '../../components/ui/ErrorState';
import { adminApiService } from '../../services/adminApiService';
import { formatISTDateTime } from '../../utils/adminDateUtils';
import { MISSED_REASONS, STATUS_VIEW, describeSchedule, share } from './adForm';

const errorText = (err, fallback) => err?.response?.data?.message || err?.message || fallback;

const MISSED_TITLES = { GAP: 'Missed: 30-minute gap', SHOP_BUSY: 'Missed: shop busy', DAILY_LIMIT: 'Missed: daily limit reached' };

/** Scheduled campaigns: what happened at each daily time, and why times were missed. */
function ScheduledTimes({ schedule, figures }) {
  const t = figures.totals;
  const tiles = [
    { label: 'Popups given', value: t.shown },
    { label: 'Seen', value: t.viewed },
    { label: 'View Details clicks', value: t.clicked },
    { label: 'Closed', value: t.dismissed },
  ];
  const missedTotal = figures.missedByReason.reduce((n, m) => n + m.count, 0);
  return (
    <div className="rounded-xl border border-slate-200" data-testid="scheduled-times">
      <div className="border-b border-slate-100 px-4 py-2.5">
        <p className="text-xs font-semibold text-slate-700">Scheduled times</p>
        <p className="mt-0.5 text-[11px] text-slate-600">{describeSchedule(schedule)}</p>
      </div>
      <div className="grid grid-cols-2 gap-px bg-slate-100 sm:grid-cols-4">
        {tiles.map((x) => (
          <div key={x.label} className="bg-white px-4 py-2.5">
            <p className="text-[11px] text-slate-600">{x.label}</p>
            <p className="text-lg font-semibold text-slate-900">{x.value}</p>
          </div>
        ))}
      </div>
      <div className="space-y-1.5 border-t border-slate-100 px-4 py-3 text-xs" data-testid="missed-reasons">
        <p className="font-semibold text-slate-700">Missed times: {missedTotal}</p>
        <ul className="space-y-1">
          {figures.missedByReason.map((m) => (
            <li key={m.reason} className="flex items-start gap-2">
              <span className="w-8 shrink-0 text-right font-semibold tabular-nums text-slate-900">{m.count}</span>
              <span><span className="font-semibold text-slate-800">{MISSED_TITLES[m.reason] || m.reason}.</span> <span className="text-slate-600">{MISSED_REASONS[m.reason] || ''}.</span></span>
            </li>
          ))}
          <li className="flex items-start gap-2">
            <span className="w-8 shrink-0 text-right font-semibold tabular-nums text-slate-900">{t.offeredNotSeen}</span>
            <span><span className="font-semibold text-slate-800">Given but never on screen.</span> <span className="text-slate-600">The popup was given, but the shop left or the poster did not load before the time window closed.</span></span>
          </li>
          <li className="flex items-start gap-2">
            <span className="w-8 shrink-0 text-right font-semibold tabular-nums text-slate-900">{t.waiting}</span>
            <span><span className="font-semibold text-slate-800">Waiting now.</span> <span className="text-slate-600">The time window is still open; the popup comes when the shop is free and 30 minutes have passed.</span></span>
          </li>
        </ul>
        <p className="text-[11px] text-slate-500">Shops that did not open VEDIXA during a time window are not counted.</p>
      </div>
      <div className="border-t border-slate-100">
        <Table
          rows={figures.byTime}
          rowKey={(r) => `${r.date}@${r.slot}`}
          emptyTitle="No scheduled time has come yet"
          columns={[
            { key: 'date', header: 'Date', render: (r) => r.date },
            { key: 'slot', header: 'Time', render: (r) => <span className="font-mono">{r.slot}</span> },
            { key: 'shown', header: 'Given', align: 'right' },
            { key: 'viewed', header: 'Seen', align: 'right' },
            { key: 'clicked', header: 'Clicks', align: 'right' },
            { key: 'missedGap', header: 'Gap', align: 'right' },
            { key: 'missedShopBusy', header: 'Busy', align: 'right' },
            { key: 'missedDailyLimit', header: 'Limit', align: 'right' },
            { key: 'waiting', header: 'Waiting', align: 'right' },
          ]}
        />
      </div>
    </div>
  );
}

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

          {d?.deliveryMode === 'SCHEDULED' && d.scheduledTimes && <ScheduledTimes schedule={d.schedule} figures={d.scheduledTimes} />}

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
