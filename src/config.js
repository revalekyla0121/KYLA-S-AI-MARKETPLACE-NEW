'use strict';

const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'kylarevale6@gmail.com').toLowerCase();
const APP_NAME = "Kyla's AI Marketplace";

// Subscription plans. Prices are in centavos (₱1 = 100).
const PLANS = [
  { code: 'pro7', name: '7 Days Unlimited', price_cents: 25000, days: 7, ref_rate_bps: 200, tagline: 'Perfect for trying Pro', benefits: ['Unlimited Pro access for 7 days', 'Unlimited AI prompt & template downloads', 'Seller tools with 5% platform fee', '0% deposit fee', 'Priority support'] },
  { code: 'pro30', name: '30 Days Unlimited', price_cents: 54900, days: 30, ref_rate_bps: 500, tagline: 'Most popular', benefits: ['Unlimited Pro access for 30 days', 'Unlimited AI prompt & template downloads', 'Unlimited seller product listings', '5% platform fee on sales & withdrawals', '0% deposit fee', 'Priority support'] },
  { code: 'lifetime', name: 'Lifetime Unlimited', price_cents: 230000, days: null, ref_rate_bps: 1000, tagline: 'One-time payment, forever', benefits: ['Lifetime Unlimited Pro access (no expiry)', 'Unlimited AI prompt & template downloads', 'Unlimited seller product listings', '5% platform fee on sales & withdrawals', '0% deposit fee', 'Lifetime Pro badge & priority support'] },
];
const planByCode = (code) => PLANS.find((p) => p.code === code) || null;

const SELLER_FEE_BPS = 500; // 5% total platform fee (Pro & Free)
const WITHDRAW_FEE_BPS = 500; // 5% withdrawal fee
const DEPOSIT_FEE_BPS = 0; // 0% deposit fee
const MIN_DEPOSIT_CENTS = 10000;

// Manual payment methods (provider not connected -> manual verification only).
const METHODS = {
  gcash: {
    key: 'gcash', label: 'GCash', accent: '#1f8fff', mode: 'instaPay',
    holder: process.env.GCASH_HOLDER || 'Kyla Mae Revale',
    number: process.env.GCASH_NUMBER || '+63 924 404 •••••',
    account_id: process.env.GCASH_ID || '••••••••••PJC2OW',
    qr: '/assets/pay/gcash.png',
    pay_label: 'Pay via GCash',
    steps: ['Open your GCash app', 'Scan the QR code', 'Pay the exact amount', 'Take a screenshot of your payment confirmation'],
  },
  gotyme: {
    key: 'gotyme', label: 'GoTyme Bank', accent: '#00c2a8', mode: 'instaPay',
    holder: process.env.GOTYME_HOLDER || 'KYLA MAE REVALE',
    number: process.env.GOTYME_NUMBER || '•••••••• 3617',
    account_id: 'GoTyme Bank • InstaPay QR',
    qr: '/assets/pay/gotyme.png',
    pay_label: 'Pay via GoTyme Bank',
    steps: ['Open your GoTyme app', 'Scan the QR code', 'Pay the exact amount', 'Take a screenshot of your payment confirmation'],
  },
  maribank: {
    key: 'maribank', label: 'MariBank', accent: '#ff7a00', mode: 'instaPay',
    holder: process.env.MARIBANK_HOLDER || 'KYLA MAE REVALE',
    number: process.env.MARIBANK_NUMBER || 'MariBank (*****5342)',
    account_id: 'MariBank • InstaPay QR',
    qr: '/assets/pay/maribank.png',
    pay_label: 'Pay via MariBank',
    steps: ['Open your MariBank app', 'Scan the QR code', 'Pay the exact amount', 'Take a screenshot of your payment confirmation'],
  },
};
const methodByKey = (k) => METHODS[k] || null;

const CATEGORIES = ['AI Prompts', 'Templates', 'Digital Tools', 'Ebooks & Guides', 'Graphics & Design', 'Other'];
const TX_CATEGORIES = ['Sales Earnings', 'Referral Earnings', 'Purchases and Payments', 'Deposits', 'Withdrawals', 'Subscription Transactions'];

const PRO_ACCESS_DOC_URL = 'https://docs.google.com/document/d/18N_0gnaLdOqttK48OV9JDIeX-vqI-ZXqgG-qComQyYA/edit?usp=drivesdk';

module.exports = { ADMIN_EMAIL, APP_NAME, PLANS, planByCode, SELLER_FEE_BPS, WITHDRAW_FEE_BPS, DEPOSIT_FEE_BPS, MIN_DEPOSIT_CENTS, METHODS, methodByKey, CATEGORIES, TX_CATEGORIES, PRO_ACCESS_DOC_URL };
