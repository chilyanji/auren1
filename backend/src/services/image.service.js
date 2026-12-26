import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import ApiError from '../utils/ApiError.js';
import { UPLOADS } from '../config/uploads.js';
import { detectImageType, readDimensions, ALLOWED_DESCRIPTION } from '../utils/imageSignature.js';

/* A generated name, never the client's. An uploaded filename is
   attacker-controlled: "../../src/app.js", a 300-character name, a
   NUL byte, or a second extension like "evil.php.jpg" are all things
   a browser or a filesystem will happily hand you. */
const STORED_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/;

export async function ensureUploadDir() {
  await fs.mkdir(UPLOADS.dir, { recursive: true });
}

/**
 * Validates one buffer and writes it under a generated name.
 * @returns { url, filename, mime, bytes, width, height }
 */
export async function storeImage(file) {
  const type = detectImageType(file.buffer);
  if (!type) {
    throw ApiError.badRequest(
      `"${file.originalname}" is not a valid image. Allowed formats: ${ALLOWED_DESCRIPTION}.`,
    );
  }

  await ensureUploadDir();

  const filename = `${crypto.randomUUID()}.${type.ext}`;
  const target = path.join(UPLOADS.dir, filename);

  /* wx fails if the path already exists. With a UUID that is
     effectively impossible, which is the point: a silent overwrite
     would be the symptom of something far worse. */
  await fs.writeFile(target, file.buffer, { flag: 'wx' });

  const { width, height } = readDimensions(file.buffer, type.ext);

  return {
    url: `${UPLOADS.urlPrefix}/${filename}`,
    filename,
    mime: type.mime,
    bytes: file.buffer.length,
    width,
    height,
  };
}

/**
 * Deletes one stored image.
 *
 * Two guards against path traversal, deliberately belt-and-braces:
 * the name must match the generated-name pattern, and the resolved
 * path must still sit inside the uploads directory.
 */
export async function deleteImage(filename) {
  if (!STORED_NAME.test(String(filename))) {
    throw ApiError.badRequest('Not a stored image filename');
  }

  const target = path.resolve(UPLOADS.dir, filename);
  const root = path.resolve(UPLOADS.dir);

  if (!target.startsWith(root + path.sep)) {
    throw ApiError.forbidden('Refusing to delete outside the uploads directory');
  }

  try {
    await fs.unlink(target);
    return { deleted: true };
  } catch (err) {
    // Already gone is success from the caller's point of view.
    if (err.code === 'ENOENT') return { deleted: false, reason: 'not found' };
    throw err;
  }
}

/** Extracts the stored filename from a /uploads/... URL, or null. */
export function filenameFromUrl(url) {
  const name = String(url ?? '').split('/').pop();
  return STORED_NAME.test(name) ? name : null;
}
