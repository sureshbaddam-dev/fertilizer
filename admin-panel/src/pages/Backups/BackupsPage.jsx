import React, { useState, useEffect, useRef } from 'react';
import {
  Database,
  Plus,
  RefreshCw,
  Eye,
  Download,
  Trash2,
  CheckCircle2,
  AlertTriangle,
  Clock,
  HardDrive,
  Layers,
  X,
  Server,
  Activity,
  RotateCcw,
  UserCheck,
  LifeBuoy,
  ShieldCheck,
  ArrowRight,
  Check,
  Search,
  Copy,
  Fingerprint,
  DatabaseBackup,
  Store,
  CalendarClock,
  Scissors,
  BellRing,
} from 'lucide-react';
import { adminApiService } from '../../services/adminApiService';
import StatusBadge from '../../components/StatusBadge';
import DataTable from '../../components/DataTable';
import { formatISTDateTime } from '../../utils/adminDateUtils';
import { useAdminAuth } from '../../routes/AdminProtectedRoute';
import PageHeader from '../../components/ui/PageHeader';
import Card from '../../components/ui/Card';
import Badge from '../../components/ui/Badge';
import Button from '../../components/ui/Button';
import StatCard from '../../components/ui/StatCard';
import Table from '../../components/ui/Table';
import ConfirmDialog from '../../components/ui/ConfirmDialog';
import ErrorState from '../../components/ui/ErrorState';
import { Skeleton } from '../../components/ui/Skeleton';
import {
  BACKUP_TYPES, backupTypeOf, statusView, verificationView, storageLevel, percentWidth, describeRetention, isSuperAdmin,
} from './backupView';

