import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import './helpers/testEnv.mjs';
import { formatISTDateInput } from '../../frontend/src/utils/dateUtils.js';

const { default: mongoose } = await import('mongoose');
const { ShopDiscount } = await import('../src/modules/settings/models/shopDiscount.model.js');
const { shopDiscountService } = await import('../src/modules/settings/services/shopDiscount.service.js');
const { shopDiscountController } = await import('../src/modules/settings/controllers/shopDiscount.controller.js');
const { redisService } = await import('../src/services/redis.service.js');
const { disconnectRedis } = await import('../src/config/redis.config.js');

const patches = [];
function stub(obj, key, fn) {
  patches.push([obj, key, obj[key]]);
  obj[key] = fn;
}

const memoryStore = new Map();
const redisMap = new Map();
const shopId = new mongoose.Types.ObjectId().toString();

function makeDoc(raw) {
  if (!raw) return null;
  return {
    ...raw,
    toObject() {
      return { ...raw };
    },
  };
}

before(() => {
  stub(redisService, 'get', async (key) => (redisMap.has(key) ? redisMap.get(key) : null));
  stub(redisService, 'set', async (key, val) => {
    redisMap.set(key, val);
    return true;
  });
  stub(redisService, 'del', async (key) => {
    redisMap.delete(key);
    return true;
  });

  stub(ShopDiscount, 'findOne', (query) => {
    const key = String(query.userId);
    return {
      lean() {
        return this;
      },
      async exec() {
        const doc = memoryStore.get(key);
        return doc ? { ...doc } : null;
      },
    };
  });

  stub(ShopDiscount, 'findOneAndUpdate', (query, update, opts = {}) => {
    const key = String(query.userId);
    return {
      async exec() {
        const existing = memoryStore.get(key);
        if (!existing && !opts.upsert) return null;
        const base = existing || {
          _id: new mongoose.Types.ObjectId(),
          userId: query.userId,
          discountType: 'percentage',
          discountValue: 0,
          isEnabled: false,
          startDate: null,
          endDate: null,
          notes: '',
        };
        const updated = {
          ...base,
          ...(update?.$set || {}),
          updatedAt: new Date(),
        };
        memoryStore.set(key, updated);
        return makeDoc(updated);
      },
    };
  });
});

after(async () => {
  while (patches.length > 0) {
    const [obj, key, orig] = patches.pop();
    obj[key] = orig;
  }
  await disconnectRedis().catch(() => {});
});

test('saving shop discount without dates (omitted and empty strings) succeeds', async () => {
  const saved = await shopDiscountService.updateShopDiscount(shopId, {
    discountType: 'percentage',
    discountValue: 5,
    isEnabled: true,
    notes: 'Default bill discount',
  });

  assert.equal(saved.discountType, 'percentage');
  assert.equal(saved.discountValue, 5);
  assert.equal(saved.isEnabled, true);
  assert.equal(saved.startDate, null);
  assert.equal(saved.endDate, null);
  assert.equal(saved.notes, 'Default bill discount');

  const clearedEmpty = await shopDiscountService.updateShopDiscount(shopId, {
    discountType: 'percentage',
    discountValue: 7.5,
    isEnabled: true,
    startDate: '',
    endDate: '',
  });
  assert.equal(clearedEmpty.discountValue, 7.5);
  assert.equal(clearedEmpty.startDate, null);
  assert.equal(clearedEmpty.endDate, null);
});

test('saving shop discount with valid dates persists IST day bounds and round-trips in frontend helper', async () => {
  const saved = await shopDiscountService.updateShopDiscount(shopId, {
    discountType: 'percentage',
    discountValue: 10,
    isEnabled: true,
    startDate: '2026-04-01',
    endDate: '2026-04-15',
    notes: 'Kharif Promo',
  });

  assert.ok(saved.startDate instanceof Date);
  assert.ok(saved.endDate instanceof Date);
  assert.equal(saved.startDate.toISOString(), new Date('2026-04-01T00:00:00.000+05:30').toISOString());
  assert.equal(saved.endDate.toISOString(), new Date('2026-04-15T23:59:59.999+05:30').toISOString());
  assert.equal(formatISTDateInput(saved.startDate.toISOString()), '2026-04-01');
  assert.equal(formatISTDateInput(saved.endDate.toISOString()), '2026-04-15');

  const sameDay = await shopDiscountService.updateShopDiscount(shopId, {
    discountType: 'percentage',
    discountValue: 12,
    isEnabled: true,
    startDate: '20/05/2026',
    endDate: '20/05/2026',
  });
  assert.equal(formatISTDateInput(sameDay.startDate), '2026-05-20');
  assert.equal(formatISTDateInput(sameDay.endDate), '2026-05-20');
  assert.ok(sameDay.endDate.getTime() > sameDay.startDate.getTime());
});

test('rejecting startDate later than endDate for both full and partial updates', async () => {
  await assert.rejects(
    () =>
      shopDiscountService.updateShopDiscount(shopId, {
        discountType: 'percentage',
        discountValue: 10,
        isEnabled: true,
        startDate: '2026-06-20',
        endDate: '2026-06-10',
      }),
    (err) => err.statusCode === 400 && /Start date cannot be later than end date/i.test(err.message)
  );

  await assert.rejects(
    () =>
      shopDiscountService.updateShopDiscount(shopId, {
        startDate: '2026-05-25',
      }),
    (err) => err.statusCode === 400 && /Start date cannot be later than end date/i.test(err.message)
  );

  await assert.rejects(
    () =>
      shopDiscountService.updateShopDiscount(shopId, {
        endDate: '2026-05-19',
      }),
    (err) => err.statusCode === 400 && /Start date cannot be later than end date/i.test(err.message)
  );
});

