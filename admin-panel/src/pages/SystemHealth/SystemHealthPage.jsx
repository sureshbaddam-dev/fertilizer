import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ShieldCheck, RefreshCw, Server, Database, DatabaseBackup, CalendarClock, HardDrive, BellRing, Bug, CheckCircle2, AlertTriangle, XCircle, Zap,
} from 'lucide-react';
import { adminApiService } from '../../services/adminApiService';
import { formatISTDateTime, formatRelativeTimeIST } from '../../utils/adminDateUtils';
import PageHeader from '../../components/ui/PageHeader';
import Card from '../../components/ui/Card';
import Badge from '../../components/ui/Badge';
import Button from '../../components/ui/Button';
import ErrorState from '../../components/ui/ErrorState';
import EmptyState from '../../components/ui/EmptyState';
import { Skeleton } from '../../components/ui/Skeleton';
import { OVERALL, formatBytes, formatUptime, SCHEDULER_ACTIONS } from './healthView';

const Row = ({ label, children }) => (
  <div className="flex items-start justify-between gap-3 py-1.5 text-sm">
    <dt className="text-slate-500">{label}</dt>
    <dd className="text-right font-medium text-slate-800">{children}</dd>
  </div>
);

const StatusPill = ({ ok, okText = 'OK', badText = 'Problem' }) => (
  ok ? <Badge tone="success" dot>{okText}</Badge> : <Badge tone="danger" dot>{badText}</Badge>
);

const CheckCard = ({ icon, title, check, children, actions }) => (
  <Card
    title={<span className="flex items-center gap-2">{React.createElement(icon, { className: 'h-4 w-4 text-teal-700', 'aria-hidden': true })}{title}</span>}
    actions={actions}
  >
    {check && check.ok === false && check.error ? (
      <p className="flex items-center gap-2 text-sm text-rose-700"><XCircle className="h-4 w-4" />{check.error}</p>
    ) : (
      <dl className="divide-y divide-slate-100">{children}</dl>
    )}
  </Card>
);

const ISSUE_ICON = { critical: XCircle, warning: AlertTriangle, info: BellRing };
const ISSUE_TONE = { critical: 'text-rose-700', warning: 'text-amber-700', info: 'text-slate-600' };