const formatBytesUi = (bytes) => {
  if (!bytes) return '0 KB';
  const units = ['bytes', 'KB', 'MB', 'GB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${parseFloat((bytes / 1024 ** i).toFixed(1))} ${units[i]}`;
};
const errorText = (err, fallback) => err?.response?.data?.message || err?.message || fallback;

// Robust Normalization Helper: Extracts a plain Array safely from any API response structure
const normalizeArrayData = (res, preferredKey = null) => {
  if (!res) return [];
  if (Array.isArray(res)) return res;
  if (Array.isArray(res.data)) return res.data;
  if (preferredKey && Array.isArray(res[preferredKey])) return res[preferredKey];
  if (preferredKey && res.data && Array.isArray(res.data[preferredKey])) return res.data[preferredKey];
  if (Array.isArray(res.users)) return res.users;
  if (Array.isArray(res.backups)) return res.backups;
  if (Array.isArray(res.history)) return res.history;
  if (Array.isArray(res.items)) return res.items;
  return [];
};

export default function BackupsPage() {
  const [activeTab, setActiveTab] = useState('backups'); // 'backups' | 'restore-history'
  const [overview, setOverview] = useState(null);
  const { adminUser } = useAdminAuth();
  const superAdmin = isSuperAdmin(adminUser?.role);
  const [settings, setSettings] = useState(null);
  const [settingsError, setSettingsError] = useState('');
  const [alerts, setAlerts] = useState({ items: [], unreadCount: 0 });
  const [notice, setNotice] = useState(null);
  const [historyQuery, setHistoryQuery] = useState({ page: 1, type: '', status: '' });
  const [historyPage, setHistoryPage] = useState({ items: [], total: 0, page: 1, limit: 10 });
  const [isHistoryLoading, setIsHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState('');
  const [verifyingId, setVerifyingId] = useState(null);
  const [isShopBackupOpen, setIsShopBackupOpen] = useState(false);
  const [shopQuery, setShopQuery] = useState('');
  const [shopResults, setShopResults] = useState([]);
  const [selectedShop, setSelectedShop] = useState(null);
  const [scheduleTarget, setScheduleTarget] = useState(null);
  const [retentionPreview, setRetentionPreview] = useState(null);
  const [quotaInput, setQuotaInput] = useState('');
  const shopSearchRef = useRef({ timer: null, reqId: 0 });
  const [restoreHistory, setRestoreHistory] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);

  // Create Backup Confirmation Modal State
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [isCreating, setIsCreating] = useState(false);
  const [createSuccessMsg, setCreateSuccessMsg] = useState('');
  const [createErrorMsg, setCreateErrorMsg] = useState('');

  // View Details Modal State
  const [selectedBackupDetails, setSelectedBackupDetails] = useState(null);
  const [isDetailsModalOpen, setIsDetailsModalOpen] = useState(false);

  // Strict Delete Backup Modal State
  const [selectedBackupToDelete, setSelectedBackupToDelete] = useState(null);
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [isDeleting, setIsDeleting] = useState(false);

  // CLEAN REFINED RESTORE MODAL STATE
  const [selectedBackupForRestore, setSelectedBackupForRestore] = useState(null);
  const [restoreStep, setRestoreStep] = useState(1); // 1: Form & Comparison, 2: Executing, 3: Summary Result
  const [targetUserId, setTargetUserId] = useState(null); // null until admin selects a user
  const [selectedUserObj, setSelectedUserObj] = useState(null);
  const [userSearchQuery, setUserSearchQuery] = useState('');
  const [userSearchResults, setUserSearchResults] = useState([]);
  const [isSearchingUsers, setIsSearchingUsers] = useState(false);
  const [userSearchError, setUserSearchError] = useState('');
  const [copiedUserId, setCopiedUserId] = useState(false);

  const [ticketIdInput, setTicketIdInput] = useState('');
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [restoreAnalysis, setRestoreAnalysis] = useState(null);
  const [selectedCollections, setSelectedCollections] = useState([]);
  const [isExecutingRestore, setIsExecutingRestore] = useState(false);
  const [restoreResult, setRestoreResult] = useState(null);

  const userSearchTimerRef = useRef(null);
  const userSearchReqIdRef = useRef(0);

  const fetchBackupsData = async (showLoading = true) => {
    if (showLoading) setIsLoading(true);
    else setIsRefreshing(true);

    try {
      const [overviewData, restoreData, settingsData, alertData] = await Promise.all([
        adminApiService.getBackupOverview().catch(() => null),
        adminApiService.getRestoreHistory().catch(() => []),
        adminApiService.getBackupSettings().then((d) => { setSettingsError(''); return d; }).catch((err) => { setSettingsError(errorText(err, 'Storage figures are not available.')); return null; }),
        adminApiService.getAdminAlerts({ unreadOnly: true, limit: 5 }).catch(() => null),
      ]);
      setSettings(settingsData);
      if (settingsData?.storageSettings) setQuotaInput(String(settingsData.storageSettings.quotaMB));
      if (alertData) setAlerts(alertData);
      setHistoryQuery((q) => ({ ...q }));

      const safeOverview = overviewData?.data || overviewData || null;
      setOverview(safeOverview);

      const safeRestoreHistory = normalizeArrayData(restoreData, 'history');
      setRestoreHistory(safeRestoreHistory);
    } catch (err) {
      console.error('Failed to load backup data:', err);
      setRestoreHistory([]);
    } finally {
      setIsLoading(false);
      setIsRefreshing(false);
    }
  };

  // Backup list: one page at a time from the server, re-read whenever the page or a filter changes
  useEffect(() => {
    let isCurrent = true;
    setIsHistoryLoading(true);
    adminApiService.getBackupHistoryPage({ page: historyQuery.page, limit: 10, type: historyQuery.type || undefined, status: historyQuery.status || undefined })
      .then((data) => {
        if (!isCurrent) return;
        setHistoryPage({ items: data?.items || [], total: data?.total || 0, page: data?.page || 1, limit: data?.limit || 10 });
        setHistoryError('');
      })
      .catch((err) => { if (isCurrent) setHistoryError(errorText(err, 'The backup list could not be loaded.')); })
      .finally(() => { if (isCurrent) setIsHistoryLoading(false); });
    return () => { isCurrent = false; };
  }, [historyQuery]);

  const schedule = settings?.schedule || null;
  const storage = settings?.storage || null;
  const isJobRunning = Boolean(overview?.isBackupRunning || overview?.isRestoreRunning);

  const handleVerify = async (backup) => {
    setVerifyingId(backup.backupId);
    try {
      const result = await adminApiService.verifyBackup(backup.backupId);
      const passed = result?.verification?.status === 'PASSED';
      setNotice({ tone: passed ? 'success' : 'danger', text: `${backup.backupId}: ${passed ? 'verified' : 'FAILED verification'}. ${result?.verification?.message || ''}` });
      fetchBackupsData(false);
    } catch (err) {
      setNotice({ tone: 'danger', text: errorText(err, 'Verification could not run.') });
    } finally {
      setVerifyingId(null);
    }
  };

  const openShopBackup = () => {
    setSelectedShop(null);
    setShopQuery('');
    setShopResults([]);
    setIsShopBackupOpen(true);
  };

  const searchShops = (query) => {
    setShopQuery(query);
    const ref = shopSearchRef.current;
    if (ref.timer) clearTimeout(ref.timer);
    const reqId = ++ref.reqId;
    if (!query.trim()) { setShopResults([]); return; }
    ref.timer = setTimeout(async () => {
      try {
        const res = await adminApiService.getUsersList({ search: query.trim(), limit: 8 });
        if (reqId === ref.reqId) setShopResults(normalizeArrayData(res, 'users'));
      } catch {
        if (reqId === ref.reqId) setShopResults([]);
      }
    }, 300);
  };

  const runShopBackup = async () => {
    const meta = await adminApiService.createShopBackup(selectedShop._id);
    setIsShopBackupOpen(false);
    setNotice({ tone: 'success', text: `Shop backup ${meta?.backupId} created and verified (${meta?.sizeFormatted || '0 KB'}, ${meta?.totalRecordsCount || 0} records).` });
    fetchBackupsData(false);
  };

  const saveSchedule = async () => {
    const data = await adminApiService.updateBackupSchedule(scheduleTarget);
    setSettings(data);
    setScheduleTarget(null);
    setNotice({ tone: 'success', text: `Daily backup switched ${data?.schedule?.enabled ? 'on' : 'off'}.` });
  };

  const saveQuota = async (e) => {
    e.preventDefault();
    try {
      const data = await adminApiService.updateBackupStorageQuota(Number(quotaInput));
      setSettings(data);
      setNotice({ tone: 'success', text: `Storage size set to ${data?.storageSettings?.quotaMB} MB.` });
    } catch (err) {
      setNotice({ tone: 'danger', text: errorText(err, 'The storage size could not be saved.') });
    }
  };

  const openRetentionPreview = async () => {
    try {
      setRetentionPreview(await adminApiService.previewBackupRetention());
    } catch (err) {
      setNotice({ tone: 'danger', text: errorText(err, 'The clean-up preview could not be made.') });
    }
  };

  const applyRetention = async () => {
    const result = await adminApiService.applyBackupRetention('APPLY RETENTION');
    setRetentionPreview(null);
    setNotice({ tone: 'success', text: result?.summary || 'Retention policy applied.' });
    fetchBackupsData(false);
  };

  const markAlertRead = async (id) => {
    try {
      await adminApiService.markAdminAlertRead(id);
    } finally {
      setAlerts((a) => ({ items: a.items.filter((x) => x._id !== id), unreadCount: Math.max(0, (a.unreadCount || 1) - 1) }));
    }
  };

  useEffect(() => {
    fetchBackupsData(true);
    return () => {
      if (userSearchTimerRef.current) clearTimeout(userSearchTimerRef.current);
    };
  }, []);

  const handleSearchUsers = (query) => {
    setUserSearchQuery(query);
    setUserSearchError('');
    if (userSearchTimerRef.current) clearTimeout(userSearchTimerRef.current);

    if (!query || query.trim() === '') {
      userSearchReqIdRef.current += 1;
      setIsSearchingUsers(false);
      setUserSearchResults([]);
      return;
    }

    const reqId = ++userSearchReqIdRef.current;
    setIsSearchingUsers(true);
    userSearchTimerRef.current = setTimeout(async () => {
      try {
        const rawRes = await adminApiService.getUsersList({ search: query.trim(), limit: 6 });
        if (reqId !== userSearchReqIdRef.current) return;
        const safeUsers = normalizeArrayData(rawRes, 'users');
        setUserSearchResults(safeUsers);
      } catch (err) {
        if (reqId !== userSearchReqIdRef.current) return;
        console.error('User search failed:', err);
        setUserSearchError('Unable to search users. Please try again.');
        setUserSearchResults([]);
      } finally {
        if (reqId === userSearchReqIdRef.current) {
          setIsSearchingUsers(false);
        }
      }
    }, 300);
  };

  const handleStartBackup = async () => {
    setIsCreating(true);
    setCreateErrorMsg('');
    setCreateSuccessMsg('');

    try {
      const rawMetadata = await adminApiService.createDatabaseBackup();
      const metadata = rawMetadata?.data || rawMetadata || {};
      setCreateSuccessMsg(`Backup ${metadata.backupId || 'Snapshot'} created successfully in Backup MongoDB Atlas (${metadata.sizeFormatted || '0 KB'})!`);
      setIsCreateModalOpen(false);
      fetchBackupsData(false);
    } catch (err) {
      setCreateErrorMsg(err.response?.data?.message || err.message || 'Failed to create database backup');
    } finally {
      setIsCreating(false);
    }
  };

  const handleViewDetails = async (backup) => {
    try {
      const rawDetails = await adminApiService.getBackupDetails(backup.backupId);
      const details = rawDetails?.data || rawDetails || null;
      setSelectedBackupDetails(details);
      setIsDetailsModalOpen(true);
    } catch (err) {
      setNotice({ tone: 'danger', text: 'Failed to load backup details: ' + errorText(err, 'unknown error') });
    }
  };

  const handleDownloadPayload = async (backup) => {
    try {
      await adminApiService.downloadBackup(backup.backupId, `${backup.backupId}_FULL_SNAPSHOT.json`);
    } catch (err) {
      setNotice({ tone: 'danger', text: 'Failed to download backup snapshot: ' + errorText(err, 'unknown error') });
    }
  };

  const handleDeleteConfirm = async () => {
    if (deleteConfirmText !== 'DELETE') return;
    setIsDeleting(true);

    try {
      await adminApiService.deleteBackup(selectedBackupToDelete.backupId, 'DELETE');
      setSelectedBackupToDelete(null);
      setDeleteConfirmText('');
      fetchBackupsData(false);
    } catch (err) {
      setNotice({ tone: 'danger', text: 'Failed to delete backup: ' + errorText(err, 'unknown error') });
    } finally {
      setIsDeleting(false);
    }
  };

  // RESTORE MODAL HANDLERS
  const openRestoreWizard = (backup) => {
    setSelectedBackupForRestore(backup);
    setRestoreStep(1);
    setTargetUserId(null); // Default state: NO USER SELECTED
    setSelectedUserObj(null);
    setUserSearchQuery('');
    setUserSearchResults([]);
    setUserSearchError('');
    setTicketIdInput('');
    setRestoreAnalysis(null);
    setSelectedCollections([]);
    setRestoreResult(null);
    setIsAnalyzing(false);
    setIsExecutingRestore(false);
  };

  const handleSelectUser = (userDoc) => {
    const uId = userDoc ? userDoc._id : 'ALL';
    setTargetUserId(uId);
    setSelectedUserObj(userDoc);
    setUserSearchQuery('');
    setUserSearchResults([]);
    setUserSearchError('');
    setRestoreAnalysis(null);

    // Trigger backend comparison immediately after user is selected
    runAnalysisForUser(uId, userDoc);
  };

  const handleClearUser = () => {
    setTargetUserId(null);
    setSelectedUserObj(null);
    setUserSearchQuery('');
    setUserSearchResults([]);
    setUserSearchError('');
    setRestoreAnalysis(null);
  };

  const runAnalysisForUser = async (uId, userDoc) => {
    if (!selectedBackupForRestore || !uId) return;
    setIsAnalyzing(true);

    try {
      const rawAnalysis = await adminApiService.analyzeRestore(selectedBackupForRestore.backupId, uId);
      const analysis = rawAnalysis?.data || rawAnalysis || null;
      setRestoreAnalysis(analysis);

      // Default select collections that have missing records
      const collectionSummaries = normalizeArrayData(analysis?.collectionSummaries);
      const missingCols = collectionSummaries
        .filter((c) => c && c.missingCount > 0)
        .map((c) => c.collectionName);
      setSelectedCollections(missingCols);
    } catch (err) {
      setNotice({ tone: 'danger', text: 'Restore comparison failed: ' + errorText(err, 'unknown error') });
    } finally {
      setIsAnalyzing(false);
    }
  };

  const handleExecuteRestoreSubmit = async () => {
    if (!selectedBackupForRestore || !targetUserId || !selectedUserObj) return;
    setIsExecutingRestore(true);
    setRestoreStep(2);

    try {
      const rawResult = await adminApiService.executeRestore(selectedBackupForRestore.backupId, {
        targetUserId,
        selectedCollections,
        confirmationText: 'RESTORE',
        ticketId: ticketIdInput,
      });

      const result = rawResult?.data || rawResult || null;
      setRestoreResult(result);
      setRestoreStep(3);
      fetchBackupsData(false);
    } catch (err) {
      setNotice({ tone: 'danger', text: 'Restore execution failed: ' + errorText(err, 'unknown error') });
      setRestoreStep(1);
    } finally {
      setIsExecutingRestore(false);
    }
  };

  const columns = [
    {
      header: 'Backup',
      key: 'backupId',
      render: (row) => {
        const type = BACKUP_TYPES[backupTypeOf(row)] || BACKUP_TYPES.MANUAL;
        return (
          <div className="min-w-0">
            <span className="block font-mono text-xs font-semibold text-slate-900">{row.backupId}</span>
            <span className="mt-1 flex flex-wrap items-center gap-1.5">
              <Badge tone={type.tone}>{type.label}</Badge>
              {row.targetShopName && <span className="truncate text-[11px] text-slate-500">{row.targetShopName}</span>}
            </span>
          </div>
        );
      },
    },
    {
      header: 'Created',
      key: 'createdAt',
      render: (row) => (
        <div className="text-xs">
          <span className="block font-medium text-slate-800">{formatISTDateTime(row.createdAt)}</span>
          <span className="text-slate-500">{row.createdByAdminName || 'System'}</span>
        </div>
      ),
    },
    {
      header: 'Size',
      key: 'sizeFormatted',
      align: 'right',
      render: (row) => (
        <div className="text-xs">
          <span className="block font-semibold text-slate-800">{row.sizeFormatted || '0 KB'}</span>
          <span className="text-slate-500">{(row.totalRecordsCount || 0).toLocaleString('en-IN')} records</span>
        </div>
      ),
    },
    {
      header: 'Status',
      key: 'status',
      render: (row) => {
        const v = statusView(row.status);
        return <span title={row.errorMessage || undefined}><Badge tone={v.tone} dot>{v.label}</Badge></span>;
      },
    },
    {
      header: 'Integrity',
      key: 'verification',
      render: (row) => {
        const v = verificationView(row);
        return <Badge tone={v.tone} title={v.title}>{v.label}</Badge>;
      },
    },
    {
      header: 'Actions',
      key: 'actions',
      align: 'right',
      render: (row) => {
        const isDone = row.status === 'COMPLETED';
        const iconBtn = 'rounded-md p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800 disabled:opacity-40';
        return (
          <div className="flex items-center justify-end gap-1">
            <button onClick={() => handleViewDetails(row)} title="Details" aria-label={`Details of ${row.backupId}`} className={iconBtn}>
              <Eye className="h-4 w-4" />
            </button>
            {isDone && (
              <button onClick={() => handleVerify(row)} disabled={verifyingId === row.backupId} title="Verify checksums" aria-label={`Verify ${row.backupId}`} className={iconBtn}>
                <ShieldCheck className={`h-4 w-4 ${verifyingId === row.backupId ? 'animate-pulse text-teal-600' : ''}`} />
              </button>
            )}
            {superAdmin && isDone && row.verification?.status !== 'FAILED' && (
              <button onClick={() => openRestoreWizard(row)} title="Restore missing records" className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-semibold text-blue-700 hover:bg-blue-50">
                <RotateCcw className="h-3.5 w-3.5" /> Restore
              </button>
            )}
            {superAdmin && isDone && (
              <button onClick={() => handleDownloadPayload(row)} title="Download (without password hashes)" aria-label={`Download ${row.backupId}`} className={iconBtn}>
                <Download className="h-4 w-4" />
              </button>
            )}
            {superAdmin && row.status !== 'IN_PROGRESS' && (
              <button
                onClick={() => { setSelectedBackupToDelete(row); setDeleteConfirmText(''); }}
                title="Delete"
                aria-label={`Delete ${row.backupId}`}
                className="rounded-md p-1.5 text-slate-500 hover:bg-rose-50 hover:text-rose-600"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            )}
          </div>
        );
      },
    },
  ];

  const restoreHistoryColumns = [
    {
      header: 'RESTORE ID',
      key: 'restoreId',
      render: (row) => (
        <span className="font-mono font-bold text-slate-900 block">{row.restoreId}</span>
      ),
    },
    {
      header: 'SOURCE BACKUP',
      key: 'sourceBackupId',
      render: (row) => (
        <span className="font-mono text-slate-600 text-xs font-semibold">{row.sourceBackupId}</span>
      ),
    },
    {
      header: 'SAFETY BACKUP',
      key: 'safetyBackupId',
      render: (row) => (
        <span className="font-mono text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-200 text-[11px]">
          {row.safetyBackupId || 'PRE_RESTORE'}
        </span>
      ),
    },
    {
      header: 'TARGET USER & USER ID',
      key: 'targetUserName',
      render: (row) => (
        <div>
          <span className="font-bold text-slate-900 text-xs block">{row.targetUserName}</span>
          {row.targetUserId && row.targetUserId !== 'ALL' && (
            <span className="text-[10px] font-mono text-blue-700 font-bold block">User ID: {row.targetUserId}</span>
          )}
          {row.ticketId && (
            <span className="text-[10px] text-purple-700 font-bold">Ticket #{row.ticketId}</span>
          )}
        </div>
      ),
    },
    {
      header: 'RESTORED',
      key: 'summary',
      render: (row) => (
        <span className="font-black text-emerald-800 text-xs font-mono">
          {row.summary?.totalRestored || 0} docs
        </span>
      ),
    },
    {
      header: 'SKIPPED',
      key: 'summarySkipped',
      render: (row) => (
        <span className="font-bold text-slate-500 text-xs font-mono">
          {row.summary?.totalSkipped || 0} docs
        </span>
      ),
    },
    {
      header: 'STATUS',
      key: 'status',
      render: (row) => <StatusBadge status={row.status} />,
    },
    {
      header: 'DATE',
      key: 'createdAt',
      render: (row) => (
        <span className="font-mono text-slate-500 text-xs">
          {formatISTDateTime(row.createdAt)}
        </span>
      ),
    },
  ];

  if (isLoading) {
    return (
      <div className="p-12 text-center text-slate-400 font-medium font-sans">
        <Activity className="w-8 h-8 animate-spin text-blue-600 mx-auto mb-2" />
        <p className="text-xs">Connecting to Backup MongoDB Atlas &amp; loading records...</p>
      </div>
    );
  }

  return (
    <div className="space-y-6 font-sans antialiased text-slate-800">
      {/* SUCCESS / ERROR TOAST MESSAGES */}
      {createSuccessMsg && (
        <div className="p-4 bg-emerald-50 border border-emerald-300 text-emerald-900 text-xs font-bold rounded-2xl flex items-center justify-between shadow-2xs">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span>{createSuccessMsg}</span>
          </div>
          <button onClick={() => setCreateSuccessMsg('')} className="text-emerald-700 hover:text-emerald-900">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}
      {createErrorMsg && (
        <div className="p-4 bg-rose-50 border border-rose-300 text-rose-900 text-xs font-bold rounded-2xl flex items-center justify-between shadow-2xs">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
            <span>{createErrorMsg}</span>
          </div>
          <button onClick={() => setCreateErrorMsg('')} className="text-rose-700 hover:text-rose-900">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {notice && (
        <div role="status" className={`flex items-start justify-between gap-3 rounded-xl border px-4 py-3 text-sm ${notice.tone === 'danger' ? 'border-rose-200 bg-rose-50 text-rose-800' : 'border-emerald-200 bg-emerald-50 text-emerald-800'}`}>
          <span className="flex items-start gap-2">
            {notice.tone === 'danger' ? <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> : <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />}
            <span>{notice.text}</span>
          </span>
          <button onClick={() => setNotice(null)} aria-label="Dismiss" className="opacity-70 hover:opacity-100"><X className="h-4 w-4" /></button>
        </div>
      )}

      <PageHeader
        icon={DatabaseBackup}
        title="Backup & Recovery"
        description="Checksummed backups in the separate backup database, and restores that only add what is missing."
        actions={(
          <>
            <Button icon={RefreshCw} onClick={() => fetchBackupsData(false)} loading={isRefreshing}>Refresh</Button>
            <Button icon={Store} onClick={openShopBackup} disabled={isJobRunning}>Back up one shop</Button>
            <Button variant="primary" icon={Plus} onClick={() => setIsCreateModalOpen(true)} disabled={isJobRunning}>
              {overview?.isBackupRunning ? 'Backup running…' : overview?.isRestoreRunning ? 'Restore running…' : 'Full backup'}
            </Button>
          </>
        )}
      />

      {alerts.items.length > 0 && (
        <Card title="Alerts" description="Problems with backups. They are also e-mailed when ADMIN_ALERT_EMAIL is set." bodyClassName="divide-y divide-slate-100">
          {alerts.items.map((a) => (
            <div key={a._id} className="flex items-start gap-3 px-5 py-3">
              <BellRing className={`mt-0.5 h-4 w-4 shrink-0 ${a.severity === 'CRITICAL' ? 'text-rose-600' : 'text-amber-600'}`} />
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold text-slate-800">{a.title}</p>
                <p className="text-xs text-slate-500">{a.message}</p>
                <p className="mt-0.5 text-[11px] text-slate-400">{formatISTDateTime(a.createdAt)}</p>
              </div>
              <Button size="sm" variant="ghost" onClick={() => markAlertRead(a._id)}>Mark read</Button>
            </div>
          ))}
        </Card>
      )}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard
          label="Last backup"
          icon={Clock}
          tone="blue"
          value={overview?.lastBackupTime ? formatISTDateTime(overview.lastBackupTime) : 'None yet'}
          footer={overview?.lastBackupStatus && overview.lastBackupStatus !== 'NO_BACKUPS'
            ? <Badge tone={statusView(overview.lastBackupStatus).tone} dot>{statusView(overview.lastBackupStatus).label}</Badge>
            : null}
        />
        <StatCard
          label="Last verified full backup"
          icon={ShieldCheck}
          tone={overview?.lastVerifiedBackupId ? 'teal' : 'amber'}
          value={overview?.lastVerifiedBackupAt ? formatISTDateTime(overview.lastVerifiedBackupAt) : 'None'}
          hint={overview?.lastVerifiedBackupId || 'Create a full backup'}
        />
        <StatCard
          label="Storage used"
          icon={HardDrive}
          tone={storageLevel(storage).tone === 'danger' ? 'rose' : storageLevel(storage).tone === 'warning' ? 'amber' : 'teal'}
          value={storage ? `${storage.usedPercent}%` : '—'}
          hint={storage ? `of ${storage.limits.quotaMB} MB · ${storageLevel(storage).label}` : 'Not available'}
        />
        <StatCard
          label="Daily backup (02:30 IST)"
          icon={CalendarClock}
          tone={schedule?.enabled ? 'teal' : 'slate'}
          value={schedule ? (schedule.enabled ? 'On' : 'Off') : '—'}
          hint={schedule?.enabled && schedule.nextRunAt ? `Next: ${formatISTDateTime(schedule.nextRunAt)}` : 'Manual backups only'}
        />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Card
          className="lg:col-span-2"
          title="Storage and daily backup"
          description={storage ? `Measured on the ${storage.sameCluster ? 'cluster that holds both databases' : 'backup database'} (${storage.source}).` : undefined}
        >
          {!settings ? (
            settingsError ? <ErrorState message={settingsError} onRetry={() => fetchBackupsData(false)} /> : <Skeleton className="h-24 w-full" />
          ) : (
            <div className="space-y-5">
              <div>
                <div className="relative h-2.5 overflow-hidden rounded-full bg-slate-100" role="img" aria-label={`Storage ${storage.usedPercent}% used, about ${storage.projectedPercent}% after the next backup`}>
                  <div className="absolute inset-y-0 left-0 bg-teal-200" style={{ width: percentWidth(storage.projectedPercent) }} />
                  <div className={`absolute inset-y-0 left-0 ${storageLevel(storage).tone === 'danger' ? 'bg-rose-500' : storageLevel(storage).tone === 'warning' ? 'bg-amber-500' : 'bg-teal-600'}`} style={{ width: percentWidth(storage.usedPercent) }} />
                  <div className="absolute inset-y-0 w-px bg-amber-600" style={{ left: percentWidth(storage.limits.scheduledMaxPercent) }} title="Daily backups stop here" />
                  <div className="absolute inset-y-0 w-px bg-rose-600" style={{ left: percentWidth(storage.limits.manualMaxPercent) }} title="All backups stop here" />
                </div>
                <dl className="mt-3 grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
                  <div><dt className="text-slate-500">Used</dt><dd className="font-semibold text-slate-800">{formatBytesUi(storage.usedBytes)}</dd></div>
                  <div><dt className="text-slate-500">Next backup (estimate)</dt><dd className="font-semibold text-slate-800">{formatBytesUi(storage.estimateNextBackupBytes)}</dd></div>
                  <div><dt className="text-slate-500">After next backup</dt><dd className="font-semibold text-slate-800">{storage.projectedPercent}%</dd></div>
                  <div><dt className="text-slate-500">Limits</dt><dd className="font-semibold text-slate-800">Daily {storage.limits.scheduledMaxPercent}% · Any {storage.limits.manualMaxPercent}%</dd></div>
                </dl>
              </div>

              <div className="flex flex-col gap-3 rounded-lg bg-slate-50 p-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="text-sm">
                  <p className="flex items-center gap-2 font-semibold text-slate-800">
                    Daily backup at {schedule.timeIST} IST
                    <Badge tone={schedule.enabled ? 'success' : 'neutral'} dot>{schedule.enabled ? 'On' : 'Off'}</Badge>
                  </p>
                  <p className="mt-0.5 text-xs text-slate-500">
                    {settings.lastScheduled
                      ? `Last run ${settings.lastScheduled.scheduledDateKey || ''}: ${statusView(settings.lastScheduled.status).label}${settings.lastScheduled.errorMessage ? ` (${settings.lastScheduled.errorMessage})` : ''}`
                      : 'Has not run yet. When storage is short the day is skipped and an alert is raised.'}
                  </p>
                </div>
                {superAdmin ? (
                  <Button variant={schedule.enabled ? 'secondary' : 'primary'} size="sm" onClick={() => setScheduleTarget(!schedule.enabled)}>
                    {schedule.enabled ? 'Switch off' : 'Switch on'}
                  </Button>
                ) : (
                  <span className="text-xs text-slate-400">Only the super admin can change this</span>
                )}
              </div>

              {superAdmin && (
                <form onSubmit={saveQuota} className="flex flex-wrap items-end gap-2 text-sm">
                  <label className="block">
                    <span className="text-xs text-slate-500">Cluster storage size (MB)</span>
                    <input
                      type="number"
                      min="100"
                      value={quotaInput}
                      onChange={(e) => setQuotaInput(e.target.value)}
                      className="mt-1 block w-36 rounded-lg border border-slate-300 px-3 py-1.5 text-sm focus:border-teal-600 focus:outline-none focus:ring-2 focus:ring-teal-600/20"
                    />
                  </label>
                  <Button type="submit" size="sm" disabled={String(quotaInput) === String(storage.limits.quotaMB)}>Save</Button>
                  <span className="text-xs text-slate-400">512 MB on the Atlas free tier. Change it only after moving to a larger plan.</span>
                </form>
              )}
            </div>
          )}
        </Card>

        <Card title="Retention" description="Old backups are removed by this policy after each daily backup.">
          <ul className="space-y-2 text-xs text-slate-600">
            {describeRetention(settings?.retentionPolicy).map((line) => (
              <li key={line} className="flex gap-2"><CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-teal-600" />{line}</li>
            ))}
          </ul>
          <Button className="mt-4 w-full" icon={Scissors} onClick={openRetentionPreview}>Preview clean-up</Button>
        </Card>
      </div>

      <Card
        bodyClassName=""
        title={(
          <span className="flex items-center gap-1 rounded-lg bg-slate-100 p-1">
            {[['backups', `Backups (${historyPage.total})`], ['restore-history', `Restores (${Array.isArray(restoreHistory) ? restoreHistory.length : 0})`]].map(([id, label]) => (
              <button
                key={id}
                onClick={() => setActiveTab(id)}
                className={`rounded-md px-3 py-1 text-xs font-semibold ${activeTab === id ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700'}`}
              >
                {label}
              </button>
            ))}
          </span>
        )}
        actions={activeTab === 'backups' && (
          <>
            <select aria-label="Backup type" value={historyQuery.type} onChange={(e) => setHistoryQuery({ ...historyQuery, page: 1, type: e.target.value })} className="h-8 rounded-lg border border-slate-300 bg-white px-2 text-xs">
              <option value="">All types</option>
              {Object.entries(BACKUP_TYPES).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
            </select>
            <select aria-label="Backup status" value={historyQuery.status} onChange={(e) => setHistoryQuery({ ...historyQuery, page: 1, status: e.target.value })} className="h-8 rounded-lg border border-slate-300 bg-white px-2 text-xs">
              <option value="">All statuses</option>
              {['COMPLETED', 'IN_PROGRESS', 'FAILED', 'SKIPPED'].map((s) => <option key={s} value={s}>{statusView(s).label}</option>)}
            </select>
          </>
        )}
      >
        {activeTab === 'backups' ? (
          <Table
            columns={columns}
            rows={historyPage.items}
            rowKey={(row) => row.backupId}
            loading={isHistoryLoading}
            error={historyError}
            onRetry={() => setHistoryQuery({ ...historyQuery })}
            emptyTitle="No backups match"
            emptyDescription="Create a full backup to start."
            page={historyPage.page}
            pageSize={historyPage.limit}
            total={historyPage.total}
            onPageChange={(page) => setHistoryQuery({ ...historyQuery, page })}
          />
        ) : (
          <div className="p-4">
            <DataTable columns={restoreHistoryColumns} data={Array.isArray(restoreHistory) ? restoreHistory : []} searchPlaceholder="Search restore ID, user, ticket, backup..." />
          </div>
        )}
      </Card>

      <ConfirmDialog
        isOpen={isShopBackupOpen}
        onClose={() => setIsShopBackupOpen(false)}
        onConfirm={runShopBackup}
        title="Back up one shop"
        description="Copies only this shop's records into the backup database. Nothing in the live database changes."
        confirmLabel="Back up this shop"
        isConfirmDisabled={!selectedShop}
      >
        {selectedShop ? (
          <div className="flex items-center justify-between rounded-lg border border-teal-200 bg-teal-50 px-3 py-2">
            <div>
              <p className="text-sm font-semibold text-slate-900">{selectedShop.ownerName || selectedShop.shopName || 'Shop'}</p>
              <p className="text-xs text-slate-500">{selectedShop.mobile || selectedShop.email || ''} · <span className="font-mono">{selectedShop._id}</span></p>
            </div>
            <Button size="sm" variant="ghost" onClick={() => setSelectedShop(null)}>Change</Button>
          </div>
        ) : (
          <div>
            <label className="block text-xs text-slate-600">
              Find the shop by name, mobile or e-mail
              <input
                autoFocus
                value={shopQuery}
                onChange={(e) => searchShops(e.target.value)}
                className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-teal-600 focus:outline-none focus:ring-2 focus:ring-teal-600/20"
                placeholder="Start typing…"
              />
            </label>
            <ul className="mt-2 max-h-56 divide-y divide-slate-100 overflow-y-auto rounded-lg border border-slate-200">
              {shopResults.length === 0 ? (
                <li className="px-3 py-3 text-center text-xs text-slate-400">{shopQuery ? 'No matching shops' : 'Results appear here'}</li>
              ) : (
                shopResults.map((u) => (
                  <li key={u._id}>
                    <button type="button" onClick={() => setSelectedShop(u)} className="w-full px-3 py-2 text-left hover:bg-slate-50">
                      <span className="block text-sm font-medium text-slate-800">{u.ownerName || u.shopName || 'Shop'}</span>
                      <span className="block text-xs text-slate-500">{u.mobile || u.email || ''}</span>
                    </button>
                  </li>
                ))
              )}
            </ul>
          </div>
        )}
      </ConfirmDialog>

      <ConfirmDialog
        isOpen={scheduleTarget !== null}
        onClose={() => setScheduleTarget(null)}
        onConfirm={saveSchedule}
        title={scheduleTarget ? 'Switch on the daily backup?' : 'Switch off the daily backup?'}
        description={scheduleTarget
          ? 'A full backup runs every day after 02:30 IST, followed by the retention clean-up. A day is skipped, with an alert, when storage is short.'
          : 'No backups run automatically until it is switched on again. Manual backups stay available.'}
        confirmLabel={scheduleTarget ? 'Switch on' : 'Switch off'}
      />

      <ConfirmDialog
        isOpen={Boolean(retentionPreview)}
        onClose={() => setRetentionPreview(null)}
        onConfirm={applyRetention}
        title="Retention clean-up"
        description={retentionPreview
          ? `${retentionPreview.delete.length} backup(s) would be deleted, freeing about ${retentionPreview.freedFormatted}. ${retentionPreview.keep.length} are kept.`
          : ''}
        confirmLabel={superAdmin ? `Delete ${retentionPreview?.delete.length || 0} backup(s)` : 'Only the super admin can apply'}
        requiredText={superAdmin && retentionPreview?.delete.length ? 'APPLY RETENTION' : ''}
        tone="danger"
        isConfirmDisabled={!superAdmin || !retentionPreview?.delete.length}
      >
        {retentionPreview && (
          <div className="space-y-3">
            {retentionPreview.delete.length === 0 ? (
              <p className="rounded-lg bg-emerald-50 px-3 py-2 text-xs text-emerald-800">Nothing to delete: every backup is within the policy.</p>
            ) : (
              <ul className="max-h-48 divide-y divide-slate-100 overflow-y-auto rounded-lg border border-slate-200 text-xs">
                {retentionPreview.delete.map((b) => (
                  <li key={b.backupId} className="flex items-center justify-between gap-2 px-3 py-2">
                    <span className="font-mono text-slate-800">{b.backupId}</span>
                    <span className="text-slate-500">{b.reason}</span>
                  </li>
                ))}
              </ul>
            )}
            <details className="text-xs text-slate-500">
              <summary className="cursor-pointer font-medium text-slate-600">Kept ({retentionPreview.keep.length})</summary>
              <ul className="mt-2 max-h-40 space-y-1 overflow-y-auto">
                {retentionPreview.keep.map((b) => <li key={b.backupId}><span className="font-mono">{b.backupId}</span> — {b.reason}</li>)}
              </ul>
            </details>
          </div>
        )}
      </ConfirmDialog>

      {/* MODAL 1: CREATE BACKUP CONFIRMATION */}
      {isCreateModalOpen && (
        <div className="fixed inset-0 z-50 overflow-y-auto bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl max-w-lg w-full p-6 space-y-5 shadow-2xl border border-slate-200 animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center font-bold">
                  <Database className="w-5 h-5" />
                </div>
                <h3 className="text-base font-extrabold text-slate-900">Create Database Backup</h3>
              </div>
              <button onClick={() => setIsCreateModalOpen(false)} className="text-slate-400 hover:text-slate-600 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-4 bg-blue-50 border border-blue-200 rounded-2xl text-xs text-blue-900 space-y-2">
              <p className="font-bold">Database Snapshot Architecture Notice:</p>
              <p className="text-blue-800 font-medium leading-relaxed">
                This operation will take a complete read-only snapshot of the current <strong>MAIN VEDIXA ERP</strong> database and store it safely into the separate <strong>BACKUP MongoDB Atlas</strong> database.
              </p>
            </div>

            <div className="space-y-2 bg-slate-50 p-4 rounded-2xl border border-slate-200 text-xs">
              <div className="flex justify-between py-1 border-b border-slate-200/60">
                <span className="text-slate-500 font-medium">Source Database:</span>
                <span className="font-mono font-bold text-slate-900">MAIN (Live Production ERP)</span>
              </div>
              <div className="flex justify-between py-1 border-b border-slate-200/60">
                <span className="text-slate-500 font-medium">Destination Cluster:</span>
                <span className="font-mono font-bold text-emerald-700">BACKUP (Atlas Snapshot Store)</span>
              </div>
              <div className="flex justify-between py-1">
                <span className="text-slate-500 font-medium">Operation Impact:</span>
                <span className="font-bold text-emerald-800">100% READ-ONLY on Main DB</span>
              </div>
            </div>

            <div className="flex justify-end gap-3 pt-2">
              <button
                disabled={isCreating}
                onClick={() => setIsCreateModalOpen(false)}
                className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs rounded-xl transition cursor-pointer"
              >
                Cancel
              </button>
              <button
                disabled={isCreating}
                onClick={handleStartBackup}
                className="px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white font-bold text-xs rounded-xl shadow-2xs flex items-center gap-2 transition cursor-pointer"
              >
                {isCreating ? (
                  <>
                    <Activity className="w-4 h-4 animate-spin" />
                    <span>Creating Backup Snapshot...</span>
                  </>
                ) : (
                  <>
                    <Database className="w-4 h-4" />
                    <span>Confirm &amp; Create Backup</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL 2: VIEW BACKUP DETAILS DRAWER */}
      {isDetailsModalOpen && selectedBackupDetails && (
        <div className="fixed inset-0 z-50 overflow-hidden bg-slate-900/50 backdrop-blur-xs flex justify-end">
          <div className="w-full max-w-xl bg-white h-full shadow-2xl flex flex-col justify-between overflow-y-auto font-sans antialiased text-slate-800 border-l border-slate-200 animate-in slide-in-from-right duration-200">
            <div className="p-5 border-b border-slate-200 flex items-center justify-between bg-slate-50">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-xl bg-blue-50 border border-blue-200 text-blue-700 flex items-center justify-center font-bold">
                  <Database className="w-5 h-5" />
                </div>
                <div>
                  <h2 className="text-base font-extrabold text-slate-900 font-mono">{selectedBackupDetails.backupId}</h2>
                  <p className="text-xs text-slate-500 font-medium">Backup Metadata &amp; Collection Breakdown</p>
                </div>
              </div>
              <button onClick={() => setIsDetailsModalOpen(false)} className="w-8 h-8 rounded-lg hover:bg-slate-200 text-slate-500 flex items-center justify-center cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-6 space-y-5 flex-1 overflow-y-auto">
              <div className="grid grid-cols-2 gap-3.5">
                <div className="p-4 bg-slate-50 border border-slate-200 rounded-2xl space-y-1">
                  <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider block">Created Date</span>
                  <span className="text-xs font-mono font-bold text-slate-900 block">
                    {formatISTDateTime(selectedBackupDetails.createdAt)}
                  </span>
                </div>
                <div className="p-4 bg-slate-50 border border-slate-200 rounded-2xl space-y-1">
                  <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider block">Created By</span>
                  <span className="text-xs font-bold text-slate-900 block">{selectedBackupDetails.createdByAdminName || 'System Admin'}</span>
                </div>
                <div className="p-4 bg-emerald-50 border border-emerald-200 rounded-2xl space-y-1">
                  <span className="text-[10px] font-bold text-emerald-800 uppercase tracking-wider block">Snapshot Size</span>
                  <span className="text-sm font-mono font-black text-emerald-900 block">{selectedBackupDetails.sizeFormatted}</span>
                </div>
                <div className="p-4 bg-blue-50 border border-blue-200 rounded-2xl space-y-1">
                  <span className="text-[10px] font-bold text-blue-800 uppercase tracking-wider block">Total Records</span>
                  <span className="text-sm font-mono font-black text-blue-900 block">{(selectedBackupDetails.totalRecordsCount || 0).toLocaleString('en-IN')} docs</span>
                </div>
              </div>

              {/* COLLECTION BREAKDOWN */}
              <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
                <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider flex items-center justify-between">
                  <span>Backed Up ERP Collections ({Array.isArray(selectedBackupDetails.collectionStats) ? selectedBackupDetails.collectionStats.length : 0})</span>
                  <Layers className="w-3.5 h-3.5 text-slate-400" />
                </h3>

                <div className="space-y-2">
                  {Array.isArray(selectedBackupDetails.collectionStats) &&
                    selectedBackupDetails.collectionStats.map((col, idx) => (
                      <div key={idx} className="flex items-center justify-between p-2.5 bg-slate-50 rounded-xl border border-slate-100 text-xs">
                        <span className="font-mono font-bold text-slate-900">{col.collectionName}</span>
                        <div className="flex items-center gap-2">
                          <span className="font-bold text-blue-700 bg-blue-50 px-2 py-0.5 rounded border border-blue-200">{col.recordCount} docs</span>
                          <span className="text-[10px] font-mono text-slate-400">{formatBytes(col.sizeBytes)}</span>
                        </div>
                      </div>
                    ))}
                </div>
              </div>
            </div>

            <div className="p-4 border-t border-slate-200 bg-slate-50 flex items-center justify-between">
              <button
                onClick={() => handleDownloadPayload(selectedBackupDetails)}
                className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs rounded-xl flex items-center gap-2 shadow-2xs cursor-pointer"
              >
                <Download className="w-4 h-4" />
                <span>Download JSON Payload</span>
              </button>
              <button onClick={() => setIsDetailsModalOpen(false)} className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-white font-bold text-xs rounded-xl cursor-pointer">
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL 3: STRICT DELETE CONFIRMATION */}
      {selectedBackupToDelete && (
        <div className="fixed inset-0 z-50 overflow-y-auto bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl max-w-md w-full p-6 space-y-5 shadow-2xl border border-rose-200 animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-center gap-3 text-rose-600 border-b border-rose-100 pb-3">
              <div className="w-10 h-10 rounded-2xl bg-rose-50 flex items-center justify-center font-bold shrink-0">
                <Trash2 className="w-5 h-5 text-rose-600" />
              </div>
              <div>
                <h3 className="text-base font-extrabold text-slate-900">Delete Database Backup</h3>
                <p className="text-xs text-rose-600 font-medium">Permanent Backup Removal</p>
              </div>
            </div>

            <p className="text-xs text-slate-600 font-medium leading-relaxed">
              This action will permanently delete backup snapshot <strong className="font-mono font-bold text-slate-900">{selectedBackupToDelete.backupId}</strong> from the separate Backup MongoDB Atlas database.
            </p>

            <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl space-y-2 text-xs">
              <label className="block text-slate-700 font-bold">
                To confirm deletion, type <span className="font-mono font-extrabold text-rose-700">DELETE</span> in the box below:
              </label>
              <input
                type="text"
                value={deleteConfirmText}
                onChange={(e) => setDeleteConfirmText(e.target.value)}
                placeholder="Type DELETE"
                className="w-full px-3 py-2 bg-white border border-rose-300 rounded-lg text-xs font-mono font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-rose-500"
              />
            </div>

            <div className="flex justify-end gap-3 pt-2">
              <button
                disabled={isDeleting}
                onClick={() => setSelectedBackupToDelete(null)}
                className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs rounded-xl transition cursor-pointer"
              >
                Cancel
              </button>
              <button
                disabled={deleteConfirmText !== 'DELETE' || isDeleting}
                onClick={handleDeleteConfirm}
                className={`px-5 py-2 font-bold text-xs rounded-xl shadow-2xs flex items-center gap-2 transition cursor-pointer ${
                  deleteConfirmText === 'DELETE' && !isDeleting
                    ? 'bg-rose-600 hover:bg-rose-700 text-white'
                    : 'bg-slate-200 text-slate-400 cursor-not-allowed border border-slate-300'
                }`}
              >
                {isDeleting ? 'Deleting Snapshot...' : 'Delete Backup'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* REFINED CLEAN BACKUP RESTORE MODAL */}
      {selectedBackupForRestore && (
        <div className="fixed inset-0 z-50 overflow-y-auto bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl max-w-lg w-full p-6 space-y-5 shadow-2xl border border-slate-200 animate-in fade-in zoom-in-95 duration-150">
            {/* MODAL HEADER */}
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-xl bg-blue-50 text-blue-700 flex items-center justify-center border border-blue-200 shrink-0 font-bold">
                  <RotateCcw className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-base font-extrabold text-slate-900 flex items-center gap-2">
                    <span>Safe Missing-Records-Only Restore</span>
                  </h3>
                  <span className="text-xs font-mono font-bold text-slate-500">
                    Backup ID: {selectedBackupForRestore.backupId}
                  </span>
                </div>
              </div>
              <button
                disabled={restoreStep === 2}
                onClick={() => setSelectedBackupForRestore(null)}
                className="w-8 h-8 rounded-lg hover:bg-slate-100 text-slate-400 hover:text-slate-600 flex items-center justify-center cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* FORM VIEW (STEP 1) */}
            {restoreStep === 1 && (
              <div className="space-y-4 text-xs font-sans">
                {/* 1. TARGET USER SECTION */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <label className="block text-xs font-bold text-slate-800 uppercase tracking-wider">Target User</label>
                    {!selectedUserObj && (
                      <button
                        type="button"
                        onClick={() =>
                          handleSelectUser({
                            _id: 'ALL',
                            ownerName: 'All Users (Full ERP System)',
                            mobile: 'N/A',
                          })
                        }
                        className="text-[11px] text-blue-600 hover:text-blue-800 font-bold underline cursor-pointer"
                      >
                        System-Wide Recovery (All Users)
                      </button>
                    )}
                  </div>

                  {/* SELECTED USER CARD (WHEN A USER IS SELECTED) */}
                  {selectedUserObj ? (
                    <div className="p-3.5 bg-blue-50/70 border border-blue-200 rounded-2xl space-y-2">
                      <div className="flex items-center justify-between border-b border-blue-200/60 pb-1.5">
                        <span className="text-[10px] font-bold text-blue-800 uppercase tracking-wider">Selected Target User</span>
                        <button
                          type="button"
                          onClick={handleClearUser}
                          className="text-xs text-blue-700 hover:text-blue-900 font-bold underline cursor-pointer"
                        >
                          Change User
                        </button>
                      </div>

                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <span className="text-[10px] text-slate-500 font-bold block uppercase">Name</span>
                          <span className="font-extrabold text-slate-900 text-xs block">{selectedUserObj.ownerName}</span>
                        </div>
                        <div>
                          <span className="text-[10px] text-slate-500 font-bold block uppercase">User ID</span>
                          <span className="font-mono font-bold text-blue-700 text-xs flex items-center gap-1">
                            <span>{selectedUserObj._id}</span>
                            {selectedUserObj._id !== 'ALL' && (
                              <button
                                type="button"
                                onClick={() => {
                                  navigator.clipboard.writeText(selectedUserObj._id);
                                  setCopiedUserId(true);
                                  setTimeout(() => setCopiedUserId(false), 2500);
                                }}
                                className="text-[10px] text-slate-500 hover:text-slate-800 underline cursor-pointer"
                              >
                                {copiedUserId ? 'Copied!' : 'Copy'}
                              </button>
                            )}
                          </span>
                        </div>
                        <div>
                          <span className="text-[10px] text-slate-500 font-bold block uppercase">Mobile</span>
                          <span className="font-mono font-bold text-slate-800 text-xs block">{selectedUserObj.mobile || 'N/A'}</span>
                        </div>
                        <div>
                          <span className="text-[10px] text-slate-500 font-bold block uppercase">Business / Shop</span>
                          <span className="font-bold text-emerald-700 text-xs block">{selectedUserObj.businessName || 'N/A'}</span>
                        </div>
                      </div>
                    </div>
                  ) : (
                    /* SEARCH INPUT & DROPDOWN (WHEN NO USER SELECTED) */
                    <div className="space-y-1.5 relative">
                      <div className="relative">
                        <Search className="w-4 h-4 text-slate-400 absolute left-3 top-3" />
                        <input
                          type="text"
                          value={userSearchQuery}
                          onChange={(e) => handleSearchUsers(e.target.value)}
                          placeholder="Search by User ID, name, mobile or business..."
                          className="w-full pl-9 pr-3.5 py-2.5 bg-white border border-slate-300 rounded-xl text-xs font-medium text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500 shadow-2xs"
                        />
                      </div>

                      {/* SEARCH RESULTS OVERLAY LIST */}
                      {userSearchQuery && (
                        <div className="max-h-56 overflow-y-auto border border-slate-200 rounded-xl divide-y divide-slate-100 bg-white shadow-xl absolute left-0 right-0 z-20">
                          {isSearchingUsers ? (
                            <div className="p-3 text-center text-xs text-slate-400 font-medium">Searching user accounts...</div>
                          ) : userSearchError ? (
                            <div className="p-3 text-center text-xs text-rose-600 font-bold">{userSearchError}</div>
                          ) : userSearchResults.length === 0 ? (
                            <div className="p-3 text-center text-xs text-slate-400 font-medium">No matching users found for "{userSearchQuery}"</div>
                          ) : (
                            userSearchResults.map((u) => (
                              <button
                                key={u._id}
                                type="button"
                                onClick={() => handleSelectUser(u)}
                                className="w-full text-left p-3 hover:bg-blue-50 transition cursor-pointer text-xs space-y-0.5"
                              >
                                <div className="flex items-center justify-between">
                                  <span className="font-extrabold text-slate-900">{u.ownerName}</span>
                                  {u.businessName && (
                                    <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 px-1.5 py-0.5 rounded border border-emerald-200">
                                      {u.businessName}
                                    </span>
                                  )}
                                </div>
                                <div className="text-[11px] text-blue-700 font-mono font-bold flex items-center gap-1">
                                  <Fingerprint className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                                  <span>User ID: {u._id}</span>
                                </div>
                                <div className="text-[11px] text-slate-500 font-mono">
                                  Mobile: {u.mobile || 'N/A'} {u.email ? `• ${u.email}` : ''}
                                </div>
                              </button>
                            ))
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* 2. SUPPORT TICKET REFERENCE (OPTIONAL) */}
                <div className="space-y-1">
                  <label className="block text-xs font-bold text-slate-800">Support Ticket Reference ID (Optional)</label>
                  <div className="relative">
                    <LifeBuoy className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                    <input
                      type="text"
                      value={ticketIdInput}
                      onChange={(e) => setTicketIdInput(e.target.value)}
                      placeholder="Ticket ID e.g. SUP-1024"
                      className="w-full pl-9 pr-3.5 py-2 bg-white border border-slate-200 rounded-xl text-xs font-mono font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                  </div>
                </div>

                {/* 3. BACKUP VS CURRENT DATA COMPARISON (ONLY SHOWN AFTER USER SELECTION) */}
                <div className="space-y-3 pt-2 border-t border-slate-100">
                  <div className="flex items-center justify-between">
                    <h4 className="text-xs font-bold text-slate-900 uppercase tracking-wider">Backup vs Current Data</h4>
                    {isAnalyzing && (
                      <span className="text-xs text-blue-600 font-bold flex items-center gap-1.5">
                        <Activity className="w-3.5 h-3.5 animate-spin" /> Comparing records...
                      </span>
                    )}
                  </div>

                  {!targetUserId || !selectedUserObj ? (
                    <div className="p-4 text-center text-xs text-slate-400 font-medium bg-slate-50 rounded-xl border border-slate-200">
                      Select a target user to compare live vs backup data.
                    </div>
                  ) : isAnalyzing ? (
                    <div className="p-6 text-center text-xs text-slate-500 font-medium bg-slate-50 rounded-xl border border-slate-200">
                      <Activity className="w-6 h-6 animate-spin text-blue-600 mx-auto mb-2" />
                      Analyzing backup snapshot vs live data for User ID {selectedUserObj._id}...
                    </div>
                  ) : restoreAnalysis ? (
                    <div className="space-y-3">
                      {/* 3 METRIC BOXES */}
                      <div className="grid grid-cols-3 gap-2 text-center text-xs">
                        <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl">
                          <span className="text-[10px] font-bold text-slate-500 uppercase block">Backup Records</span>
                          <span className="text-sm font-black text-slate-900 font-mono block mt-0.5">
                            {restoreAnalysis.summary?.totalAnalyzed || 0} docs
                          </span>
                        </div>
                        <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl">
                          <span className="text-[10px] font-bold text-slate-500 uppercase block">Current Records</span>
                          <span className="text-sm font-black text-slate-900 font-mono block mt-0.5">
                            {restoreAnalysis.summary?.totalExisting || 0} docs
                          </span>
                        </div>
                        <div className="p-3 bg-blue-50 border border-blue-200 rounded-xl">
                          <span className="text-[10px] font-bold text-blue-800 uppercase block">Missing Records</span>
                          <span className="text-sm font-black text-blue-700 font-mono block mt-0.5">
                            {restoreAnalysis.summary?.totalMissing || 0} docs
                          </span>
                        </div>
                      </div>

                      {/* RESTORE MODE GUARANTEE */}
                      <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl text-xs text-emerald-900 flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0" />
                          <div>
                            <span className="font-bold block">Restore Mode: Missing Records Only</span>
                            <span className="text-[10px] text-emerald-700 font-medium">Existing records will not be overwritten or deleted.</span>
                          </div>
                        </div>
                      </div>

                      {/* SELECTABLE COLLECTIONS BREAKDOWN */}
                      {Array.isArray(restoreAnalysis.collectionSummaries) &&
                        restoreAnalysis.collectionSummaries.some((c) => c.missingCount > 0) && (
                        <div className="bg-slate-50 border border-slate-200 rounded-xl p-3 space-y-2">
                          <div className="flex items-center justify-between">
                            <span className="text-[10px] font-bold text-slate-700 uppercase tracking-wider">
                              Collections to Restore ({selectedCollections.length} selected)
                            </span>
                            <button
                              type="button"
                              onClick={() => {
                                const missingCols = restoreAnalysis.collectionSummaries
                                  .filter((c) => c.missingCount > 0)
                                  .map((c) => c.collectionName);
                                setSelectedCollections(
                                  selectedCollections.length === missingCols.length ? [] : missingCols
                                );
                              }}
                              className="text-[10px] font-bold text-blue-600 hover:text-blue-800 underline cursor-pointer"
                            >
                              {selectedCollections.length ===
                              restoreAnalysis.collectionSummaries.filter((c) => c.missingCount > 0).length
                                ? 'Clear All'
                                : 'Select All Missing'}
                            </button>
                          </div>
                          <div className="max-h-32 overflow-y-auto space-y-1 pr-1">
                            {restoreAnalysis.collectionSummaries
                              .filter((c) => c.missingCount > 0)
                              .map((col) => {
                                const isChecked = selectedCollections.includes(col.collectionName);
                                return (
                                  <label
                                    key={col.collectionName}
                                    className="flex items-center justify-between p-1.5 bg-white rounded-lg border border-slate-200 text-xs cursor-pointer hover:bg-blue-50/40"
                                  >
                                    <span className="flex items-center gap-2 font-mono font-semibold text-slate-800">
                                      <input
                                        type="checkbox"
                                        checked={isChecked}
                                        onChange={() =>
                                          setSelectedCollections((prev) =>
                                            prev.includes(col.collectionName)
                                              ? prev.filter((item) => item !== col.collectionName)
                                              : [...prev, col.collectionName]
                                          )
                                        }
                                        className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                                      />
                                      <span>{col.collectionName}</span>
                                    </span>
                                    <span className="font-mono font-bold text-blue-700 text-[11px]">
                                      +{col.missingCount} missing
                                    </span>
                                  </label>
                                );
                              })}
                          </div>
                        </div>
                      )}
                    </div>
                  ) : null}
                </div>

                {/* MODAL FOOTER ACTIONS */}
                <div className="flex items-center justify-between pt-3 border-t border-slate-100">
                  <button
                    type="button"
                    onClick={() => setSelectedBackupForRestore(null)}
                    className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs rounded-xl cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={
                      !selectedUserObj ||
                      !restoreAnalysis ||
                      isAnalyzing ||
                      isExecutingRestore ||
                      restoreAnalysis?.summary?.totalMissing === 0 ||
                      selectedCollections.length === 0
                    }
                    onClick={handleExecuteRestoreSubmit}
                    className={`px-5 py-2.5 font-bold text-xs rounded-xl shadow-2xs flex items-center gap-2 transition cursor-pointer ${
                      selectedUserObj &&
                      restoreAnalysis &&
                      !isAnalyzing &&
                      !isExecutingRestore &&
                      restoreAnalysis?.summary?.totalMissing > 0 &&
                      selectedCollections.length > 0
                        ? 'bg-blue-600 hover:bg-blue-700 text-white'
                        : 'bg-slate-200 text-slate-400 cursor-not-allowed border border-slate-300'
                    }`}
                  >
                    <RotateCcw className="w-4 h-4" />
                    <span>
                      {restoreAnalysis?.summary?.totalMissing === 0
                        ? 'No Missing Records Found'
                        : `Restore Missing Records (${restoreAnalysis?.summary?.totalMissing || 0})`}
                    </span>
                  </button>
                </div>
              </div>
            )}

            {/* EXECUTING PROGRESS VIEW (STEP 2) */}
            {restoreStep === 2 && (
              <div className="py-8 text-center space-y-3 font-sans">
                <Activity className="w-10 h-10 animate-spin text-blue-600 mx-auto" />
                <h4 className="text-base font-extrabold text-slate-900">Executing Safe Restore...</h4>
                <p className="text-xs text-slate-500 font-medium max-w-sm mx-auto">
                  Creating Pre-Restore Safety Backup &amp; restoring missing records for User ID <strong className="font-mono text-slate-800">{targetUserId}</strong>...
                </p>
              </div>
            )}

            {/* SUMMARY RESULT REPORT VIEW (STEP 3) */}
            {restoreStep === 3 && restoreResult && (
              <div className="space-y-4 text-xs font-sans">
                {restoreResult.status === 'COMPLETED' ? (
                  <div className="p-4 bg-emerald-50 border border-emerald-300 rounded-2xl text-xs text-emerald-950 space-y-1.5">
                    <div className="flex items-center gap-2 font-black text-emerald-900 text-sm">
                      <CheckCircle2 className="w-5 h-5 text-emerald-600" />
                      <span>RESTORE COMPLETED SUCCESSFULLY</span>
                    </div>
                    <p className="text-emerald-800 font-medium">
                      Missing records have been safely inserted. Existing live records were untouched.
                    </p>
                  </div>
                ) : (
                  <div role="alert" className="p-4 bg-amber-50 border border-amber-300 rounded-2xl text-xs text-amber-950 space-y-1.5">
                    <div className="font-black text-amber-900 text-sm">RESTORE NOT FULLY COMPLETED</div>
                    <p className="text-amber-800 font-medium break-words">{restoreResult.errorMessage}</p>
                  </div>
                )}

                <div className="grid grid-cols-2 gap-2 text-xs">
                  <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-0.5">
                    <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">Restore ID</span>
                    <span className="font-mono font-bold text-slate-900 block">{restoreResult.restoreId}</span>
                  </div>
                  <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl space-y-0.5">
                    <span className="text-[10px] font-bold text-emerald-800 uppercase tracking-wider block">Safety Backup Created</span>
                    <span className="font-mono font-bold text-emerald-900 block">{restoreResult.safetyBackupId}</span>
                  </div>
                  <div className="p-3 bg-blue-50 border border-blue-200 rounded-xl space-y-0.5">
                    <span className="text-[10px] font-bold text-blue-800 uppercase tracking-wider block">Total Restored</span>
                    <span className="font-mono font-black text-blue-900 text-sm block">{restoreResult.summary?.totalRestored || 0} docs</span>
                  </div>
                  <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-0.5">
                    <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">Skipped Records</span>
                    <span className="font-mono font-bold text-slate-700 text-sm block">{restoreResult.summary?.totalSkipped || 0} docs</span>
                  </div>
                </div>

                <div className="flex justify-end pt-3 border-t border-slate-100">
                  <button
                    type="button"
                    onClick={() => setSelectedBackupForRestore(null)}
                    className="px-5 py-2 bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs rounded-xl cursor-pointer"
                  >
                    Done &amp; Close
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function formatBytes(bytes) {
  if (!bytes || bytes === 0) return '0 KB';
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}
