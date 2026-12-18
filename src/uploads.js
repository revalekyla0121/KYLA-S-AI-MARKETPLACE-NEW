'use strict';
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const { DATA_DIR } = require('./db');

const PUBLIC_DIR = path.join(DATA_DIR, 'public');
const PRIVATE_DIR = path.join(DATA_DIR, 'private');
const RECEIPTS_DIR = path.join(DATA_DIR, 'receipts');

const IMAGE_MIMES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
const RECEIPT_MIMES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' };

function sniff(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.slice(0, 4).toString('ascii') === 'GIF8') return 'image/gif';
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buf.slice(0, 5).toString('ascii') === '%PDF-') return 'application/pdf';
  return null;
}

function randName(ext) {
  return crypto.randomBytes(16).toString('hex') + '.' + ext;
}

function savePublicImage(file) {
  const mime = sniff(file.buffer);
  if (!mime || !IMAGE_MIMES[mime] || !IMAGE_MIMES[file.mimetype]) throw new Error('Preview images must be JPG, PNG, WEBP or GIF.');
  const name = randName(IMAGE_MIMES[mime]);
  fs.writeFileSync(path.join(PUBLIC_DIR, name), file.buffer);
  return '/uploads/' + name;
}
function saveReceipt(file) {
  const mime = sniff(file.buffer);
  if (!mime || !RECEIPT_MIMES[mime]) throw new Error('Receipt must be a JPG, PNG, WEBP image or PDF.');
  const ext = RECEIPT_MIMES[mime];
  const name = randName(ext);
  fs.writeFileSync(path.join(RECEIPTS_DIR, name), file.buffer);
  return name;
}
function savePrivateFile(file) {
  const ext = (path.extname(file.originalname || '').replace(/[^a-zA-Z0-9.]/g, '').slice(0, 10) || '.bin').toLowerCase();
  const name = randName(ext.replace('.', '') || 'bin');
  fs.writeFileSync(path.join(PRIVATE_DIR, name), file.buffer);
  return name;
}
function privatePath(storedName) {
  const safe = path.basename(storedName);
  return path.join(PRIVATE_DIR, safe);
}
function receiptPath(storedName) {
  const safe = path.basename(storedName);
  return path.join(RECEIPTS_DIR, safe);
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024, files: 12, fields: 40 } });
const uploadSmall = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 3, fields: 20 } });

module.exports = { upload, uploadSmall, savePublicImage, saveReceipt, savePrivateFile, privatePath, receiptPath, PUBLIC_DIR, PRIVATE_DIR, RECEIPTS_DIR, sniff };
