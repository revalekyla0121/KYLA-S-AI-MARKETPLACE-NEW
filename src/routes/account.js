'use strict';
const express = require('express');
const fs = require('fs');
const { db } = require('../db');
const U = require('../util');
const C = require('../config');
const Auth = require('../auth');
const W = require('../workflows');
const L = require('../ledger');
const M = require('../mail');
const UP = require('../uploads');

const router = express.Router();

/* ---------------- Profile ---------------- */
router.get('/profile', Auth.requireAuth, (req, res) => {
  const stats = {
    purchases: db.prepare("SELECT COUNT(*) c FROM purchases pu JOIN orders o ON o.id = pu.order_id WHERE pu.user_id = ? AND o.status='paid'").get(req.user.id).c,
    products: db.prepare('SELECT COUNT(*) c FROM products WHERE seller_id = ?').get(req.user.id).c,
    referrals: db.prepare('SELECT COUNT(*) c FROM users WHERE referred_by = ?').get(req.user.id).c,
    memberSince: req.user.created_at,
  };
  res.render('profile', { title: 'My Profile', stats });
});

router.post('/profile', Auth.requireAuth, (req, res, next) => {
  try {
    const name = U.cleanStr(req.body.name, 80);
    const phone = U.cleanStr(req.body.phone || '', 20);
    if (name.length < 2) { Auth.setFlash(req, res, 'error', 'Please enter your full name.'); return res.redirect('/profile'); }
    db.prepare('UPDATE users SET name = ?, phone = ? WHERE id = ?').run(name, phone, req.user.id);
    Auth.setFlash(req, res, 'success', 'Profile updated.');
    res.redirect('/profile');
  } catch (e) { next(e); }
});

router.post('/profile/password', Auth.requireAuth, (req, res, next) => {
  try {
    const current = String(req.body.current_password || '');
    const password = String(req.body.password || '');
    const confirm = String(req.body.confirm_password || '');
    const fail = (m) => { Auth.setFlash(req, res, 'error', m); res.redirect('/profile'); };
    if (!Auth.verifyPassword(current, req.user.password_hash)) return fail('Your current password is incorrect.');
    if (password.length < 8 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) return fail('New password must be at least 8 characters and include a letter and a number.');
    if (password !== confirm) return fail('New passwords do not match.');
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(Auth.hashPassword(password), req.user.id);
    db.prepare('DELETE FROM remember_tokens WHERE user_id = ?').run(req.user.id);
    Auth.setFlash(req, res, 'success', 'Password changed successfully.');
    res.redirect('/profile');
  } catch (e) { next(e); }
});

/* ---------------- Referrals ---------------- */
router.get('/referrals', Auth.requireAuth, (req, res) => {
  const uid = req.user.id;
  const invited = db.prepare(`SELECT i.*, u.name AS invitee_name, u.email AS invitee_user_email FROM invitations i LEFT JOIN users u ON u.id = i.invitee_id WHERE i.referrer_id = ? ORDER BY i.id DESC`).all(uid);
  const registeredCount = db.prepare('SELECT COUNT(*) c FROM users WHERE referred_by = ?').get(uid).c;
  const converted = db.prepare("SELECT COUNT(*) c FROM invitations WHERE referrer_id = ? AND status = 'converted'").get(uid).c;
  const referrals = L.transactionsForUser(uid, 'Referral Earnings');
  const wallet = L.walletSummary(uid);
  const base = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;
  const link = `${base}/ref/${req.user.referral_code}`;
  res.render('referrals', { title: 'Referrals', invited, registeredCount, converted, referrals, wallet, link, planRates: C.PLANS });
});

router.post('/referrals/invite', Auth.requireAuth, async (req, res, next) => {
  try {
    const email = U.cleanStr(req.body.email, 254).toLowerCase();
    if (!U.isValidEmail(email)) { Auth.setFlash(req, res, 'error', 'Enter a valid email address to invite.'); return res.redirect('/referrals'); }
    if (email === req.user.email) { Auth.setFlash(req, res, 'error', 'You cannot invite yourself.'); return res.redirect('/referrals'); }
    const existingUser = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (existingUser) { Auth.setFlash(req, res, 'error', 'That email already belongs to a registered member.'); return res.redirect('/referrals'); }
    const existingInv = db.prepare("SELECT id FROM invitations WHERE referrer_id = ? AND email = ? AND status = 'invited'").get(req.user.id, email);
    if (existingInv) { Auth.setFlash(req, res, 'info', 'You already invited that email.'); return res.redirect('/referrals'); }
    const base = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;
    const link = `${base}/ref/${req.user.referral_code}`;
    db.prepare('INSERT INTO invitations (referrer_id, email, status, created_at) VALUES (?,?,?,?)').run(req.user.id, email, 'invited', U.now());
    await M.sendMail({ to: email, subject: `${req.user.name} invited you to Kyla's AI Marketplace`, text: `Hi!\n\n${req.user.name} invited you to join Kyla's AI Marketplace — AI prompts, templates, digital tools and more.\n\nSign up with this link: ${link}\nReferral code: ${req.user.referral_code}\n\nWhen you upgrade to Pro, your friend earns a commission from the platform fee.` }).catch(() => {});
    Auth.setFlash(req, res, 'success', `Invitation sent to ${email}.`);
    res.redirect('/referrals');
  } catch (e) { next(e); }
});

