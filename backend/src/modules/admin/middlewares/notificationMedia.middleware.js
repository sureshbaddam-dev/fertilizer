import multer from 'multer';
import path from 'path';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { looksLikeAllowedImage } from '../../../middlewares/upload.middleware.js';

// Promotional notification media: one image and/or one short video, checked by extension, declared type
// and the file's own first bytes. Files stay in memory only until they are handed to cloud storage.

export const NOTIFICATION_MEDIA_LIMITS = {
  image: { maxBytes: 5 * 1024 * 1024, extensions: ['.jpg', '.jpeg', '.png', '.webp'], types: ['image/jpeg', 'image/png', 'image/webp'] },
  video: { maxBytes: 25 * 1024 * 1024, extensions: ['.mp4', '.webm'], types: ['video/mp4', 'video/webm'] },
};

/** MP4 (ISO media: "ftyp" at byte 4) or WebM (EBML header with the "webm" document type). */
export const looksLikeAllowedVideo = (buffer) => {
  if (!buffer || buffer.length < 12) return false;
  const isMp4 = buffer.toString('ascii', 4, 8) === 'ftyp';
  const isWebm = buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3
    && buffer.subarray(0, 64).toString('latin1').includes('webm');
  return isMp4 || isWebm;
};

const bad = (message) => new AppError(message, HTTP_STATUS.BAD_REQUEST);
const sizeText = (bytes) => `${Math.round(bytes / (1024 * 1024))} MB`;

/** Checks one received file; returns null when it is acceptable, otherwise the reason. */
export const checkNotificationMedia = (kind, file) => {
  const rule = NOTIFICATION_MEDIA_LIMITS[kind];
  const ext = path.extname(file.originalname || '').toLowerCase();
  if (!rule.extensions.includes(ext) || !rule.types.includes(String(file.mimetype).toLowerCase())) {
    return kind === 'image' ? 'The image must be a JPG, JPEG, PNG or WEBP file.' : 'The video must be an MP4 or WEBM file.';
  }
  if (file.size > rule.maxBytes) return `The ${kind} is larger than ${sizeText(rule.maxBytes)}.`;
  const real = kind === 'image' ? looksLikeAllowedImage(file.buffer) : looksLikeAllowedVideo(file.buffer);
  if (!real) return kind === 'image' ? 'The file is not a real JPG, PNG or WEBP image.' : 'The file is not a real MP4 or WEBM video.';
  return null;
};

const parse = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: NOTIFICATION_MEDIA_LIMITS.video.maxBytes, files: 2, fields: 20, fieldSize: 64 * 1024 },
}).fields([{ name: 'image', maxCount: 1 }, { name: 'video', maxCount: 1 }]);

/**
 * Accepts a JSON body or a multipart form with `image` and `video`. Puts checked files on
 * req.notificationMedia = { image, video }. Sends a clear 400 for anything not allowed.
 */
export const parseNotificationMedia = (req, res, next) => {
  if (!req.is('multipart/form-data')) {
    req.notificationMedia = {};
    return next();
  }
  return parse(req, res, (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') return next(bad(`A file is larger than ${sizeText(NOTIFICATION_MEDIA_LIMITS.video.maxBytes)}.`));
      if (err.code === 'LIMIT_UNEXPECTED_FILE' || err.code === 'LIMIT_FILE_COUNT') return next(bad('Attach at most one image and one video.'));
      return next(bad(err.message || 'The files could not be read.'));
    }
    const media = {};
    for (const kind of ['image', 'video']) {
      const file = req.files?.[kind]?.[0];
      if (!file) continue;
      const problem = checkNotificationMedia(kind, file);
      if (problem) return next(bad(problem));
      media[kind] = file;
    }
    req.notificationMedia = media;
    return next();
  });
};
