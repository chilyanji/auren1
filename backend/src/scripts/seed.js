import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { connectDB, disconnectDB } from '../config/db.js';
import { env } from '../config/env.js';
import Brand from '../models/Brand.js';
import Category from '../models/Category.js';
import Product from '../models/Product.js';
import User from '../models/User.js';
import Coupon from '../models/Coupon.js';
import Order from '../models/Order.js';
import Counter from '../models/Counter.js';
import { brands, categories, products, users, coupons } from './seedData.js';

/* Destructive. Guarded so it can never run against production by accident. */
async function run() {
  if (env.isProd && !process.argv.includes('--force')) {
    console.error('[seed] Refusing to run with NODE_ENV=production. Pass --force if you really mean it.');
    process.exit(1);
  }
  if (env.isProd && (!process.env.SEED_ADMIN_PASSWORD || !process.env.SEED_BUYER_PASSWORD)) {
    console.error('[seed] Production seeding requires SEED_ADMIN_PASSWORD and SEED_BUYER_PASSWORD.');
    process.exit(1);
  }

  /* Never reuse a checked-in password. Each run gets fresh credentials,
     printed once below in development; supply env vars to choose your own. */
  const generatedAdmin = crypto.randomBytes(12).toString('base64url');
  const generatedBuyer = crypto.randomBytes(12).toString('base64url');
  const adminPassword = process.env.SEED_ADMIN_PASSWORD || generatedAdmin;
  const buyerPassword = process.env.SEED_BUYER_PASSWORD || generatedBuyer;
  const seedUsers = users.map((u) => ({
    ...u,
    password: u.role === 'admin' ? adminPassword : buyerPassword,
  }));

  await connectDB();
  console.log(`[seed] target database: ${mongoose.connection.name}`);

  console.log('[seed] clearing catalogue, users, coupons and orders...');
  await Promise.all([
    Brand.deleteMany({}),
    Category.deleteMany({}),
    Product.deleteMany({}),
    User.deleteMany({}),
    Coupon.deleteMany({}),
    Order.deleteMany({}),
    /* Order numbers restart with the data they refer to. Leaving the
       counter would make a freshly seeded store begin at SLG-26-000047. */
    Counter.deleteMany({}),
  ]);

  const createdBrands = await Brand.create(brands);
  console.log(`[seed] ${createdBrands.length} brands`);

  const createdCategories = await Category.create(categories);
  console.log(`[seed] ${createdCategories.length} categories`);

  /* create(), not insertMany() — insertMany skips document middleware,
     including any password-hashing hook on the User schema. */
  const createdUsers = await User.create(seedUsers);
  console.log(`[seed] ${createdUsers.length} users (admin: ${seedUsers[0].email})`);
  if (!process.env.SEED_ADMIN_PASSWORD) {
    console.log(`[seed] generated admin password (shown once): ${adminPassword}`);
  }
  if (!process.env.SEED_BUYER_PASSWORD) {
    console.log(`[seed] generated buyer password (shown once): ${buyerPassword}`);
  }

  const createdCoupons = await Coupon.create(coupons);
  console.log(`[seed] ${createdCoupons.length} coupons (${coupons.map((c) => c.code).join(', ')})`);

  // name -> _id, so products can reference their brand.
  const brandId = new Map(createdBrands.map((b) => [b.name, b._id]));

  const docs = products.map((p) => {
    const id = brandId.get(p.brandName);
    if (!id) throw new Error(`Seed error: no brand named "${p.brandName}"`);
    return {
      ...p,
      brand: id,
      status: 'published',
      compliance: {
        countryOfOrigin: 'India',
        manufacturer: `${p.brandName} Fragrances Pvt. Ltd.`,
        consumerCare: 'care@sillage.in',
        batchCode: `B${p.variants[0].sku.slice(-4)}-26`,
      },
    };
  });

  /* Product.create() runs each document through validation and the
     pre('validate') hook, so priceFrom / inStock / slug are computed.
     insertMany with default options would SKIP those hooks. */
  const createdProducts = await Product.create(docs);
  console.log(`[seed] ${createdProducts.length} products`);

  // Prove the derived fields actually landed.
  const sample = await Product.findOne({ slug: /saffron-oud/ }).lean();
  if (!sample) {
    console.warn('[seed] check -> no product matched /saffron-oud/ — derived fields NOT verified');
  } else {
    console.log('[seed] check ->', {
      slug: sample.slug,
      priceFrom: sample.priceFrom,
      discountPercent: sample.discountPercent,
      inStock: sample.inStock,
      hasSample: sample.hasSample,
    });
  }

  await disconnectDB();
  console.log('[seed] done');
  process.exit(0);
}

run().catch(async (err) => {
  console.error('[seed] failed');
  console.error(err);
  if (err.errors) console.error(Object.values(err.errors).map((e) => e.message));
  await disconnectDB().catch(() => {});
  process.exit(1);
});