'use strict';
const express = require('express');
const fs = require('fs');
const path = require('path');
const { db } = require('../db');
const { DATA_DIR } = require('../db');
const Auth = require('../auth');
const UP = require('../uploads');

const router = express.Router();

function streamDownload(res, filePath, originalName, mime, inline = false) {
  if (!fs.existsSync(filePath)) return res.status(404).render('error', { title: 'File missing', code: 404, message: 'The file is not available on the server anymore.' });
  const safe = String(originalName || 'download').replace(/["\r\n\\]/g, '_');
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${safe.replace(/[^\x20-\x7E]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(originalName || 'download')}`);
  res.setHeader('Content-Type', inline ? (mime || 'application/octet-stream') : (mime || 'application/octet-stream'));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  fs.createReadStream(filePath).pipe(res);
}

// Payment receipt: owner or admin only
router.get('/files/receipt/:paymentId', Auth.requireAuth, (req, res) => {
  const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(Number(req.params.paymentId));
  if (!p || !p.receipt_path) return res.status(404).render('error', { title: 'Receipt not found', code: 404, message: 'No receipt is attached to that payment.' });
  const isOwner = p.user_id === req.user.id;
  if (!isOwner && req.user.role !== 'admin') return res.status(403).render('error', { title: 'Access denied', code: 403, message: 'You are not allowed to open this receipt.' });
  const fp = UP.receiptPath(p.receipt_path);
  const mime = UP.sniff(fs.readFileSync(fp).subarray(0, 32));
  return streamDownload(res, fp, p.receipt_name || ('receipt-' + p.id + path.extname(fp)), mime, req.query.inline === '1' && mime && mime.startsWith('image/'));
});

// Purchased product file download: only the buyer of an approved purchase (or admin) may download.
router.get('/download/:purchaseId/:fileId', Auth.requireAuth, (req, res) => {
  const purchase = db.prepare('SELECT * FROM purchases WHERE id = ?').get(Number(req.params.purchaseId));
  if (!purchase) return res.status(404).render('error', { title: 'Download not found', code: 404, message: 'That purchase record was not found.' });
  const isBuyer = purchase.user_id === req.user.id;
  const isAdmin = req.user.role === 'admin';
  const isSeller = purchase.seller_id === req.user.id;
  if (!isBuyer && !isAdmin && !isSeller) return res.status(403).render('error', { title: 'Access denied', code: 403, message: 'Downloads are private to the customer who purchased the product.' });
  const pay = db.prepare("SELECT * FROM payments WHERE kind='order' AND ref_id = ? AND status='approved'").get(purchase.order_id);
  if (!pay) return res.status(403).render('error', { title: 'Not released yet', code: 403, message: 'Files are released only after the payment has been approved by the administrator.' });
  const f = db.prepare('SELECT * FROM product_files WHERE id = ? AND product_id = ?').get(Number(req.params.fileId), purchase.product_id);
  if (!f) return res.status(404).render('error', { title: 'File not found', code: 404, message: 'The seller file for this product is missing.' });
  return streamDownload(res, UP.privatePath(f.stored_name), f.original_name, f.mime || 'application/octet-stream', false);
});

// Seller's own product files (for preview / their own listing) - never for the public
router.get('/seller-files/:fileId', Auth.requireAuth, (req, res) => {
  const f = db.prepare('SELECT pf.*, p.seller_id FROM product_files pf JOIN products p ON p.id = pf.product_id WHERE pf.id = ?').get(Number(req.params.fileId));
  if (!f) return res.status(404).render('error', { title: 'File not found', code: 404, message: 'File not found.' });
  if (f.seller_id !== req.user.id && req.user.role !== 'admin') return res.status(403).render('error', { title: 'Access denied', code: 403, message: 'Private seller file.' });
  return streamDownload(res, UP.privatePath(f.stored_name), f.original_name, f.mime || 'application/octet-stream', false);
});

// Product preview image (served from public uploads dir)
router.use((req, res) => res.status(404).render('error', { title: 'Not found', code: 404, message: 'Not found.' }));

module.exports = router;
module.exports.DATA_DIR_UNUSED = DATA_DIR;
