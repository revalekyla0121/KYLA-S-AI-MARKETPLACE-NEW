'use strict';
const express = require('express');
const { db } = require('../db');
const U = require('../util');
const C = require('../config');
const Auth = require('../auth');
const W = require('../workflows');
const L = require('../ledger');
const M = require('../mail');

const router = express.Router();
router.use('/admin', Auth.requireAdmin);

async function flushMails(mails) {
  for (const m of (mails || [])) {
    if (!m || !m.to) continue;
    try { await M.sendMail({ to: m.to, subject: m.subject, text: m.text, attachments: m.attachments || [] }); } catch (e) { console.error('[admin] mail error', e.message); }
  }
}

router.get('/admin', (req, res) => {
  const stats = {
    members: db.prepare("SELECT COUNT(*) c FROM users WHERE role = 'member'").get().c,
    sellers: db.prepare('SELECT COUNT(DISTINCT seller_id) c FROM products').get().c,
    sales: db.prepare('SELECT COUNT(*) c FROM purchases').get().c,
    salesGross: db.prepare("SELECT COALESCE(SUM(gross_cents),0) s FROM ledger WHERE type='sale'").get().s,
    salesEarnings: db.prepare("SELECT COALESCE(SUM(net_cents),0) s FROM ledger WHERE type='sale' AND status='approved'").get().s,
    referralEarnings: db.prepare("SELECT COALESCE(SUM(net_cents),0) s FROM ledger WHERE type='referral'").get().s,
    platformFees: db.prepare("SELECT COALESCE(SUM(fee_cents),0) s FROM ledger WHERE type='sale'").get().s,
    deposits: db.prepare("SELECT COALESCE(SUM(net_cents),0) s FROM ledger WHERE type='deposit' AND status='approved'").get().s,
    withdrawals: db.prepare("SELECT COALESCE(SUM(net_cents),0) s FROM ledger WHERE type='withdrawal' AND status='approved'").get().s,
    pendingPayments: db.prepare("SELECT COUNT(*) c FROM payments WHERE status='pending' AND kind != 'deposit'").get().c,
    pendingDeposits: db.prepare("SELECT COUNT(*) c FROM payments WHERE status='pending' AND kind='deposit'").get().c,
    pendingWithdrawals: db.prepare("SELECT COUNT(*) c FROM withdrawals WHERE status='pending'").get().c,
    pendingProducts: db.prepare("SELECT COUNT(*) c FROM products WHERE status='pending'").get().c,
    approvedProducts: db.prepare("SELECT COUNT(*) c FROM products WHERE status='approved'").get().c,
    rejectedProducts: db.prepare("SELECT COUNT(*) c FROM products WHERE status='rejected'").get().c,
    pendingOrders: db.prepare("SELECT COUNT(*) c FROM orders WHERE status='pending_payment'").get().c,
    subscriptionsActive: db.prepare("SELECT COUNT(*) c FROM subscriptions WHERE status='active'").get().c,
  };
  const recent = db.prepare(`SELECT pay.*, u.name AS user_name, u.email AS user_email FROM payments pay JOIN users u ON u.id = pay.user_id ORDER BY pay.id DESC LIMIT 8`).all().map((p) => ({ ...p, summary: W.paymentSummary(p) }));
  const recentAudit = db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 8').all();
  res.render('admin/dashboard', { title: 'Admin Dashboard', stats, recent, recentAudit });
});

/* ---- Payments (subscription + order) ---- */
router.get('/admin/payments', (req, res) => {
  const status = ['pending', 'approved', 'rejected', 'cancelled'].includes(req.query.status) ? req.query.status : 'pending';
  const kind = ['subscription', 'order', 'deposit'].includes(req.query.kind) ? req.query.kind : '';
  let sql = 'SELECT pay.*, u.name AS user_name, u.email AS user_email FROM payments pay JOIN users u ON u.id = pay.user_id WHERE pay.status = ?';
  const params = [status];
  if (kind) { sql += ' AND pay.kind = ?'; params.push(kind); }
  sql += ' ORDER BY pay.id DESC LIMIT 300';
  const rows = db.prepare(sql).all(...params).map((p) => ({ ...p, summary: W.paymentSummary(p) }));
  res.render('admin/payments', { title: 'Payments', rows, status, kind });
});

