import React, { useCallback, useState } from 'react';
import { BadgePercent, BarChart3, CheckCircle2, CircleStop, Eye, ImageOff, Pause, Pencil, Play, Plus, RefreshCw } from 'lucide-react';
import { adminApiService } from '../../services/adminApiService';
import { formatISTDateTime, formatISTShortDate } from '../../utils/adminDateUtils';
import PageHeader from '../../components/ui/PageHeader';
import Card from '../../components/ui/Card';
import Badge from '../../components/ui/Badge';
import Button from '../../components/ui/Button';
import Table from '../../components/ui/Table';
import ConfirmDialog from '../../components/ui/ConfirmDialog';
import { FilterSelect, Toolbar } from '../../components/ui/Field';
import usePagedList from '../../hooks/usePagedList';
import AdvertisementEditor from './AdvertisementEditor';
import AdvertisementAnalytics from './AdvertisementAnalytics';
import AdPreview from './AdPreview';
import { STATUS_FILTERS, STATUS_VIEW, allowedActions, describeSchedule } from './adForm';

const errorText = (err, fallback) => err?.response?.data?.message || err?.message || fallback;

const targetSummary = (ad) => {
  if (ad.targetMode === 'ALL_SHOPS') return 'All shops';
  if (ad.targetMode === 'SHOPS') return `${ad.targetShopIds?.length || 0} chosen ${ad.targetShopIds?.length === 1 ? 'shop' : 'shops'}`;
  const labels = (ad.targets || []).map((t) => t.label);
  return labels.length > 2 ? `${labels.slice(0, 2).join('; ')} +${labels.length - 2} more` : labels.join('; ');
};

const ACTIONS = {
  activate: {
    title: 'Activate this advertisement?',
    confirmLabel: 'Activate',
    tone: 'primary',
    describe: (ad) => `Shops it targets that have VEDIXA open will see "${ad.title}" within about a minute, between the start and end dates (${ad.deliveryMode === 'SCHEDULED' ? 'at its set times' : 'once per shop'}; never within 30 minutes of another popup).`,
    call: (id) => adminApiService.activateAdvertisement(id),
    done: 'Activated.',
  },
  pause: {
    title: 'Pause this advertisement?',
    confirmLabel: 'Pause',
    tone: 'primary',
    describe: (ad) => `"${ad.title}" stops showing at once, also in the Promotions list. You can activate it again later.`,
    call: (id) => adminApiService.pauseAdvertisement(id),
    done: 'Paused.',
  },
  end: {
    title: 'End this advertisement?',
    confirmLabel: 'End advertisement',
    tone: 'danger',
    describe: (ad) => `"${ad.title}" stops showing for good and can no longer be edited or activated. Its figures stay available.`,
    call: (id) => adminApiService.endAdvertisement(id),
    done: 'Ended.',
  },
};