router.post('/referrals/convert', Auth.requireAuth, (req, res) => {
  const email = U.cleanStr(req.body.email, 254).toLowerCase();
  if (!U.isValidEmail(email) || email === req.user.email) { Auth.setFlash(req, res, 'error', 'Enter a valid email address.'); return res.redirect('/referrals'); }
  const inv = db.prepare('SELECT * FROM invitations WHERE referrer_id = ? AND email = ?').get(req.user.id, email);
  if (inv) { Auth.setFlash(req, res, 'info', 'This email is already tracked in your referrals.'); return res.redirect('/referrals'); }
  const invitee = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  db.prepare('INSERT INTO invitations (referrer_id, email, invitee_id, status, created_at, registered_at) VALUES (?,?,?,?,?,?)').run(req.user.id, email, invitee ? invitee.id : null, invitee ? 'registered' : 'invited', U.now(), invitee ? U.now() : null);
  if (invitee && invitee.id !== req.user.id) db.prepare('UPDATE users SET referred_by = ? WHERE id = ? AND referred_by IS NULL').run(req.user.id, invitee.id);
  Auth.setFlash(req, res, 'success', 'Referral added. Commission is credited automatically when their Pro subscription payment is approved.');
  res.redirect('/referrals');
});

/* ---------------- Pro Program / Upgrade ---------------- */
router.get('/pro-program', Auth.requireAuth, (req, res) => res.render('pro-program', { title: 'Pro Program', plans: C.PLANS }));

router.get('/upgrade', Auth.requireAuth, (req, res) => {
  const pending = db.prepare("SELECT * FROM payments WHERE user_id = ? AND kind = 'subscription' AND status = 'pending' ORDER BY id DESC").all(req.user.id);
  res.render('upgrade', { title: 'Upgrade to Pro', plans: C.PLANS, pending });
});

router.post('/upgrade/select', Auth.requireAuth, (req, res, next) => {
  try {
    const plan = C.planByCode(req.body.plan_code);
    if (!plan) { Auth.setFlash(req, res, 'error', 'Please select a valid plan.'); return res.redirect('/upgrade'); }
    const before = db.prepare("SELECT id FROM payments WHERE user_id = ? AND kind = 'subscription' AND status = 'pending' AND meta LIKE ?").get(req.user.id, `%"plan_code":"${plan.code}"%`);
    const p = W.getOrCreateSubscriptionPayment(req.user.id, plan.code);
    if (before) Auth.setFlash(req, res, 'info', `You already have a pending payment for ${plan.name} — continue from here.`);
    res.redirect('/pay/' + p.id);
  } catch (e) { next(e); }
});

/* ---------------- Payment page (subscription / order / deposit) ---------------- */
router.get('/pay/:id', Auth.requireAuth, (req, res) => {
  const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(Number(req.params.id));
  if (!p) return res.status(404).render('error', { title: 'Payment not found', code: 404, message: 'That payment record does not exist.' });
  if (p.user_id !== req.user.id && req.user.role !== 'admin') return res.status(403).render('error', { title: 'Access denied', code: 403, message: 'This payment belongs to another member.' });
  const summary = W.paymentSummary(p);
  const method = p.method ? C.methodByKey(p.method) : null;
  const methods = Object.values(C.METHODS);
  res.render('pay', { title: p.kind === 'deposit' ? 'Deposit Funds' : 'QR Payment', p, summary, method, methods });
});

router.post('/pay/:id/method', Auth.requireAuth, (req, res) => {
  const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(Number(req.params.id));
  if (!p || p.user_id !== req.user.id) return res.status(404).redirect('/dashboard');
  const m = C.methodByKey(req.body.method);
  if (!m) { Auth.setFlash(req, res, 'error', 'Unknown payment method.'); return res.redirect('/pay/' + p.id); }
  if (p.status !== 'pending' || p.receipt_path) { Auth.setFlash(req, res, 'error', 'Payment details are locked after submitting proof.'); return res.redirect('/pay/' + p.id); }
  db.prepare('UPDATE payments SET method = ? WHERE id = ?').run(m.key, p.id);
  res.redirect('/pay/' + p.id);
});

