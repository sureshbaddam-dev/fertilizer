import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { TicketPercent, Plus, Pencil, Power, RefreshCw, Eye } from 'lucide-react';
import { adminApiService } from '../../services/adminApiService';
import { formatISTDate, formatISTDateTime } from '../../utils/adminDateUtils';
import PageHeader from '../../components/ui/PageHeader';
import Card from '../../components/ui/Card';
import Badge from '../../components/ui/Badge';
import Button from '../../components/ui/Button';
import Table from '../../components/ui/Table';
import Modal from '../../components/ui/Modal';
import ConfirmDialog from '../../components/ui/ConfirmDialog';
import StatCard from '../../components/ui/StatCard';
import ErrorState from '../../components/ui/ErrorState';
import { Field, SearchInput, FilterSelect, Toolbar, inputClass } from '../../components/ui/Field';
import usePagedList from '../../hooks/usePagedList';
import {
  COUPON_STATES, STATUS_FILTERS, TYPE_FILTERS, ORDER_STATUS, EMPTY_FORM,
  describeDiscount, describeUsage, couponToForm, formToPayload, validateForm, previewDiscount, formatRupees,
} from './couponView';

const apiError = (err, fallback) => err?.response?.data?.message || err?.message || fallback;
const SORTS = { code: 'code', usedCount: 'usedCount', validUntil: 'validUntil', createdAt: 'createdAt' };

