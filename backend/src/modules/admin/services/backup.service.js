import crypto from 'crypto';
import mongoose from 'mongoose';
import { getBackupDbConnection } from '../../../config/backupDb.config.js';
import { getBackupModels } from '../models/backupAtlas.model.js';
import { getRestoreHistoryModel } from '../models/restoreAtlas.model.js';
import { logAdminAuditAction } from './admin.service.js';
import { logger } from '../../../config/logger.config.js';
import { isTransactionUnsupportedError } from '../../../utils/transaction.utils.js';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { User } from '../../auth/user.model.js';
import { collectionsFor, DOWNLOAD_SECRET_FIELDS } from './backupCollections.js';
import { acquireJobLock, readJobLock, recoverInterruptedJobs, BACKUP_LOCK, RESTORE_LOCK } from './backupJobLock.service.js';
import { assertStorageAllows, formatBytes } from './backupStorage.service.js';
import { adminAlertService } from './adminAlert.service.js';

export const SINGLE_SNAPSHOT_LIMIT_BYTES = 12 * 1024 * 1024; // older backups: one document up to this size
export const CHUNK_TARGET_BYTES = 4 * 1024 * 1024; // the most backup text held in memory at once
const MIRROR_BATCH_SIZE = 500;
const ADMIN_ROLES = ['super_admin', 'admin', 'finance_admin', 'support_admin'];

