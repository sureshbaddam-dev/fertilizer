/**
 * VEDIXA ERP – Production-Safe MongoDB Index Management
 * Script: backend/src/scripts/ensureIndexes.js
 *
 * Capabilities:
 *  - Discovers and loads all Mongoose models from src/modules
 *  - Compares schema-declared indexes against actual MongoDB indexes
 *  - Enforces duplicate-data preflight checks before creating unique indexes
 *  - Safe --dry-run (default, read-only) and --apply modes
 *  - NEVER drops existing indexes (no syncIndexes / dropIndexes)
 *  - Granular logging of index specifications, durations, and failures
 *  - Clean database connection lifecycle management
 *
 * Recommended Staging Procedure:
 *  1. Backup staging database.
 *  2. Run dry-run: `npm run db:indexes:check`
 *  3. Review reported missing indexes and preflight duplicate warnings.
 *  4. If duplicate data is reported, manually inspect and resolve duplicates in database.
 *  5. Run apply: `npm run db:indexes:apply`
 *  6. Verify unique constraints and inspect query execution plans (explain('executionStats')).
 *  7. Repeat approved procedure for production separately during planned maintenance window.
 *
 * Rollback Limitations Notice:
 *  Dropping an index can degrade query performance to COLLSCAN and remove critical unique
 *  constraints. Never automatically drop indexes as a rollback mechanism.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import mongoose from 'mongoose';
import { connectDatabase, disconnectDatabase } from '../config/database.config.js';
import { logger as defaultLogger } from '../config/logger.config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Recursively discover all *.model.js files under directory
 */
export function discoverModelFiles(dir) {
  let modelFiles = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      modelFiles = modelFiles.concat(discoverModelFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.model.js')) {
      modelFiles.push(fullPath);
    }
  }

  return modelFiles;
}

/**
 * Load and register all Mongoose models in src/modules
 */
export async function loadAllModels(baseDir = null) {
  const modulesDir = baseDir || path.resolve(__dirname, '../modules');
  const modelFiles = discoverModelFiles(modulesDir);

  for (const filePath of modelFiles) {
    const fileUrl = pathToFileURL(filePath).href;
    await import(fileUrl);
  }

  return mongoose.models;
}

/**
 * Generate standard index name from keys if not explicitly named
 */
export function generateIndexName(keys) {
  return Object.entries(keys)
    .map(([field, dir]) => `${field}_${dir}`)
    .join('_');
}

/**
 * Canonicalize key pattern for robust comparison
 */
export function canonicalizeKeys(keys) {
  if (!keys || typeof keys !== 'object') return {};
  const canonical = {};
  for (const [k, v] of Object.entries(keys)) {
    canonical[k] = v === 'text' ? 'text' : Number(v) || v;
  }
  return canonical;
}

/**
 * Compare two index key patterns for equality
 */
export function areKeysEqual(keysA, keysB) {
  const canonA = canonicalizeKeys(keysA);
  const canonB = canonicalizeKeys(keysB);

  // Special handling for MongoDB text indexes:
  // Schema defines e.g. { name: 'text', description: 'text' }
  // Mongo DB represents as { _fts: 'text', _ftsx: 1 }
  const isTextA = Object.values(canonA).some((v) => v === 'text');
  const isTextB = Object.keys(canonB).includes('_fts') || Object.values(canonB).some((v) => v === 'text');
  if (isTextA && isTextB) {
    return true;
  }

  const entriesA = Object.entries(canonA);
  const entriesB = Object.entries(canonB);
  if (entriesA.length !== entriesB.length) return false;

  for (let i = 0; i < entriesA.length; i++) {
    const [keyA, valA] = entriesA[i];
    const [keyB, valB] = entriesB[i];
    if (keyA !== keyB || valA !== valB) return false;
  }
  return true;
}

/**
 * Deep equality for filter expressions or objects
 */
function areObjectsEqual(objA, objB) {
  if (!objA && !objB) return true;
  if (!objA || !objB) return false;
  return JSON.stringify(objA) === JSON.stringify(objB);
}

/**
 * Extract schema-declared indexes from a Mongoose model
 */