function csrfAfterMulter(req, res, next) {
  Auth.csrfCheck(req, res, (err) => { if (err) return next(err); return handleReceipt(req, res, next); });
}

async function handleReceipt(req, res, next) {
  try {
    const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(Number(req.params.id));
    if (!p || p.user_id !== req.user.id) { Auth.setFlash(req, res, 'error', 'Payment not found.'); return res.redirect('/dashboard'); }
    const back = '/pay/' + p.id;
    if (p.status !== 'pending') { Auth.setFlash(req, res, 'error', `This payment is already ${p.status}.`); return res.redirect(back); }
    if (p.receipt_path) { Auth.setFlash(req, res, 'info', 'Your payment proof is already submitted and waiting for admin verification. You cannot submit it twice.'); return res.redirect(back); }
    const m = C.methodByKey(req.body.method || p.method);
    if (!m) { Auth.setFlash(req, res, 'error', 'Please choose a payment method first.'); return res.redirect(back); }
    if (!req.file) { Auth.setFlash(req, res, 'error', 'Please upload your payment receipt or screenshot.'); return res.redirect(back); }
    let stored;
    try { stored = UP.saveReceipt(req.file); } catch (e) { Auth.setFlash(req, res, 'error', e.message); return res.redirect(back); }
    const safeName = U.cleanStr(req.file.originalname || 'receipt', 120) || 'receipt';
    const changed = db.prepare("UPDATE payments SET method = ?, receipt_path = ?, receipt_name = ?, meta = COALESCE(meta,'{}') WHERE id = ? AND status = 'pending' AND receipt_path IS NULL").run(m.key, stored, safeName, p.id);
    if (changed.changes !== 1) {
      try { fs.unlinkSync(UP.receiptPath(stored)); } catch { /* ignore */ }
      Auth.setFlash(req, res, 'info', 'This payment proof was already submitted.');
      return res.redirect(back);
    }
    const fresh = db.prepare('SELECT * FROM payments WHERE id = ?').get(p.id);
    const summary = W.paymentSummary(fresh);
    const base = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;
    // Notify administrator by email with payment details + receipt reference
    await M.sendAdminMail(`New ${p.kind} payment awaiting verification — ${U.peso(fresh.amount_cents)} (PAY-${fresh.id})`, `A member submitted a payment for manual verification.\n\nPayment ID: PAY-${fresh.id}\nMember: ${req.user.name} <${req.user.email}>\nType: ${fresh.kind}\nItem: ${summary.title}\nAmount: ${U.peso(fresh.amount_cents)}\nPayment method: ${m.label}\nReceipt file: ${fresh.receipt_name}\nReview and approve/reject here: ${base}/admin/payments/${fresh.id}\n\nPayments are never auto-approved.`).catch(() => {});
    M.notify(req.user.id, 'Payment Submitted — Pending Verification', `Your ${m.label} payment of ${U.peso(fresh.amount_cents)} with receipt is now waiting for admin verification.`, back);
    Auth.setFlash(req, res, 'success', 'Payment proof submitted. Your payment is now PENDING manual admin verification — you will be notified as soon as it is reviewed.');
    res.redirect(back);
  } catch (e) { next(e); }
}

router.post('/pay/:id/receipt', Auth.requireAuth, UP.uploadSmall.single('receipt'), (req, res, next) => csrfAfterMulter(req, res, next));

router.post('/pay/:id/cancel', Auth.requireAuth, (req, res) => {
  const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(Number(req.params.id));
  if (!p || p.user_id !== req.user.id) return res.redirect('/dashboard');
  if (p.status !== 'pending') { Auth.setFlash(req, res, 'error', 'Only pending payments can be cancelled.'); return res.redirect('/pay/' + p.id); }
  if (p.receipt_path) { Auth.setFlash(req, res, 'error', 'This payment already has submitted proof and is awaiting verification. Contact the administrator if you need to cancel it.'); return res.redirect('/pay/' + p.id); }
  db.prepare("UPDATE payments SET status = 'cancelled', admin_note = 'Cancelled by member before submitting proof' WHERE id = ? AND status = 'pending'").run(p.id);
  if (p.kind === 'order' && p.ref_id) db.prepare("UPDATE orders SET status = 'cancelled' WHERE id = ? AND status = 'pending_payment'").run(p.ref_id);
  Auth.setFlash(req, res, 'success', 'Pending payment cancelled.');
  res.redirect(req.body.go === 'upgrade' ? '/upgrade' : req.body.go === 'cart' ? '/cart' : '/wallet');
});

