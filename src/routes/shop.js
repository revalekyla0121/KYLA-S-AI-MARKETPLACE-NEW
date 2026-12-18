'use strict';
const express = require('express');
const { db } = require('../db');
const U = require('../util');
const C = require('../config');
const Auth = require('../auth');
const W = require('../workflows');
const L = require('../ledger');

const router = express.Router();
const backOr = (req, fallback) => {
  const ref = req.get('referer');
  if (ref) {
    try { const u = new URL(ref); if (!u.pathname.startsWith('//')) return u.pathname + u.search; } catch { /* ignore */ }
  }
  return fallback;
};

const PRODUCT_SELECT = `SELECT p.*, u.name AS seller_name,
  (SELECT path FROM product_images WHERE product_id = p.id ORDER BY is_main DESC, sort, id LIMIT 1) AS image,
  (SELECT COUNT(*) FROM product_files WHERE product_id = p.id AND kind = 'product') AS file_count
  FROM products p JOIN users u ON u.id = p.seller_id`;

function getCart(req) {
  try { const c = JSON.parse(req.session.cart || '[]'); return Array.isArray(c) ? c.map(Number).filter(Boolean) : []; } catch { return []; }
}
function setCart(req, ids) { db.prepare('UPDATE sessions SET cart = ? WHERE id = ?').run(JSON.stringify([...new Set(ids)]), req.session.id); req.session.cart = JSON.stringify([...new Set(ids)]); }

/* ---------------- Member dashboard ---------------- */
router.get('/dashboard', Auth.requireAuth, (req, res) => {
  const uid = req.user.id;
  const purchases = db.prepare("SELECT COUNT(*) c FROM purchases pu JOIN orders o ON o.id = pu.order_id WHERE pu.user_id = ? AND o.status = 'paid'").get(uid).c;
  const downloads = db.prepare("SELECT COUNT(*) c FROM purchases pu JOIN orders o ON o.id = pu.order_id JOIN product_files pf ON pf.product_id = pu.product_id WHERE pu.user_id = ? AND o.status = 'paid' AND pf.kind = 'product'").get(uid).c;
  const myProducts = db.prepare("SELECT COUNT(*) c FROM products WHERE seller_id = ?").get(uid).c;
  const pendingCount = db.prepare("SELECT COUNT(*) c FROM products WHERE seller_id = ? AND status = 'pending'").get(uid).c;
  const salesCount = db.prepare("SELECT COUNT(*) c FROM purchases WHERE seller_id = ?").get(uid).c;
  const salesEarnings = L.walletSummary(uid).sales_earnings;
  const featured = db.prepare(`${PRODUCT_SELECT} WHERE p.status = 'approved' ORDER BY p.sales_count DESC, p.id DESC LIMIT 8`).all();
  const recentLedger = L.transactionsForUser(uid).slice(0, 5);
  const pendingPayments = db.prepare("SELECT * FROM payments WHERE user_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 5").all(uid).map((p) => ({ ...p, summary: W.paymentSummary(p) }));
  const latestSub = db.prepare('SELECT * FROM subscriptions WHERE user_id = ? AND status = ? ORDER BY id DESC LIMIT 1').get(uid, 'active');
  res.render('dashboard', { title: 'Dashboard', purchases, downloads, myProducts, pendingCount, salesCount, salesEarnings, featured, recentLedger, pendingPayments, latestSub });
});

/* ---------------- Marketplace ---------------- */
router.get('/marketplace', (req, res) => {
  const q = U.cleanStr(req.query.q || '', 80);
  const cat = U.cleanStr(req.query.category || '', 40);
  const sort = ['new', 'popular', 'price_low', 'price_high'].includes(req.query.sort) ? req.query.sort : 'new';
  let sql = `${PRODUCT_SELECT} WHERE p.status = 'approved'`;
  const params = [];
  if (q) { sql += " AND (p.name LIKE ? OR p.description LIKE ? OR p.tags LIKE ?)"; const like = `%${q}%`; params.push(like, like, like); }
  if (cat && cat !== 'All Products') { sql += ' AND p.category = ?'; params.push(cat); }
  sql += sort === 'popular' ? ' ORDER BY p.sales_count DESC, p.id DESC' : sort === 'price_low' ? ' ORDER BY p.price_cents ASC, p.id DESC' : sort === 'price_high' ? ' ORDER BY p.price_cents DESC, p.id DESC' : ' ORDER BY p.id DESC';
  const products = db.prepare(sql).all(...params);
  const cats = C.CATEGORIES;
  res.render('marketplace', { title: 'Marketplace', products, q, cat: cat || 'All Products', sort, cats });
});