export function getExpectedIndexes(model) {
  const indexes = [];

  // 1. Schema-level and field-level indexes via schema.indexes()
  const schemaIndexes = model.schema.indexes();
  for (const [keys, options] of schemaIndexes) {
    const opts = options || {};
    const name = opts.name || generateIndexName(keys);
    indexes.push({
      keys: canonicalizeKeys(keys),
      options: {
        ...opts,
        name,
      },
    });
  }

  return indexes;
}

/**
 * Retrieve existing indexes from the database for a given model
 */
export async function getExistingIndexes(model) {
  try {
    const rawIndexes = await model.collection.indexes();
    return rawIndexes.map((idx) => {
      const { v, ...rest } = idx;
      return {
        name: rest.name,
        keys: canonicalizeKeys(rest.key),
        options: rest,
      };
    });
  } catch (err) {
    // NamespaceNotFound (code 26) means collection does not exist yet
    if (err.code === 26 || err.message?.includes('ns does not exist')) {
      return [];
    }
    throw err;
  }
}

/**
 * Compare expected schema indexes against existing DB indexes
 */
export function compareIndexes(expectedIndexes, existingIndexes) {
  const missing = [];
  const existing = [];
  const conflicting = [];
  const obsoleteCandidates = [];

  const matchedExistingNames = new Set();

  for (const expected of expectedIndexes) {
    const match = existingIndexes.find((exist) => areKeysEqual(expected.keys, exist.keys));

    if (!match) {
      missing.push(expected);
    } else {
      matchedExistingNames.add(match.name);
      // Check for conflicts in options (unique, sparse, partialFilterExpression)
      const isUniqueMismatch = Boolean(expected.options?.unique) !== Boolean(match.options?.unique);
      const isSparseMismatch = Boolean(expected.options?.sparse) !== Boolean(match.options?.sparse);
      const isPartialMismatch = !areObjectsEqual(
        expected.options?.partialFilterExpression,
        match.options?.partialFilterExpression
      );

      if (isUniqueMismatch || isSparseMismatch || isPartialMismatch) {
        conflicting.push({
          expected,
          existing: match,
          differences: {
            unique: isUniqueMismatch ? { expected: expected.options?.unique, db: match.options?.unique } : undefined,
            sparse: isSparseMismatch ? { expected: expected.options?.sparse, db: match.options?.sparse } : undefined,
            partialFilter: isPartialMismatch
              ? { expected: expected.options?.partialFilterExpression, db: match.options?.partialFilterExpression }
              : undefined,
          },
        });
      } else {
        existing.push({
          expected,
          existing: match,
        });
      }
    }
  }

  // Find obsolete candidates (existing in DB but not declared in schema, excluding _id_)
  for (const exist of existingIndexes) {
    if (exist.name === '_id_') continue;
    if (!matchedExistingNames.has(exist.name)) {
      obsoleteCandidates.push(exist);
    }
  }

  return { missing, existing, conflicting, obsoleteCandidates };
}

/**
 * Execute duplicate-data preflight check before applying a unique index
 */
export async function runDuplicatePreflight(model, index) {
  if (!index.options?.unique) {
    return { hasDuplicates: false, count: 0, samples: [] };
  }

  const pipeline = [];

  // Respect partialFilterExpression if present
  if (index.options?.partialFilterExpression) {
    pipeline.push({ $match: index.options.partialFilterExpression });
  } else if (index.options?.sparse) {
    // Respect sparse index semantics: ignore documents missing the indexed fields
    const sparseFilters = Object.keys(index.keys).map((k) => ({
      [k]: { $exists: true, $ne: null },
    }));
    if (sparseFilters.length === 1) {
      pipeline.push({ $match: sparseFilters[0] });
    } else if (sparseFilters.length > 1) {
      pipeline.push({ $match: { $and: sparseFilters } });
    }
  }

  // Group by all index key fields
  const groupId = {};
  for (const field of Object.keys(index.keys)) {
    groupId[field] = `$${field}`;
  }

  pipeline.push(
    {
      $group: {
        _id: groupId,
        count: { $sum: 1 },
        docIds: { $push: '$_id' },
      },
    },
    {
      $match: {
        count: { $gt: 1 },
      },
    },
    {
      $limit: 20,
    }
  );

  try {
    const duplicateGroups = await model.aggregate(pipeline).exec();

    if (duplicateGroups.length > 0) {
      const samples = duplicateGroups.map((g) => ({
        keyValues: g._id,
        count: g.count,
        documentIds: (g.docIds || []).slice(0, 5),
      }));

      return {
        hasDuplicates: true,
        count: duplicateGroups.length,
        samples,
      };
    }

    return { hasDuplicates: false, count: 0, samples: [] };
  } catch (err) {
    return {
      hasDuplicates: true,
      error: `Preflight aggregation failed: ${err.message}`,
      count: 1,
      samples: [],
    };
  }
}