export default function AdvertisementsPage() {
  const fetchPage = useCallback(async (params) => {
    const data = await adminApiService.getAdvertisements(params);
    return { items: data?.items || [], pagination: { total: data?.total || 0 } };
  }, []);
  const list = usePagedList(fetchPage, { initialFilters: { status: '' }, pageSize: 20, debounced: [] });

  const [editor, setEditor] = useState(null); // { saved: ad | null, key }
  const [analyticsId, setAnalyticsId] = useState(null);
  const [preview, setPreview] = useState(null);
  const [confirm, setConfirm] = useState(null); // { action, ad }
  const [notice, setNotice] = useState('');
  const [rowError, setRowError] = useState('');

  const openEditor = async (ad) => {
    setRowError('');
    if (!ad) { setEditor({ saved: null, key: Date.now() }); return; }
    try {
      // The full record (with the chosen shops) is loaded fresh, so the form never starts from a stale row
      const full = await adminApiService.getAdvertisement(ad._id);
      setEditor({ saved: full, key: `${full._id}-${full.updatedAt}` });
    } catch (err) {
      setRowError(errorText(err, 'Could not open the advertisement.'));
    }
  };

  const iconAction = (Icon, label, onClick, tone = '') => (
    <button type="button" onClick={onClick} title={label} aria-label={label}
      className={`rounded-md p-1.5 hover:bg-slate-100 ${tone === 'danger' ? 'text-rose-500 hover:text-rose-700' : tone === 'go' ? 'text-teal-600 hover:text-teal-800' : 'text-slate-500 hover:text-slate-900'}`}
    >
      <Icon className="h-4 w-4" />
    </button>
  );

  const columns = [
    {
      key: 'title',
      header: 'Advertisement',
      render: (ad) => (
        <div className="flex w-[300px] max-w-[300px] items-center gap-3">
          {ad.image?.url
            ? <img src={adminApiService.mediaUrl(ad.image.url)} alt="" className="h-10 w-10 shrink-0 rounded-md border border-slate-200 object-cover" />
            : <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-slate-100 text-[10px] font-semibold text-slate-500" title={ad.video ? 'Video' : 'No poster or video yet'}>{ad.video ? 'Video' : <ImageOff className="h-4 w-4" aria-label="No poster or video yet" />}</span>}
          <div className="min-w-0">
            <p className="truncate font-semibold text-slate-900" title={ad.title}>{ad.title}</p>
            <p className="truncate text-xs text-slate-500">{ad.companyName}{ad.productName ? ` · ${ad.productName}` : ''}</p>
          </div>
        </div>
      ),
    },
    {
      key: 'displayStatus',
      header: 'Status and dates',
      render: (ad) => {
        const v = STATUS_VIEW[ad.displayStatus] || { label: ad.displayStatus, tone: 'neutral' };
        return (
          <div className="space-y-1 whitespace-nowrap" title={`${formatISTDateTime(ad.startAt)} to ${formatISTDateTime(ad.endAt)}`}>
            <div className="flex items-center gap-2"><Badge tone={v.tone} dot>{v.label}</Badge><span className="text-[11px] text-slate-500">Priority {ad.priority}</span></div>
            <p className="text-[11px] text-slate-500">{formatISTShortDate(ad.startAt)} – {formatISTShortDate(ad.endAt)}</p>
            <p className="max-w-[230px] truncate text-[11px] text-slate-600" data-testid="ad-delivery" title={ad.deliveryMode === 'SCHEDULED' ? describeSchedule(ad.schedule) : 'Once per shop'}>
              {ad.deliveryMode === 'SCHEDULED' && ad.schedule ? `At ${ad.schedule.slots.join(', ')} · up to ${ad.schedule.dailyLimit}/day` : 'Once per shop'}
            </p>
          </div>
        );
      },
    },
    { key: 'targets', header: 'Who sees it', render: (ad) => <span className="block max-w-[170px] truncate text-xs" title={targetSummary(ad)}>{targetSummary(ad)}</span> },
    {
      key: 'figures',
      header: 'Reach',
      align: 'right',
      render: (ad) => (
        <span className="block whitespace-nowrap text-xs" title="Counted once per shop">
          <strong className="font-semibold text-slate-900">{ad.figures.delivered}</strong> delivered
          <br /><span className="text-slate-500">{ad.figures.views} views · {ad.figures.clicks} clicks</span>
        </span>
      ),
    },
    {
      key: 'actions',
      header: '',
      align: 'right',
      render: (ad) => {
        const can = allowedActions(ad.status);
        return (
          <div className="flex items-center justify-end gap-0.5 whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
            {iconAction(Eye, 'Preview', () => setPreview(ad))}
            {iconAction(BarChart3, 'Figures', () => setAnalyticsId(ad._id))}
            {can.edit && iconAction(Pencil, 'Edit', () => openEditor(ad))}
            {can.activate && iconAction(Play, 'Activate', () => setConfirm({ action: 'activate', ad }), 'go')}
            {can.pause && iconAction(Pause, 'Pause', () => setConfirm({ action: 'pause', ad }))}
            {can.end && iconAction(CircleStop, 'End', () => setConfirm({ action: 'end', ad }), 'danger')}
          </div>
        );
      },
    },
  ];

  const act = confirm ? ACTIONS[confirm.action] : null;

  return (
    <div className="space-y-5">
      <PageHeader
        icon={BadgePercent}
        title="Advertisements"
        description="Paid promotions shown to registered shops as popups (once per shop or at set times; never two within 30 minutes) and in the bell's Promotions tab."
        actions={(
          <>
            <Button icon={RefreshCw} onClick={list.reload}>Refresh</Button>
            <Button variant="primary" icon={Plus} onClick={() => openEditor(null)}>New advertisement</Button>
          </>
        )}
      />

      {notice && (
        <div className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800" role="status">
          <CheckCircle2 className="h-4 w-4" aria-hidden="true" /> {notice}
        </div>
      )}
      {rowError && <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700" role="alert">{rowError}</div>}

      <Card bodyClassName="">
        <Toolbar>
          <FilterSelect label="Status" value={list.filters.status} onChange={(v) => list.setFilter('status', v)} options={STATUS_FILTERS} />
        </Toolbar>
        <Table
          columns={columns}
          rows={list.items}
          loading={list.loading}
          error={list.error}
          onRetry={list.reload}
          emptyTitle="No advertisements yet"
          emptyDescription="Create one with New advertisement. It is saved as a draft until you activate it."
          page={list.page}
          pageSize={list.pageSize}
          total={list.total}
          onPageChange={list.setPage}
        />
      </Card>

      {editor && (
        <AdvertisementEditor
          key={editor.key}
          isOpen
          saved={editor.saved}
          onClose={() => setEditor(null)}
          onSaved={(ad, how) => {
            setEditor(null);
            setNotice(how === 'created' ? `"${ad.title}" was saved as a draft. Activate it when it is ready.` : `"${ad.title}" was saved.`);
            list.reload();
          }}
        />
      )}

      {analyticsId && <AdvertisementAnalytics adId={analyticsId} onClose={() => setAnalyticsId(null)} />}

      {preview && (
        <AdPreview
          ad={{ ...preview, imageUrl: preview.image?.url || '', videoUrl: preview.video?.url || '' }}
          mediaUrl={adminApiService.mediaUrl}
          onClose={() => setPreview(null)}
        />
      )}

      <ConfirmDialog
        isOpen={Boolean(confirm)}
        onClose={() => setConfirm(null)}
        title={act?.title}
        description={confirm ? act.describe(confirm.ad) : ''}
        confirmLabel={act?.confirmLabel}
        tone={act?.tone}
        onConfirm={async () => {
          const result = await act.call(confirm.ad._id);
          const extra = confirm.action === 'activate' && result?.targetedShopsAtActivation ? ` ${result.targetedShopsAtActivation} shops targeted.` : '';
          setNotice(`"${confirm.ad.title}": ${act.done}${extra}`);
          setConfirm(null);
          list.reload();
        }}
      />
    </div>
  );
}
