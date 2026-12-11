import multer from 'multer';
import path from 'path';
import crypto from 'crypto';
import { uploadToCloudinaryStream } from '../utils/cloudinary.utils.js';
import { cloudinaryProductImageService } from '../modules/products/services/cloudinaryProductImage.service.js';
import { HTTP_STATUS } from '../common/httpStatuses.js';
import { AppError } from '../utils/appError.js';

// Restrict formats strictly to JPG, JPEG, PNG, WEBP (SVG disabled for production security)
const fileFilter = (req, file, cb) => {
  const allowedTypes = /jpeg|jpg|png|webp/;
  const ext = path.extname(file.originalname).toLowerCase().replace('.', '');
  const extMatch = allowedTypes.test(ext);
  const mimeMatch = allowedTypes.test(file.mimetype);

  if (extMatch && mimeMatch) {
    cb(null, true);
  } else {
    cb(new Error('Only JPG, JPEG, PNG, and WEBP image files are allowed. SVG is disabled for security.'), false);
  }
};

// The name and the declared type come from the browser and can be faked.
// The first bytes of the file show what it really is.
export const looksLikeAllowedImage = (buffer) => {
  if (!buffer || buffer.length < 12) return false;
  const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const isPng = buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const isWebp = buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
  return isJpeg || isPng || isWebp;
};

const memoryStorage = multer.memoryStorage();
const MAX_UPLOAD_BYTES = 3 * 1024 * 1024; // Strict 3 MB limit per file

const sha256Of = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');
const isPngBuffer = (buffer) => Boolean(buffer && buffer.length > 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])));

/** Product details sent with the upload, saved as Cloudinary context so the shared library can be searched. */
const productContextFromBody = (body = {}, sha256 = '') => {
  const context = {};
  if (sha256) context.sha256 = sha256;
  const productName = String(body.productName || body.searchableName || '').trim();
  const brand = String(body.brand || '').trim();
  const category = String(body.category || '').trim();
  const unit = String(body.unit || '').trim();
  if (productName) context.productName = productName;
  if (brand) context.brand = brand;
  if (category) context.category = category;
  if (unit) context.unit = unit;
  return context;
};

const uploadErrorToAppError = (err) => (err.code === 'LIMIT_FILE_SIZE'
  ? new AppError('The image is larger than 3 MB.', HTTP_STATUS.PAYLOAD_TOO_LARGE || 413)
  : new AppError(err.message || 'The file could not be uploaded.', HTTP_STATUS.BAD_REQUEST));

/** 409 answer when the exact same image is already in the shared product library. */
const sendDuplicateImageResponse = (res, existingAsset, fileSha256) => {
  const asset = existingAsset.asset || {};
  const ctx = asset.context || existingAsset.context || {};
  const imageUrl = existingAsset.secure_url || asset.secureUrl;
  const details = {
    productName: asset.productName || ctx.productName || ctx.product || ctx.product_name || '',
    brand: asset.brand || ctx.brand || ctx.brandName || ctx.brand_name || '',
    category: asset.category || ctx.category || ctx.categoryName || ctx.category_name || '',
    unit: asset.unit || ctx.unit || ctx.unitName || ctx.unit_name || '',
    sha256: asset.sha256 || ctx.sha256 || fileSha256,
  };

  return res.status(HTTP_STATUS.CONFLICT).json({
    success: false,
    code: 'EXACT_DUPLICATE_IMAGE',
    isExactDuplicate: true,
    isDuplicate: true,
    message: 'This exact image already exists in the product image library.',
    existingAsset: { imageUrl, ...details },
    asset: { imageUrl, ...details },
    duplicate: {
      imageUrl,
      secureUrl: imageUrl,
      url: imageUrl,
      displayName: asset.displayName || details.productName || '',
      createdAt: asset.createdAt || new Date().toISOString(),
      ...details,
    },
  });
};

