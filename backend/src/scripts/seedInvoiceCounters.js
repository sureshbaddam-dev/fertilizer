/**
 * VEDIXA ERP — Invoice Counter Seeding / Migration Script
 * 
 * Safely initializes or synchronizes InvoiceCounter documents from existing SalesInvoice records.
 * Can be run manually or during scheduled maintenance.
 * 
 * Safe operations:
 * - Read-only inspection of SalesInvoices.
 * - Idempotent upsert into InvoiceCounter.
 * - Never decreases an existing counter sequence.
 * - Never modifies or overwrites any existing SalesInvoice records.
 */

import mongoose from 'mongoose';
import { envConfig, validateEnv } from '../config/env.config.js';
import { SalesInvoice } from '../modules/sales/models/salesInvoice.model.js';
import { InvoiceCounter } from '../modules/sales/models/invoiceCounter.model.js';
import { logger } from '../config/logger.config.js';

export async function seedInvoiceCounters() {
  validateEnv();
  const mongoUri = envConfig.mongo?.uri || envConfig.mongo?.mainUri || process.env.MAIN_MONGODB_URI || process.env.MONGO_URI;
  if (!mongoUri) {
    throw new Error('MONGODB_URI is required to run seedInvoiceCounters');
  }

  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(mongoUri);
    logger.info('Connected to MongoDB for InvoiceCounter seeding.');
  }

  // Find all distinct invoices with non-empty invoiceNumber
  const invoices = await SalesInvoice.find({ invoiceNumber: { $exists: true, $ne: '' } })
    .select('userId invoiceNumber createdAt date')
    .lean()
    .exec();

  logger.info(`Found ${invoices.length} total invoices to analyze.`);

  // Group by userId + prefix + period
  const counterMap = new Map();

  for (const inv of invoices) {
    if (!inv.userId || !inv.invoiceNumber) continue;

    // Standard pattern: {ShopLetter}{YYMM}{Seq} e.g. V261101
    const match = inv.invoiceNumber.match(/^([A-Za-z])(\d{4})(\d+)$/);
    if (!match) continue;

    const prefix = match[1].toUpperCase();
    const period = match[2];
    const seq = parseInt(match[3], 10);
    if (isNaN(seq)) continue;

    const key = `${inv.userId.toString()}_${prefix}_${period}`;
    const currMax = counterMap.get(key) || {
      userId: inv.userId,
      prefix,
      period,
      maxSeq: 0,
    };

    if (seq > currMax.maxSeq) {
      currMax.maxSeq = seq;
    }
    counterMap.set(key, currMax);
  }

  logger.info(`Extracted ${counterMap.size} unique tenant counter periods to synchronize.`);

  let createdCount = 0;
  let updatedCount = 0;

  for (const item of counterMap.values()) {
    const existing = await InvoiceCounter.findOne({
      userId: item.userId,
      prefix: item.prefix,
      period: item.period,
    });

    if (!existing) {
      await InvoiceCounter.create({
        userId: item.userId,
        prefix: item.prefix,
        period: item.period,
        seq: item.maxSeq,
      });
      createdCount++;
    } else if (existing.seq < item.maxSeq) {
      existing.seq = item.maxSeq;
      await existing.save();
      updatedCount++;
    }
  }

  logger.info(`Seeding complete: Created ${createdCount}, Updated ${updatedCount} counter records.`);
  return { totalPeriods: counterMap.size, createdCount, updatedCount };
}

// Allow direct CLI execution if run directly
if (process.argv[1]?.endsWith('seedInvoiceCounters.js')) {
  seedInvoiceCounters()
    .then((res) => {
      console.log('InvoiceCounter seeding completed successfully:', res);
      process.exit(0);
    })
    .catch((err) => {
      console.error('InvoiceCounter seeding failed:', err);
      process.exit(1);
    });
}