export default function CouponsPage() {
  const [plans, setPlans] = useState([]);
  const [editing, setEditing] = useState(null); // null | 'new' | coupon
  const [viewing, setViewing] = useState(null);
  const [toggling, setToggling] = useState(null);

  const fetchPage = useCallback(
    (params) => adminApiService.getCoupons(params).then((d) => ({ items: d?.coupons || [], pagination: d?.pagination })),
    []
  );
  const list = usePagedList(fetchPage, { initialFilters: { search: '', status: '', type: '', sort: 'createdAt', order: 'desc' } });
  const sort = { key: list.filters.sort, direction: list.filters.order };
  const changeSort = (next) => {
    const s = next && SORTS[next.key] ? next : { key: 'createdAt', direction: 'desc' };
    list.setFilter('sort', s.key);
    list.setFilter('order', s.direction);
  };

  useEffect(() => {
    adminApiService.getSubscriptionSettings()
      .then((s) => setPlans((s?.durations || []).map((d) => ({ code: d.code, label: d.label, price: Number(d.offerPrice) > 0 && Number(d.offerPrice) < Number(d.amount) ? Number(d.offerPrice) : Number(d.amount), isEnabled: d.isEnabled !== false }))))
      .catch(() => setPlans([]));
  }, []);

  const columns = useMemo(() => [
    {
      key: 'code', header: 'Code', sortable: true,
      render: (c) => (
        <div className="min-w-0">
          <p className="font-mono text-sm font-semibold text-slate-900">{c.code}</p>
          {c.description && <p className="max-w-[16rem] truncate text-xs text-slate-500">{c.description}</p>}
        </div>
      ),
    },
    { key: 'discount', header: 'Discount', render: (c) => <span className="whitespace-nowrap">{describeDiscount(c)}</span> },
    {
      key: 'rules', header: 'Rules',
      render: (c) => (
        <div className="space-y-0.5 text-xs text-slate-500">
          <p>{c.applicablePlanCodes?.length ? `Plans: ${c.applicablePlanCodes.join(', ')}` : 'All plans'}</p>
          {c.minAmount ? <p>Min {formatRupees(c.minAmount)}</p> : null}
          <p>{c.perUserLimit ? `${c.perUserLimit} per shop` : 'No per-shop limit'}</p>
        </div>
      ),
    },
    { key: 'usedCount', header: 'Usage', sortable: true, render: (c) => <span className="whitespace-nowrap">{describeUsage(c)}</span> },
    {
      key: 'validUntil', header: 'Valid', sortable: true,
      render: (c) => (
        <span className="whitespace-nowrap text-xs">
          {c.startsAt ? formatISTDate(c.startsAt) : 'Now'} – {c.validUntil ? formatISTDate(c.validUntil) : 'No expiry'}
        </span>
      ),
    },
    {
      key: 'state', header: 'Status',
      render: (c) => <Badge tone={COUPON_STATES[c.state]?.tone} dot>{COUPON_STATES[c.state]?.label || c.state}</Badge>,
    },
    {
      key: 'actions', header: '', align: 'right',
      render: (c) => (
        <div className="flex justify-end gap-1" onClick={(e) => e.stopPropagation()}>
          <Button size="sm" variant="ghost" icon={Eye} onClick={() => setViewing(c)} aria-label={`View ${c.code}`}>View</Button>
          <Button size="sm" variant="ghost" icon={Pencil} onClick={() => setEditing(c)} aria-label={`Edit ${c.code}`}>Edit</Button>
          <Button size="sm" variant="ghost" icon={Power} onClick={() => setToggling(c)} aria-label={`${c.isActive ? 'Deactivate' : 'Activate'} ${c.code}`}>
            {c.isActive ? 'Deactivate' : 'Activate'}
          </Button>
        </div>
      ),
    },
  ], []);

  return (
    <div className="space-y-5">
      <PageHeader
        icon={TicketPercent}
        title="Coupons"
        description="Discount codes for subscription checkout. The server checks every rule and calculates the amount charged."
        actions={(
          <>
            <Button icon={RefreshCw} onClick={list.reload} disabled={list.loading}>Refresh</Button>
            <Button variant="primary" icon={Plus} onClick={() => setEditing('new')}>New coupon</Button>
          </>
        )}
      />

      <Card bodyClassName="">
        <Toolbar>
          <SearchInput value={list.filters.search} onChange={(v) => list.setFilter('search', v)} placeholder="Search code or description" label="Search coupons" />
          <FilterSelect label="Status" value={list.filters.status} onChange={(v) => list.setFilter('status', v)} options={STATUS_FILTERS} />
          <FilterSelect label="Discount type" value={list.filters.type} onChange={(v) => list.setFilter('type', v)} options={TYPE_FILTERS} />
        </Toolbar>
        <Table
          columns={columns}
          rows={list.items}
          loading={list.loading}
          error={list.error}
          onRetry={list.reload}
          sort={sort}
          onSortChange={changeSort}
          page={list.page}
          pageSize={list.pageSize}
          total={list.total}
          onPageChange={list.setPage}
          onRowClick={setViewing}
          emptyTitle="No coupons found"
          emptyDescription={list.filters.search || list.filters.status || list.filters.type ? 'Try other filters.' : 'Create the first coupon with “New coupon”.'}
        />
      </Card>

      {editing && (
        <CouponFormModal
          coupon={editing === 'new' ? null : editing}
          plans={plans}
          onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); list.reload(); }}
        />
      )}
      {viewing && (
        <CouponDetailModal
          coupon={viewing}
          onClose={() => setViewing(null)}
          onEdit={(c) => { setViewing(null); setEditing(c); }}
        />
      )}
      <ConfirmDialog
        isOpen={Boolean(toggling)}
        onClose={() => setToggling(null)}
        title={toggling?.isActive ? `Deactivate ${toggling?.code}?` : `Activate ${toggling?.code}?`}
        description={toggling?.isActive
          ? 'Shops can no longer apply this coupon. Payments already made are not changed, and its history is kept.'
          : 'Shops can apply this coupon again while its dates and limits allow.'}
        confirmLabel={toggling?.isActive ? 'Deactivate' : 'Activate'}
        tone={toggling?.isActive ? 'danger' : 'primary'}
        onConfirm={async () => {
          await adminApiService.setCouponActive(toggling._id, !toggling.isActive);
          setToggling(null);
          list.reload();
        }}
      />
    </div>
  );
}

