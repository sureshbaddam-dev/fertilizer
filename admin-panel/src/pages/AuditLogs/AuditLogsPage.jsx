import React, { useState, useEffect } from 'react';
import { FileSpreadsheet, RefreshCw } from 'lucide-react';
import DataTable from '../../components/DataTable';
import StatusBadge from '../../components/StatusBadge';
import { adminApiService } from '../../services/adminApiService';
import { formatISTDateTime } from '../../utils/adminDateUtils';

export default function AuditLogsPage() {
  const [logs, setLogs] = useState([]);
  const [isLoading, setIsLoading] = useState(true);

  const fetchLogs = async () => {
    setIsLoading(true);
    try {
      const data = await adminApiService.getAuditLogs();
      setLogs(data || []);
    } catch (err) {
      console.error('Failed to load audit logs:', err);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    fetchLogs();
  }, []);

  const columns = [
    { header: 'Action', key: 'action', render: (row) => <span className="font-extrabold text-emerald-700">{row.action}</span> },
    { header: 'Admin Name', key: 'adminName', render: (row) => <span className="font-bold text-slate-900">{row.adminName}</span> },
    { header: 'Admin Role', key: 'adminRole', render: (row) => <StatusBadge status={row.adminRole} /> },
    { header: 'Target Type', key: 'targetType', render: (row) => <span className="text-[10px] font-bold text-slate-500 uppercase">{row.targetType}</span> },
    { header: 'Details & Rationale', key: 'details', render: (row) => <span className="text-xs text-slate-600 font-medium">{row.details}</span> },
    { header: 'IP Address', key: 'ipAddress', render: (row) => <span className="font-mono text-slate-600 text-[10px]">{row.ipAddress || '127.0.0.1'}</span> },
    { header: 'Timestamp', key: 'createdAt', render: (row) => formatISTDateTime(row.createdAt, '—') },
  ];

  return (
    <div className="space-y-6 font-sans antialiased text-slate-800">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-black text-slate-900 tracking-tight flex items-center gap-2">
            <FileSpreadsheet className="w-6 h-6 text-emerald-600" />
            <span>Immutable Admin Audit Trail Logs</span>
          </h1>
          <p className="text-xs text-slate-500 font-medium">Read-only security logs recording every admin login, subscription grant, backup creation, and setting modification.</p>
        </div>
        <button
          onClick={fetchLogs}
          className="px-3.5 py-2 bg-white hover:bg-slate-50 text-slate-700 text-xs font-bold rounded-xl flex items-center gap-2 border border-slate-200 shadow-xs cursor-pointer transition self-start sm:self-auto"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
          <span>Refresh</span>
        </button>
      </div>

      <DataTable columns={columns} data={logs} searchPlaceholder="Search action, admin, details, target..." />
    </div>
  );
}
