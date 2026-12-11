/**
 * VEDIXA ERP – maintenance: remove an old UNIQUE index on supplier mobile numbers.
 *
 * Earlier versions made supplier mobile numbers unique and later dropped that index automatically
 * while the server was running. The app no longer changes indexes at runtime; this script does it
 * once, on purpose, during planned maintenance.
 *
 *   node src/scripts/dropLegacySupplierMobileIndex.js           # dry run: only reports what it would do
 *   node src/scripts/dropLegacySupplierMobileIndex.js --apply   # drops the old unique index(es)
 *
 * Take a backup first. Only unique indexes containing "mobile" on the suppliers collection are
 * touched; the normal non-unique index { userId: 1, mobile: 1 } stays.
 */
import mongoose from 'mongoose';
import { envConfig } from '../config/env.config.js';

const apply = process.argv.includes('--apply');

const main = async () => {
  const uri = envConfig.mongo.mainUri;
  await mongoose.connect(uri, { autoIndex: false });
  const collection = mongoose.connection.db.collection('suppliers');
  const legacy = (await collection.indexes()).filter((idx) => idx.unique && Object.keys(idx.key || {}).includes('mobile'));
  if (legacy.length === 0) {
    console.log('No old unique supplier mobile index found. Nothing to do.');
  }
  for (const idx of legacy) {
    if (apply) {
      await collection.dropIndex(idx.name);
      console.log(`Dropped ${idx.name}`);
    } else {
      console.log(`Would drop ${idx.name} ${JSON.stringify(idx.key)} (run again with --apply)`);
    }
  }
  await mongoose.disconnect();
};

main().catch(async (err) => {
  console.error('Failed:', err.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