router.get(['/ai-tools', '/categories/:cat'], (req, res) => {
  const catMap = { 'ai-prompts': 'AI Prompts', 'templates': 'Templates', 'digital-tools': 'Digital Tools', 'ebooks': 'Ebooks & Guides', 'graphics': 'Graphics & Design' };
  let cat = '';
  if (req.params && req.params.cat) cat = catMap[req.params.cat] || '';
  else {
    const c = U.cleanStr(req.query.category || '', 40);
    cat = C.CATEGORIES.includes(c) ? c : 'AI Prompts';
  }
  const products = db.prepare(`${PRODUCT_SELECT} WHERE p.status = 'approved' AND p.category = ? ORDER BY p.sales_count DESC, p.id DESC`).all(cat);
  res.render('marketplace', { title: cat, products, q: '', cat, sort: 'popular', cats: C.CATEGORIES });
});

router.get('/product/:id', (req, res) => {
  const p = db.prepare(`${PRODUCT_SELECT} WHERE p.id = ?`).get(Number(req.params.id));
  if (!p) return res.status(404).render('error', { title: 'Product not found', code: 404, message: 'That product does not exist.' });
  const isOwner = req.user && (req.user.id === p.seller_id || req.user.role === 'admin');
  if (p.status !== 'approved' && !isOwner) return res.status(404).render('error', { title: 'Product not available', code: 404, message: 'This product is not currently published on the marketplace.' });
  const images = db.prepare('SELECT * FROM product_images WHERE product_id = ? ORDER BY is_main DESC, sort, id').all(p.id);
  const files = db.prepare("SELECT id, kind, original_name, size FROM product_files WHERE product_id = ?").all(p.id);
  const more = db.prepare(`${PRODUCT_SELECT} WHERE p.status = 'approved' AND p.id != ? AND p.category = ? ORDER BY p.sales_count DESC LIMIT 4`).all(p.id, p.category);
  const owned = req.user ? db.prepare("SELECT pu.id FROM purchases pu JOIN orders o ON o.id = pu.order_id WHERE pu.user_id = ? AND pu.product_id = ? AND o.status = 'paid'").get(req.user.id, p.id) : null;
  const pendingPay = req.user ? db.prepare("SELECT p.* FROM payments p JOIN orders o ON o.id = p.ref_id JOIN order_items oi ON oi.order_id = o.id WHERE p.kind='order' AND p.user_id = ? AND p.status='pending' AND oi.product_id = ? ORDER BY p.id DESC LIMIT 1").get(req.user.id, p.id) : null;
  res.render('product', { title: p.name, p, images, files, more, owned, pendingPay, isOwner, inCart: req.user ? getCart(req).includes(p.id) : false });
});

/* ---------------- Cart ---------------- */
router.post('/cart/add', Auth.requireAuth, (req, res) => {
  const id = Number(req.body.product_id);
  const p = db.prepare("SELECT * FROM products WHERE id = ? AND status = 'approved'").get(id);
  if (!p) { Auth.setFlash(req, res, 'error', 'That product is not available.'); return res.redirect('/marketplace'); }
  if (p.seller_id === req.user.id) { Auth.setFlash(req, res, 'error', 'You cannot purchase your own product.'); return res.redirect(backOr(req, '/marketplace')); }
  const cart = getCart(req);
  if (!cart.includes(id)) cart.push(id);
  setCart(req, cart);
  Auth.setFlash(req, res, 'success', `"${p.name}" added to your cart.`);
  res.redirect(req.body.go === 'cart' ? '/cart' : backOr(req, '/marketplace'));
});

router.post('/cart/remove', Auth.requireAuth, (req, res) => {
  const id = Number(req.body.product_id);
  setCart(req, getCart(req).filter((x) => x !== id));
  res.redirect('/cart');
});

router.get('/cart', Auth.requireAuth, (req, res) => {
  const ids = getCart(req);
  const items = ids.map((id) => db.prepare(`${PRODUCT_SELECT} WHERE p.id = ? AND p.status = 'approved'`).get(id)).filter(Boolean);
  const total = items.reduce((s, p) => s + p.price_cents, 0);
  res.render('cart', { title: 'Your Cart', items, total });
});

