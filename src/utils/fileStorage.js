/**
 * SahaTN / Maw2idi — Secure File Storage Utility (Auto-AVIF Image Pipeline)
 * Validates MIME types & sizes, prevents path traversal, automatically converts
 * uploaded raster images to AVIF for 70-85% smaller payloads, and stores files on disk.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

let sharp = null;
try {
  sharp = require('sharp');
} catch {
  sharp = null;
}

const UPLOADS_ROOT = path.join(__dirname, '..', '..', 'uploads');
const MAX_FILE_BYTES = 5 * 1024 * 1024; // 5 MB max per file

const ALLOWED_MIME_TO_EXT = {
  'image/avif': 'avif',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf'
};

const CONVERTIBLE_IMAGE_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);
const ALLOWED_CATEGORIES = new Set(['avatars', 'signatures', 'cv', 'documents', 'receipts']);

function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/**
 * Converts a base64 image Data URI (JPEG/PNG/WebP) to a compact AVIF Data URI.
 * Leaves PDFs, SVGs, already-AVIF URIs, and non-data URLs untouched.
 */
async function convertDataUriToAvif(dataUri, { maxDim = 1024, quality = 58 } = {}) {
  if (!dataUri || typeof dataUri !== 'string') return dataUri;
  if (!dataUri.startsWith('data:image/') || dataUri.startsWith('data:image/avif')) return dataUri;
  if (!sharp) return dataUri;

  const match = dataUri.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) return dataUri;

  try {
    const inputBuf = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
    if (inputBuf.length === 0 || inputBuf.length > MAX_FILE_BYTES) return dataUri;
    const avifBuf = await sharp(inputBuf)
      .rotate()
      .resize({ width: maxDim, height: maxDim, fit: 'inside', withoutEnlargement: true })
      .avif({ quality, effort: 4 })
      .toBuffer();
    return `data:image/avif;base64,${avifBuf.toString('base64')}`;
  } catch (err) {
    console.warn('[AVIF] convertDataUriToAvif fallback:', err.message);
    return dataUri;
  }
}

/**
 * Async version: converts uploaded images to AVIF on disk and returns `/api/uploads/<cat>/<file>.avif`.
 */
async function persistDataUriAsync(dataUri, category = 'documents') {
  if (!dataUri || typeof dataUri !== 'string') return null;
  if (!dataUri.startsWith('data:')) return dataUri;

  if (!ALLOWED_CATEGORIES.has(category)) {
    throw new Error('Catégorie de fichier non autorisée.');
  }

  const match = dataUri.match(/^data:([a-zA-Z0-9/+.-]+);base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) {
    throw new Error('Format de fichier encodé invalide.');
  }

  const mimeType = match[1].toLowerCase();
  let ext = ALLOWED_MIME_TO_EXT[mimeType];
  if (!ext) {
    throw new Error(`Type de fichier non autorisé (${mimeType}). Formats acceptés : AVIF, JPG, PNG, WEBP, PDF.`);
  }

  let buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (buffer.length === 0 || buffer.length > MAX_FILE_BYTES) {
    throw new Error(`Taille de fichier invalide (maximum ${MAX_FILE_BYTES / (1024 * 1024)} Mo).`);
  }

  if (sharp && CONVERTIBLE_IMAGE_MIMES.has(mimeType)) {
    try {
      buffer = await sharp(buffer)
        .rotate()
        .resize({ width: 1200, height: 1200, fit: 'inside', withoutEnlargement: true })
        .avif({ quality: 58, effort: 4 })
        .toBuffer();
      ext = 'avif';
    } catch (err) {
      console.warn('[AVIF] Upload conversion fallback:', err.message);
    }
  }

  const targetDir = path.join(UPLOADS_ROOT, category);
  ensureDir(targetDir);

  const safeName = `${Date.now()}_${crypto.randomBytes(12).toString('hex')}.${ext}`;
  const fullPath = path.join(targetDir, safeName);
  fs.writeFileSync(fullPath, buffer);

  return `/api/uploads/${category}/${safeName}`;
}

/**
 * Synchronous fallback for legacy callers (still accepts image/avif directly).
 */
function persistDataUri(dataUri, category = 'documents') {
  if (!dataUri || typeof dataUri !== 'string') return null;
  if (!dataUri.startsWith('data:')) return dataUri;

  if (!ALLOWED_CATEGORIES.has(category)) {
    throw new Error('Catégorie de fichier non autorisée.');
  }

  const match = dataUri.match(/^data:([a-zA-Z0-9/+.-]+);base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) {
    throw new Error('Format de fichier encodé invalide.');
  }

  const mimeType = match[1].toLowerCase();
  const ext = ALLOWED_MIME_TO_EXT[mimeType];
  if (!ext) {
    throw new Error(`Type de fichier non autorisé (${mimeType}). Formats acceptés : AVIF, JPG, PNG, WEBP, PDF.`);
  }

  const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (buffer.length === 0 || buffer.length > MAX_FILE_BYTES) {
    throw new Error(`Taille de fichier invalide (maximum ${MAX_FILE_BYTES / (1024 * 1024)} Mo).`);
  }

  const targetDir = path.join(UPLOADS_ROOT, category);
  ensureDir(targetDir);

  const safeName = `${Date.now()}_${crypto.randomBytes(12).toString('hex')}.${ext}`;
  const fullPath = path.join(targetDir, safeName);
  fs.writeFileSync(fullPath, buffer);

  return `/api/uploads/${category}/${safeName}`;
}

function resolveUploadPath(category, filename) {
  if (!ALLOWED_CATEGORIES.has(category)) return null;
  if (!/^[a-zA-Z0-9_-]+\.(avif|jpg|png|webp|pdf)$/.test(filename)) return null;
  const resolved = path.resolve(UPLOADS_ROOT, category, filename);
  if (!resolved.startsWith(path.resolve(UPLOADS_ROOT))) return null;
  return resolved;
}

module.exports = {
  persistDataUri,
  persistDataUriAsync,
  convertDataUriToAvif,
  resolveUploadPath,
  MAX_FILE_BYTES,
  ALLOWED_CATEGORIES
};
