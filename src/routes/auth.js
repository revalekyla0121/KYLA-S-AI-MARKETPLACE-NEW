'use strict';
const express = require('express');
const rateLimit = require('express-rate-limit');
const { db } = require('../db');
const U = require('../util');
const C = require('../config');
const Auth = require('../auth');
const M = require('../mail');
const { ensureBootstrap } = require('../bootstrap');

const router = express.Router();

const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 25, standardHeaders: 'draft-8', legacyHeaders: false, message: 'Too many attempts. Please wait a few minutes and try again.' });
const resetLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false, message: 'Too many password reset requests. Please try again later.' });

const rateErr = (req, res) => {
  if (req.is('application/json')) return res.status(429).json({ ok: false, error: 'Too many attempts. Please wait a few minutes and try again.' });
  return res.status(429).render('error', { title: 'Too many attempts', code: 429, message: 'Too many attempts. Please wait a few minutes and try again.' });
};

function safeNext(n) {
  if (!n || typeof n !== 'string' || !n.startsWith('/') || n.startsWith('//') || n.includes('\\')) return null;
  return n;
}

function newLoginSession(req, res, user, remember) {
  const old = req.session && req.session.id;
  if (old) db.prepare('DELETE FROM sessions WHERE id = ?').run(old);
  const sess = Auth.createSession(user.id, remember ? 30 : 0.75);
  res.cookie('kyla_sid', sess.id, Auth.cookieOpts(req, remember ? 30 * 86400000 : undefined));
  req.session = sess;
  if (remember) {
    const tok = U.token(40);
    db.prepare('INSERT INTO remember_tokens (user_id, token_hash, expires_at, created_at) VALUES (?,?,?,?)').run(user.id, U.sha256(tok), U.addDays(U.now(), 30), U.now());
    res.cookie('kyla_rem', tok, Auth.cookieOpts(req, 30 * 86400000));
  } else {
    res.clearCookie('kyla_rem', { path: '/' });
  }
}

router.get('/', (req, res) => {
  ensureBootstrap();
  if (req.user) return res.redirect('/dashboard');
  return res.redirect('/login');
});

router.get('/login', (req, res) => {
  ensureBootstrap();
  if (req.user) return res.redirect('/dashboard');
  res.render('auth/login', { title: 'Member Login', next: safeNext(req.query.next) || '', flash: res.locals.flash, notice: req.query.notice || '' });
});

router.post('/login', authLimiter, (req, res, next) => {
  try {
    const email = U.cleanStr(req.body.email, 254).toLowerCase();
    const password = String(req.body.password || '');
    const remember = req.body.remember === 'on' || req.body.remember === '1';
    const nextUrl = safeNext(req.body.next) || '/dashboard';
    const fail = (msg) => {
      Auth.setFlash(req, res, 'error', msg);
      res.redirect('/login' + (req.body.next ? '?next=' + encodeURIComponent(nextUrl) : ''));
    };
    if (!U.isValidEmail(email)) return fail('Please enter a valid email address.');
    if (!password) return fail('Please enter your password.');
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!user || !Auth.verifyPassword(password, user.password_hash)) return fail('Incorrect email or password. Please try again.');
    if (user.email === C.ADMIN_EMAIL && user.role !== 'admin') db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(user.id);
    newLoginSession(req, res, user, remember);
    M.notify(user.id, 'Welcome back!', `You logged in securely${remember ? ' with Remember Me on this device' : ''}.`, '/dashboard');
    Auth.setFlash(req, res, 'success', `Welcome back, ${user.name}!`);
    res.redirect(nextUrl);
  } catch (e) { next(e); }
});

router.get('/register', (req, res) => {
  if (req.user) return res.redirect('/dashboard');
  res.render('auth/register', { title: 'Create an Account', refCode: U.cleanStr(req.query.ref || req.refCode || '', 20), next: safeNext(req.query.next) || '' });
});

router.post('/register', authLimiter, (req, res, next) => {
  try {
    const name = U.cleanStr(req.body.name, 80);
    const email = U.cleanStr(req.body.email, 254).toLowerCase();
    const password = String(req.body.password || '');
    const confirm = String(req.body.confirm_password || '');
    const refInput = U.cleanStr(req.body.ref_code || req.refCode || '', 20).toUpperCase();
    const nextUrl = safeNext(req.body.next) || '/dashboard';
    const fail = (msg) => { Auth.setFlash(req, res, 'error', msg); res.redirect('/register' + (refInput ? '?ref=' + encodeURIComponent(refInput) : '')); };
    if (name.length < 2) return fail('Please enter your full name.');
    if (!U.isValidEmail(email)) return fail('Please enter a valid email address.');
    if (password.length < 8) return fail('Password must be at least 8 characters long.');
    if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) return fail('Password must include at least one letter and one number.');
    if (password !== confirm) return fail('Passwords do not match.');
    if (email === C.ADMIN_EMAIL) return fail('That email is reserved for the administrator account.');
    const exists = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (exists) return fail('An account with that email already exists. Please log in instead.');
    let referrer = null;
    if (refInput) referrer = db.prepare('SELECT id FROM users WHERE UPPER(referral_code) = ?').get(refInput);
    let user;
    try {
      user = Auth.createUser({ name, email, password, referredBy: referrer ? referrer.id : null });
    } catch (e) { return fail('Account could not be created. Please try again.'); }
    if (referrer && referrer.id !== user.id) {
      const inv = db.prepare('SELECT * FROM invitations WHERE referrer_id = ? AND email = ?').get(referrer.id, email);
      if (inv) db.prepare("UPDATE invitations SET invitee_id = ?, status = CASE WHEN status='converted' THEN status ELSE 'registered' END, registered_at = ? WHERE id = ?").run(user.id, U.now(), inv.id);
      else db.prepare("INSERT INTO invitations (referrer_id, email, invitee_id, status, created_at, registered_at) VALUES (?,?,?,?,?,?)").run(referrer.id, email, user.id, 'registered', U.now(), U.now());
      M.notify(referrer.id, 'New Referral Registered', `${name} (${email}) signed up with your referral code.`, '/referrals');
      const refUser = db.prepare('SELECT email FROM users WHERE id = ?').get(referrer.id);
      if (refUser) M.sendMail({ to: refUser.email, subject: 'New referral signed up', text: `${name} (${email}) just created an account with your referral code. You will earn commission when they upgrade to Pro (2% – 10% by plan).` }).catch(() => {});
    }
    newLoginSession(req, res, user, false);
    M.notify(user.id, 'Welcome to Kyla\'s AI Marketplace!', 'Explore the marketplace, list your first product, or upgrade to Pro to unlock everything.', '/dashboard');
    M.sendMail({ to: email, subject: "Welcome to Kyla's AI Marketplace", text: `Hi ${name},\n\nWelcome to Kyla's AI Marketplace! Your account is ready.\n\n- Browse AI prompts, templates, tools and digital products\n- Sell your own products with 5% platform fee\n- Deposit or withdraw via GCash, GoTyme Bank or MariBank\n- Refer friends and earn 2% – 10% commission on Pro upgrades\n\nYour referral code: ${user.referral_code}` }).catch(() => {});
    Auth.setFlash(req, res, 'success', 'Account created successfully. Welcome!');
    res.redirect(nextUrl);
  } catch (e) { next(e); }
});

