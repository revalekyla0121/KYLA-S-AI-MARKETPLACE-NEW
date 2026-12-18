'use strict';
const { db } = require('./db');
const U = require('./util');
const C = require('./config');
const L = require('./ledger');
const M = require('./mail');
const UP = require('./uploads');

function parseMeta(p) { try { return JSON.parse(p.meta || '{}') || {}; } catch { return {}; } }

/* ---------------- Payment creation (never auto-approves) ---------------- */

function getOrCreateSubscriptionPayment(userId, planCode) {
  const plan = C.planByCode(planCode);
  if (!plan) throw new Error('Unknown plan');
  const pending = db.prepare("SELECT * FROM payments WHERE user_id = ? AND kind = 'subscription' AND status = 'pending' ORDER BY id DESC").all(userId)
    .find((p) => parseMeta(p).plan_code === planCode);
  if (pending) return pending;
  const t = U.now();
  const info = db.prepare('INSERT INTO payments (user_id, kind, ref_id, amount_cents, status, meta, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(userId, 'subscription', null, plan.price_cents, 'pending', JSON.stringify({ plan_code: plan.code, plan_name: plan.name, days: plan.days }), t);
  return db.prepare('SELECT * FROM payments WHERE id = ?').get(info.lastInsertRowid);
}

function getOrCreateOrderPayment(userId, productIds) {
  const ids = [...new Set(productIds.map(Number))].sort((a, b) => a - b);
  const products = ids.map((id) => db.prepare("SELECT * FROM products WHERE id = ? AND status = 'approved'").get(id));
  if (!products.length || products.some((p) => !p)) throw new Error('One or more products are not available.');
  if (products.some((p) => p.seller_id === userId)) throw new Error('You cannot purchase your own product.');
  // Reuse an existing pending payment for the same pending order + item set (prevents duplicate orders/payments)
  const pendingOrders = db.prepare("SELECT * FROM orders WHERE user_id = ? AND status = 'pending_payment' ORDER BY id DESC").all(userId);
  for (const o of pendingOrders) {
    const items = db.prepare('SELECT product_id FROM order_items WHERE order_id = ?').all(o.id).map((r) => r.product_id).sort((a, b) => a - b);
    if (items.join(',') === ids.join(',')) {
      const p = db.prepare("SELECT * FROM payments WHERE kind='order' AND ref_id=? AND user_id=? AND status='pending' ORDER BY id DESC").get(o.id, userId);
      if (p) return { payment: p, order: o, reused: true };
    }
  }
  const total = products.reduce((s, p) => s + p.price_cents, 0);
  const t = U.now();
  let orderId, paymentId;
  db.transaction(() => {
    const oi = db.prepare('INSERT INTO orders (user_id, total_cents, status, created_at) VALUES (?,?,?,?)').run(userId, total, 'pending_payment', t);
    orderId = oi.lastInsertRowid;
    for (const p of products) db.prepare('INSERT INTO order_items (order_id, product_id, seller_id, price_cents, product_name) VALUES (?,?,?,?,?)').run(orderId, p.id, p.seller_id, p.price_cents, p.name);
    const pi = db.prepare('INSERT INTO payments (user_id, kind, ref_id, amount_cents, status, created_at) VALUES (?,?,?,?,?,?)').run(userId, 'order', orderId, total, 'pending', t);
    paymentId = pi.lastInsertRowid;
  })();
  return { payment: db.prepare('SELECT * FROM payments WHERE id = ?').get(paymentId), order: db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId), reused: false };
}

function getOrCreateDepositPayment(userId, amountCents) {
  if (!Number.isInteger(amountCents) || amountCents < C.MIN_DEPOSIT_CENTS) throw new Error('Minimum deposit is ₱100.00');
  if (amountCents > 50000000) throw new Error('Deposit amount is too large.');
  const existing = db.prepare("SELECT * FROM payments WHERE user_id = ? AND kind = 'deposit' AND status = 'pending' ORDER BY id DESC").all(userId).find((p) => p.amount_cents === amountCents && !p.receipt_path);
  if (existing) return existing;
  const t = U.now();
  const info = db.prepare('INSERT INTO payments (user_id, kind, ref_id, amount_cents, status, created_at) VALUES (?,?,?,?,?,?)').run(userId, 'deposit', null, amountCents, 'pending', t);
  return db.prepare('SELECT * FROM payments WHERE id = ?').get(info.lastInsertRowid);
}