function CouponFormModal({ coupon, plans, onClose, onSaved }) {
  const isNew = !coupon;
  const [form, setForm] = useState(isNew ? EMPTY_FORM : couponToForm(coupon));
  const [errors, setErrors] = useState({});
  const [serverError, setServerError] = useState('');
  const [saving, setSaving] = useState(false);
  const set = (key, value) => { setForm((f) => ({ ...f, [key]: value })); setErrors((e) => ({ ...e, [key]: undefined })); };

  const togglePlan = (code) => set('applicablePlanCodes', form.applicablePlanCodes.includes(code)
    ? form.applicablePlanCodes.filter((c) => c !== code)
    : [...form.applicablePlanCodes, code]);

  const submit = async (e) => {
    e.preventDefault();
    const found = validateForm(form, { isNew });
    setErrors(found);
    if (Object.keys(found).length) return;
    setSaving(true);
    setServerError('');
    try {
      const body = formToPayload(form, { isNew });
      if (isNew) await adminApiService.createCoupon(body);
      else await adminApiService.updateCoupon(coupon._id, body);
      onSaved();
    } catch (err) {
      setServerError(apiError(err, 'The coupon could not be saved.'));
      setSaving(false);
    }
  };

  const previewPlans = plans.filter((p) => p.isEnabled && (!form.applicablePlanCodes.length || form.applicablePlanCodes.includes(p.code)));
  const canPreview = Number(form.discountValue) > 0;

  return (
    <Modal
      isOpen
      onClose={onClose}
      busy={saving}
      size="lg"
      title={isNew ? 'New coupon' : `Edit ${coupon.code}`}
      description={isNew ? 'The code cannot be changed after it is created.' : 'Changes apply to new checkouts only. Payments already made keep their amounts.'}
      footer={(
        <>
          <Button onClick={onClose} disabled={saving}>Cancel</Button>
          <Button variant="primary" type="submit" form="coupon-form" loading={saving}>{isNew ? 'Create coupon' : 'Save changes'}</Button>
        </>
      )}
    >
      <form id="coupon-form" onSubmit={submit} className="grid grid-cols-1 gap-4 sm:grid-cols-2" noValidate>
        <Field label="Coupon code" htmlFor="c-code" error={errors.code} hint={isNew ? 'Letters, numbers, - and _. Shops type this at checkout.' : 'Fixed after creation.'}>
          <input id="c-code" className={`${inputClass} font-mono uppercase`} value={form.code} disabled={!isNew} onChange={(e) => set('code', e.target.value.toUpperCase())} maxLength={30} autoComplete="off" />
        </Field>
        <Field label="Description (optional)" htmlFor="c-desc">
          <input id="c-desc" className={inputClass} value={form.description} onChange={(e) => set('description', e.target.value)} maxLength={200} />
        </Field>

        <Field label="Discount type" htmlFor="c-type">
          <select id="c-type" className={inputClass} value={form.discountType} onChange={(e) => set('discountType', e.target.value)}>
            <option value="PERCENTAGE">Percentage</option>
            <option value="FLAT">Fixed amount (₹)</option>
          </select>
        </Field>
        <Field label={form.discountType === 'PERCENTAGE' ? 'Discount (%)' : 'Discount (₹)'} htmlFor="c-value" error={errors.discountValue}>
          <input id="c-value" type="number" min="0" step="any" className={inputClass} value={form.discountValue} onChange={(e) => set('discountValue', e.target.value)} />
        </Field>

        {form.discountType === 'PERCENTAGE' && (
          <Field label="Maximum discount (₹)" htmlFor="c-max" error={errors.maxDiscountAmount} hint="Blank: no cap.">
            <input id="c-max" type="number" min="1" step="any" className={inputClass} value={form.maxDiscountAmount} onChange={(e) => set('maxDiscountAmount', e.target.value)} />
          </Field>
        )}
        <Field label="Minimum subscription amount (₹)" htmlFor="c-min" error={errors.minAmount} hint="Blank: any plan price.">
          <input id="c-min" type="number" min="0" step="any" className={inputClass} value={form.minAmount} onChange={(e) => set('minAmount', e.target.value)} />
        </Field>

        <Field label="Start date" htmlFor="c-start" hint="Blank: usable at once.">
          <input id="c-start" type="date" className={inputClass} value={form.startsAt} onChange={(e) => set('startsAt', e.target.value)} />
        </Field>
        <Field label="Expiry date" htmlFor="c-end" error={errors.validUntil} hint="Valid until the end of this day. Blank: no expiry.">
          <input id="c-end" type="date" className={inputClass} value={form.validUntil} onChange={(e) => set('validUntil', e.target.value)} />
        </Field>

        <Field label="Total usage limit" htmlFor="c-uses" error={errors.maxUses} hint="Across all shops. Blank: unlimited.">
          <input id="c-uses" type="number" min="1" step="1" className={inputClass} value={form.maxUses} onChange={(e) => set('maxUses', e.target.value)} />
        </Field>
        <Field label="Limit per shop" htmlFor="c-per" error={errors.perUserLimit} hint="Blank: unlimited.">
          <input id="c-per" type="number" min="1" step="1" className={inputClass} value={form.perUserLimit} onChange={(e) => set('perUserLimit', e.target.value)} />
        </Field>

        <fieldset className="sm:col-span-2">
          <legend className="mb-1 text-xs font-semibold text-slate-700">Plans</legend>
          <p className="mb-2 text-[11px] text-slate-500">None selected: every plan.</p>
          <div className="flex flex-wrap gap-2">
            {plans.length === 0 && <span className="text-xs text-slate-400">Plans could not be loaded.</span>}
            {plans.map((p) => (
              <label key={p.code} className={`flex cursor-pointer items-center gap-2 rounded-lg px-3 py-1.5 text-xs ring-1 ring-inset ${form.applicablePlanCodes.includes(p.code) ? 'bg-teal-50 text-teal-800 ring-teal-300' : 'text-slate-600 ring-slate-200 hover:bg-slate-50'}`}>
                <input type="checkbox" className="accent-teal-600" checked={form.applicablePlanCodes.includes(p.code)} onChange={() => togglePlan(p.code)} />
                {p.label} · {formatRupees(p.price)}{!p.isEnabled && ' (disabled)'}
              </label>
            ))}
          </div>
        </fieldset>

        {isNew && (
          <label className="flex items-center gap-2 text-sm text-slate-700 sm:col-span-2">
            <input type="checkbox" className="accent-teal-600" checked={form.isActive} onChange={(e) => set('isActive', e.target.checked)} />
            Active as soon as it is created
          </label>
        )}

        {canPreview && previewPlans.length > 0 && (
          <div className="rounded-lg bg-slate-50 p-3 sm:col-span-2">
            <p className="mb-2 text-xs font-semibold text-slate-700">What shops would pay</p>
            <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
              {previewPlans.map((p) => {
                const { discount, final } = previewDiscount(form, p.price);
                const blocked = form.minAmount !== '' && p.price < Number(form.minAmount);
                return (
                  <div key={p.code} className="rounded-md bg-white p-2 ring-1 ring-inset ring-slate-200">
                    <p className="font-semibold text-slate-800">{p.label}</p>
                    {blocked ? <p className="text-slate-400">Below minimum</p> : (
                      <p className="text-slate-600"><span className="line-through">{formatRupees(p.price)}</span> → <span className="font-semibold text-teal-700">{formatRupees(final)}</span> <span className="text-slate-400">(−{formatRupees(discount)})</span></p>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
        {serverError && <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700 sm:col-span-2">{serverError}</p>}
      </form>
    </Modal>
  );
}

function CouponDetailModal({ coupon, onClose, onEdit }) {
  const [detail, setDetail] = useState(null);
  const [detailError, setDetailError] = useState('');

  useEffect(() => {
    let alive = true;
    adminApiService.getCoupon(coupon._id)
      .then((d) => { if (alive) setDetail(d); })
      .catch((err) => { if (alive) setDetailError(apiError(err, 'Could not load the coupon.')); });
    return () => { alive = false; };
  }, [coupon._id]);

  const fetchUsage = useCallback(
    (params) => adminApiService.getCouponUsage(coupon._id, params).then((d) => ({ items: d?.usage || [], pagination: d?.pagination })),
    [coupon._id]
  );
  const usage = usePagedList(fetchUsage, { initialFilters: { status: '' }, pageSize: 10, debounced: [] });

  const c = detail?.coupon || coupon;
  const stats = detail?.stats;
  const columns = [
    {
      key: 'shop', header: 'Shop',
      render: (u) => (
        <div>
          <p className="font-medium text-slate-900">{u.shopName || u.ownerName || 'Shop'}</p>
          <p className="text-xs text-slate-500">{u.ownerName}{u.mobile ? ` · ${u.mobile}` : ''}</p>
        </div>
      ),
    },
    { key: 'planName', header: 'Plan' },
    {
      key: 'amount', header: 'Amount', align: 'right',
      render: (u) => (
        <div className="whitespace-nowrap text-xs">
          {u.originalAmount !== null && <p className="text-slate-400 line-through">{formatRupees(u.originalAmount)}</p>}
          <p className="font-semibold text-slate-900">{formatRupees(u.finalAmount)}</p>
          {u.discountAmount ? <p className="text-teal-700">−{formatRupees(u.discountAmount)}</p> : null}
        </div>
      ),
    },
    { key: 'status', header: 'Status', render: (u) => <Badge tone={ORDER_STATUS[u.status]?.tone}>{ORDER_STATUS[u.status]?.label || u.status}</Badge> },
    { key: 'createdAt', header: 'Date', render: (u) => <span className="whitespace-nowrap text-xs">{formatISTDateTime(u.paidAt || u.createdAt)}</span> },
  ];

  return (
    <Modal
      isOpen
      onClose={onClose}
      size="xl"
      title={<span className="font-mono">{c.code}</span>}
      description={`${describeDiscount(c)}${c.description ? ` · ${c.description}` : ''}`}
      footer={<><Button onClick={onClose}>Close</Button><Button variant="primary" icon={Pencil} onClick={() => onEdit(c)}>Edit</Button></>}
    >
      {detailError ? <ErrorState message={detailError} /> : (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <StatCard label="Redemptions (paid)" value={stats?.redemptions ?? '—'} loading={!detail} />
            <StatCard label="Discount given" value={stats ? formatRupees(stats.discountGiven) : '—'} loading={!detail} tone="amber" />
            <StatCard label="Revenue with coupon" value={stats ? formatRupees(stats.revenue) : '—'} loading={!detail} tone="blue" />
            <StatCard label="Open checkouts" value={stats?.pendingCheckouts ?? '—'} hint="Holding a use until paid or released" loading={!detail} tone="slate" />
          </div>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 rounded-lg bg-slate-50 p-3 text-xs sm:grid-cols-4">
            <div><dt className="text-slate-500">Status</dt><dd><Badge tone={COUPON_STATES[c.state]?.tone} dot>{COUPON_STATES[c.state]?.label}</Badge></dd></div>
            <div><dt className="text-slate-500">Usage</dt><dd className="font-medium text-slate-800">{describeUsage(c)}</dd></div>
            <div><dt className="text-slate-500">Per shop</dt><dd className="font-medium text-slate-800">{c.perUserLimit || 'Unlimited'}</dd></div>
            <div><dt className="text-slate-500">Minimum amount</dt><dd className="font-medium text-slate-800">{c.minAmount ? formatRupees(c.minAmount) : 'None'}</dd></div>
            <div><dt className="text-slate-500">Starts</dt><dd className="font-medium text-slate-800">{c.startsAt ? formatISTDateTime(c.startsAt) : 'Immediately'}</dd></div>
            <div><dt className="text-slate-500">Expires</dt><dd className="font-medium text-slate-800">{c.validUntil ? formatISTDateTime(c.validUntil) : 'Never'}</dd></div>
            <div><dt className="text-slate-500">Plans</dt><dd className="font-medium text-slate-800">{c.applicablePlanCodes?.length ? c.applicablePlanCodes.join(', ') : 'All'}</dd></div>
            <div><dt className="text-slate-500">Created</dt><dd className="font-medium text-slate-800">{formatISTDate(c.createdAt)}{c.createdBy?.adminName ? ` by ${c.createdBy.adminName}` : ''}</dd></div>
          </dl>
          <Card
            title="Usage history"
            description="Every checkout that used this code. Failed and abandoned checkouts do not count as a use."
            actions={<FilterSelect label="Order status" value={usage.filters.status} onChange={(v) => usage.setFilter('status', v)} options={[{ value: '', label: 'All' }, { value: 'PAID', label: 'Redeemed' }, { value: 'CREATED', label: 'Checkout open' }, { value: 'FAILED', label: 'Payment failed' }]} />}
            bodyClassName=""
          >
            <Table
              columns={columns}
              rows={usage.items}
              loading={usage.loading}
              error={usage.error}
              onRetry={usage.reload}
              page={usage.page}
              pageSize={usage.pageSize}
              total={usage.total}
              onPageChange={usage.setPage}
              emptyTitle="Not used yet"
            />
          </Card>
        </div>
      )}
    </Modal>
  );
}