/* ---------------- Your Paid Subscription ---------------- */
router.get('/paid-subscription', Auth.requireAuth, (req, res) => {
  const subs = db.prepare('SELECT s.*, pay.status AS payment_status, pay.method AS pay_method, pay.receipt_name AS receipt_name FROM subscriptions s LEFT JOIN payments pay ON pay.id = s.payment_id WHERE s.user_id = ? ORDER BY s.id DESC').all(req.user.id);
  const pendingSubs = db.prepare("SELECT p.* FROM payments p WHERE p.user_id = ? AND p.kind = 'subscription' AND p.status IN ('pending','rejected') ORDER BY p.id DESC").all(req.user.id)
    .map((p) => ({ ...p, summary: W.paymentSummary(p) }));
  const active = subs.find((s) => s.status === 'active');
  res.render('paid-subscription', { title: 'Your Paid Subscription', subs, pendingSubs, active, docUrl: C.PRO_ACCESS_DOC_URL });
});

/* ---------------- Wallet / Deposit / Withdraw ---------------- */
router.get('/wallet', Auth.requireAuth, (req, res) => {
  const wallet = L.walletSummary(req.user.id);
  const pendingDeposits = db.prepare("SELECT * FROM payments WHERE user_id = ? AND kind = 'deposit' AND status = 'pending' ORDER BY id DESC").all(req.user.id);
  const pendingWithdrawals = db.prepare("SELECT * FROM withdrawals WHERE user_id = ? AND status = 'pending' ORDER BY id DESC").all(req.user.id);
  const recent = L.transactionsForUser(req.user.id).slice(0, 10);
  res.render('wallet', { title: 'My Wallet', wallet, pendingDeposits, pendingWithdrawals, recent });
});

router.get('/deposit', Auth.requireAuth, (req, res) => {
  res.render('deposit', { title: 'Deposit Funds', methods: Object.values(C.METHODS), min: C.MIN_DEPOSIT_CENTS, pending: db.prepare("SELECT * FROM payments WHERE user_id = ? AND kind='deposit' AND status='pending' ORDER BY id DESC").all(req.user.id) });
});

router.post('/deposit', Auth.requireAuth, (req, res, next) => {
  try {
    const cents = U.parsePesoToCents(req.body.amount);
    if (!Number.isInteger(cents) || cents < C.MIN_DEPOSIT_CENTS) { Auth.setFlash(req, res, 'error', 'Minimum deposit is ₱100.00. Enter a valid amount.'); return res.redirect('/deposit'); }
    const p = W.getOrCreateDepositPayment(req.user.id, cents);
    res.redirect('/pay/' + p.id);
  } catch (e) {
    Auth.setFlash(req, res, 'error', e.message || 'Could not start deposit.');
    res.redirect('/deposit');
  }
});

router.get('/withdraw', Auth.requireAuth, (req, res) => {
  const wallet = L.walletSummary(req.user.id);
  const withdrawals = db.prepare('SELECT * FROM withdrawals WHERE user_id = ? ORDER BY id DESC LIMIT 20').all(req.user.id);
  res.render('withdraw', { title: 'Withdraw Funds', wallet, withdrawals, methods: Object.values(C.METHODS), feeBps: C.WITHDRAW_FEE_BPS });
});

router.post('/withdraw', Auth.requireAuth, async (req, res, next) => {
  try {
    const cents = U.parsePesoToCents(req.body.amount);
    const result = W.requestWithdrawal(req.user, {
      amountCents: cents,
      method: req.body.method,
      accountName: U.cleanStr(req.body.account_name || '', 80),
      accountNumber: U.cleanStr(req.body.account_number || '', 40),
    });
    if (!result.ok) { Auth.setFlash(req, res, 'error', result.error); return res.redirect('/withdraw'); }
    const w = result.withdrawal;
    const m = C.methodByKey(w.method);
    const base = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;
    await M.sendAdminMail(`New withdrawal request — ${U.peso(w.amount_cents)} (WDR-${w.id})`, `A member requested a withdrawal.\n\nWithdrawal ID: WDR-${w.id}\nMember: ${req.user.name} <${req.user.email}>\nAmount: ${U.peso(w.amount_cents)}\nWithdrawal fee (5%): ${U.peso(w.fee_cents)}\nNet amount to send: ${U.peso(w.net_cents)}\nMethod: ${m.label}\nAccount name: ${w.account_name}\nAccount number: ${w.account_number}\nReview here: ${base}/admin/withdrawals\n\nFunds are already held from the member's available balance pending your approval.`).catch(() => {});
    Auth.setFlash(req, res, 'success', `Withdrawal request WDR-${w.id} submitted for approval. ${U.peso(w.amount_cents)} is held from your available balance until the admin reviews it.`);
    res.redirect('/transactions?category=Withdrawals');
  } catch (e) { next(e); }
});