export default function SystemHealthPage() {
  const [health, setHealth] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  const load = useCallback(() => {
    setLoading(true);
    setError('');
    adminApiService.getSystemHealth()
      .then(setHealth)
      .catch((err) => setError(err?.response?.data?.message || err?.message || 'Could not run the health check.'))
      .finally(() => setLoading(false));
  }, []);
  useEffect(() => { load(); }, [load]);

  const h = health;
  const overall = h ? OVERALL[h.status] : null;

  return (
    <div className="space-y-5">
      <PageHeader
        icon={ShieldCheck}
        title="System Health"
        description="Live checks run by the server each time this page loads. Nothing here is a fixed label."
        actions={<Button icon={RefreshCw} loading={loading} onClick={load}>Run checks again</Button>}
      />

      {error && !h ? <Card><ErrorState message={error} onRetry={load} /></Card> : !h ? (
        <div className="grid gap-4 md:grid-cols-2">{[1, 2, 3, 4].map((i) => <Card key={i}><Skeleton className="h-28 w-full" /></Card>)}</div>
      ) : (
        <>
          <section className={`flex flex-col gap-3 rounded-xl p-4 ring-1 ring-inset sm:flex-row sm:items-start sm:justify-between ${overall.ring}`}>
            <div className="flex items-start gap-3">
              {h.status === 'HEALTHY' ? <CheckCircle2 className="mt-0.5 h-5 w-5" /> : h.status === 'DOWN' ? <XCircle className="mt-0.5 h-5 w-5" /> : <AlertTriangle className="mt-0.5 h-5 w-5" />}
              <div>
                <p className="font-semibold">{overall.label}</p>
                {h.issues.length === 0 ? <p className="text-sm opacity-80">No problems found by the checks below.</p> : (
                  <ul className="mt-1 space-y-1 text-sm">
                    {h.issues.map((issue, i) => {
                      const Icon = ISSUE_ICON[issue.level] || BellRing;
                      return <li key={i} className={`flex items-start gap-1.5 ${ISSUE_TONE[issue.level]}`}><Icon className="mt-0.5 h-3.5 w-3.5 shrink-0" />{issue.text}</li>;
                    })}
                  </ul>
                )}
              </div>
            </div>
            <p className="shrink-0 text-xs opacity-80">Last check: {formatISTDateTime(h.checkedAt)}</p>
          </section>
          {error && <p role="alert" className="text-xs text-rose-600">{error} Showing the previous result.</p>}

          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            <CheckCard icon={Server} title="API server" check={h.api}>
              <Row label="Status"><StatusPill ok okText="Responding" /></Row>
              <Row label="Up for">{formatUptime(h.api.uptimeSeconds)}</Row>
              <Row label="Started">{formatISTDateTime(h.api.startedAt)}</Row>
              <Row label="Environment">{h.api.environment}</Row>
              <Row label="Node.js">{h.api.nodeVersion}</Row>
              <Row label="Memory in use">{formatBytes(h.api.memory.rssBytes)}</Row>
            </CheckCard>

            <CheckCard icon={Database} title="Main database (MongoDB)" check={h.database}>
              <Row label="Connection"><StatusPill ok={h.database.ok} okText="Connected" badText={h.database.state || 'Not connected'} /></Row>
              {h.database.ok && (
                <>
                  <Row label="Response time">{h.database.pingMs} ms</Row>
                  <Row label="Deployment">{h.database.topology}</Row>
                  <Row label="Collections">{h.database.collections}</Row>
                  <Row label="Documents">{Number(h.database.documents).toLocaleString('en-IN')}</Row>
                  <Row label="Data / indexes">{formatBytes(h.database.dataBytes)} / {formatBytes(h.database.indexBytes)}</Row>
                </>
              )}
            </CheckCard>

            <CheckCard icon={Zap} title="Backup database and cache" check={null}>
              <Row label="Backup database">{h.backupDatabase.ok ? <><StatusPill ok okText="Connected" /> <span className="ml-1 text-xs text-slate-500">{h.backupDatabase.pingMs} ms</span></> : <StatusPill ok={false} badText="Not reachable" />}</Row>
              <Row label="Redis cache">
                {h.redis.ok ? <StatusPill ok okText="Connected" /> : <Badge tone="warning" dot>{h.redis.configured ? `Not connected (${h.redis.state})` : 'Not configured'}</Badge>}
              </Row>
              {!h.redis.ok && <p className="pt-2 text-xs text-slate-500">Without Redis the server keeps working; rate limits are counted per server.</p>}
            </CheckCard>

            <CheckCard icon={DatabaseBackup} title="Backups" check={h.backups} actions={<Link to="/admin/backups" className="text-xs font-semibold text-teal-700 hover:underline">Open</Link>}>
              {h.backups.ok !== false && (
                <>
                  <Row label="Last full backup">{h.backups.lastSuccessfulBackup ? <span title={h.backups.lastSuccessfulBackup.backupId}>{formatRelativeTimeIST(h.backups.lastSuccessfulBackup.at)} · {h.backups.lastSuccessfulBackup.size}</span> : <span className="text-amber-700">None</span>}</Row>
                  <Row label="Last verified backup">{h.backups.lastVerifiedBackup ? <span title={h.backups.lastVerifiedBackup.backupId}>{formatISTDateTime(h.backups.lastVerifiedBackup.at)}</span> : <span className="text-amber-700">None</span>}</Row>
                  <Row label="Backups stored">{h.backups.totalBackups}</Row>
                  <Row label="Running now">{h.backups.isBackupRunning ? 'Backup in progress' : h.backups.isRestoreRunning ? 'Restore in progress' : 'Nothing'}</Row>
                  <Row label="Failed or skipped (7 days)">{h.backups.problemsLast7Days.length ? <Badge tone="warning">{h.backups.problemsLast7Days.length}</Badge> : <Badge tone="success">0</Badge>}</Row>
                  {h.backups.problemsLast7Days.slice(0, 3).map((b) => (
                    <p key={b.backupId} className="py-1 text-xs text-slate-600"><Badge tone={b.status === 'FAILED' ? 'danger' : 'warning'}>{b.status}</Badge> {formatISTDateTime(b.at)} · {b.reason}</p>
                  ))}
                </>
              )}
            </CheckCard>

            <CheckCard icon={CalendarClock} title="Daily backup scheduler" check={h.scheduler}>
              {h.scheduler.ok !== false && (
                <>
                  <Row label="Daily backups">{h.scheduler.enabled ? <Badge tone="success" dot>On · {h.scheduler.timeIST} IST</Badge> : <Badge tone="neutral" dot>Off</Badge>}</Row>
                  <Row label="Scheduler in this server">{h.scheduler.runningInThisServer ? `Running (checks every ${h.scheduler.checkEveryMinutes} min)` : h.scheduler.disabledByEnvironment ? 'Disabled by server setting' : 'Not running'}</Row>
                  <Row label="Next backup">{h.scheduler.nextRunAt ? formatISTDateTime(h.scheduler.nextRunAt) : '—'}</Row>
                  <Row label="Last check">{h.scheduler.lastCheck ? `${SCHEDULER_ACTIONS[h.scheduler.lastCheck.action] || h.scheduler.lastCheck.action} · ${formatRelativeTimeIST(h.scheduler.lastCheck.at)}` : 'No check since the server started'}</Row>
                </>
              )}
            </CheckCard>

            <CheckCard icon={HardDrive} title="Backup storage" check={h.storage}>
              {h.storage.ok !== false && (
                <>
                  <div className="py-2">
                    <div className="mb-1 flex justify-between text-xs text-slate-500"><span>{formatBytes(h.storage.usedBytes)} of {formatBytes(h.storage.quotaBytes)}</span><span>{h.storage.usedPercent}%</span></div>
                    <div className="h-2 overflow-hidden rounded-full bg-slate-100" role="progressbar" aria-valuenow={h.storage.usedPercent} aria-valuemin={0} aria-valuemax={100}>
                      <div className={`h-full rounded-full ${h.storage.usedPercent >= (h.storage.limits?.scheduledMaxPercent || 80) ? 'bg-amber-500' : 'bg-teal-500'}`} style={{ width: `${Math.min(100, h.storage.usedPercent)}%` }} />
                    </div>
                  </div>
                  <Row label="After next backup">{h.storage.projectedPercent}%</Row>
                  <Row label="Measured">{h.storage.source}</Row>
                  <Row label="Scheduled backup allowed">{h.storage.canRunScheduled ? 'Yes' : <span className="text-amber-700">No (limit {h.storage.limits.scheduledMaxPercent}%)</span>}</Row>
                </>
              )}
            </CheckCard>
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <Card title={<span className="flex items-center gap-2"><BellRing className="h-4 w-4 text-teal-700" />System alerts</span>} description={h.alerts.ok !== false ? `${h.alerts.unread} unread` : undefined}>
              {h.alerts.ok === false ? <p className="text-sm text-rose-700">{h.alerts.error}</p> : h.alerts.recent.length === 0 ? <EmptyState title="No alerts" description="Failed, skipped or corrupted backups raise alerts here." /> : (
                <ul className="divide-y divide-slate-100">
                  {h.alerts.recent.map((a) => (
                    <li key={a._id} className="py-2 text-sm">
                      <div className="flex items-center gap-2">
                        <Badge tone={a.severity === 'CRITICAL' ? 'danger' : a.severity === 'WARNING' ? 'warning' : 'info'}>{a.severity}</Badge>
                        <span className={`font-medium ${a.isRead ? 'text-slate-600' : 'text-slate-900'}`}>{a.title}</span>
                      </div>
                      <p className="mt-0.5 text-xs text-slate-500">{a.message} · {formatRelativeTimeIST(a.createdAt)}</p>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
            <Card title={<span className="flex items-center gap-2"><Bug className="h-4 w-4 text-teal-700" />Recent server errors</span>} description={h.errors.ok !== false ? `${h.errors.last24h} in the last 24 hours · messages are redacted` : undefined}>
              {h.errors.ok === false ? <p className="text-sm text-rose-700">{h.errors.error}</p> : h.errors.recent.length === 0 ? <EmptyState title="No server errors recorded" description="Unexpected (5xx) errors are kept for 30 days." /> : (
                <ul className="divide-y divide-slate-100">
                  {h.errors.recent.map((e) => (
                    <li key={e._id} className="py-2 text-xs">
                      <p className="flex flex-wrap items-center gap-2"><Badge tone="danger">{e.statusCode}</Badge><span className="font-mono text-slate-800">{e.method} {e.path}</span></p>
                      <p className="mt-0.5 break-words text-slate-600">{e.name}: {e.message}</p>
                      <p className="text-slate-400">{formatISTDateTime(e.createdAt)}{e.requestId && e.requestId !== '-' ? ` · request ${e.requestId}` : ''}</p>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </div>
        </>
      )}
    </div>
  );
}