test('rejecting invalid calendar dates, percentage bounds > 100%, and disallowed fields', async () => {
  await assert.rejects(
    () => shopDiscountService.updateShopDiscount(shopId, { startDate: '2026-02-30' }),
    (err) => err.statusCode === 400 && /Invalid startDate/i.test(err.message)
  );

  await assert.rejects(
    () => shopDiscountService.updateShopDiscount(shopId, { endDate: 'not-a-date' }),
    (err) => err.statusCode === 400 && /Invalid endDate/i.test(err.message)
  );

  await assert.rejects(
    () => shopDiscountService.updateShopDiscount(shopId, { discountType: 'percentage', discountValue: 105 }),
    (err) => err.statusCode === 400 && /Percentage discount cannot exceed 100%/i.test(err.message)
  );

  await assert.rejects(
    () => shopDiscountService.updateShopDiscount(shopId, { discountValue: 5, extraUnknownField: true }),
    (err) => err.statusCode === 400 && /Disallowed field\(s\).*extraUnknownField/i.test(err.message)
  );

  const amountDiscount = await shopDiscountService.updateShopDiscount(shopId, {
    discountType: 'fixed',
    discountValue: 250,
  });
  assert.equal(amountDiscount.discountType, 'amount');
  assert.equal(amountDiscount.discountValue, 250);
});

test('updating existing discount settings and enabling/disabling shop discount', async () => {
  const cachedRead = await shopDiscountService.getShopDiscount(shopId);
  assert.equal(cachedRead.discountValue, 250);

  let statusCode = null;
  let jsonBody = null;
  const req = {
    user: { _id: shopId },
    body: {
      discountType: 'percentage',
      discountValue: 8,
      isEnabled: false,
      startDate: '2026-07-01',
      endDate: '2026-07-31',
      notes: 'Disabled Monsoon Campaign',
    },
  };
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(payload) {
      jsonBody = payload;
      return this;
    },
  };

  let nextErr = null;
  await shopDiscountController.updateShopDiscount(req, res, (err) => {
    nextErr = err;
  });

  assert.equal(nextErr, null);
  assert.equal(statusCode, 200);
  assert.equal(jsonBody.success, true);
  assert.equal(jsonBody.data.isEnabled, false);
  assert.equal(jsonBody.data.discountValue, 8);
  assert.equal(formatISTDateInput(jsonBody.data.startDate), '2026-07-01');
  assert.equal(formatISTDateInput(jsonBody.data.endDate), '2026-07-31');

  const afterDisable = await shopDiscountService.getShopDiscount(shopId);
  assert.equal(afterDisable.isEnabled, false);
  assert.equal(afterDisable.discountValue, 8);

  const reEnabled = await shopDiscountService.updateShopDiscount(shopId, {
    isEnabled: true,
    startDate: null,
    endDate: null,
  });
  assert.equal(reEnabled.isEnabled, true);
  assert.equal(reEnabled.startDate, null);
  assert.equal(reEnabled.endDate, null);

  const afterEnable = await shopDiscountService.getShopDiscount(shopId);
  assert.equal(afterEnable.isEnabled, true);
  assert.equal(afterEnable.startDate, null);
  assert.equal(afterEnable.endDate, null);
});

test('shop discount applicability modes (ALL_PRODUCTS, SELECTED_CATEGORIES, EXCLUDE_PRODUCT_DISCOUNT) validate and persist', async () => {
  const cat1 = new mongoose.Types.ObjectId().toString();
  const cat2 = new mongoose.Types.ObjectId().toString();

  await assert.rejects(
    () =>
      shopDiscountService.updateShopDiscount(shopId, {
        applicabilityMode: 'SELECTED_CATEGORIES',
        applicableCategories: [],
      }),
    (err) => err.statusCode === 400 && /select at least one category/i.test(err.message)
  );

  await assert.rejects(
    () =>
      shopDiscountService.updateShopDiscount(shopId, {
        applicabilityMode: 'INVALID_MODE',
      }),
    (err) => err.statusCode === 400 && /Invalid applicabilityMode/i.test(err.message)
  );

  const selected = await shopDiscountService.updateShopDiscount(shopId, {
    applicabilityMode: 'SELECTED_CATEGORIES',
    applicableCategories: [cat1, cat2, cat1],
  });
  assert.equal(selected.applicabilityMode, 'SELECTED_CATEGORIES');
  assert.equal(selected.applicableCategories.length, 2);

  const excluded = await shopDiscountService.updateShopDiscount(shopId, {
    applicabilityMode: 'EXCLUDE_PRODUCT_DISCOUNT',
  });
  assert.equal(excluded.applicabilityMode, 'EXCLUDE_PRODUCT_DISCOUNT');

  const allProducts = await shopDiscountService.updateShopDiscount(shopId, {
    applicabilityMode: 'ALL_PRODUCTS',
    applicableCategories: [],
  });
  assert.equal(allProducts.applicabilityMode, 'ALL_PRODUCTS');
});