// Extended JSON keeps ObjectId and Date values intact; plain JSON turns them into text
const { EJSON } = mongoose.mongo.BSON;

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const ID_PREFIX = { MANUAL: 'BACKUP', SCHEDULED: 'AUTO', SAFETY: 'SAFETY', SHOP: 'SHOP' };
const makeBackupId = (backupType) => {
  const stamp = new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 14);
  return `${ID_PREFIX[backupType]}-${stamp}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
};

/** Backups made before backup types existed: safety backups are recognised by their id. */
export const backupTypeOf = (meta) => meta?.backupType || (String(meta?.backupId || '').startsWith('SAFETY-') ? 'SAFETY' : 'MANUAL');

/**
 * Splits snapshotData into BSON-safe JSON chunk strings <= chunkTargetBytes,
 * including splitting large individual collections across multiple chunks. (Older backup format.)
 */
export function serializeSnapshotToChunks(snapshotMap, chunkTargetBytes = CHUNK_TARGET_BYTES) {
  const chunks = [];
  let currentChunkMap = {};
  let currentBytes = 2; // '{}'

  const flushCurrentChunk = () => {
    if (Object.keys(currentChunkMap).length === 0) return;
    const payloadJson = EJSON.stringify(currentChunkMap);
    chunks.push({
      chunkIndex: chunks.length,
      payloadJson,
      sizeBytes: Buffer.byteLength(payloadJson),
    });
    currentChunkMap = {};
    currentBytes = 2;
  };

  for (const [colName, records] of Object.entries(snapshotMap || {})) {
    const arr = Array.isArray(records) ? records : [];
    if (arr.length === 0) {
      const emptyEntryBytes = Buffer.byteLength(JSON.stringify(colName)) + 4;
      if (currentBytes + emptyEntryBytes > chunkTargetBytes && Object.keys(currentChunkMap).length > 0) {
        flushCurrentChunk();
      }
      currentChunkMap[colName] = [];
      currentBytes += emptyEntryBytes;
      continue;
    }

    for (const record of arr) {
      const recordJson = EJSON.stringify(record);
      const recordBytes = Buffer.byteLength(recordJson) + 1;
      const keyOverhead = currentChunkMap[colName] ? 0 : Buffer.byteLength(JSON.stringify(colName)) + 5;

      if (currentBytes + keyOverhead + recordBytes > chunkTargetBytes && Object.keys(currentChunkMap).length > 0) {
        flushCurrentChunk();
      }

      if (!currentChunkMap[colName]) {
        currentChunkMap[colName] = [];
        currentBytes += Buffer.byteLength(JSON.stringify(colName)) + 5;
      }
      currentChunkMap[colName].push(record);
      currentBytes += recordBytes;
    }
  }

  flushCurrentChunk();
  return chunks.map((c) => ({ ...c, totalChunks: chunks.length }));
}

/**
 * Reassembles ordered BackupChunk documents back into snapshotData map.
 */
export function reassembleChunksToSnapshot(chunkDocs) {
  const snapshotData = {};
  const sorted = [...(chunkDocs || [])].sort((a, b) => a.chunkIndex - b.chunkIndex);
  for (const chunk of sorted) {
    const part = typeof chunk.payloadJson === 'string' ? EJSON.parse(chunk.payloadJson) : chunk.payloadJson;
    if (!part || typeof part !== 'object') continue;
    for (const [colName, records] of Object.entries(part)) {
      if (!Array.isArray(snapshotData[colName])) {
        snapshotData[colName] = [];
      }
      if (Array.isArray(records) && records.length > 0) {
        snapshotData[colName].push(...records);
      }
    }
  }
  return snapshotData;
}

export async function loadBackupSnapshotData(backupConn, backupId) {
  const { SnapshotModel, ChunkModel } = getBackupModels(backupConn);
  const snapshot = await SnapshotModel.findOne({ backupId }).lean();
  if (!snapshot || !snapshot.snapshotData) {
    throw new Error('Backup payload not found');
  }

  if (snapshot.snapshotData.__chunked === true) {
    const chunkDocs = await ChunkModel.find({ backupId }).sort({ chunkIndex: 1 }).lean();
    const isComplete = chunkDocs.length > 0
      && chunkDocs.length === snapshot.snapshotData.totalChunks
      && chunkDocs.every((chunk, index) => chunk.chunkIndex === index);
    if (!isComplete) {
      throw new Error('Backup chunk data is missing or corrupted');
    }
    return reassembleChunksToSnapshot(chunkDocs);
  }

  return snapshot.snapshotData;
}

/**
 * Only the records `keep(collectionName, record)` accepts, read one chunk at a time, so a single shop can be
 * taken out of a large full backup without holding every shop in memory. Older one-piece backups are read
 * whole and then filtered.
 */
export async function loadBackupRecordsWhere(backupConn, backupId, keep) {
  const { SnapshotModel, ChunkModel } = getBackupModels(backupConn);
  const snapshot = await SnapshotModel.findOne({ backupId }).lean();
  if (!snapshot || !snapshot.snapshotData) throw new Error('Backup payload not found');
  const out = {};
  const take = (part) => {
    for (const [colName, records] of Object.entries(part || {})) {
      if (!Array.isArray(records)) continue;
      const kept = records.filter((r) => keep(colName, r));
      if (kept.length) (out[colName] ||= []).push(...kept);
    }
  };
  if (snapshot.snapshotData.__chunked !== true) {
    take(snapshot.snapshotData);
    return out;
  }
  let expected = 0;
  const cursor = ChunkModel.find({ backupId }).sort({ chunkIndex: 1 }).lean().cursor();
  for await (const chunk of cursor) {
    if (chunk.chunkIndex !== expected) throw new Error('Backup chunk data is missing or corrupted');
    expected += 1;
    take(typeof chunk.payloadJson === 'string' ? EJSON.parse(chunk.payloadJson) : chunk.payloadJson);
  }
  if (expected === 0 || expected !== snapshot.snapshotData.totalChunks) throw new Error('Backup chunk data is missing or corrupted');
  return out;
}

/** Throws when a stored snapshot does not hold the number of records recorded for it. */
export function assertSnapshotMatchesStats(snapshotData, collectionStats) {
  for (const { collectionName, recordCount } of collectionStats || []) {
    const stored = snapshotData[collectionName]?.length || 0;
    if (stored !== recordCount) {
      throw new Error(`Backup is incomplete: ${collectionName} holds ${stored} of ${recordCount} records`);
    }
  }
}

/**
 * Checks a stored backup without changing anything.
 * Format 2: every chunk against its SHA-256, the records in it, each collection's checksum and count, and the
 * backup's overall checksum, reading one chunk at a time. Older backups: record counts only.
 * Throws with the first problem found; returns how it was checked.
 */
export async function verifyBackupData(backupConn, metadata) {
  const { ChunkModel } = getBackupModels(backupConn);
  if ((metadata.formatVersion || 1) < 2) {
    assertSnapshotMatchesStats(await loadBackupSnapshotData(backupConn, metadata.backupId), metadata.collectionStats);
    return { method: 'Record counts (older backup without checksums)', message: 'Every collection holds the recorded number of records.' };
  }

  const perCollection = new Map();
  let expectedIndex = 0;
  const cursor = ChunkModel.find({ backupId: metadata.backupId }).sort({ chunkIndex: 1 }).lean().cursor();
  for await (const chunk of cursor) {
    if (chunk.chunkIndex !== expectedIndex) {
      throw new Error(`Backup chunk data is missing or corrupted: chunk ${expectedIndex} is missing`);
    }
    expectedIndex += 1;
    if (sha256(chunk.payloadJson) !== chunk.sha256) {
      throw new Error(`Backup chunk data is missing or corrupted: chunk ${chunk.chunkIndex} (${chunk.collectionName}) does not match its checksum`);
    }
    const records = EJSON.parse(chunk.payloadJson)?.[chunk.collectionName];
    if (!Array.isArray(records) || records.length !== chunk.recordCount) {
      throw new Error(`Backup chunk data is missing or corrupted: chunk ${chunk.chunkIndex} does not hold its ${chunk.recordCount} records`);
    }
    const entry = perCollection.get(chunk.collectionName) || { hash: crypto.createHash('sha256'), count: 0 };
    entry.hash.update(chunk.sha256);
    entry.count += records.length;
    perCollection.set(chunk.collectionName, entry);
  }
  if (expectedIndex !== metadata.chunkCount) {
    throw new Error(`Backup chunk data is missing or corrupted: ${expectedIndex} of ${metadata.chunkCount} chunks found`);
  }

  const lines = [];
  for (const stat of metadata.collectionStats || []) {
    const entry = perCollection.get(stat.collectionName);
    const hash = entry ? entry.hash.digest('hex') : sha256('');
    perCollection.delete(stat.collectionName);
    if ((entry?.count || 0) !== stat.recordCount) {
      throw new Error(`Backup is incomplete: ${stat.collectionName} holds ${entry?.count || 0} of ${stat.recordCount} records`);
    }
    if (hash !== stat.sha256) throw new Error(`Backup checksum mismatch in ${stat.collectionName}`);
    lines.push(`${stat.collectionName}:${stat.recordCount}:${stat.sha256}`);
  }
  if (perCollection.size) throw new Error(`Backup holds unexpected data: ${[...perCollection.keys()].join(', ')}`);
  if (sha256(lines.join('\n')) !== metadata.checksum) throw new Error('Backup checksum mismatch (overall)');

  return {
    method: 'SHA-256 checksums and record counts',
    message: `${metadata.chunkCount} chunks and ${lines.length} collections match their checksums.`,
  };
}

/** Runs `read(session)` on one point-in-time snapshot; without snapshot support (standalone MongoDB), plainly. */
async function readAtOnePointInTime(read, onRetry) {
  const session = await mongoose.startSession({ snapshot: true });
  try {
    return await read(session);
  } catch (err) {
    const isUnsupported = isTransactionUnsupportedError(err) || /snapshot/i.test(String(err?.message));
    if (!isUnsupported) throw err;
    logger.warn(`Backup without point-in-time reads: ${err.message}`);
    await onRetry();
    return await read(null);
  } finally {
    await session.endSession();
  }
}

/**
 * Streams each collection into checksummed chunks of at most ~4 MB, so the server never holds a whole
 * collection. The live data is only read. Each record is also kept, by its original _id, in a collection of
 * the same name in the backup database (one current copy, no duplicates).
 */
async function streamCollections({ backupConn, backupId, collections, lock }) {
  const { ChunkModel } = getBackupModels(backupConn);
  const run = async (session) => {
    let chunkIndex = 0;
    const stats = [];
    for (const spec of collections) {
      lock.assertHeld();
      const collectionHash = crypto.createHash('sha256');
      let parts = [];
      let partBytes = 0;
      let mirror = [];
      const stat = { collectionName: spec.name, recordCount: 0, sizeBytes: 0, chunkCount: 0 };

      const flushChunk = async () => {
        if (!parts.length) return;
        const payloadJson = `{${JSON.stringify(spec.name)}:[${parts.join(',')}]}`;
        const hash = sha256(payloadJson);
        const sizeBytes = Buffer.byteLength(payloadJson);
        await ChunkModel.create({
          backupId, chunkIndex, totalChunks: 0, payloadJson, sizeBytes,
          collectionName: spec.name, recordCount: parts.length, sha256: hash,
        });
        chunkIndex += 1;
        stat.chunkCount += 1;
        stat.sizeBytes += sizeBytes;
        collectionHash.update(hash);
        parts = [];
        partBytes = 0;
        lock.assertHeld();
      };
      const flushMirror = async () => {
        if (!mirror.length) return;
        const ops = mirror.map((doc) => ({ replaceOne: { filter: { _id: doc._id }, replacement: doc, upsert: true } }));
        mirror = [];
        try {
          await backupConn.collection(spec.name).bulkWrite(ops, { ordered: false });
        } catch (err) {
          logger.warn({ err: err.message, collection: spec.name }, '[backup] Could not update the copy in the backup database');
        }
      };

      let query = spec.model.find(spec.filter);
      if (spec.select) query = query.select(spec.select);
      if (session) query = query.session(session);
      for await (const doc of query.lean().cursor({ batchSize: 500 })) {
        const json = EJSON.stringify(doc);
        parts.push(json);
        partBytes += Buffer.byteLength(json) + 1;
        stat.recordCount += 1;
        mirror.push(doc);
        if (mirror.length >= MIRROR_BATCH_SIZE) await flushMirror();
        if (partBytes >= CHUNK_TARGET_BYTES) await flushChunk();
      }
      await flushChunk();
      await flushMirror();
      stat.sha256 = collectionHash.digest('hex');
      stats.push(stat);
    }
    return { stats, chunkCount: chunkIndex };
  };
  return readAtOnePointInTime(run, () => ChunkModel.deleteMany({ backupId }));
}

const auditAs = (adminUser, req, action, backupId, details) => adminUser && logAdminAuditAction({
  adminId: adminUser._id,
  adminName: adminUser.ownerName,
  adminRole: adminUser.role,
  action,
  targetType: 'BACKUP',
  targetId: backupId,
  targetName: backupId,
  details,
  req,
});

const typeLabel = { MANUAL: 'Manual backup', SCHEDULED: 'Scheduled backup', SAFETY: 'Safety backup', SHOP: 'Shop backup' };

/**
 * Makes one backup. Only one backup runs at a time across all servers (lock in the backup database); a backup
 * is refused while a restore runs (except the safety backup the restore itself takes) and when storage is short.
 * The backup is checked right after it is written; a backup that fails its check is removed and reported.
 */
async function runBackup({ backupType, shopId = null, scheduledDateKey, adminUser = null, req = null, restoreLockJobId = null }) {
  const backupConn = await getBackupDbConnection();
  const { MetadataModel, SnapshotModel, ChunkModel } = getBackupModels(backupConn);
  await recoverInterruptedJobs();

  // A job holding the restore lock (a shop copy) may take its own recovery backup
  const restoreLock = backupType === 'SAFETY' ? null : await readJobLock(RESTORE_LOCK);
  if (restoreLock && !(restoreLockJobId && restoreLock.jobId === restoreLockJobId)) {
    throw new AppError('A restore is running. Start the backup after it has finished.', HTTP_STATUS.CONFLICT);
  }

  let shop = null;
  if (backupType === 'SHOP') {
    if (!mongoose.isValidObjectId(shopId)) throw new AppError('Select a valid shop to back up.', HTTP_STATUS.BAD_REQUEST);
    shop = await User.findById(shopId).select('ownerName mobile role').lean();
    if (!shop) throw new AppError('Shop not found.', HTTP_STATUS.NOT_FOUND);
    if (ADMIN_ROLES.includes(String(shop.role || '').toLowerCase())) {
      throw new AppError('Admin accounts are not shops; use a full backup.', HTTP_STATUS.BAD_REQUEST);
    }
  }

  await assertStorageAllows(backupType === 'SCHEDULED' ? 'SCHEDULED' : 'MANUAL');

  const backupId = makeBackupId(backupType);
  const lock = await acquireJobLock(BACKUP_LOCK, backupId, {
    onHeartbeat: (at) => MetadataModel.updateOne({ backupId }, { $set: { heartbeatAt: at } }),
  });
  if (!lock) throw new AppError('Another backup is running. Please wait for it to finish.', HTTP_STATUS.CONFLICT);

  let metadata = null;
  try {
    try {
      metadata = await MetadataModel.create({
        backupId,
        status: 'IN_PROGRESS',
        backupType,
        scope: backupType === 'SHOP' ? 'SHOP' : 'FULL',
        targetUserId: shop ? String(shop._id) : null,
        targetShopName: shop ? `${shop.ownerName || 'Shop'} (${shop.mobile || 'no mobile'})` : '',
        scheduledDateKey,
        formatVersion: 2,
        heartbeatAt: new Date(),
        createdByAdminId: adminUser?._id ? String(adminUser._id) : 'SYSTEM',
        createdByAdminName: adminUser?.ownerName || adminUser?.name || (backupType === 'SCHEDULED' ? 'System (daily schedule)' : 'System Admin'),
      });
    } catch (err) {
      if (err?.code === 11000 && scheduledDateKey) {
        throw new AppError(`The scheduled backup for ${scheduledDateKey} already exists.`, HTTP_STATUS.CONFLICT);
      }
      throw err;
    }

    const { stats, chunkCount } = await streamCollections({
      backupConn, backupId, collections: collectionsFor(shop ? shop._id : null), lock,
    });
    lock.assertHeld();
    await ChunkModel.updateMany({ backupId }, { $set: { totalChunks: chunkCount } });
    await SnapshotModel.create({ backupId, snapshotData: { __chunked: true, totalChunks: chunkCount, formatVersion: 2 } });

    const totalRecords = stats.reduce((sum, s) => sum + s.recordCount, 0);
    const sizeBytes = stats.reduce((sum, s) => sum + s.sizeBytes, 0);
    Object.assign(metadata, {
      collectionsCount: stats.length,
      totalRecordsCount: totalRecords,
      sizeBytes,
      sizeFormatted: formatBytes(sizeBytes),
      isChunked: true,
      chunkCount,
      collectionStats: stats,
      checksum: sha256(stats.map((s) => `${s.collectionName}:${s.recordCount}:${s.sha256}`).join('\n')),
    });

    // A backup counts as completed only once it has been read back and matches its checksums
    const check = await verifyBackupData(backupConn, metadata);
    metadata.status = 'COMPLETED';
    metadata.completedAt = new Date();
    metadata.verification = { status: 'PASSED', method: check.method, verifiedAt: new Date(), message: check.message };
    await metadata.save();

    await auditAs(
      adminUser, req,
      backupType === 'SHOP' ? 'SHOP_BACKUP_CREATED' : 'DATABASE_BACKUP_CREATED',
      backupId,
      `${typeLabel[backupType]} ${backupId}${shop ? ` of ${metadata.targetShopName}` : ''} created and verified (${metadata.sizeFormatted}, ${totalRecords} records, ${chunkCount} chunks).`
    );
    return metadata;
  } catch (err) {
    const isDuplicateDay = err instanceof AppError && /already exists/.test(err.message);
    if (metadata && !isDuplicateDay) {
      await MetadataModel.updateOne(
        { backupId },
        { $set: { status: 'FAILED', errorMessage: String(err.message || 'Backup failed').slice(0, 1000) } }
      ).catch(() => {});
      await Promise.all([SnapshotModel.deleteOne({ backupId }), ChunkModel.deleteMany({ backupId })]).catch(() => {});
      await adminAlertService.raise({
        type: 'BACKUP_FAILED',
        severity: 'CRITICAL',
        title: `${typeLabel[backupType]} failed`,
        message: `${backupId} did not complete: ${String(err.message || 'unknown error').slice(0, 300)}`,
        relatedId: backupId,
      });
      await auditAs(adminUser, req, 'DATABASE_BACKUP_FAILED', backupId, `${typeLabel[backupType]} ${backupId} failed: ${String(err.message).slice(0, 300)}`);
    }
    throw err;
  } finally {
    await lock.release();
  }
}

/** Safe fields of a backup record for lists and downloads. */
const publicMetadata = (meta) => {
  if (!meta) return meta;
  const { __v, ...rest } = meta;
  return { ...rest, backupType: backupTypeOf(meta) };
};

/** Backups that must not be deleted now: the newest verified full backup, and those a running restore uses. */
export async function protectedBackupIds(backupConn) {
  const { MetadataModel } = getBackupModels(backupConn);
  const RestoreHistoryModel = getRestoreHistoryModel(backupConn);
  const [lastVerified, runningRestores] = await Promise.all([
    MetadataModel.findOne({ status: 'COMPLETED', scope: { $ne: 'SHOP' }, 'verification.status': 'PASSED' })
      .sort({ createdAt: -1 }).select('backupId').lean(),
    RestoreHistoryModel.find({ status: 'IN_PROGRESS' }).select('sourceBackupId safetyBackupId').lean(),
  ]);
  const ids = new Map();
  if (lastVerified) ids.set(lastVerified.backupId, 'the newest verified full backup');
  for (const r of runningRestores) {
    if (r.sourceBackupId) ids.set(r.sourceBackupId, 'used by a running restore');
    if (r.safetyBackupId) ids.set(r.safetyBackupId, 'safety backup of a running restore');
  }
  return ids;
}

export const backupService = {
  /** Full backup (MANUAL), or SAFETY when a restore asks for one. */
  createDatabaseBackup: ({ adminUser, req, isSafety = false }) => runBackup({ backupType: isSafety ? 'SAFETY' : 'MANUAL', adminUser, req }),

  createShopBackup: ({ shopId, adminUser, req, restoreLockJobId = null }) => runBackup({ backupType: 'SHOP', shopId, adminUser, req, restoreLockJobId }),

  /**
   * What a shop backup of this shop would hold right now, counted in the database with the same filters
   * the backup itself uses. Reads counts only, never the records.
   */
  async previewShopBackup(shopId) {
    const { shopDirectoryService } = await import('./shopDirectory.service.js');
    const shop = await shopDirectoryService.get(shopId);
    if (!shop) throw new AppError('Select an existing shop to back up.', HTTP_STATUS.BAD_REQUEST);
    // Raw counts need the real ObjectId: a text ID matches nothing
    const included = collectionsFor(new mongoose.Types.ObjectId(String(shop.shopId)));
    const collections = [];
    for (const c of included) {
      const found = await c.model.collection.countDocuments(c.filter);
      collections.push({
        collection: c.name,
        label: c.label || c.name,
        found,
        eligible: found,
        excluded: 0,
        note: c.name === 'users'
          ? 'Sign-in sessions, refresh tokens and e-mail codes are never stored. Password hashes stay inside the backup database and are removed from downloads.'
          : '',
      });
    }
    const includedNames = new Set(included.map((c) => c.name));
    const { BACKUP_COLLECTIONS } = await import('./backupCollections.js');
    const notIncluded = BACKUP_COLLECTIONS.filter((c) => !includedNames.has(c.name)).map((c) => ({
      collection: c.name,
      label: c.label || c.name,
      reason: c.scope === 'platform' ? 'Shared by all shops: kept in full backups only.' : 'Admin Panel records: kept in full backups only.',
    }));
    return {
      shop,
      collections,
      totalRecords: collections.reduce((sum, c) => sum + c.eligible, 0),
      totalExcluded: 0,
      notIncluded,
      countedAt: new Date(),
    };
  },

  createScheduledBackup: ({ scheduledDateKey }) => runBackup({ backupType: 'SCHEDULED', scheduledDateKey }),

  loadSnapshotData: loadBackupSnapshotData,

  async verifyBackup(backupId, adminUser, req) {
    const backupConn = await getBackupDbConnection();
    const { MetadataModel } = getBackupModels(backupConn);
    const metadata = await MetadataModel.findOne({ backupId: String(backupId) });
    if (!metadata) throw new AppError('Backup not found.', HTTP_STATUS.NOT_FOUND);
    if (metadata.status !== 'COMPLETED') {
      throw new AppError(`Only completed backups can be verified (this one is ${metadata.status}).`, HTTP_STATUS.BAD_REQUEST);
    }
    let verification;
    try {
      const check = await verifyBackupData(backupConn, metadata.toObject());
      verification = { status: 'PASSED', method: check.method, verifiedAt: new Date(), message: check.message };
    } catch (err) {
      verification = { status: 'FAILED', method: 'SHA-256 checksums and record counts', verifiedAt: new Date(), message: String(err.message).slice(0, 500) };
      await adminAlertService.raise({
        type: 'BACKUP_VERIFY_FAILED',
        severity: 'CRITICAL',
        title: 'A backup failed its integrity check',
        message: `${backupId}: ${verification.message}. Do not restore from it.`,
        relatedId: backupId,
      });
    }
    await MetadataModel.updateOne({ backupId: metadata.backupId }, { $set: { verification } });
    await auditAs(adminUser, req, 'DATABASE_BACKUP_VERIFIED', metadata.backupId, `Verified ${metadata.backupId}: ${verification.status}. ${verification.message}`);
    return { backupId: metadata.backupId, verification };
  },

  getBackupOverview: async () => {
    const backupConn = await getBackupDbConnection();
    const { MetadataModel } = getBackupModels(backupConn);
    await recoverInterruptedJobs();

    const [totalBackups, latestBackup, lastVerified, runningBackup, runningRestore] = await Promise.all([
      MetadataModel.countDocuments(),
      MetadataModel.findOne().sort({ createdAt: -1 }).lean(),
      MetadataModel.findOne({ status: 'COMPLETED', scope: { $ne: 'SHOP' }, 'verification.status': 'PASSED' }).sort({ createdAt: -1 }).select('backupId createdAt').lean(),
      readJobLock(BACKUP_LOCK),
      readJobLock(RESTORE_LOCK),
    ]);

    return {
      lastBackupTime: latestBackup ? latestBackup.createdAt : null,
      lastBackupStatus: latestBackup ? latestBackup.status : 'NO_BACKUPS',
      totalBackups: totalBackups || 0,
      latestBackupSize: latestBackup ? latestBackup.sizeFormatted : '0 KB',
      isBackupRunning: Boolean(runningBackup),
      runningBackupId: runningBackup?.jobId || null,
      isRestoreRunning: Boolean(runningRestore),
      lastVerifiedBackupId: lastVerified?.backupId || null,
      lastVerifiedBackupAt: lastVerified?.createdAt || null,
    };
  },

  /** Without `page`: the whole list (as before). With `page`: one page, newest first, optionally filtered. */
  getBackupHistory: async ({ page, limit, type, status } = {}) => {
    const backupConn = await getBackupDbConnection();
    const { MetadataModel } = getBackupModels(backupConn);
    const filter = {};
    if (status && ['IN_PROGRESS', 'COMPLETED', 'FAILED', 'SKIPPED'].includes(String(status))) filter.status = String(status);
    if (type && ID_PREFIX[String(type)]) {
      filter.$or = String(type) === 'MANUAL'
        ? [{ backupType: 'MANUAL' }, { backupType: { $exists: false }, backupId: { $not: /^SAFETY-/ } }]
        : String(type) === 'SAFETY'
          ? [{ backupType: 'SAFETY' }, { backupType: { $exists: false }, backupId: /^SAFETY-/ }]
          : [{ backupType: String(type) }];
    }
    const query = MetadataModel.find(filter).sort({ createdAt: -1 });
    if (page === undefined) return (await query.lean()).map(publicMetadata);

    const p = Math.max(1, parseInt(page, 10) || 1);
    const l = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const [items, total] = await Promise.all([query.skip((p - 1) * l).limit(l).lean(), MetadataModel.countDocuments(filter)]);
    return { items: items.map(publicMetadata), total, page: p, limit: l, pages: Math.max(1, Math.ceil(total / l)) };
  },

  getBackupDetails: async (backupId) => {
    const backupConn = await getBackupDbConnection();
    const { MetadataModel } = getBackupModels(backupConn);
    const metadata = await MetadataModel.findOne({ backupId: String(backupId) }).lean();
    if (!metadata) throw new AppError('Backup not found.', HTTP_STATUS.NOT_FOUND);
    return publicMetadata(metadata);
  },

  /**
   * The download as a series of JSON text parts, one chunk at a time. Password hashes and every other
   * credential field are removed from every record; they never leave the backup database.
   */
  async *downloadParts(backupId) {
    const backupConn = await getBackupDbConnection();
    const { MetadataModel, ChunkModel } = getBackupModels(backupConn);
    const metadata = await MetadataModel.findOne({ backupId: String(backupId) }).lean();
    if (!metadata) throw new AppError('Backup not found.', HTTP_STATUS.NOT_FOUND);
    if (metadata.status !== 'COMPLETED') throw new AppError('Only completed backups can be downloaded.', HTTP_STATUS.BAD_REQUEST);

    const clean = (record) => {
      for (const field of DOWNLOAD_SECRET_FIELDS) delete record[field];
      return JSON.stringify(record);
    };
    yield `{"metadata":${JSON.stringify(publicMetadata(metadata))},"snapshotData":{`;
    if ((metadata.formatVersion || 1) >= 2) {
      let firstCollection = true;
      for (const stat of metadata.collectionStats || []) {
        yield `${firstCollection ? '' : ','}${JSON.stringify(stat.collectionName)}:[`;
        firstCollection = false;
        let firstRecord = true;
        const chunks = ChunkModel.find({ backupId: metadata.backupId, collectionName: stat.collectionName }).sort({ chunkIndex: 1 }).lean().cursor();
        for await (const chunk of chunks) {
          const records = EJSON.parse(chunk.payloadJson)[stat.collectionName] || [];
          if (!records.length) continue;
          yield `${firstRecord ? '' : ','}${records.map(clean).join(',')}`;
          firstRecord = false;
        }
        yield ']';
      }
    } else {
      const data = await loadBackupSnapshotData(backupConn, metadata.backupId);
      yield Object.entries(data).map(([name, records]) => `${JSON.stringify(name)}:[${(records || []).map((r) => clean({ ...r })).join(',')}]`).join(',');
    }
    yield '}}';
  },

  async recordDownload(backupId, adminUser, req) {
    await auditAs(adminUser, req, 'DATABASE_BACKUP_DOWNLOADED', backupId, `Downloaded backup ${backupId} (password hashes and credentials removed).`);
  },

  /** The whole download as one object (small backups and tests). */
  downloadBackupPayload: async (backupId, adminUser, req) => {
    let text = '';
    for await (const part of backupService.downloadParts(backupId)) text += part;
    if (adminUser) await backupService.recordDownload(backupId, adminUser, req);
    return JSON.parse(text);
  },

  deleteBackup: async (backupId, confirmationText, adminUser, req) => {
    if (confirmationText !== 'DELETE') {
      throw new AppError('Deletion cancelled. You must type DELETE to confirm removal.', HTTP_STATUS.BAD_REQUEST);
    }

    const backupConn = await getBackupDbConnection();
    const { MetadataModel, SnapshotModel, ChunkModel } = getBackupModels(backupConn);

    const metadata = await MetadataModel.findOne({ backupId: String(backupId) });
    if (!metadata) throw new AppError('Backup record not found.', HTTP_STATUS.NOT_FOUND);
    if (metadata.status === 'IN_PROGRESS') throw new AppError('This backup is still running.', HTTP_STATUS.CONFLICT);
    const keep = (await protectedBackupIds(backupConn)).get(metadata.backupId);
    if (keep) throw new AppError(`This backup cannot be deleted: it is ${keep}.`, HTTP_STATUS.CONFLICT);

    await Promise.all([
      MetadataModel.deleteOne({ backupId: metadata.backupId }),
      SnapshotModel.deleteOne({ backupId: metadata.backupId }),
      ChunkModel.deleteMany({ backupId: metadata.backupId }),
    ]);

    await auditAs(adminUser, req, 'DATABASE_BACKUP_DELETED', metadata.backupId, `Permanently deleted backup ${metadata.backupId} (${backupTypeOf(metadata)}).`);
    return { message: `Backup ${metadata.backupId} permanently deleted.` };
  },
};
