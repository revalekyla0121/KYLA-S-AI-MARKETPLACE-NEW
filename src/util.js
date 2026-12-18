'use strict';
const crypto = require('crypto');

const now = () => new Date().toISOString();
const addDays = (iso, days) => new Date(new Date(iso).getTime() + days * 86400000).toISOString();

function peso(cents) {
  const n = (Number(cents) || 0) / 100;
  return '₱' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function dinero(cents) {
  // amount without symbol / sign, used for inputs
  return ((Number(cents) || 0) / 100).toFixed(2);
}
function parsePesoToCents(input) {
  if (input === null || input === undefined) return NaN;
  const s = String(input).replace(/[₱,\s]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return NaN;
  const [p, f = ''] = s.split('.');
  return parseInt(p, 10) * 100 + parseInt((f + '00').slice(0, 2), 10);
}
function txnId(prefix = 'TXN') {
  const d = new Date();
  const ymd = d.getUTCFullYear().toString() + String(d.getUTCMonth() + 1).padStart(2, '0') + String(d.getUTCDate()).padStart(2, '0');
  return `${prefix}-${ymd}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}
function token(n = 32) {
  return crypto.randomBytes(n).toString('hex');
}
function sha256(v) {
  return crypto.createHash('sha256').update(String(v)).digest('hex');
}
function referralCode(name) {
  const base = String(name || 'KYLA').replace(/[^a-zA-Z]/g, '').toUpperCase().slice(0, 4) || 'KYLA';
  return base + crypto.randomBytes(3).toString('hex').toUpperCase();
}
function isValidEmail(v) {
  return typeof v === 'string' && v.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v.trim());
}
function cleanStr(v, max = 200) {
  return String(v ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, max);
}
function isSafeUrl(u) {
  if (!u) return false;
  try {
    const x = new URL(u);
    return x.protocol === 'https:' || x.protocol === 'http:';
  } catch { return false; }
}
function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d)) return '—';
  return d.toLocaleString('en-PH', { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
function fmtDay(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d)) return '—';
  return d.toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric' });
}

module.exports = { now, addDays, peso, dinero, parsePesoToCents, txnId, token, sha256, referralCode, isValidEmail, cleanStr, isSafeUrl, fmtDate, fmtDay };