/**
 * Main index inspection and application runner
 */
export async function runEnsureIndexes({ isApply = false, logger = defaultLogger } = {}) {
  const modeLabel = isApply ? 'APPLY' : 'DRY-RUN (READ-ONLY)';
  logger.info(`=======================================================`);
  logger.info(`VEDIXA ERP – MongoDB Index Manager [Mode: ${modeLabel}]`);
  logger.info(`=======================================================`);

  const models = await loadAllModels();
  const modelNames = Object.keys(models).sort();
  logger.info(`Loaded ${modelNames.length} registered Mongoose models.`);

  const summary = {
    modelsCount: modelNames.length,
    totalInspected: 0,
    existingCount: 0,
    missingCount: 0,
    conflictsCount: 0,
    obsoleteCandidatesCount: 0,
    preflightFailuresCount: 0,
    createdCount: 0,
    failedCount: 0,
    details: [],
    failures: [],
  };

  for (const modelName of modelNames) {
    const model = models[modelName];
    const collectionName = model.collection.name;

    const expectedIndexes = getExpectedIndexes(model);
    summary.totalInspected += expectedIndexes.length;

    let existingIndexes = [];
    try {
      existingIndexes = await getExistingIndexes(model);
    } catch (err) {
      logger.error(`Failed to inspect existing indexes for ${modelName} (${collectionName}): ${err.message}`);
      summary.failures.push({
        modelName,
        collectionName,
        error: `Failed to inspect collection: ${err.message}`,
      });
      continue;
    }

    const { missing, existing, conflicting, obsoleteCandidates } = compareIndexes(expectedIndexes, existingIndexes);

    summary.existingCount += existing.length;
    summary.missingCount += missing.length;
    summary.conflictsCount += conflicting.length;
    summary.obsoleteCandidatesCount += obsoleteCandidates.length;

    const collectionReport = {
      modelName,
      collectionName,
      expected: expectedIndexes.length,
      existing: existing.length,
      missing: missing.length,
      conflicts: conflicting,
      obsoleteCandidates,
      missingDetails: [],
    };

    if (conflicting.length > 0) {
      logger.warn(`⚠️ [CONFLICT] ${modelName} (${collectionName}) has ${conflicting.length} index definition conflicts!`);
      for (const conf of conflicting) {
        logger.warn(`   Keys: ${JSON.stringify(conf.expected.keys)} Differences: ${JSON.stringify(conf.differences)}`);
      }
    }

    if (obsoleteCandidates.length > 0) {
      logger.info(`ℹ️ [OBSOLETE CANDIDATE] ${modelName} (${collectionName}) has ${obsoleteCandidates.length} unmanaged index(es):`);
      for (const obs of obsoleteCandidates) {
        logger.info(`   Name: '${obs.name}', Keys: ${JSON.stringify(obs.keys)}`);
      }
    }

    for (const missingIndex of missing) {
      const isUnique = Boolean(missingIndex.options?.unique);
      let preflight = { hasDuplicates: false };

      if (isUnique) {
        preflight = await runDuplicatePreflight(model, missingIndex);
      }

      collectionReport.missingDetails.push({
        index: missingIndex,
        preflight,
      });

      if (isUnique && preflight.hasDuplicates) {
        summary.preflightFailuresCount++;
        logger.error(`❌ [PREFLIGHT FAILED] Model ${modelName} (${collectionName}) Unique Index '${missingIndex.options.name}':`);
        logger.error(`   Keys: ${JSON.stringify(missingIndex.keys)}`);
        logger.error(`   Duplicate key collisions detected: ${preflight.count}`);
        for (const sample of preflight.samples || []) {
          logger.error(`   - Key values: ${JSON.stringify(sample.keyValues)}, Count: ${sample.count}, Document IDs: [${sample.documentIds.join(', ')}]`);
        }
      } else {
        logger.info(`🔍 [MISSING] Model ${modelName} (${collectionName}): '${missingIndex.options.name}' Keys: ${JSON.stringify(missingIndex.keys)} Unique: ${isUnique}`);
      }

      // If APPLY mode is active
      if (isApply) {
        if (isUnique && preflight.hasDuplicates) {
          logger.warn(`⏭️ [SKIPPED] Unique index '${missingIndex.options.name}' skipped due to preflight failure.`);
          summary.failedCount++;
          summary.failures.push({
            modelName,
            collectionName,
            index: missingIndex,
            reason: `Preflight failed: duplicate keys detected (${preflight.count} collision groups)`,
          });
        } else {
          const startTime = Date.now();
          try {
            // Apply single missing index using native driver createIndex
            await model.collection.createIndex(missingIndex.keys, missingIndex.options);
            const durationMs = Date.now() - startTime;
            summary.createdCount++;
            logger.info(`✅ [CREATED] Model ${modelName} (${collectionName}) Index '${missingIndex.options.name}' in ${durationMs}ms`);
          } catch (createErr) {
            const durationMs = Date.now() - startTime;
            summary.failedCount++;
            summary.failures.push({
              modelName,
              collectionName,
              index: missingIndex,
              reason: `createIndex failed after ${durationMs}ms: ${createErr.message}`,
            });
            logger.error(`❌ [FAILED] Model ${modelName} (${collectionName}) Index '${missingIndex.options.name}' (${durationMs}ms): ${createErr.message}`);
          }
        }
      }
    }

    summary.details.push(collectionReport);
  }

  logger.info(`=======================================================`);
  logger.info(`INDEX MANAGEMENT RUN SUMMARY [${modeLabel}]`);
  logger.info(`-------------------------------------------------------`);
  logger.info(`Models Inspected:           ${summary.modelsCount}`);
  logger.info(`Total Expected Indexes:     ${summary.totalInspected}`);
  logger.info(`Synchronized / Existing:    ${summary.existingCount}`);
  logger.info(`Missing Indexes:            ${summary.missingCount}`);
  logger.info(`Conflicting Definitions:    ${summary.conflictsCount}`);
  logger.info(`Obsolete Candidates in DB:  ${summary.obsoleteCandidatesCount}`);
  logger.info(`Preflight Duplicate Blocks: ${summary.preflightFailuresCount}`);

  if (isApply) {
    logger.info(`Successfully Created:       ${summary.createdCount}`);
    logger.info(`Failed / Skipped:           ${summary.failedCount}`);
  }
  logger.info(`=======================================================`);

  return summary;
}

/**
 * Standalone CLI execution
 */
async function main() {
  const args = process.argv.slice(2);
  const isApply = args.includes('--apply');
  const isDryRun = args.includes('--dry-run') || !isApply;

  if (isApply && args.includes('--dry-run')) {
    defaultLogger.error('Cannot specify both --apply and --dry-run.');
    process.exit(1);
  }

  // Safety check: protect against accidental production execution
  if (process.env.NODE_ENV === 'production' && !process.env.ALLOW_PRODUCTION_INDEX_RUN) {
    defaultLogger.error('Refusing to run index management against production without ALLOW_PRODUCTION_INDEX_RUN=true.');
    process.exit(1);
  }

  try {
    await connectDatabase();
    const summary = await runEnsureIndexes({ isApply });

    // Exit non-zero if apply mode had failures or preflight blocks
    if (isApply && (summary.failedCount > 0 || summary.failures.length > 0)) {
      defaultLogger.error(`Index management completed with ${summary.failedCount} failures.`);
      process.exit(1);
    }

    process.exit(0);
  } catch (fatalErr) {
    defaultLogger.error(`Fatal error in index management runner: ${fatalErr.message}`);
    process.exit(1);
  } finally {
    await disconnectDatabase();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}