/* ---------------- Transaction History ---------------- */
router.get('/transactions', Auth.requireAuth, (req, res) => {
  const cat = U.cleanStr(req.query.category || '', 40);
  const category = C.TX_CATEGORIES.includes(cat) ? cat : '';
  const txs = L.transactionsForUser(req.user.id, category || undefined);
  const wallet = L.walletSummary(req.user.id);
  res.render('transactions', { title: 'Transaction History', txs, category, categories: C.TX_CATEGORIES, wallet });
});

/* ---------------- Notifications ---------------- */
router.get('/notifications', Auth.requireAuth, (req, res) => {
  const items = db.prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 100').all(req.user.id);
  db.prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL').run(U.now(), req.user.id);
  res.render('notifications', { title: 'Notifications', items });
});
router.post('/notifications/read', Auth.requireAuth, (req, res) => {
  db.prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL').run(U.now(), req.user.id);
  res.redirect(req.body.go === 'list' ? '/notifications' : (req.get('referer') || '/dashboard'));
});

/* ---------------- Seller ---------------- */
function productFormData() {
  return { categories: C.CATEGORIES };
}

router.get('/seller', Auth.requireAuth, (req, res) => {
  const uid = req.user.id;
  const products = db.prepare(`SELECT p.*, (SELECT path FROM product_images WHERE product_id = p.id ORDER BY is_main DESC, sort, id LIMIT 1) AS image,
      (SELECT COUNT(*) FROM product_files WHERE product_id = p.id AND kind='product') AS file_count,
      (SELECT COUNT(*) FROM purchases pu WHERE pu.product_id = p.id) AS sold_count,
      (SELECT COALESCE(SUM(net_cents),0) FROM ledger WHERE type='sale' AND user_id = p.seller_id AND related_id IN (SELECT id FROM purchases WHERE product_id = p.id)) AS earned_cents
    FROM products p WHERE p.seller_id = ? ORDER BY p.id DESC`).all(uid);
  const salesSummary = db.prepare("SELECT COUNT(*) c, COALESCE(SUM(gross_cents),0) gross, COALESCE(SUM(fee_cents),0) fee, COALESCE(SUM(net_cents),0) net FROM ledger WHERE type='sale' AND user_id = ?").get(uid);
  const wallet = L.walletSummary(uid);
  res.render('seller', { title: 'Seller Dashboard', products, salesSummary, wallet });
});

router.get('/seller/new', Auth.requireAuth, (req, res) => {
  res.render('seller-form', { title: 'Sell a Product', product: null, images: [], files: [], ...productFormData() });
});

router.get('/seller/products/:id/edit', Auth.requireAuth, (req, res) => {
  const p = db.prepare('SELECT * FROM products WHERE id = ?').get(Number(req.params.id));
  if (!p || (p.seller_id !== req.user.id && req.user.role !== 'admin')) return res.status(404).render('error', { title: 'Not found', code: 404, message: 'Product not found.' });
  const images = db.prepare('SELECT * FROM product_images WHERE product_id = ? ORDER BY is_main DESC, sort, id').all(p.id);
  const files = db.prepare('SELECT * FROM product_files WHERE product_id = ? ORDER BY id').all(p.id);
  res.render('seller-form', { title: 'Edit Product', product: p, images, files, ...productFormData() });
});

function csrfThenUpload(fn) {
  return (req, res, next) => Auth.csrfCheck(req, res, (err) => { if (err) return next(err); return fn(req, res, next); });
}

const MAX_IMAGES = 7;

