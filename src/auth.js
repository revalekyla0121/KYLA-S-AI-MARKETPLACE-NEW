'use strict';
const crypto = require('crypto');
const { db } = require('./db');
const U = require('./util');

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}
function verifyPassword(password, stored) {
  try {
    const [scheme, salt, hash] = String(stored).split('$');
    if (scheme !== 'scrypt' || !salt || !hash) return false;
    const calc = crypto.scryptSync(String(password), salt, 64);
    const want = Buffer.from(hash, 'hex');
    return calc.length === want.length && crypto.timingSafeEqual(calc, want);
  } catch { return false; }
}

function createSession(userId = null, days = 0.5) {
  const id = U.token(32);
  const csrf = U.token(24);
  const t = U.now();
  const expires = new Date(Date.now() + days * 86400000).toISOString();
  db.prepare('INSERT INTO sessions (id, user_id, csrf_token, cart, expires_at, created_at) VALUES (?,?,?,?,?,?)').run(id, userId, csrf, '[]', expires, t);
  return { id, csrf_token: csrf, user_id: userId, cart: '[]', expires_at: expires };
}
function getSession(id) {
  if (!id) return null;
  const s = db.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
  if (!s) return null;
  if (new Date(s.expires_at).getTime() < Date.now()) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
    return null;
  }
  return s;
}
function cookieOpts(req, maxAgeMs) {
  const o = { httpOnly: true, sameSite: 'lax', path: '/', secure: req.secure };
  if (maxAgeMs) o.maxAge = maxAgeMs;
  return o;
}

// Middleware: load session + user, create session lazily (also for guests so CSRF works).
function sessionMiddleware(req, res, next) {
  try {
    let sid = req.cookies && req.cookies.kyla_sid;
    let sess = getSession(sid);
    if (!sess) {
      // try remember-me cookie
      const rem = req.cookies && req.cookies.kyla_rem;
      if (rem) {
        const row = db.prepare('SELECT * FROM remember_tokens WHERE token_hash = ?').get(U.sha256(rem));
        if (row && new Date(row.expires_at).getTime() > Date.now()) {
          sess = createSession(row.user_id, 30);
          res.cookie('kyla_sid', sess.id, cookieOpts(req, 30 * 86400000));
          req.session = sess;
          console.log('[auth] session restored from remember-me token');
        } else if (row) {
          db.prepare('DELETE FROM remember_tokens WHERE id = ?').run(row.id);
        }
      }
    } else {
      req.session = sess;
    }
    if (!req.session) {
      // Only mint a guest session when one is needed (forms / interactions), not for every static/GET probe
      req.ensureSession = () => {
        if (!req.session) {
          const s = createSession(null, 0.5);
          res.cookie('kyla_sid', s.id, cookieOpts(req));
          req.session = s;
        }
        return req.session;
      };
    }
    req.user = null;
    if (req.session && req.session.user_id) {
      req.user = db.prepare('SELECT id, name, email, role, referral_code, avatar, phone, created_at FROM users WHERE id = ?').get(req.session.user_id) || null;
      if (!req.user) { db.prepare('DELETE FROM sessions WHERE id = ?').run(req.session.id); }
    }
    // extender: ref cookie
    if (req.cookies && req.cookies.kyla_ref) req.refCode = req.cookies.kyla_ref;
    next();
  } catch (e) { next(e); }
}

function refreshUser(req) {
  if (req.user) req.user = db.prepare('SELECT id, name, email, role, referral_code, avatar, phone, created_at FROM users WHERE id = ?').get(req.user.id) || null;
  return req.user;
}

function csrfToken(req) {
  const s = req.session || req.ensureSession();
  return s.csrf_token;
}
function csrfCheck(req, res, next) {
  const s = req.session;
  const sent = (req.body && req.body._csrf) || req.get('x-csrf-token') || '';
  if (!s || !sent || !timingSafe(s.csrf_token, sent)) {
    if (req.accepts(['html', 'json']) === 'json') return res.status(403).json({ ok: false, error: 'Invalid security token. Refresh the page and try again.' });
    return res.status(403).render('error', { title: 'Forbidden', code: 403, message: 'Invalid or expired security token. Please refresh the page and try again.' });
  }
  next();
}
function timingSafe(a, b) {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function requireAuth(req, res, next) {
  if (!req.user) {
    if (req.path.startsWith('/api/') || req.get('accept') === 'application/json') return res.status(401).json({ ok: false, error: 'Please log in to continue.' });
    const back = encodeURIComponent(req.originalUrl || '/dashboard');
    return res.redirect('/login?next=' + back);
  }
  next();
}
function requireAdmin(req, res, next) {
  if (!req.user) return res.redirect('/login?next=' + encodeURIComponent('/admin'));
  if (req.user.role !== 'admin') return res.status(403).render('error', { title: 'Access denied', code: 403, message: 'Administrator access is required to open that page.' });
  next();
}

// Flash helpers
function setFlash(req, res, type, message) {
  const s = req.session || req.ensureSession();
  db.prepare('UPDATE sessions SET flash = ? WHERE id = ?').run(JSON.stringify({ type, message }), s.id);
  req.session.flash = JSON.stringify({ type, message });
}
function popFlash(req) {
  if (!req.session) return null;
  let f = req.session.flash;
  if (f) {
    db.prepare('UPDATE sessions SET flash = NULL WHERE id = ?').run(req.session.id);
    req.session.flash = null;
    try { return JSON.parse(f); } catch { return null; }
  }
  return null;
}

function createUser({ name, email, password, referredBy = null, role = 'member' }) {
  const t = U.now();
  const code = U.referralCode(name);
  const info = db.prepare('INSERT INTO users (name, email, password_hash, role, referral_code, referred_by, created_at) VALUES (?,?,?,?,?,?,?)').run(name, email.toLowerCase(), hashPassword(password), role, code, referredBy, t);
  return db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
}

module.exports = { hashPassword, verifyPassword, createSession, getSession, cookieOpts, sessionMiddleware, refreshUser, csrfToken, csrfCheck, requireAuth, requireAdmin, setFlash, popFlash, createUser };
