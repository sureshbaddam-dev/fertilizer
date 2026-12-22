import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { cloudinary } from '../../../config/cloudinary.config.js';
import { envConfig } from '../../../config/env.config.js';
import { uploadToCloudinaryStream } from '../../../utils/cloudinary.utils.js';
import { AppError } from '../../../utils/appError.js';
import { logger } from '../../../config/logger.config.js';

// Where admin-uploaded images and videos (promotional notifications, advertisements) are kept: Cloudinary in
// production, a local folder only in development. Files never go into MongoDB. Tests replace the store with
// setMediaStorage.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOCAL_UPLOADS = path.resolve(__dirname, '../../../../uploads');

const defaultStorage = {
  /** kind: 'image' | 'video'; folder: Cloudinary folder. Resolves to { url, publicId, format }. */
  async save(kind, file, folder = 'notifications') {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const name = `${folder === 'notifications' ? 'notif' : folder}-${kind}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`;
    const result = await uploadToCloudinaryStream(file.buffer, folder, name, { resourceType: kind });
    return { url: result.secure_url || result.url, publicId: result.public_id || '', format: result.format || ext.replace('.', '') };
  },
  async remove(kind, publicId) {
    if (!publicId) return;
    if (publicId.startsWith('/uploads/')) {
      await fs.unlink(path.join(LOCAL_UPLOADS, publicId.replace('/uploads/', ''))).catch(() => {});
      return;
    }
    if (envConfig.cloudinary.cloudName) await cloudinary.uploader.destroy(publicId, { resource_type: kind }).catch(() => {});
  },
};

let storage = defaultStorage;

/** For tests: where files go. Pass null to go back to the real storage. */
export const setMediaStorage = (custom) => { storage = custom || defaultStorage; };

export const mediaStorage = {
  save: (kind, file, folder) => storage.save(kind, file, folder),
  remove: (kind, publicId) => storage.remove(kind, publicId),

  /**
   * Stores the given files ({ image, video }) or none at all: on any failure the ones already stored are removed
   * and a 424 with `failureMessage` is thrown (not 5xx, whose text admins never see).
   */
  async saveAll(media, folder, failureMessage) {
    const saved = {};
    try {
      for (const kind of ['image', 'video']) {
        const file = media?.[kind];
        if (!file) continue;
        const s = await storage.save(kind, file, folder);
        saved[kind] = {
          url: s.url, publicId: s.publicId || '', format: s.format || '',
          bytes: file.size || file.buffer?.length || 0, originalName: String(file.originalname || '').slice(0, 200),
        };
      }
      return saved;
    } catch (err) {
      await Promise.all(Object.entries(saved).map(([kind, s]) => storage.remove(kind, s.publicId)));
      logger.error(`Media upload to ${folder} failed: ${err.message}`);
      throw new AppError(failureMessage, 424);
    }
  },
};
