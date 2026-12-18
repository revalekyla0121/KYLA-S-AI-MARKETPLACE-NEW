'use strict';
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const { db } = require('./src/db');
const U = require('./src/util');
const C = require('./src/config');
const Auth = require('./src/auth');
const L = require('./src/ledger');
const M = require('./src/mail');
const UP = require('./src/uploads');
const { ensureBootstrap } = require('./src/bootstrap');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.set('views', path.join(__dirname, 'views'));
app.set('view engine', 'ejs');

app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: true,
    directives: {
      defaultSrc: ["'self'"],
      imgSrc: ["'self'", 'data:', 'blob:'],
      styleSrc: ["'self'", "'unsafe-inline'"],
      scriptSrc: ["'self'"],
      fontSrc: ["'self'", 'data:'],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'self'"],
      upgradeInsecureRequests: process.env.NODE_ENV === 'production' ? [] : null,
    },
  },
  crossOriginEmbedderPolicy: false,
  hsts: process.env.NODE_ENV === 'production' ? undefined : false,
}));

// minimal cookie parser
app.use((req, res, next) => {
  const header = req.headers.cookie;
  const cookies = {};
  if (header) {
    for (const part of header.split(';')) {
      const i = part.indexOf('=');
      if (i > -1) {
        const k = part.slice(0, i).trim();
        try { cookies[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { cookies[k] = part.slice(i + 1).trim(); }
      }
    }
  }
  req.cookies = cookies;
  next();
});

app.use('/assets', express.static(path.join(__dirname, 'public', 'assets'), { maxAge: '7d' }));
app.use('/css', express.static(path.join(__dirname, 'public', 'css'), { maxAge: '1h' }));
app.use('/js', express.static(path.join(__dirname, 'public', 'js'), { maxAge: '1h' }));
app.use('/uploads', express.static(UP.PUBLIC_DIR, { maxAge: '30d', dotfiles: 'ignore', index: false }));

app.use(express.urlencoded({ extended: false, limit: '2mb' }));
app.use(express.json({ limit: '1mb' }));
app.use(Auth.sessionMiddleware);

// View locals
app.use((req, res, next) => {
  res.locals.user = req.user || null;
  res.locals.csrf = () => Auth.csrfToken(req);
  res.locals.flash = Auth.popFlash(req);
  res.locals.fmt = U;
  res.locals.config = C;
  res.locals.appName = C.APP_NAME;
  res.locals.currentPath = req.path;
  res.locals.cartCount = 0;
  res.locals.wallet = null;
  res.locals.pro = { isPro: false, plan_name: null, expires_at: null };
  res.locals.unreadCount = 0;
  if (req.user) {
    try {
      const cart = JSON.parse((req.session && req.session.cart) || '[]');
      res.locals.cartCount = Array.isArray(cart) ? cart.length : 0;
      res.locals.wallet = L.walletSummary(req.user.id);
      res.locals.pro = L.subscriptionStatus(req.user.id);
      res.locals.unreadCount = db.prepare('SELECT COUNT(*) c FROM notifications WHERE user_id = ? AND read_at IS NULL').get(req.user.id).c;
    } catch (e) { /* keep defaults */ }
  }
  res.locals.emailEnabled = M.providerInfo().enabled;
  next();
});

// CSRF for non-multipart state-changing requests (multipart routes check after multer)
app.use((req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.is('multipart/form-data')) return next();
  return Auth.csrfCheck(req, res, next);
});

app.use(require('./src/routes/auth'));
app.use(require('./src/routes/shop'));
app.use(require('./src/routes/account'));
app.use(require('./src/routes/files'));
app.use(require('./src/routes/admin'));

app.use((req, res) => {
  res.status(404).render('error', { title: 'Page not found', code: 404, message: 'The page you are looking for does not exist or has moved.' });
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const isMulter = err && (err.code === 'LIMIT_FILE_SIZE' || err.name === 'MulterError');
  const code = isMulter ? 400 : (err && err.status) || 500;
  if (code >= 500) console.error('[error]', err);
  const message = isMulter
    ? (err.code === 'LIMIT_FILE_SIZE' ? 'One of the uploaded files is too large. Receipts must be 5MB max; product files 25MB max.' : 'Upload failed: ' + err.message)
    : (code === 500 ? 'Something went wrong on our side. Please try again.' : String(err.message || 'Request error'));
  if (req.is('application/json') || req.path.startsWith('/api/')) return res.status(code).json({ ok: false, error: message });
  res.status(code).render('error', { title: code === 400 ? 'Upload problem' : 'Error', code, message });
});

ensureBootstrap();

const PORT = Number(process.env.PORT || 3000);
if (require.main === module) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Kyla's AI Marketplace running on http://0.0.0.0:${PORT}`);
  });
}
module.exports = app;
