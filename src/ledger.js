'use strict';
const { db } = require('./db');
const U = require('./util');
const C = require('./config');

const sellerFee = (gross) => Math.round(gross * C.SELLER_FEE_BPS / 10000);
const withdrawFee = (gross) => Math.round(gross * C.WITHDRAW_FEE_BPS / 10000);
const depositFee = (gross) => Math.round(gross * C.DEPOSIT_FEE_BPS / 10000);
const referralCommission = (priceCents, bps) => Math.round(priceCents * bps / 10000);

// Subscription status for a user: latest active (non-expired) subscription.
function subscriptionStatus(userId) {
  const row = db.prepare(`SELECT * FROM subscriptions WHERE user_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1`).get(userId);
  if (!row) return { isPro: false, subscription: null, expires_at: null, plan_name: null, plan_code: null };
  const expired = row.expires_at && new Date(row.expires_at).getTime() <= Date.now();
  if (expired) return { isPro: false, subscription: row, expires_at: row.expires_at, plan_name: row.plan_name, plan_code: row.plan_code, expired: true };
  return { isPro: true, subscription: row, expires_at: row.expires_at, plan_name: row.plan_name, plan_code: row.plan_code, expired: false };
}

// Wallet summary. Available balance = approved wallet-affecting entries + pending withdrawal holds (negative).
function walletSummary(userId) {
  const r = db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN affects_balance = 1 AND (status = 'approved' OR (status = 'pending' AND type = 'withdrawal')) THEN wallet_cents ELSE 0 END), 0) AS available,
      COALESCE(SUM(CASE WHEN type = 'sale' AND status = 'approved' THEN net_cents ELSE 0 END), 0) AS sales,
      COALESCE(SUM(CASE WHEN type = 'referral' AND status = 'approved' THEN net_cents ELSE 0 END), 0) AS referral,
      COALESCE(SUM(CASE WHEN type = 'deposit' AND status = 'approved' THEN gross_cents ELSE 0 END), 0) AS deposits,
      COALESCE(SUM(CASE WHEN type = 'withdrawal' AND status = 'approved' THEN gross_cents ELSE 0 END), 0) AS withdrawals,
      COALESCE(SUM(CASE WHEN type = 'withdrawal' AND status = 'pending' THEN -wallet_cents ELSE 0 END), 0) AS pending_withdrawals
    FROM ledger WHERE user_id = ?
  `).get(userId);
  return {
    available: r.available || 0,
    sales: r.sales || 0,
    referral: r.referral || 0,
    deposits: r.deposits || 0,
    withdrawals: r.withdrawals || 0,
    pending_withdrawals: r.pending_withdrawals || 0,
  };
}

function insertLedger(e) {
  const t = U.now();
  const info = db.prepare(`
    INSERT INTO ledger (txn_id, user_id, type, category, direction, gross_cents, fee_cents, net_cents, wallet_cents, affects_balance, method, status, reference, related_id, description, created_at, approved_at, approved_by)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    e.txn_id || U.txnId(e.type === 'deposit' ? 'DEP' : e.type === 'withdrawal' ? 'WDR' : e.type === 'referral' ? 'REF' : e.type === 'sale' ? 'SAL' : e.type === 'subscription' ? 'SUB' : 'PUR'),
    e.user_id, e.type, e.category, e.direction, e.gross_cents, e.fee_cents || 0, e.net_cents,
    e.wallet_cents || 0, e.affects_balance ? 1 : 0, e.method || null,
    e.status || 'approved', e.reference || null, e.related_id || null, e.description || '',
    t, e.status === 'pending' ? null : t, e.approved_by || null
  );
  return db.prepare('SELECT * FROM ledger WHERE id = ?').get(info.lastInsertRowid);
}

function transactionsForUser(userId, category) {
  if (category) return db.prepare('SELECT * FROM ledger WHERE user_id = ? AND category = ? ORDER BY id DESC LIMIT 500').all(userId, category);
  return db.prepare('SELECT * FROM ledger WHERE user_id = ? ORDER BY id DESC LIMIT 500').all(userId);
}
function allTransactions({ category, status, q } = {}) {
  let sql = 'SELECT l.*, u.email AS user_email, u.name AS user_name FROM ledger l LEFT JOIN users u ON u.id = l.user_id WHERE 1=1';
  const args = [];
  if (category) { sql += ' AND l.category = ?'; args.push(category); }
  if (status) { sql += ' AND l.status = ?'; args.push(status); }
  if (q) { sql += ' AND (l.txn_id LIKE ? OR u.email LIKE ? OR l.description LIKE ?)'; const like = `%${q}%`; args.push(like, like, like); }
  sql += ' ORDER BY l.id DESC LIMIT 500';
  return db.prepare(sql).all(...args);
}

module.exports = { sellerFee, withdrawFee, depositFee, referralCommission, subscriptionStatus, walletSummary, insertLedger, transactionsForUser, allTransactions };