router.post('/checkout', Auth.requireAuth, (req, res, next) => {
  try {
    let ids = getCart(req);
    if (ids.length === 0 && req.body.product_id) ids = [Number(req.body.product_id)];
    if (ids.length === 0) { Auth.setFlash(req, res, 'error', 'Your cart is empty.'); return res.redirect('/marketplace'); }
    const { payment, reused } = W.getOrCreateOrderPayment(req.user.id, ids);
    setCart(req, []);
    Auth.setFlash(req, res, reused ? 'info' : 'success', reused ? 'You already have a pending payment for these items — continuing where you left off.' : 'Order created. Complete your payment and upload the receipt for manual verification.');
    res.redirect('/pay/' + payment.id);
  } catch (e) { next(e); }
});

/* Buy Now = checkout a single product immediately, with cart untouched */
router.post('/buy-now', Auth.requireAuth, (req, res, next) => {
  try {
    const id = Number(req.body.product_id);
    const { payment, reused } = W.getOrCreateOrderPayment(req.user.id, [id]);
    if (reused) Auth.setFlash(req, res, 'info', 'You already have a pending payment for this product — continuing where you left off.');
    res.redirect('/pay/' + payment.id);
  } catch (e) {
    Auth.setFlash(req, res, 'error', e.message || 'Could not start checkout.');
    res.redirect(backOr(req, '/marketplace'));
  }
});

/* ---------------- Purchases & Downloads ---------------- */
router.get('/purchases', Auth.requireAuth, (req, res) => {
  const rows = db.prepare(`SELECT pu.*, o.status AS order_status, o.created_at AS order_created_at, p.name AS product_name, p.category,
      (SELECT path FROM product_images WHERE product_id = p.id ORDER BY is_main DESC, sort, id LIMIT 1) AS image,
      pay.id AS payment_id, pay.status AS payment_status, pay.method AS pay_method, pay.amount_cents AS pay_amount
    FROM purchases pu JOIN orders o ON o.id = pu.order_id JOIN products p ON p.id = pu.product_id
    LEFT JOIN payments pay ON pay.kind = 'order' AND pay.ref_id = o.id
    WHERE pu.user_id = ? ORDER BY pu.id DESC`).all(req.user.id);
  res.render('purchases', { title: 'My Purchases', rows });
});

router.get('/downloads', Auth.requireAuth, (req, res) => {
  const rows = db.prepare(`SELECT pu.*, o.status AS order_status, o.created_at AS order_created_at, p.name AS product_name,
      (SELECT path FROM product_images WHERE product_id = p.id ORDER BY is_main DESC, sort, id LIMIT 1) AS image,
      pay.id AS payment_id, pay.status AS payment_status
    FROM purchases pu JOIN orders o ON o.id = pu.order_id JOIN products p ON p.id = pu.product_id
    LEFT JOIN payments pay ON pay.kind = 'order' AND pay.ref_id = o.id
    WHERE pu.user_id = ? ORDER BY pu.id DESC`).all(req.user.id);
  const ready = [];
  for (const r of rows) {
    if (r.order_status === 'paid' && r.payment_status === 'approved') {
      r.files = db.prepare("SELECT id, original_name, size, mime FROM product_files WHERE product_id = ? AND kind = 'product' ORDER BY id").all(r.product_id);
      ready.push(r);
    }
  }
  // Also list pending orders awaiting approval so users see what is holding up delivery
  const pendingOrders = db.prepare(`SELECT o.id, o.total_cents, o.created_at, o.status, pay.id AS payment_id, pay.status AS payment_status,
      GROUP_CONCAT(oi.product_name, ' + ') AS names
    FROM orders o LEFT JOIN payments pay ON pay.kind = 'order' AND pay.ref_id = o.id LEFT JOIN order_items oi ON oi.order_id = o.id
    WHERE o.user_id = ? AND o.status != 'paid' GROUP BY o.id ORDER BY o.id DESC`).all(req.user.id);
  res.render('downloads', { title: 'My Downloads', ready, pendingOrders });
});

module.exports = router;
module.exports.getCart = getCart;
module.exports.setCart = setCart;