function paymentSummary(p) {
  if (!p) return null;
  const meta = parseMeta(p);
  let title = 'Payment', details = [], items = [];
  if (p.kind === 'subscription') {
    const plan = C.planByCode(meta.plan_code);
    title = plan ? `${plan.name} — Pro Membership` : meta.plan_name || 'Pro Membership';
    if (plan) details = plan.benefits;
  } else if (p.kind === 'order') {
    const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(p.ref_id);
    items = o ? db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(o.id) : [];
    title = items.length ? items.map((i) => i.product_name).join(' + ') : 'Digital Product Order';
  } else if (p.kind === 'deposit') {
    title = 'Wallet Deposit';
  }
  const method = p.method ? C.methodByKey(p.method) : null;
  return { title, details, items, method, meta };
}

/* ---------------- Approval workflows ---------------- */

function audit(admin, action, entity, entityId, details) {
  db.prepare('INSERT INTO audit_log (admin_id, admin_email, action, entity, entity_id, details, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(admin.id, admin.email, action, entity, entityId || null, details || '', U.now());
}

function logDelivery(purchaseId, paymentId, productId, fileId, deliveredTo) {
  db.prepare("INSERT INTO audit_log (admin_id, admin_email, action, entity, entity_id, details, created_at) VALUES (NULL, 'system', 'file_delivery', 'purchase', ?, ?, ?)")
    .run(purchaseId, JSON.stringify({ purchaseId, paymentId, productId, fileId, deliveredTo }), U.now());
}

// Approve a pending payment (subscription / order / deposit). Returns { ok, message, mails: [...] }
function approvePayment(paymentId, admin, note) {
  const mails = [];
  let result = { ok: false, message: 'Not found' };
  const t = U.now();
  const tx = db.transaction(() => {
    const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(paymentId);
    if (!p) { result = { ok: false, message: 'Payment not found' }; return; }
    if (p.status !== 'pending') { result = { ok: false, message: `Payment is already ${p.status}.` }; return; }
    if (!p.receipt_path) { result = { ok: false, message: 'A payment receipt/screenshot must be uploaded before approval.' }; return; }
    const changed = db.prepare("UPDATE payments SET status='approved', admin_note=?, reviewed_by=?, reviewed_at=? WHERE id=? AND status='pending'").run(note || '', admin.id, t, p.id);
    if (changed.changes !== 1) { result = { ok: false, message: 'Payment was already processed.' }; return; }
    const buyer = db.prepare('SELECT * FROM users WHERE id = ?').get(p.user_id);
    const meta = parseMeta(p);
    if (p.kind === 'subscription') {
      const plan = C.planByCode(meta.plan_code);
      if (!plan) { throw new Error('Unknown plan on payment'); }
      // Prevent duplicate activation for the same payment (unique payment_id index)
      const already = db.prepare('SELECT id FROM subscriptions WHERE payment_id = ?').get(p.id);
      if (already) throw new Error('Subscription already activated for this payment');
      db.prepare("UPDATE subscriptions SET status='superseded' WHERE user_id = ? AND status='active'").run(p.user_id);
      const starts = t;
      const expires = plan.days ? U.addDays(starts, plan.days) : null;
      db.prepare('INSERT INTO subscriptions (user_id, payment_id, plan_code, plan_name, price_cents, starts_at, expires_at, status, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(p.user_id, p.id, plan.code, plan.name, plan.price_cents, starts, expires, 'active', t);
      L.insertLedger({ user_id: p.user_id, type: 'subscription', category: 'Subscription Transactions', direction: 'debit', gross_cents: p.amount_cents, fee_cents: 0, net_cents: p.amount_cents, wallet_cents: 0, affects_balance: 0, method: p.method, status: 'approved', reference: `PAY-${p.id}`, related_id: p.id, description: `${plan.name} subscription payment`, approved_by: admin.id });
      // Referral commission from platform fee pool (never deducted from a seller)
      let commission = 0;
      if (buyer && buyer.referred_by && buyer.referred_by !== buyer.id) {
        const referrer = db.prepare('SELECT id FROM users WHERE id = ?').get(buyer.referred_by);
        if (referrer) {
          commission = L.referralCommission(plan.price_cents, plan.ref_rate_bps);
          if (commission > 0) {
            const exists = db.prepare("SELECT id FROM ledger WHERE type='referral' AND related_id = ? AND user_id = ?").get(p.id, referrer.id);
            if (!exists) {
              L.insertLedger({ user_id: referrer.id, type: 'referral', category: 'Referral Earnings', direction: 'credit', gross_cents: commission, fee_cents: 0, net_cents: commission, wallet_cents: commission, affects_balance: 1, method: p.method, status: 'approved', reference: `PAY-${p.id}`, related_id: p.id, description: `Referral commission (${(plan.ref_rate_bps / 100).toFixed(0)}%) from ${plan.name} of ${buyer.email}`, approved_by: admin.id });
            }
            db.prepare("UPDATE invitations SET status='converted', invitee_id=COALESCE(invitee_id, ?), converted_at=COALESCE(converted_at, ?) WHERE referrer_id = ? AND (invitee_id = ? OR email = ?)").run(buyer.id, t, referrer.id, buyer.id, buyer.email);
            db.prepare("UPDATE invitations SET status='registered', invitee_id=? WHERE referrer_id=? AND email=? AND status='invited'").run(buyer.id, referrer.id, buyer.email);
            M.notify(referrer.id, 'Referral Commission Earned', `You earned ${U.peso(commission)} (${(plan.ref_rate_bps / 100).toFixed(0)}%) from ${buyer.email}'s ${plan.name} subscription.`, '/transactions?category=Referral+Earnings');
          }
          mails.push({ to: (db.prepare('SELECT email FROM users WHERE id = ?').get(referrer.id) || {}).email, subject: `You earned ${U.peso(commission)} referral commission`, text: `Great news! Your referral ${buyer.email} upgraded to ${plan.name}. Your referral commission of ${U.peso(commission)} has been credited to your wallet.` });
        }
      }
      M.notify(p.user_id, 'Pro Membership Activated', `Your ${plan.name} subscription is now active${expires ? ' until ' + U.fmtDate(expires) : ' for life'}.`, '/paid-subscription');
      mails.push({ to: buyer.email, subject: `Pro activated: ${plan.name}`, text: `Hi ${buyer.name},\n\nYour payment of ${U.peso(p.amount_cents)} has been approved and your ${plan.name} Pro subscription is now active.\n\nStarts: ${U.fmtDate(starts)}\nExpires: ${expires ? U.fmtDate(expires) : 'Never (Lifetime Unlimited)'}\n\nOpen your Pro access file on your "Your Paid Subscription" page: ${process.env.APP_URL || ''}/paid-subscription\n\nThank you for supporting Kyla's AI Marketplace!` });
    } else if (p.kind === 'order') {
      const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(p.ref_id);
      if (!order) throw new Error('Order not found for payment');
      db.prepare("UPDATE orders SET status='paid' WHERE id = ?").run(order.id);
      const items = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(order.id);
      const attachments = [];
      for (const it of items) {
        const prod = db.prepare('SELECT * FROM products WHERE id = ?').get(it.product_id);
        const ins = db.prepare('INSERT OR IGNORE INTO purchases (user_id, product_id, order_id, seller_id, price_cents, created_at) VALUES (?,?,?,?,?,?)').run(p.user_id, it.product_id, order.id, it.seller_id, it.price_cents, t);
        if (ins.changes) db.prepare('UPDATE products SET sales_count = sales_count + 1 WHERE id = ?').run(it.product_id);
        const purchase = db.prepare('SELECT * FROM purchases WHERE order_id = ? AND product_id = ? AND user_id = ?').get(order.id, it.product_id, p.user_id);
        // Buyer purchase record (informational, no wallet effect)
        const alreadyBuyer = db.prepare("SELECT id FROM ledger WHERE type='purchase' AND related_id = ? AND user_id = ?").get(purchase.id, p.user_id);
        if (!alreadyBuyer) L.insertLedger({ user_id: p.user_id, type: 'purchase', category: 'Purchases and Payments', direction: 'debit', gross_cents: it.price_cents, fee_cents: 0, net_cents: it.price_cents, wallet_cents: 0, affects_balance: 0, method: p.method, status: 'approved', reference: `PUR-${purchase.id}`, related_id: purchase.id, description: `Purchase: ${it.product_name}`, approved_by: admin.id });
        // Seller sale earning (5% platform fee)
        const fee = L.sellerFee(it.price_cents);
        const net = it.price_cents - fee;
        const alreadySale = db.prepare("SELECT id FROM ledger WHERE type='sale' AND related_id = ? AND user_id = ?").get(purchase.id, it.seller_id);
        if (!alreadySale) L.insertLedger({ user_id: it.seller_id, type: 'sale', category: 'Sales Earnings', direction: 'credit', gross_cents: it.price_cents, fee_cents: fee, net_cents: net, wallet_cents: net, affects_balance: 1, method: p.method, status: 'approved', reference: `PUR-${purchase.id}`, related_id: purchase.id, description: `Sale of ${it.product_name} to ${buyer.email} (gross ${U.peso(it.price_cents)}, platform fee ${U.peso(fee)})`, approved_by: admin.id });
        M.notify(it.seller_id, 'Product Sold', `${it.product_name} was purchased by ${buyer.email}. You earned ${U.peso(net)} after the 5% platform fee (${U.peso(fee)}).`, '/transactions?category=Sales+Earnings');
        const files = db.prepare('SELECT * FROM product_files WHERE product_id = ? ORDER BY id').all(it.product_id);
        for (const f of files) {
          attachments.push({ filename: f.original_name, path: UP.privatePath(f.stored_name), kind: f.kind });
          logDelivery(purchase.id, p.id, it.product_id, f.id, buyer.email);
        }
        if (files.length === 0) logDelivery(purchase.id, p.id, it.product_id, null, buyer.email);
      }
      M.notify(p.user_id, 'Payment Approved — Downloads Ready', `Your payment of ${U.peso(p.amount_cents)} was approved. Your files are now available in My Downloads.`, '/downloads');
      const attachNote = attachments.length ? `\n\nYour seller files are attached to this email and also available in My Downloads: ${process.env.APP_URL || ''}/downloads` : `\n\nYour files are available in My Downloads: ${process.env.APP_URL || ''}/downloads`;
      mails.push({ to: buyer.email, subject: 'Payment approved — your files are ready', text: `Hi ${buyer.name},\n\nYour payment of ${U.peso(p.amount_cents)} for ${items.map((i) => i.product_name).join(', ')} has been approved.${attachNote}`, attachments });
    } else if (p.kind === 'deposit') {
      const exists = db.prepare("SELECT id FROM ledger WHERE type='deposit' AND related_id = ? AND user_id = ?").get(p.id, p.user_id);
      if (!exists) L.insertLedger({ user_id: p.user_id, type: 'deposit', category: 'Deposits', direction: 'credit', gross_cents: p.amount_cents, fee_cents: 0, net_cents: p.amount_cents, wallet_cents: p.amount_cents, affects_balance: 1, method: p.method, status: 'approved', reference: `PAY-${p.id}`, related_id: p.id, description: 'Wallet deposit approved (0% deposit fee)', approved_by: admin.id });
      M.notify(p.user_id, 'Deposit Approved', `Your deposit of ${U.peso(p.amount_cents)} has been added to your available wallet balance.`, '/wallet');
      mails.push({ to: buyer.email, subject: 'Deposit approved', text: `Hi ${buyer.name},\n\nYour wallet deposit of ${U.peso(p.amount_cents)} has been approved and credited to your available balance.` });
    }
    result = { ok: true, message: 'Approved', kind: p.kind, user_id: p.user_id, amount_cents: p.amount_cents, admin_note: note || '' };
  });
  try { tx(); } catch (e) { return { ok: false, message: e.message || 'Approval failed', mails: [] }; }
  return { ...result, mails };
}

function rejectPayment(paymentId, admin, note) {
  const mails = [];
  let result = { ok: false, message: 'Not found' };
  const t = U.now();
  try {
    db.transaction(() => {
      const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(paymentId);
      if (!p) { result = { ok: false, message: 'Payment not found' }; return; }
      if (p.status !== 'pending') { result = { ok: false, message: `Payment is already ${p.status}.` }; return; }
      db.prepare("UPDATE payments SET status='rejected', admin_note=?, reviewed_by=?, reviewed_at=? WHERE id=? AND status='pending'").run(note || '', admin.id, t, p.id);
      if (p.kind === 'order' && p.ref_id) db.prepare("UPDATE orders SET status='rejected' WHERE id = ?").run(p.ref_id);
      const buyer = db.prepare('SELECT * FROM users WHERE id = ?').get(p.user_id);
      M.notify(p.user_id, 'Payment Rejected', `Your ${p.kind === 'deposit' ? 'deposit' : p.kind === 'subscription' ? 'subscription payment' : 'product payment'} of ${U.peso(p.amount_cents)} was rejected.${note ? ' Reason: ' + note : ''}`, '/transactions?category=Purchases+and+Payments');
      if (buyer) mails.push({ to: buyer.email, subject: 'Payment rejected', text: `Hi ${buyer.name},\n\nWe could not verify your payment of ${U.peso(p.amount_cents)}.${note ? '\n\nReason: ' + note : ''}\n\nPlease submit a new payment with a clear receipt.` });
      result = { ok: true, message: 'Rejected', user_id: p.user_id, amount_cents: p.amount_cents };
    })();
  } catch (e) { return { ok: false, message: e.message || 'Reject failed', mails: [] }; }
  return { ...result, mails };
}

function requestWithdrawal(user, input) {
  const { amountCents, method, accountName, accountNumber } = input;
  const m = C.methodByKey(method);
  if (!m) return { ok: false, error: 'Choose a valid withdrawal method.' };
  if (!Number.isInteger(amountCents) || amountCents < 10000) return { ok: false, error: 'Minimum withdrawal amount is ₱100.00.' };
  if (!accountName || !accountNumber) return { ok: false, error: 'Account name and account number are required.' };
  if (m.key === 'gcash' && !/^(\+?63|0)?9\d{9}$/.test(String(accountNumber).replace(/[\s-]/g, ''))) return { ok: false, error: 'Enter a valid GCash mobile number (e.g. 09171234567).' };
  const wallet = L.walletSummary(user.id);
  if (amountCents > wallet.available) return { ok: false, error: `Insufficient available balance (${U.peso(wallet.available)}).` };
  const fee = L.withdrawFee(amountCents);
  const net = amountCents - fee;
  const t = U.now();
  let out;
  try {
    db.transaction(() => {
      const w = db.prepare('INSERT INTO withdrawals (user_id, amount_cents, fee_cents, net_cents, method, account_name, account_number, status, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(user.id, amountCents, fee, net, m.key, accountName, accountNumber, 'pending', t);
      const wid = w.lastInsertRowid;
      // Pending debit holds the funds once; approved debit is the one and only deduction.
      const led = L.insertLedger({ user_id: user.id, type: 'withdrawal', category: 'Withdrawals', direction: 'debit', gross_cents: amountCents, fee_cents: fee, net_cents: net, wallet_cents: -amountCents, affects_balance: 1, method: m.key, status: 'pending', reference: `WDR-${wid}`, related_id: wid, description: `Withdrawal request via ${m.label} to ${accountName} (${accountNumber}); fee ${U.peso(fee)}, net ${U.peso(net)}` });
      db.prepare('UPDATE withdrawals SET ledger_id = ? WHERE id = ?').run(led.id, wid);
      out = db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(wid);
    })();
  } catch (e) { return { ok: false, error: e.message || 'Withdrawal request failed' }; }
  return { ok: true, withdrawal: out };
}

function approveWithdrawal(id, admin, note) {
  const mails = [];
  let result = { ok: false, message: 'Withdrawal not found' };
  const t = U.now();
  try {
    db.transaction(() => {
      const w = db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(id);
      if (!w) return;
      if (w.status !== 'pending') { result = { ok: false, message: `Withdrawal is already ${w.status}.` }; return; }
      db.prepare("UPDATE withdrawals SET status='approved', admin_note=?, reviewed_by=?, reviewed_at=? WHERE id=? AND status='pending'").run(note || '', admin.id, t, w.id);
      if (w.ledger_id) db.prepare("UPDATE ledger SET status='approved', approved_at=?, approved_by=?, admin_note=PENDING WHERE id=?").run(t, admin.id, w.ledger_id);
      const u = db.prepare('SELECT * FROM users WHERE id = ?').get(w.user_id);
      const m = C.methodByKey(w.method);
      M.notify(w.user_id, 'Withdrawal Approved', `Your withdrawal of ${U.peso(w.amount_cents)} (net ${U.peso(w.net_cents)} after 5% fee) has been approved and is being released via ${m ? m.label : w.method}.`, '/transactions?category=Withdrawals');
      if (u) mails.push({ to: u.email, subject: 'Withdrawal approved', text: `Hi ${u.name},\n\nYour withdrawal request has been approved.\n\nAmount: ${U.peso(w.amount_cents)}\nWithdrawal fee (5%): ${U.peso(w.fee_cents)}\nNet amount to receive: ${U.peso(w.net_cents)}\nMethod: ${m ? m.label : w.method}\nAccount: ${w.account_name} — ${w.account_number}` });
      result = { ok: true, message: 'Withdrawal approved', user_id: w.user_id, amount_cents: w.amount_cents };
    })();
  } catch (e) { return { ok: false, message: e.message || 'Approval failed', mails: [] }; }
  return { ...result, mails };
}

function rejectWithdrawal(id, admin, note) {
  const mails = [];
  let result = { ok: false, message: 'Withdrawal not found' };
  const t = U.now();
  try {
    db.transaction(() => {
      const w = db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(id);
      if (!w) return;
      if (w.status !== 'pending') { result = { ok: false, message: `Withdrawal is already ${w.status}.` }; return; }
      db.prepare("UPDATE withdrawals SET status='rejected', admin_note=?, reviewed_by=?, reviewed_at=? WHERE id=? AND status='pending'").run(note || '', admin.id, t, w.id);
      if (w.ledger_id) db.prepare("UPDATE ledger SET status='rejected', approved_at=?, approved_by=? WHERE id=?").run(t, admin.id, w.ledger_id);
      const u = db.prepare('SELECT * FROM users WHERE id = ?').get(w.user_id);
      M.notify(w.user_id, 'Withdrawal Rejected', `Your withdrawal request of ${U.peso(w.amount_cents)} was rejected and the held amount was returned to your available balance.${note ? ' Reason: ' + note : ''}`, '/transactions?category=Withdrawals');
      if (u) mails.push({ to: u.email, subject: 'Withdrawal rejected', text: `Hi ${u.name},\n\nYour withdrawal request of ${U.peso(w.amount_cents)} was rejected. The held amount has been returned to your available wallet balance.${note ? '\n\nReason: ' + note : ''}` });
      result = { ok: true, message: 'Withdrawal rejected', user_id: w.user_id };
    })();
  } catch (e) { return { ok: false, message: e.message || 'Reject failed', mails: [] }; }
  return { ...result, mails };
}

/* ---------------- Product review ---------------- */

function approveProduct(productId, admin, note) {
  const t = U.now();
  const p = db.prepare('SELECT * FROM products WHERE id = ?').get(productId);
  if (!p) return { ok: false, error: 'Product not found' };
  if (p.status !== 'pending') return { ok: false, error: `Product is already ${p.status}.` };
  db.prepare("UPDATE products SET status='approved', review_note=?, reviewed_by=?, reviewed_at=?, updated_at=? WHERE id=? AND status='pending'").run(note || '', admin.id, t, t, productId);
  return { ok: true, product: db.prepare('SELECT * FROM products WHERE id = ?').get(productId) };
}
function rejectProduct(productId, admin, note) {
  const t = U.now();
  const p = db.prepare('SELECT * FROM products WHERE id = ?').get(productId);
  if (!p) return { ok: false, error: 'Product not found' };
  if (p.status !== 'pending') return { ok: false, error: `Product is already ${p.status}.` };
  db.prepare("UPDATE products SET status='rejected', review_note=?, reviewed_by=?, reviewed_at=?, updated_at=? WHERE id=? AND status='pending'").run(note || '', admin.id, t, t, productId);
  return { ok: true, product: db.prepare('SELECT * FROM products WHERE id = ?').get(productId) };
}

module.exports = { parseMeta, getOrCreateSubscriptionPayment, getOrCreateOrderPayment, getOrCreateDepositPayment, paymentSummary, audit, approvePayment, rejectPayment, requestWithdrawal, approveWithdrawal, rejectWithdrawal, approveProduct, rejectProduct };