router.get('/admin/payments/:id', (req, res) => {
  const p = db.prepare('SELECT pay.*, u.name AS user_name, u.email AS user_email FROM payments pay JOIN users u ON u.id = pay.user_id WHERE pay.id = ?').get(Number(req.params.id));
  if (!p) return res.status(404).render('error', { title: 'Payment not found', code: 404, message: 'Payment not found.' });
  const summary = W.paymentSummary(p);
  let order = null, orderItems = [];
  if (p.kind === 'order' && p.ref_id) {
    order = db.prepare('SELECT * FROM orders WHERE id = ?').get(p.ref_id);
    orderItems = db.prepare('SELECT oi.*, u.email AS seller_email, pr.status AS product_status FROM order_items oi JOIN users u ON u.id = oi.seller_id JOIN products pr ON pr.id = oi.product_id WHERE oi.order_id = ?').all(p.ref_id);
  }
  const history = db.prepare("SELECT * FROM audit_log WHERE entity = 'payment' AND entity_id = ? ORDER BY id DESC").all(p.id);
  res.render('admin/payment-detail', { title: `Payment PAY-${p.id}`, p, summary, order, orderItems, history });
});

router.post('/admin/payments/:id/approve', async (req, res, next) => {
  try {
    const note = U.cleanStr(req.body.note || '', 500);
    const r = W.approvePayment(Number(req.params.id), req.user, note);
    if (r.ok) {
      W.audit(req.user, 'approve_payment', 'payment', Number(req.params.id), `Approved payment of ${U.peso(r.amount_cents || 0)} (kind: ${r.kind || ''}). Note: ${note || '—'}`);
      await flushMails(r.mails);
      Auth.setFlash(req, res, 'success', `Payment #${req.params.id} approved. Membership/purchase activated and notifications sent.`);
    } else Auth.setFlash(req, res, 'error', r.message || 'Could not approve payment.');
    res.redirect(req.body.go === 'list' ? '/admin/payments' : '/admin/payments/' + Number(req.params.id));
  } catch (e) { next(e); }
});

router.post('/admin/payments/:id/reject', async (req, res, next) => {
  try {
    const note = U.cleanStr(req.body.note || '', 500);
    if (!note) { Auth.setFlash(req, res, 'error', 'Add a short reason so the member knows why the payment was rejected.'); return res.redirect('/admin/payments/' + Number(req.params.id)); }
    const r = W.rejectPayment(Number(req.params.id), req.user, note);
    if (r.ok) {
      W.audit(req.user, 'reject_payment', 'payment', Number(req.params.id), `Rejected payment. Reason: ${note}`);
      await flushMails(r.mails);
      Auth.setFlash(req, res, 'success', `Payment #${req.params.id} rejected and member notified.`);
    } else Auth.setFlash(req, res, 'error', r.message || 'Could not reject payment.');
    res.redirect(req.body.go === 'list' ? '/admin/payments' : '/admin/payments/' + Number(req.params.id));
  } catch (e) { next(e); }
});

router.post('/admin/payments/:id/note', (req, res) => {
  const note = U.cleanStr(req.body.note || '', 500);
  const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(Number(req.params.id));
  if (p) { db.prepare('UPDATE payments SET admin_note = ? WHERE id = ?').run(note, p.id); W.audit(req.user, 'payment_review_note', 'payment', p.id, `Internal review note: ${note}`); Auth.setFlash(req, res, 'success', 'Review note saved.'); }
  res.redirect('/admin/payments/' + Number(req.params.id));
});

/* ---- Deposits ---- */
router.get('/admin/deposits', (req, res) => {
  const status = ['pending', 'approved', 'rejected', 'cancelled'].includes(req.query.status) ? req.query.status : 'pending';
  const rows = db.prepare("SELECT pay.*, u.name AS user_name, u.email AS user_email FROM payments pay JOIN users u ON u.id = pay.user_id WHERE pay.kind='deposit' AND pay.status = ? ORDER BY pay.id DESC LIMIT 300").all(status).map((p) => ({ ...p, summary: W.paymentSummary(p) }));
  res.render('admin/deposits', { title: 'Deposits', rows, status });
});

/* ---- Withdrawals ---- */
router.get('/admin/withdrawals', (req, res) => {
  const status = ['pending', 'approved', 'rejected'].includes(req.query.status) ? req.query.status : 'pending';
  const rows = db.prepare('SELECT w.*, u.name AS user_name, u.email AS user_email FROM withdrawals w JOIN users u ON u.id = w.user_id WHERE w.status = ? ORDER BY w.id DESC LIMIT 300').all(status);
  res.render('admin/withdrawals', { title: 'Withdrawals', rows, status, methods: C.METHODS });
});