const createCloudinaryUploadMiddleware = (folder, prefix) => {
  const upload = multer({
    storage: memoryStorage,
    limits: { fileSize: MAX_UPLOAD_BYTES },
    fileFilter,
  });

  return {
    single: (fieldName) => {
      const multerSingle = upload.single(fieldName);
      return (req, res, next) => {
        multerSingle(req, res, async (err) => {
          // Upload problems are the user's to fix, so say what went wrong instead of a 500.
          if (err) return next(uploadErrorToAppError(err));
          if (!req.file) return next();

          if (!looksLikeAllowedImage(req.file.buffer)) {
            return res.status(HTTP_STATUS.BAD_REQUEST).json({
              success: false,
              message: 'The file is not a real JPG, PNG or WEBP image.',
              statusCode: HTTP_STATUS.BAD_REQUEST,
            });
          }

          try {
            const ext = path.extname(req.file.originalname).toLowerCase();
            const fileSha256 = sha256Of(req.file.buffer);
            req.file.sha256 = fileSha256;

            const isForceUpload = req.query.forceUpload === 'true' || req.body.forceUpload === 'true';

            // Exact Duplicate Check for Product Images
            if (folder === 'products' && !isForceUpload) {
              const existingAsset = await cloudinaryProductImageService.findExactDuplicateBySha256(fileSha256);
              if (existingAsset) {
                return sendDuplicateImageResponse(res, existingAsset, fileSha256);
              }
            }

            const uniqueFilename = `${prefix}-${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`;

            const uploadContext = productContextFromBody(req.body, fileSha256);

            const result = await uploadToCloudinaryStream(req.file.buffer, folder, uniqueFilename, {
              context: uploadContext,
            });

            // Populate file object with Cloudinary properties
            req.file.path = result.secure_url || result.url;
            req.file.url = result.secure_url || result.url;
            req.file.secure_url = result.secure_url || result.url;
            req.file.filename = result.public_id || uniqueFilename;
            req.file.public_id = result.public_id || null;

            next();
          } catch (uploadErr) {
            next(uploadErr);
          }
        });
      };
    },
  };
};

export const uploadBrandLogoMiddleware = createCloudinaryUploadMiddleware('brands', 'brand');
export const uploadProductImageMiddleware = createCloudinaryUploadMiddleware('products', 'prod');
export const uploadSupportAttachmentMiddleware = createCloudinaryUploadMiddleware('support', 'req');
export const uploadShopImageMiddleware = createCloudinaryUploadMiddleware('shops', 'shop');

/**
 * Product image with its white background removed in the browser (POST /products/upload-image-cutout).
 * Expects two files: `image` (the transparent PNG cutout) and `originalImage` (the file exactly as the user chose it).
 *  1. The cutout is checked against the shared library first, so a duplicate uploads nothing.
 *  2. The original is stored untouched in fertilizer_erp/product_originals (outside the shared library search).
 *  3. Only then is the cutout added to the shared library, linked to its original through Cloudinary context.
 * If step 2 fails, no cutout is stored, so a cutout never exists without its original.
 */
export const uploadProductCutoutMiddleware = (() => {
  const upload = multer({ storage: memoryStorage, limits: { fileSize: MAX_UPLOAD_BYTES, files: 2 }, fileFilter });
  const parseFiles = upload.fields([{ name: 'image', maxCount: 1 }, { name: 'originalImage', maxCount: 1 }]);
  const badRequest = (res, message) => res.status(HTTP_STATUS.BAD_REQUEST).json({ success: false, message, statusCode: HTTP_STATUS.BAD_REQUEST });

  return (req, res, next) => {
    parseFiles(req, res, async (err) => {
      if (err) return next(uploadErrorToAppError(err));
      const cutout = req.files?.image?.[0];
      const original = req.files?.originalImage?.[0];
      if (!cutout || !original) return badRequest(res, 'Both the processed image and the original image are required.');
      if (!isPngBuffer(cutout.buffer)) return badRequest(res, 'The processed image must be a PNG file.');
      if (!looksLikeAllowedImage(original.buffer)) return badRequest(res, 'The file is not a real JPG, PNG or WEBP image.');

      try {
        const cutoutSha256 = sha256Of(cutout.buffer);
        const originalSha256 = sha256Of(original.buffer);
        const isForceUpload = req.query.forceUpload === 'true' || req.body.forceUpload === 'true';

        if (!isForceUpload) {
          const existingAsset = await cloudinaryProductImageService.findExactDuplicateBySha256(cutoutSha256);
          if (existingAsset) return sendDuplicateImageResponse(res, existingAsset, cutoutSha256);
        }

        const stamp = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
        const originalExt = path.extname(original.originalname).toLowerCase() || '.jpg';
        const productContext = productContextFromBody(req.body);

        const originalResult = await uploadToCloudinaryStream(original.buffer, 'product_originals', `orig-${stamp}${originalExt}`, {
          context: { ...productContext, sha256: originalSha256, variant: 'original' },
        });
        const originalImageUrl = originalResult.secure_url || originalResult.url;

        const cutoutContext = { ...productContext, sha256: cutoutSha256, variant: 'cutout', originalImageUrl, originalSha256 };
        const cutoutResult = await uploadToCloudinaryStream(cutout.buffer, 'products', `prod-${stamp}.png`, { context: cutoutContext });

        req.file = {
          ...cutout,
          sha256: cutoutSha256,
          path: cutoutResult.secure_url || cutoutResult.url,
          url: cutoutResult.secure_url || cutoutResult.url,
          secure_url: cutoutResult.secure_url || cutoutResult.url,
          filename: cutoutResult.public_id || `prod-${stamp}.png`,
          public_id: cutoutResult.public_id || null,
          originalImageUrl,
          libraryContext: { variant: 'cutout', originalImageUrl, originalSha256 },
        };
        next();
      } catch (uploadErr) {
        next(uploadErr);
      }
    });
  };
})();