router.post('/seller/products', Auth.requireAuth, UP.upload.fields([{ name: 'main_image', maxCount: 1 }, { name: 'extra_images', maxCount: 6 }, { name: 'files', maxCount: 4 }, { name: 'profile_files', maxCount: 3 }]), (req, res, next) => csrfThenUpload(async (req2, res2, next2) => {
  const uid = req2.user.id;
  const fail = (m) => { Auth.setFlash(req2, res2, 'error', m); res2.redirect('/seller/new'); };
  try {
    const name = U.cleanStr(req2.body.name, 120);
    const description = U.cleanStr(req2.body.description, 4000);
    const priceCents = U.parsePesoToCents(req2.body.price);
    const originalCents = req2.body.original_price ? U.parsePesoToCents(req2.body.original_price) : null;
    const category = C.CATEGORIES.includes(req2.body.category) ? req2.body.category : null;
    const tags = U.cleanStr(req2.body.tags || '', 200);
    const demoRaw = U.cleanStr(req2.body.demo_url || '', 500);
    if (name.length < 3) return fail('Product name must be at least 3 characters.');
    if (description.length < 20) return fail('Please write a product description of at least 20 characters.');
    if (!Number.isInteger(priceCents) || priceCents < 100) return fail('Enter a valid price of at least ₱1.00.');
    if (!category) return fail('Please select a product category.');
    let demo = '';
    if (demoRaw) { if (!U.isSafeUrl(demoRaw)) return fail('Demo link must be a valid http(s) URL.'); demo = demoRaw; }
    const uploads = req2.files || {};
    const mainFile = uploads.main_image && uploads.main_image[0];
    const extras = uploads.extra_images || [];
    const files = uploads.files || [];
    const profileFiles = uploads.profile_files || [];
    if (!mainFile) return fail('Please upload a main preview image.');
    if (extras.length + 1 > MAX_IMAGES) return fail(`You can upload at most ${MAX_IMAGES} preview images in total.`);
    if (files.length === 0) return fail('Please upload at least one digital product file (the file customers receive after purchase).');
    const imageUrls = [];
    try {
      imageUrls.push({ path: UP.savePublicImage(mainFile), is_main: 1 });
      for (const f of extras) imageUrls.push({ path: UP.savePublicImage(f), is_main: 0 });
    } catch (e) { return fail(e.message); }
    const storedFiles = [];
    try {
      for (const f of files) storedFiles.push({ kind: 'product', original_name: U.cleanStr(f.originalname, 150) || 'product-file', stored_name: UP.savePrivateFile(f), size: f.size, mime: UP.sniff(f.buffer) || 'application/octet-stream' });
      for (const f of profileFiles) storedFiles.push({ kind: 'profile', original_name: U.cleanStr(f.originalname, 150) || 'profile-file', stored_name: UP.savePrivateFile(f), size: f.size, mime: UP.sniff(f.buffer) || 'application/octet-stream' });
    } catch (e) { return fail('File upload failed: ' + e.message); }
    const t = U.now();
    let pid;
    db.transaction(() => {
      const pi = db.prepare("INSERT INTO products (seller_id, name, description, price_cents, original_price_cents, category, tags, demo_url, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
        .run(uid, name, description, priceCents, Number.isInteger(originalCents) && originalCents > priceCents ? originalCents : null, category, tags, demo, 'pending', t, t);
      pid = pi.lastInsertRowid;
      imageUrls.forEach((im, i) => db.prepare('INSERT INTO product_images (product_id, path, is_main, sort) VALUES (?,?,?,?)').run(pid, im.path, im.is_main, i));
      for (const f of storedFiles) db.prepare('INSERT INTO product_files (product_id, kind, original_name, stored_name, size, mime) VALUES (?,?,?,?,?,?)').run(pid, f.kind, f.original_name, f.stored_name, f.size, f.mime);
    })();
    // Email admin the product details & preview info for review manually as well
    try {
      const attachmentNotice = imageUrls.map((i) => `${process.env.APP_URL || ''}${i.path}`).join('\n');
      await M.sendAdminMail(`New product submitted for approval — ${name} (${U.peso(priceCents)})`, `A seller submitted a new product for review.\n\nProduct ID: ${pid}\nSeller: ${req2.user.name} <${req2.user.email}>\nName: ${name}\nPrice: ${U.peso(priceCents)}\nCategory: ${category}\nTags: ${tags}\nDemo link: ${demo || '(none)'}\nDescription:\n${description}\n\nPreview images:\n${attachmentNotice}\n\nReview and approve or reject here: ${process.env.APP_URL || ''}/admin/products/${pid}\n\nThe product is NOT published until you approve it.`);
    } catch (e) { console.error('[seller] admin mail error', e.message); }
    M.notify(uid, 'Product Submitted for Review', `"${name}" was submitted and is now pending admin approval. You will be notified once it is reviewed.`, '/seller');
    Auth.setFlash(req2, res2, 'success', 'Product submitted! It is now Pending admin approval and will NOT be published until approved. We emailed the product details to the administrator.');
    res2.redirect('/seller');
  } catch (e) { next2(e); }
}));

router.post('/seller/products/:id', Auth.requireAuth, UP.upload.fields([{ name: 'main_image', maxCount: 1 }, { name: 'extra_images', maxCount: 6 }, { name: 'files', maxCount: 4 }, { name: 'profile_files', maxCount: 3 }]), (req, res, next) => csrfThenUpload(async (req2, res2, next2) => {
  try {
    const p = db.prepare('SELECT * FROM products WHERE id = ?').get(Number(req2.params.id));
    if (!p || (p.seller_id !== req2.user.id && req2.user.role !== 'admin')) return res2.status(404).render('error', { title: 'Not found', code: 404, message: 'Product not found.' });
    const fail = (m) => { Auth.setFlash(req2, res2, 'error', m); res2.redirect('/seller/products/' + p.id + '/edit'); };
    const name = U.cleanStr(req2.body.name, 120);
    const description = U.cleanStr(req2.body.description, 4000);
    const priceCents = U.parsePesoToCents(req2.body.price);
    const originalCents = req2.body.original_price ? U.parsePesoToCents(req2.body.original_price) : null;
    const category = C.CATEGORIES.includes(req2.body.category) ? req2.body.category : null;
    const tags = U.cleanStr(req2.body.tags || '', 200);
    const demoRaw = U.cleanStr(req2.body.demo_url || '', 500);
    if (name.length < 3) return fail('Product name must be at least 3 characters.');
    if (description.length < 20) return fail('Please write a product description of at least 20 characters.');
    if (!Number.isInteger(priceCents) || priceCents < 100) return fail('Enter a valid price of at least ₱1.00.');
    if (!category) return fail('Please select a product category.');
    let demo = '';
    if (demoRaw) { if (!U.isSafeUrl(demoRaw)) return fail('Demo link must be a valid http(s) URL.'); demo = demoRaw; }
    const uploads = req2.files || {};
    const mainFile = uploads.main_image && uploads.main_image[0];
    const extras = uploads.extra_images || [];
    const files = uploads.files || [];
    const profileFiles = uploads.profile_files || [];
    const existingImages = db.prepare('SELECT * FROM product_images WHERE product_id = ?').all(p.id);
    if (existingImages.length + extras.length + (mainFile ? 1 : 0) > MAX_IMAGES) return fail(`You can keep at most ${MAX_IMAGES} preview images in total. Remove some before adding more.`);
    const newImages = [];
    if (mainFile) {
      try { newImages.push({ path: UP.savePublicImage(mainFile), is_main: 1 }); } catch (e) { return fail(e.message); }
    }
    try { for (const f of extras) newImages.push({ path: UP.savePublicImage(f), is_main: 0 }); } catch (e) { return fail(e.message); }
    const existingProductFiles = db.prepare("SELECT COUNT(*) c FROM product_files WHERE product_id = ? AND kind = 'product'").get(p.id).c;
    if (existingProductFiles === 0 && files.length === 0) return fail('This product needs at least one digital product file before it can be reviewed.');
    const newFiles = [];
    try {
      for (const f of files) newFiles.push({ kind: 'product', original_name: U.cleanStr(f.originalname, 150) || 'product-file', stored_name: UP.savePrivateFile(f), size: f.size, mime: UP.sniff(f.buffer) || 'application/octet-stream' });
      for (const f of profileFiles) newFiles.push({ kind: 'profile', original_name: U.cleanStr(f.originalname, 150) || 'profile-file', stored_name: UP.savePrivateFile(f), size: f.size, mime: UP.sniff(f.buffer) || 'application/octet-stream' });
    } catch (e) { return fail('File upload failed: ' + e.message); }
    const removeImageIds = [].concat(req2.body.remove_image || []).map(Number).filter(Boolean);
    const t = U.now();
    let needsReview = p.status === 'pending' ? 'pending' : 'pending';
    db.transaction(() => {
      // Any edit of an approved/rejected product goes back to manual admin review
      db.prepare("UPDATE products SET name=?, description=?, price_cents=?, original_price_cents=?, category=?, tags=?, demo_url=?, status=?, review_note=CASE WHEN status != 'pending' THEN 'Updated by seller — awaiting re-review' ELSE review_note END, updated_at=? WHERE id=?")
        .run(name, description, priceCents, Number.isInteger(originalCents) && originalCents > priceCents ? originalCents : null, category, tags, demo, needsReview, t, p.id);
      for (const id of removeImageIds) {
        const im = existingImages.find((x) => x.id === id);
        if (im) { db.prepare('DELETE FROM product_images WHERE id = ? AND product_id = ?').run(id, p.id); try { const fp = require('path').join(UP.PUBLIC_DIR, require('path').basename(im.path)); if (im.path.startsWith('/uploads/') && fs.existsSync(fp)) fs.unlinkSync(fp); } catch { /* ignore */ } }
      }
      newImages.forEach((im, i) => db.prepare('INSERT INTO product_images (product_id, path, is_main, sort) VALUES (?,?,?,?)').run(p.id, im.path, im.is_main, 50 + i));
      for (const f of newFiles) db.prepare('INSERT INTO product_files (product_id, kind, original_name, stored_name, size, mime) VALUES (?,?,?,?,?,?)').run(p.id, f.kind, f.original_name, f.stored_name, f.size, f.mime);
    })();
    if (p.status !== 'pending') {
      await M.sendAdminMail(`Product updated — re-review needed: ${name} (${U.peso(priceCents)})`, `A seller updated "${name}" (Product ID ${p.id}). Because the listing changed, it was moved back to Pending for re-review and is not public until approved.\n\nReview: ${process.env.APP_URL || ''}/admin/products/${p.id}`);
    }
    Auth.setFlash(req2, res2, 'success', 'Product updated. Changes to published products require admin re-approval before going live again.');
    res2.redirect('/seller');
  } catch (e) { next2(e); }
}));

router.post('/seller/products/:id/remove-image', Auth.requireAuth, (req, res) => {
  const p = db.prepare('SELECT * FROM products WHERE id = ?').get(Number(req.params.id));
  const im = p ? db.prepare('SELECT * FROM product_images WHERE id = ? AND product_id = ?').get(Number(req.body.image_id), p.id) : null;
  if (p && im && (p.seller_id === req.user.id || req.user.role === 'admin')) {
    db.prepare('DELETE FROM product_images WHERE id = ?').run(im.id);
    try { const fp = require('path').join(UP.PUBLIC_DIR, require('path').basename(im.path)); if (im.path.startsWith('/uploads/') && fs.existsSync(fp)) fs.unlinkSync(fp); } catch { /* ignore */ }
    Auth.setFlash(req, res, 'success', 'Image removed.');
  }
  res.redirect('/seller/products/' + Number(req.params.id) + '/edit');
});

router.post('/seller/products/:id/remove-file', Auth.requireAuth, (req, res) => {
  const p = db.prepare('SELECT * FROM products WHERE id = ?').get(Number(req.params.id));
  const f = p ? db.prepare('SELECT * FROM product_files WHERE id = ? AND product_id = ?').get(Number(req.body.file_id), p.id) : null;
  if (p && f && (p.seller_id === req.user.id || req.user.role === 'admin')) {
    const remaining = db.prepare("SELECT COUNT(*) c FROM product_files WHERE product_id = ? AND kind = 'product'").get(p.id).c;
    if (f.kind === 'product' && remaining <= 1) Auth.setFlash(req, res, 'error', 'A product must keep at least one downloadable product file.');
    else { db.prepare('DELETE FROM product_files WHERE id = ?').run(f.id); try { fs.unlinkSync(UP.privatePath(f.stored_name)); } catch { /* ignore */ } Auth.setFlash(req, res, 'success', 'File removed.'); }
  }
  res.redirect('/seller/products/' + Number(req.params.id) + '/edit');
});

/* seller sales */
router.get('/seller/sales', Auth.requireAuth, (req, res) => {
  const uid = req.user.id;
  const rows = db.prepare(`SELECT pu.*, o.status AS order_status, o.created_at AS order_created_at, pr.name AS product_name, u.email AS buyer_email,
      l.gross_cents, l.fee_cents, l.net_cents, l.status AS ledger_status, l.txn_id, pay.status AS payment_status
    FROM purchases pu JOIN orders o ON o.id = pu.order_id JOIN products pr ON pr.id = pu.product_id JOIN users u ON u.id = pu.user_id
    LEFT JOIN ledger l ON l.type = 'sale' AND l.related_id = pu.id AND l.user_id = pu.seller_id
    LEFT JOIN payments pay ON pay.kind = 'order' AND pay.ref_id = o.id
    WHERE pu.seller_id = ? ORDER BY pu.id DESC`).all(uid);
  const summary = db.prepare("SELECT COUNT(*) c, COALESCE(SUM(gross_cents),0) gross, COALESCE(SUM(fee_cents),0) fee, COALESCE(SUM(net_cents),0) net FROM ledger WHERE type='sale' AND user_id = ?").get(uid);
  res.render('seller-sales', { title: 'My Sales', rows, summary });
});

module.exports = router;