router.post('/admin/withdrawals/:id/approve', async (req, res, next) => {
  try {
    const note = U.cleanStr(req.body.note || '', 500);
    const r = W.approveWithdrawal(Number(req.params.id), req.user, note);
    if (r.ok) { W.audit(req.user, 'approve_withdrawal', 'withdrawal', Number(req.params.id), `Approved withdrawal of ${U.peso(r.amount_cents || 0)}. Note: ${note || '—'}`); await flushMails(r.mails); Auth.setFlash(req, res, 'success', `Withdrawal WDR-${req.params.id} approved.`); }
    else Auth.setFlash(req, res, 'error', r.message || 'Could not approve withdrawal.');
    res.redirect('/admin/withdrawals');
  } catch (e) { next(e); }
});
router.post('/admin/withdrawals/:id/reject', async (req, res, next) => {
  try {
    const note = U.cleanStr(req.body.note || '', 500);
    if (!note) { Auth.setFlash(req, res, 'error', 'Add a short reason for rejecting the withdrawal.'); return res.redirect('/admin/withdrawals'); }
    const r = W.rejectWithdrawal(Number(req.params.id), req.user, note);
    if (r.ok) { W.audit(req.user, 'reject_withdrawal', 'withdrawal', Number(req.params.id), `Rejected withdrawal. Reason: ${note}`); await flushMails(r.mails); Auth.setFlash(req, res, 'success', `Withdrawal WDR-${req.params.id} rejected and held funds returned.`); }
    else Auth.setFlash(req, res, 'error', r.message || 'Could not reject withdrawal.');
    res.redirect('/admin/withdrawals');
  } catch (e) { next(e); }
});

/* ---- Product approvals ---- */
router.get('/admin/products', (req, res) => {
  const status = ['pending', 'approved', 'rejected', 'all'].includes(req.query.status) ? req.query.status : 'pending';
  let sql = `SELECT p.*, u.name AS seller_name, u.email AS seller_email,
      (SELECT path FROM product_images WHERE product_id = p.id ORDER BY is_main DESC, sort, id LIMIT 1) AS image,
      (SELECT COUNT(*) FROM product_files WHERE product_id = p.id AND kind = 'product') AS file_count
    FROM products p JOIN users u ON u.id = p.seller_id`;
  const params = [];
  if (status !== 'all') { sql += ' WHERE p.status = ?'; params.push(status); }
  sql += ' ORDER BY p.id DESC LIMIT 300';
  res.render('admin/products', { title: 'Products', rows: db.prepare(sql).all(...params), status });
});

router.get('/admin/products/:id', (req, res) => {
  const p = db.prepare(`SELECT p.*, u.name AS seller_name, u.email AS seller_email, u.id AS seller_uid FROM products p JOIN users u ON u.id = p.seller_id WHERE p.id = ?`).get(Number(req.params.id));
  if (!p) return res.status(404).render('error', { title: 'Product not found', code: 404, message: 'Product not found.' });
  const images = db.prepare('SELECT * FROM product_images WHERE product_id = ? ORDER BY is_main DESC, sort, id').all(p.id);
  const files = db.prepare('SELECT * FROM product_files WHERE product_id = ? ORDER BY id').all(p.id);
  const history = db.prepare("SELECT * FROM audit_log WHERE entity = 'product' AND entity_id = ? ORDER BY id DESC").all(p.id);
  res.render('admin/product-detail', { title: `Product #${p.id}`, p, images, files, history });
});

router.post('/admin/products/:id/approve', async (req, res, next) => {
  try {
    const note = U.cleanStr(req.body.note || '', 500);
    const r = W.approveProduct(Number(req.params.id), req.user, note);
    if (r.ok) {
      W.audit(req.user, 'approve_product', 'product', r.product.id, `Approved and published "${r.product.name}". Note: ${note || '—'}`);
      M.notify(r.product.seller_id, 'Product Approved', `"${r.product.name}" was approved and is now live on the marketplace.${note ? ' Admin note: ' + note : ''}`, '/product/' + r.product.id);
      const seller = db.prepare('SELECT email, name FROM users WHERE id = ?').get(r.product.seller_id);
      if (seller) await M.sendMail({ to: seller.email, subject: `Product approved: ${r.product.name}`, text: `Hi ${seller.name},\n\nGreat news! Your product "${r.product.name}" has been approved and is now published on Kyla's AI Marketplace.${note ? '\n\nAdmin note: ' + note : ''}\n\nManage your listing: ${process.env.APP_URL || ''}/seller` }).catch(() => {});
      Auth.setFlash(req, res, 'success', `Product #${r.product.id} approved and published. Seller notified.`);
    } else Auth.setFlash(req, res, 'error', r.error || 'Could not approve product.');
    res.redirect(req.body.go === 'list' ? '/admin/products' : '/admin/products/' + Number(req.params.id));
  } catch (e) { next(e); }
});

