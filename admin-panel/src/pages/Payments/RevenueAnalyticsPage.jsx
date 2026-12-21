import React, { useState, useEffect, useMemo } from 'react';
import {
  IndianRupee,
  TrendingUp,
  CreditCard,
  ArrowUpRight,
  ArrowDownRight,
  CheckCircle2,
  AlertTriangle,
  ShieldCheck,
  RefreshCw,
  Calendar,
} from 'lucide-react';
import {
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  BarChart,
  Bar,
} from 'recharts';
import StatusBadge from '../../components/StatusBadge';
import PaymentDetailsModal from '../../components/PaymentDetailsModal';
import { adminApiService } from '../../services/adminApiService';
import { formatISTDate } from '../../utils/adminDateUtils';

export default function RevenueAnalyticsPage() {
  const [timeFilter, setTimeFilter] = useState('MONTH'); // 'DAY' | 'WEEK' | 'MONTH' | 'YEAR'
  const [payments, setPayments] = useState([]);
  const [failedPayments, setFailedPayments] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [selectedPayment, setSelectedPayment] = useState(null);
  const [isModalOpen, setIsModalOpen] = useState(false);

  const fetchRevenueData = async () => {
    setIsLoading(true);
    try {
      const paymentsRes = await adminApiService.getPaymentsList();
      const allPayments = Array.isArray(paymentsRes) ? paymentsRes : [];

      // Filter strictly to real online gateway payments (exclude admin/demo grants)
      const realOnlinePayments = allPayments.filter((p) => {
        const actType = (p.activationType || p.source || '').toUpperCase();
        const paymentId = (p.razorpayPaymentId || p.paymentId || '').toUpperCase();
        if (['ADMIN_GRANTED', 'ADMIN_MANUAL', 'DEMO', 'FREE_DEMO', 'MANUAL'].includes(actType)) return false;
        if (paymentId.startsWith('ADMIN') || paymentId.startsWith('DEMO')) return false;
        return p.amountPaid > 0 || p.amount > 0 || p.razorpayPaymentId;
      });

      const successfulOnlinePayments = [];
      const failedOnlinePayments = [];

      realOnlinePayments.forEach((p) => {
        const status = (p.paymentStatus || p.status || '').toUpperCase();
        if (['COMPLETED', 'SUCCESS', 'SUCCESSFUL', 'ACTIVE', 'PAID'].includes(status)) {
          successfulOnlinePayments.push(p);
        } else if (['FAILED', 'FAILURE', 'CANCELLED', 'ERROR'].includes(status)) {
          failedOnlinePayments.push(p);
        }
      });

      setPayments(successfulOnlinePayments);
      setFailedPayments(failedOnlinePayments);
    } catch (err) {
      console.error('Failed to load revenue analytics:', err);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    fetchRevenueData();
  }, []);

  // Compute real revenue KPIs and actual payment buckets (no fabricated series or percentages)
  const {
    todayRev,
    todayGrowth,
    weekRev,
    weekGrowth,
    monthRev,
    monthGrowth,
    yearRev,
    yearGrowth,
    totalRev,
    totalCount,
    avgTxnValue,
    failedCount,
    failedRev,
    successRatePct,
    timeSeriesData,
    planBreakdown,
  } = useMemo(() => {
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const yesterdayStart = new Date(todayStart.getTime() - 24 * 60 * 60 * 1000);

    const weekStart = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const prevWeekStart = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);

    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const prevMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);

    const yearStart = new Date(now.getFullYear(), 0, 1);
    const prevYearStart = new Date(now.getFullYear() - 1, 0, 1);

    let tRev = 0, yestRev = 0;
    let wRev = 0, prevWRev = 0;
    let mRev = 0, prevMRev = 0;
    let yrRev = 0, prevYrRev = 0;
    let totRev = 0;

    // Buckets populated purely from actual payment timestamps
    const daySlots = [
      { time: '00:00', minHr: 0, maxHr: 4, revenue: 0 },
      { time: '04:00', minHr: 4, maxHr: 8, revenue: 0 },
      { time: '08:00', minHr: 8, maxHr: 12, revenue: 0 },
      { time: '12:00', minHr: 12, maxHr: 16, revenue: 0 },
      { time: '16:00', minHr: 16, maxHr: 20, revenue: 0 },
      { time: '20:00', minHr: 20, maxHr: 24, revenue: 0 },
    ];
    const weekdayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const weekBucketsMap = new Map(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => [d, 0]));
    const monthWeeksMap = new Map([
      ['Week 1', 0],
      ['Week 2', 0],
      ['Week 3', 0],
      ['Week 4', 0],
    ]);
    const monthLabels = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const yearMonthsMap = new Map(monthLabels.map((m) => [m, 0]));
    const planMap = new Map();

    payments.forEach((p) => {
      const amt = Number(p.amountPaid ?? p.amount ?? 0);
      const pDate = new Date(p.createdAt || p.paymentDate || Date.now());
      if (isNaN(pDate.getTime())) return;

      totRev += amt;

      if (pDate >= todayStart) {
        tRev += amt;
        const hr = pDate.getHours();
        const slot = daySlots.find((s) => hr >= s.minHr && hr < s.maxHr);
        if (slot) slot.revenue += amt;
      } else if (pDate >= yesterdayStart && pDate < todayStart) {
        yestRev += amt;
      }

      if (pDate >= weekStart) {
        wRev += amt;
        const dayLabel = weekdayNames[pDate.getDay()];
        weekBucketsMap.set(dayLabel, (weekBucketsMap.get(dayLabel) || 0) + amt);
      } else if (pDate >= prevWeekStart && pDate < weekStart) {
        prevWRev += amt;
      }

      if (pDate >= monthStart) {
        mRev += amt;
        const wkIdx = Math.min(4, Math.floor((pDate.getDate() - 1) / 7) + 1);
        const wkKey = `Week ${wkIdx}`;
        monthWeeksMap.set(wkKey, (monthWeeksMap.get(wkKey) || 0) + amt);
      } else if (pDate >= prevMonthStart && pDate < monthStart) {
        prevMRev += amt;
      }

      if (pDate >= yearStart) {
        yrRev += amt;
        const mLabel = monthLabels[pDate.getMonth()];
        yearMonthsMap.set(mLabel, (yearMonthsMap.get(mLabel) || 0) + amt);
      } else if (pDate >= prevYearStart && pDate < yearStart) {
        prevYrRev += amt;
      }

      const planName = (p.durationLabel || p.planName || p.planCode || 'Other Plan').trim();
      const existingPlan = planMap.get(planName) || { plan: planName, revenue: 0, count: 0 };
      existingPlan.revenue += amt;
      existingPlan.count += 1;
      planMap.set(planName, existingPlan);
    });

    const safeGrowth = (curr, prev) => {
      if (prev > 0) return (((curr - prev) / prev) * 100).toFixed(1);
      if (curr > 0) return '100.0';
      return '0.0';
    };

    const totCount = payments.length;
    const avgVal = totCount > 0 ? Math.round(totRev / totCount) : 0;
    const fCount = failedPayments.length;
    const fRev = failedPayments.reduce((sum, fp) => sum + Number(fp.amountPaid ?? fp.amount ?? 0), 0);
    const totalAttempts = totCount + fCount;
    const ratePct = totalAttempts > 0 ? ((totCount / totalAttempts) * 100).toFixed(1) : null;

    let series = [];
    if (timeFilter === 'DAY') {
      series = daySlots.map(({ time, revenue }) => ({ time, revenue: Math.round(revenue) }));
    } else if (timeFilter === 'WEEK') {
      series = Array.from(weekBucketsMap.entries()).map(([time, revenue]) => ({ time, revenue: Math.round(revenue) }));
    } else if (timeFilter === 'YEAR') {
      series = Array.from(yearMonthsMap.entries()).map(([time, revenue]) => ({ time, revenue: Math.round(revenue) }));
    } else {
      series = Array.from(monthWeeksMap.entries()).map(([time, revenue]) => ({ time, revenue: Math.round(revenue) }));
    }

    const planList = Array.from(planMap.values()).sort((a, b) => b.revenue - a.revenue);

    return {
      todayRev: tRev,
      todayGrowth: safeGrowth(tRev, yestRev),
      weekRev: wRev,
      weekGrowth: safeGrowth(wRev, prevWRev),
      monthRev: mRev,
      monthGrowth: safeGrowth(mRev, prevMRev),
      yearRev: yrRev,
      yearGrowth: safeGrowth(yrRev, prevYrRev),
      totalRev: totRev,
      totalCount: totCount,
      avgTxnValue: avgVal,
      failedCount: fCount,
      failedRev: Math.round(fRev),
      successRatePct: ratePct,
      timeSeriesData: series,
      planBreakdown: planList,
    };
  }, [payments, failedPayments, timeFilter]);

  const handleRowClick = (payment) => {
    setSelectedPayment(payment);
    setIsModalOpen(true);
  };

  return (
    <div className="space-y-5 font-sans antialiased text-slate-800">
      {/* 1. HEADER & PERIOD SELECTOR */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-slate-200 pb-3">
        <div>
          <h1 className="text-xl font-extrabold text-slate-900 tracking-tight flex items-center gap-2">
            <TrendingUp className="w-5 h-5 text-emerald-600" />
            <span>Revenue Analytics</span>
          </h1>
          <p className="text-xs text-slate-500 font-medium mt-0.5">
            Real online payment revenue analysis and business growth metrics.
          </p>
        </div>

        <div className="flex items-center gap-3">
          {/* Period Filter Tabs */}
          <div className="flex items-center space-x-1 bg-white border border-slate-200 p-1 rounded-xl shadow-2xs">
            {[
              { label: 'Day', value: 'DAY' },
              { label: 'Week', value: 'WEEK' },
              { label: 'Month', value: 'MONTH' },
              { label: 'Year', value: 'YEAR' },
            ].map((tf) => (
              <button
                key={tf.value}
                onClick={() => setTimeFilter(tf.value)}
                className={`px-3 py-1 text-xs font-bold rounded-lg transition cursor-pointer ${
                  timeFilter === tf.value
                    ? 'bg-emerald-600 text-white shadow-2xs'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                {tf.label}
              </button>
            ))}
          </div>

          <button
            onClick={fetchRevenueData}
            className="px-3 py-1.5 bg-white border border-slate-200 hover:bg-slate-50 text-slate-700 text-xs font-bold rounded-xl flex items-center gap-1.5 shadow-2xs cursor-pointer transition"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* 2. COMPACT KPI FIRST ROW (4 CARDS IN 1 ROW ON DESKTOP) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
        {/* Today's Revenue */}
        <div className="bg-white border border-slate-200 hover:border-emerald-300 rounded-2xl p-4 shadow-2xs space-y-1 transition">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider block">Today's Revenue</span>
            <div className="w-7 h-7 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-700 flex items-center justify-center">
              <IndianRupee className="w-3.5 h-3.5" />
            </div>
          </div>
          <div className="flex items-baseline justify-between pt-0.5">
            <span className="text-2xl font-black text-slate-900">₹{todayRev.toLocaleString('en-IN')}</span>
            {Number(todayGrowth) >= 0 ? (
              <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 px-1.5 py-0.5 rounded border border-emerald-200 flex items-center">
                <ArrowUpRight className="w-3 h-3 mr-0.5" />+{todayGrowth}%
              </span>
            ) : (
              <span className="text-[10px] font-bold text-red-700 bg-red-50 px-1.5 py-0.5 rounded border border-red-200 flex items-center">
                <ArrowDownRight className="w-3 h-3 mr-0.5" />{todayGrowth}%
              </span>
            )}
          </div>
          <span className="text-[10px] text-slate-400 font-medium block">vs yesterday</span>
        </div>

        {/* This Week */}
        <div className="bg-white border border-slate-200 hover:border-blue-300 rounded-2xl p-4 shadow-2xs space-y-1 transition">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider block">This Week</span>
            <div className="w-7 h-7 rounded-lg bg-blue-50 border border-blue-200 text-blue-700 flex items-center justify-center">
              <TrendingUp className="w-3.5 h-3.5" />
            </div>
          </div>
          <div className="flex items-baseline justify-between pt-0.5">
            <span className="text-2xl font-black text-slate-900">₹{weekRev.toLocaleString('en-IN')}</span>
            {Number(weekGrowth) >= 0 ? (
              <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 px-1.5 py-0.5 rounded border border-emerald-200 flex items-center">
                <ArrowUpRight className="w-3 h-3 mr-0.5" />+{weekGrowth}%
              </span>
            ) : (
              <span className="text-[10px] font-bold text-red-700 bg-red-50 px-1.5 py-0.5 rounded border border-red-200 flex items-center">
                <ArrowDownRight className="w-3 h-3 mr-0.5" />{weekGrowth}%
              </span>
            )}
          </div>
          <span className="text-[10px] text-slate-400 font-medium block">vs last week</span>
        </div>

        {/* This Month */}
        <div className="bg-white border border-slate-200 hover:border-purple-300 rounded-2xl p-4 shadow-2xs space-y-1 transition">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider block">This Month</span>
            <div className="w-7 h-7 rounded-lg bg-purple-50 border border-purple-200 text-purple-700 flex items-center justify-center">
              <CreditCard className="w-3.5 h-3.5" />
            </div>
          </div>
          <div className="flex items-baseline justify-between pt-0.5">
            <span className="text-2xl font-black text-slate-900">₹{monthRev.toLocaleString('en-IN')}</span>
            {Number(monthGrowth) >= 0 ? (
              <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 px-1.5 py-0.5 rounded border border-emerald-200 flex items-center">
                <ArrowUpRight className="w-3 h-3 mr-0.5" />+{monthGrowth}%
              </span>
            ) : (
              <span className="text-[10px] font-bold text-red-700 bg-red-50 px-1.5 py-0.5 rounded border border-red-200 flex items-center">
                <ArrowDownRight className="w-3 h-3 mr-0.5" />{monthGrowth}%
              </span>
            )}
          </div>
          <span className="text-[10px] text-slate-400 font-medium block">vs last month</span>
        </div>

        {/* This Year */}
        <div className="bg-white border border-slate-200 hover:border-amber-300 rounded-2xl p-4 shadow-2xs space-y-1 transition">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider block">This Year</span>
            <div className="w-7 h-7 rounded-lg bg-amber-50 border border-amber-200 text-amber-700 flex items-center justify-center">
              <ShieldCheck className="w-3.5 h-3.5" />
            </div>
          </div>
          <div className="flex items-baseline justify-between pt-0.5">
            <span className="text-2xl font-black text-slate-900">₹{yearRev.toLocaleString('en-IN')}</span>
            {Number(yearGrowth) >= 0 ? (
              <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 px-1.5 py-0.5 rounded border border-emerald-200 flex items-center">
                <ArrowUpRight className="w-3 h-3 mr-0.5" />+{yearGrowth}%
              </span>
            ) : (
              <span className="text-[10px] font-bold text-red-700 bg-red-50 px-1.5 py-0.5 rounded border border-red-200 flex items-center">
                <ArrowDownRight className="w-3 h-3 mr-0.5" />{yearGrowth}%
              </span>
            )}
          </div>
          <span className="text-[10px] text-slate-400 font-medium block">vs prev year</span>
        </div>
      </div>

      {/* 3. COMPACT SECONDARY KPI ROW (3 METRICS IN 1 ROW ON DESKTOP) */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
        <div className="bg-white border border-slate-200 hover:border-emerald-300 rounded-2xl p-4 shadow-2xs space-y-1 transition">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider block">Total Online Revenue</span>
            <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-md border border-emerald-200">
              100% Real Payments
            </span>
          </div>
          <div className="flex items-baseline justify-between pt-0.5">
            <span className="text-2xl font-black text-emerald-900">₹{totalRev.toLocaleString('en-IN')}</span>
          </div>
          <span className="text-[10px] text-slate-400 font-medium block">Cumulative Online Transactions</span>
        </div>

        <div className="bg-white border border-slate-200 hover:border-blue-300 rounded-2xl p-4 shadow-2xs space-y-1 transition">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider block">Successful Transactions</span>
            <span className="text-[10px] font-bold text-blue-700 bg-blue-50 px-2 py-0.5 rounded-md border border-blue-200">
              Online Gateway
            </span>
          </div>
          <div className="flex items-baseline justify-between pt-0.5">
            <span className="text-2xl font-black text-slate-900">{totalCount}</span>
            <span className="text-[10px] font-bold text-blue-700 bg-blue-50 px-1.5 py-0.5 rounded">Completed</span>
          </div>
          <span className="text-[10px] text-slate-400 font-medium block">Verified Razorpay Gateway</span>
        </div>

        <div className="bg-white border border-slate-200 hover:border-purple-300 rounded-2xl p-4 shadow-2xs space-y-1 transition">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider block">Avg Transaction Value</span>
            <span className="text-[10px] font-bold text-purple-700 bg-purple-50 px-2 py-0.5 rounded-md border border-purple-200">
              Per Subscriber
            </span>
          </div>
          <div className="flex items-baseline justify-between pt-0.5">
            <span className="text-2xl font-black text-slate-900">₹{avgTxnValue.toLocaleString('en-IN')}</span>
          </div>
          <span className="text-[10px] text-slate-400 font-medium block">Average Revenue Per Order</span>
        </div>
      </div>

      {/* 4. REVENUE TREND CHART */}
      <div className="bg-white border border-slate-200 rounded-2xl p-5 shadow-2xs space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-sm font-bold text-slate-900">Revenue Growth Trend ({timeFilter})</h2>
            <p className="text-[11px] text-slate-500 font-medium">Aggregated online payment revenue over selected period</p>
          </div>
          <span className="text-[11px] font-bold text-emerald-800 bg-emerald-50 px-2.5 py-1 rounded-full border border-emerald-200">
            Total Revenue: ₹{totalRev.toLocaleString('en-IN')}
          </span>
        </div>

        <div className="h-56">
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={timeSeriesData}>
              <defs>
                <linearGradient id="colorRevenue" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor="#059669" stopOpacity={0.25} />
                  <stop offset="95%" stopColor="#059669" stopOpacity={0} />
                </linearGradient>
              </defs>
              <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
              <XAxis dataKey="time" stroke="#94a3b8" fontSize={11} />
              <YAxis stroke="#94a3b8" fontSize={11} />
              <Tooltip
                contentStyle={{ backgroundColor: '#ffffff', borderColor: '#e2e8f0', borderRadius: '12px', fontSize: '12px', fontWeight: 'bold' }}
                formatter={(val) => [`₹${val}`, 'Revenue']}
              />
              <Area type="monotone" dataKey="revenue" stroke="#059669" strokeWidth={3} fillOpacity={1} fill="url(#colorRevenue)" dot={{ r: 4, fill: '#059669' }} />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      </div>

      {/* 5. PLAN BREAKDOWN & PERFORMANCE STATS */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {/* Plan Breakdown */}
        <div className="bg-white border border-slate-200 rounded-2xl p-5 shadow-2xs space-y-3">
          <h2 className="text-sm font-bold text-slate-900">Revenue by Subscription Plan</h2>
          <div className="h-44">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={planBreakdown}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                <XAxis dataKey="plan" stroke="#94a3b8" fontSize={11} />
                <YAxis stroke="#94a3b8" fontSize={11} />
                <Tooltip contentStyle={{ backgroundColor: '#ffffff', borderColor: '#e2e8f0', borderRadius: '12px', fontSize: '12px' }} />
                <Bar dataKey="revenue" fill="#059669" radius={[8, 8, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>

        {/* Payment Performance Stats */}
        <div className="bg-white border border-slate-200 rounded-2xl p-5 shadow-2xs space-y-3">
          <h2 className="text-sm font-bold text-slate-900">Payment Gateway Performance</h2>
          <div className="space-y-2.5">
            <div className="flex items-center justify-between p-2.5 rounded-xl bg-emerald-50 border border-emerald-200">
              <div className="flex items-center space-x-2.5">
                <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                <span className="text-xs font-bold text-slate-800">Successful Online Payments</span>
              </div>
              <span className="text-xs font-bold text-emerald-700">{totalCount} Success (₹{totalRev})</span>
            </div>

            <div className="flex items-center justify-between p-2.5 rounded-xl bg-amber-50 border border-amber-200">
              <div className="flex items-center space-x-2.5">
                <AlertTriangle className="w-4 h-4 text-amber-600" />
                <span className="text-xs font-bold text-slate-800">Payment Success Rate</span>
              </div>
              <span className="text-xs font-bold text-amber-700">
                {successRatePct !== null ? `${successRatePct}% Success` : 'No attempts recorded'}
              </span>
            </div>

            <div className="flex items-center justify-between p-2.5 rounded-xl bg-slate-50 border border-slate-200">
              <div className="flex items-center space-x-2.5">
                <CreditCard className="w-4 h-4 text-slate-600" />
                <span className="text-xs font-bold text-slate-800">Failed Gateway Transactions</span>
              </div>
              <span className="text-xs font-bold text-slate-600">
                {failedCount} Failed (₹{failedRev.toLocaleString('en-IN')})
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* 6. RECENT REVENUE / PAYMENT TRANSACTIONS TABLE */}
      <div className="bg-white border border-slate-200 rounded-2xl p-5 shadow-2xs space-y-3">
        <h2 className="text-sm font-bold text-slate-900">Recent Online Payment Revenue Records</h2>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs font-sans">
            <thead>
              <tr className="border-b border-slate-200 text-slate-500 font-bold uppercase tracking-wider text-[10px]">
                <th className="pb-2.5 pt-1">Date</th>
                <th className="pb-2.5 pt-1">User</th>
                <th className="pb-2.5 pt-1">Plan</th>
                <th className="pb-2.5 pt-1">Amount</th>
                <th className="pb-2.5 pt-1">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 font-medium">
              {payments.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-6 text-center text-slate-400">
                    No online payment revenue records found yet.
                  </td>
                </tr>
              ) : (
                payments.slice(0, 10).map((p) => (
                  <tr
                    key={p._id || p.razorpayPaymentId}
                    onClick={() => handleRowClick(p)}
                    className="hover:bg-slate-50 cursor-pointer transition"
                  >
                    <td className="py-2.5 font-mono font-semibold text-slate-700">
                      {formatISTDate(p.createdAt, 'N/A')}
                    </td>
                    <td className="py-2.5">
                      <span className="font-bold text-slate-900 block">{p.userName || p.userId?.ownerName || 'User'}</span>
                      <span className="text-[10px] text-slate-500 font-mono font-bold">{p.userMobile || p.userId?.mobile || 'N/A'}</span>
                    </td>
                    <td className="py-2.5 font-bold text-emerald-700">{p.planName || 'Fertilizer ERP'}</td>
                    <td className="py-2.5 font-extrabold text-slate-900">₹{p.amountPaid ?? p.amount ?? 0}</td>
                    <td className="py-2.5">
                      <StatusBadge status={p.paymentStatus || p.status || 'SUCCESSFUL'} />
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      <PaymentDetailsModal
        isOpen={isModalOpen}
        onClose={() => setIsModalOpen(false)}
        payment={selectedPayment}
      />
    </div>
  );
}