router.get('/forgot-password', (req, res) => {
  if (req.user) return res.redirect('/dashboard');
  res.render('auth/forgot', { title: 'Forgot Password', sent: false });
});

router.post('/forgot-password', resetLimiter, async (req, res, next) => {
  try {
    const email = U.cleanStr(req.body.email, 254).toLowerCase();
    if (!U.isValidEmail(email)) { Auth.setFlash(req, res, 'error', 'Please enter a valid email address.'); return res.redirect('/forgot-password'); }
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (user) {
      const tok = U.token(32);
      db.prepare('INSERT INTO password_resets (user_id, token_hash, expires_at, created_at) VALUES (?,?,?,?)').run(user.id, U.sha256(tok), new Date(Date.now() + 3600000).toISOString(), U.now());
      const base = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;
      const link = `${base}/reset-password?token=${tok}`;
      await M.sendMail({ to: user.email, subject: 'Reset your Kyla\'s AI Marketplace password', text: `Hi ${user.name},\n\nWe received a request to reset your password. Open this link within 1 hour to choose a new password:\n${link}\n\nIf you did not request this, you can safely ignore this email.` });
    }
    res.render('auth/forgot-sent', { title: 'Check your email', email });
  } catch (e) { next(e); }
});

router.get('/reset-password', (req, res) => {
  const token = String(req.query.token || '');
  const row = token ? db.prepare('SELECT * FROM password_resets WHERE token_hash = ? AND used_at IS NULL').get(U.sha256(token)) : null;
  if (!row || new Date(row.expires_at).getTime() < Date.now()) {
    return res.render('auth/reset', { title: 'Reset Password', valid: false, token: '' });
  }
  res.render('auth/reset', { title: 'Reset Password', valid: true, token });
});

router.post('/reset-password', resetLimiter, (req, res, next) => {
  try {
    const token = String(req.body.token || '');
    const password = String(req.body.password || '');
    const confirm = String(req.body.confirm_password || '');
    const row = token ? db.prepare('SELECT * FROM password_resets WHERE token_hash = ? AND used_at IS NULL').get(U.sha256(token)) : null;
    if (!row || new Date(row.expires_at).getTime() < Date.now()) {
      Auth.setFlash(req, res, 'error', 'This reset link is invalid or has expired. Please request a new one.');
      return res.redirect('/forgot-password');
    }
    if (password.length < 8 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) {
      Auth.setFlash(req, res, 'error', 'Password must be at least 8 characters and include a letter and a number.');
      return res.redirect('/reset-password?token=' + encodeURIComponent(token));
    }
    if (password !== confirm) {
      Auth.setFlash(req, res, 'error', 'Passwords do not match.');
      return res.redirect('/reset-password?token=' + encodeURIComponent(token));
    }
    db.transaction(() => {
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(Auth.hashPassword(password), row.user_id);
      db.prepare('UPDATE password_resets SET used_at = ? WHERE id = ?').run(U.now(), row.id);
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(row.user_id);
      db.prepare('DELETE FROM remember_tokens WHERE user_id = ?').run(row.user_id);
    })();
    Auth.setFlash(req, res, 'success', 'Password updated. Please log in with your new password.');
    res.redirect('/login');
  } catch (e) { next(e); }
});

router.post('/logout', (req, res) => {
  if (req.session) db.prepare('DELETE FROM sessions WHERE id = ?').run(req.session.id);
  const rem = req.cookies && req.cookies.kyla_rem;
  if (rem) db.prepare('DELETE FROM remember_tokens WHERE token_hash = ?').run(U.sha256(rem));
  res.clearCookie('kyla_sid', { path: '/' });
  res.clearCookie('kyla_rem', { path: '/' });
  res.redirect('/login');
});

router.get('/ref/:code', (req, res) => {
  const code = U.cleanStr(req.params.code, 20).toUpperCase();
  if (code) res.cookie('kyla_ref', code, { httpOnly: true, sameSite: 'lax', path: '/', maxAge: 30 * 86400000, secure: req.secure });
  res.redirect('/register' + (code ? '?ref=' + encodeURIComponent(code) : ''));
});

module.exports = router;
