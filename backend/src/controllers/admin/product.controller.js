import { asyncHandler } from '../../utils/asyncHandler.js';
import { sendSuccess } from '../../utils/ApiResponse.js';
import ApiError from '../../utils/ApiError.js';
import Product from '../../models/Product.js';
import Brand from '../../models/Brand.js';
import Order from '../../models/Order.js';
import StockAdjustment from '../../models/StockAdjustment.js';
import { serializeProduct } from '../../serializers/product.serializer.js';
import { refreshStockFlags } from '../../services/inventory.service.js';

/* Every writable field, listed explicitly. Spreading req.body onto a
   document is how someone sets priceFrom by hand and breaks every
   price filter in the catalogue. */
const WRITABLE = [
  'name', 'gender', 'concentration', 'family', 'notes', 'performance',
  'season', 'occasion', 'shortDescription', 'description', 'images',
  'compliance', 'shippingClass', 'isFeatured', 'isNewArrival',
  'isBestSeller', 'status', 'ratingAvg', 'ratingCount',
];

function applyWritable(doc, body) {
  for (const field of WRITABLE) {
    if (body[field] !== undefined) doc[field] = body[field];
  }
}

/** GET /api/admin/products — every status, unlike the public list. */
export const listProducts = asyncHandler(async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));

  const filter = {};
  if (req.query.status) filter.status = req.query.status;
  if (req.query.brand) filter.brandName = req.query.brand;
  if (req.query.q) {
    const rx = new RegExp(String(req.query.q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ name: rx }, { brandName: rx }, { slug: rx }, { 'variants.sku': rx }];
  }
  if (req.query.lowStock === '1') {
    filter.variants = { $elemMatch: { isActive: true, stock: { $lte: 5 } } };
  }

  const [docs, total] = await Promise.all([
    Product.find(filter).sort({ updatedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    Product.countDocuments(filter),
  ]);

  sendSuccess(res, {
    data: docs.map(serializeProduct),
    meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
  });
});

/** GET /api/admin/products/:id */
export const getProduct = asyncHandler(async (req, res) => {
  const product = await Product.findById(req.params.id).lean();
  if (!product) throw ApiError.notFound('Product not found');
  sendSuccess(res, { data: { product: serializeProduct(product) } });
});

/** POST /api/admin/products */
export const createProduct = asyncHandler(async (req, res) => {
  const brand = await Brand.findById(req.body.brandId);
  if (!brand) throw ApiError.badRequest('Choose a valid brand');

  const product = new Product({
    brand: brand._id,
    brandName: brand.name,
    variants: req.body.variants ?? [],
    status: 'draft',
  });
  applyWritable(product, req.body);

  /* save(), never insertOne/updateOne — the pre('validate') hook is what
     computes slug, priceFrom, discountPercent, inStock and hasSample. */
  await product.save();

  sendSuccess(res, {
    status: 201, message: 'Product created',
    data: { product: serializeProduct(product.toObject()) },
  });
});

/** PATCH /api/admin/products/:id */
export const updateProduct = asyncHandler(async (req, res) => {
  const product = await Product.findById(req.params.id);
  if (!product) throw ApiError.notFound('Product not found');

  if (req.body.brandId && String(req.body.brandId) !== String(product.brand)) {
    const brand = await Brand.findById(req.body.brandId);
    if (!brand) throw ApiError.badRequest('Choose a valid brand');
    product.brand = brand._id;
    product.brandName = brand.name;
  }

  applyWritable(product, req.body);

  /* Replacing the variant array wholesale is intentional: the editor
     sends the full set, and a partial merge would silently resurrect a
     variant the admin deleted. */
  if (Array.isArray(req.body.variants)) product.variants = req.body.variants;

  await product.save();

  sendSuccess(res, {
    message: 'Product updated',
    data: { product: serializeProduct(product.toObject()) },
  });
});

/**
 * DELETE /api/admin/products/:id
 *
 * A product referenced by any order is ARCHIVED, never deleted. Orders
 * hold a snapshot, so history survives either way — but a dangling
 * product id makes "reorder" and analytics joins impossible.
 */
export const deleteProduct = asyncHandler(async (req, res) => {
  const product = await Product.findById(req.params.id);
  if (!product) throw ApiError.notFound('Product not found');

  const used = await Order.exists({ 'items.product': product._id });

  if (used) {
    product.status = 'archived';
    await product.save();
    return sendSuccess(res, {
      message: 'This product appears in past orders, so it was archived rather than deleted',
      data: { archived: true, product: serializeProduct(product.toObject()) },
    });
  }

  await product.deleteOne();
  return sendSuccess(res, { message: 'Product deleted', data: { archived: false } });
});

/**
 * POST /api/admin/products/:id/stock
 * { sku, stock, reason, note? }   — sets an absolute value, not a delta.
 */
export const adjustStock = asyncHandler(async (req, res) => {
  const { sku, stock, reason, note = '' } = req.body;

  const skuCode = String(sku).toUpperCase();
  const product = await Product.findById(req.params.id).select('variants');
  if (!product) throw ApiError.notFound('Product not found');

  const variant = product.variants.find((v) => v.sku === skuCode);
  if (!variant) throw ApiError.notFound('That SKU is not on this product');

  const before = variant.stock;
  const delta = stock - before;

  /* Apply the admin's change as a delta in one atomic pipeline update.
     Reading the variant and saving the whole product would overwrite a
     stock reservation that landed between those two steps. */
  const updated = await Product.findOneAndUpdate(
    { _id: product._id, 'variants.sku': skuCode },
    [{
      $set: {
        variants: {
          $map: {
            input: '$variants',
            as: 'v',
            in: {
              $cond: [
                { $eq: ['$$v.sku', skuCode] },
                {
                  $mergeObjects: [
                    '$$v',
                    {
                      stock: {
                        $cond: [
                          { $gt: [{ $add: [{ $ifNull: ['$$v.stock', 0] }, delta] }, 0] },
                          { $add: ['$$v.stock', delta] },
                          0,
                        ],
                      },
                    },
                  ],
                },
                '$$v',
              ],
            },
          },
        },
      },
    }],
    { new: true },
  );
  if (!updated) throw ApiError.notFound('Product not found');

  await refreshStockFlags(product._id);
  const afterProduct = await Product.findById(product._id);
  const after = afterProduct.variants.find((v) => v.sku === skuCode)?.stock ?? 0;

  await StockAdjustment.create({
    product: product._id,
    sku: skuCode,
    before,
    after,
    delta: after - before,
    reason,
    note,
    by: req.user._id,
  });

  sendSuccess(res, {
    message: `Stock for ${skuCode} set to ${after}`,
    data: { product: serializeProduct(afterProduct.toObject()) },
  });
});

/** GET /api/admin/products/:id/stock-history */
export const stockHistory = asyncHandler(async (req, res) => {
  const history = await StockAdjustment.find({ product: req.params.id })
    .sort({ createdAt: -1 })
    .limit(50)
    .populate('by', 'name email')
    .lean();

  sendSuccess(res, {
    data: history.map((h) => ({
      sku: h.sku, before: h.before, after: h.after, delta: h.delta,
      reason: h.reason, note: h.note, at: h.createdAt,
      by: h.by ? { name: h.by.name, email: h.by.email } : null,
    })),
  });
});
