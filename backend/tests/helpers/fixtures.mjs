const { User } = await import('../../src/modules/auth/user.model.js');
const { Brand } = await import('../../src/modules/masters/models/brand.model.js');
const { Category } = await import('../../src/modules/masters/models/category.model.js');
const { Unit } = await import('../../src/modules/masters/models/unit.model.js');
const { supplierService } = await import('../../src/modules/suppliers/services/supplier.service.js');
const { productService } = await import('../../src/modules/products/services/product.service.js');
const { purchaseService } = await import('../../src/modules/purchases/services/purchase.service.js');
const { customerService } = await import('../../src/modules/customers/services/customer.service.js');
const { salesInvoiceService } = await import('../../src/modules/sales/services/salesInvoice.service.js');

let n = 0;
const digits = (prefix) => {
  n += 1;
  return prefix + String(n).padStart(9, '0');
};

/** A temporary shop with its own masters, plus short helpers that go through the real services. */
export const createShop = async (name = 'Shop') => {
  const user = await User.create({ ownerName: name, mobile: digits('9'), email: `shop${n}@example.test`, emailVerified: true });
  const userId = user._id;
  const brand = await Brand.create({ userId, name: 'IFFCO' });
  const category = await Category.create({ userId, name: 'Fertilizers', slug: 'fertilizers' });
  const unit = await Unit.create({ userId, name: 'Bag', shortName: 'Bag' });
  const supplier = await supplierService.createSupplier({ name: `${name} supplier`, mobile: digits('8') }, userId);

  return {
    user, userId, brand, category, unit, supplier,
    product: (productName, extra = {}) => productService.createProduct({
      name: productName, brandId: String(brand._id), categoryId: String(category._id), defaultUnitId: String(unit._id),
      defaultSellingPrice: 100, ...extra,
    }, userId),
    customer: (customerName) => customerService.createCustomer({ name: customerName, mobile: digits('7') }, userId),
    buy: (product, quantity, extra = {}) => purchaseService.createPurchase({
      supplierId: supplier._id,
      items: [{ productId: product._id, quantity, purchaseRate: 50, sellingPrice: 100, ...extra.item }],
      ...extra.purchase,
    }, userId),
    sell: async (product, qty, extra = {}) => (await salesInvoiceService.createInvoice({
      customerName: 'Walk-in', customerMobile: '', paidAmount: qty * 100,
      items: [{ productId: String(product._id), qty, price: 100, gstRate: 0 }], ...extra,
    }, userId)).invoice,
  };
};

/**
 * Sets a test product's GST rate. Bills are only accepted at a GST rate set up for the product (or one
 * of its batches, or the shop default), so a test that bills at a rate first gives the product that rate.
 */
export const setProductGst = async (product, gstRate) => {
  const { Product } = await import('../../src/modules/products/models/product.model.js');
  await Product.updateOne({ _id: product._id }, { $set: { gstRate } });
};
