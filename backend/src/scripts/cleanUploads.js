import fs from 'node:fs/promises';
import path from 'node:path';

import { connectDB, disconnectDB } from '../config/db.js';
import Product from '../models/Product.js';
import { UPLOADS } from '../config/uploads.js';
import { filenameFromUrl } from '../services/image.service.js';

/**
 * Deletes uploaded images that no product references.
 *
 * An admin who uploads three photos and then abandons the form leaves
 * them on disk forever. Run periodically:
 *
 *     npm run clean-uploads            # dry run, lists what it would delete
 *     npm run clean-uploads -- --apply # actually deletes
 *     npm run clean-uploads -- --apply --older-than 60   # minutes
 */
const apply = process.argv.includes('--apply');
const olderIdx = process.argv.indexOf('--older-than');
const olderThanMinutes = olderIdx > -1 ? Number(process.argv[olderIdx + 1]) || 60 : 60;

(async () => {
  await connectDB();

  const referenced = new Set();
  const products = await Product.find({}, 'images.url').lean();
  for (const p of products) {
    for (const img of p.images ?? []) {
      const name = filenameFromUrl(img.url);
      if (name) referenced.add(name);
    }
  }

  let files = [];
  try {
    files = await fs.readdir(UPLOADS.dir);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    console.log('[clean] no uploads directory yet');
    await disconnectDB();
    process.exit(0);
  }

  const cutoff = Date.now() - olderThanMinutes * 60 * 1000;
  let bytes = 0;
  let count = 0;

  for (const file of files) {
    if (referenced.has(file)) continue;

    const full = path.join(UPLOADS.dir, file);
    const stat = await fs.stat(full).catch(() => null);
    if (!stat?.isFile()) continue;

    /* The grace window matters: an admin may be mid-form with images
       uploaded but not yet saved. Deleting those would be worse than
       leaving a few stray files. */
    if (stat.mtimeMs > cutoff) continue;

    count += 1;
    bytes += stat.size;
    console.log(`${apply ? 'deleting' : 'would delete'}  ${file}  ${(stat.size / 1024).toFixed(0)} KB`);
    if (apply) await fs.unlink(full);
  }

  console.log(
    `[clean] ${apply ? 'deleted' : 'found'} ${count} orphan(s), `
    + `${(bytes / 1024 / 1024).toFixed(2)} MB, referenced=${referenced.size}, `
    + `grace=${olderThanMinutes}min${apply ? '' : '  (dry run — pass --apply)'}`,
  );

  await disconnectDB();
  process.exit(0);
})().catch(async (err) => {
  console.error('[clean] failed:', err);
  await disconnectDB().catch(() => {});
  process.exit(1);
});