router.post('/admin/products/:id/reject', async (req, res, next) => {
  try {
    const note = U.cleanStr(req.body.note || '', 500);
    if (!note) { Auth.setFlash(req, res, 'error', 'Add a reason so the seller can fix the product.'); return res.redirect('/admin/products/' + Number(req.params.id)); }
    const r = W.rejectProduct(Number(req.params.id), req.user, note);
    if (r.ok) {
      W.audit(req.user, 'reject_product', 'product', r.product.id, `Rejected "${r.product.name}". Reason: ${note}`);
      M.notify(r.product.seller_id, 'Product Rejected', `"${r.product.name}" was not approved. Reason: ${note}`, '/seller');
      const seller = db.prepare('SELECT email, name FROM users WHERE id = ?').get(r.product.seller_id);
      if (seller) await M.sendMail({ to: seller.email, subject: `Product needs changes: ${r.product.name}`, text: `Hi ${seller.name},\n\nYour product "${r.product.name}" was not approved.\n\nReason: ${note}\n\nYou can edit it and resubmit: ${process.env.APP_URL || ''}/seller` }).catch(() => {});
      Auth.setFlash(req, res, 'success', `Product #${r.product.id} rejected. Seller notified.`);
    } else Auth.setFlash(req, res, 'error', r.error || 'Could not reject product.');
    res.redirect(req.body.go === 'list' ? '/admin/products' : '/admin/products/' + Number(req.params.id));
  } catch (e) { next(e); }
});

/* ---- Members & sellers ---- */
router.get('/admin/members', (req, res) => {
  const q = U.cleanStr(req.query.q || '', 80);
  let sql = `SELECT u.*, (SELECT COUNT(*) FROM products WHERE seller_id = u.id) AS product_count,
      (SELECT COUNT(*) FROM purchases WHERE user_id = u.id) AS purchase_count,
      (SELECT COUNT(*) FROM users r WHERE r.referred_by = u.id) AS referral_count
    FROM users u`;
  const params = [];
  if (q) { sql += ' WHERE u.name LIKE ? OR u.email LIKE ?'; params.push(`%${q}%`, `%${q}%`); }
  sql += ' ORDER BY u.id DESC LIMIT 300';
  const rows = db.prepare(sql).all(...params).map((u) => ({ ...u, wallet: L.walletSummary(u.id), sub: L.subscriptionStatus(u.id) }));
  res.render('admin/members', { title: 'Members & Sellers', rows, q });
});

router.post('/admin/members/:id/role', (req, res) => {
  const id = Number(req.params.id);
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  const role = req.body.role === 'admin' ? 'admin' : 'member';
  if (!u) { Auth.setFlash(req, res, 'error', 'Member not found.'); return res.redirect('/admin/members'); }
  if (u.id === req.user.id) { Auth.setFlash(req, res, 'error', 'You cannot change your own role.'); return res.redirect('/admin/members'); }
  if (u.email === C.ADMIN_EMAIL) { Auth.setFlash(req, res, 'error', 'The primary administrator account cannot be demoted.'); return res.redirect('/admin/members'); }
  db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, id);
  W.audit(req.user, 'change_role', 'user', id, `Changed role of ${u.email} from ${u.role} to ${role}`);
  Auth.setFlash(req, res, 'success', `${u.email} is now ${role === 'admin' ? 'an administrator' : 'a member'}.`);
  res.redirect('/admin/members');
});

/* ---- Transactions / ledger ---- */
router.get('/admin/transactions', (req, res) => {
  const cat = C.TX_CATEGORIES.includes(req.query.category) ? req.query.category : '';
  const status = ['approved', 'pending', 'rejected'].includes(req.query.status) ? req.query.status : '';
  const q = U.cleanStr(req.query.q || '', 80);
  let sql = 'SELECT l.*, u.name AS user_name, u.email AS user_email FROM ledger l LEFT JOIN users u ON u.id = l.user_id WHERE 1=1';
  const params = [];
  if (cat) { sql += ' AND l.category = ?'; params.push(cat); }
  if (status) { sql += ' AND l.status = ?'; params.push(status); }
  if (q) { sql += ' AND (l.txn_id LIKE ? OR u.email LIKE ? OR l.description LIKE ? OR l.reference LIKE ?)'; params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`); }
  sql += ' ORDER BY l.id DESC LIMIT 500';
  res.render('admin/transactions', { title: 'All Transactions', rows: db.prepare(sql).all(...params), cat, status, q, categories: C.TX_CATEGORIES });
});

/* ---- Audit log / file delivery / email log ---- */
router.get('/admin/audit', (req, res) => {
  const rows = db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 500').all();
  res.render('admin/audit', { title: 'Admin Action Log', rows });
});

router.get('/admin/deliveries', (req, res) => {
  const rows = db.prepare("SELECT * FROM audit_log WHERE action = 'file_delivery' ORDER BY id DESC LIMIT 500").all().map((r) => {
    let d = {}; try { d = JSON.parse(r.details || '{}'); } catch { /* ignore */ }
    return { ...r, d };
  });
  res.render('admin/deliveries', { title: 'File Delivery Records', rows });
});

router.get('/admin/emails', (req, res) => {
  const rows = db.prepare('SELECT * FROM email_log ORDER BY id DESC LIMIT 300').all();
  const info = M.providerInfo();
  res.render('admin/emails', { title: 'Email Outbox', rows, info });
});

module.exports = router;
