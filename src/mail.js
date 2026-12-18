'use strict';
const { db } = require('./db');
const { ADMIN_EMAIL } = require('./config');
const U = require('./util');

function providerInfo() {
  if (process.env.RESEND_API_KEY) {
    return { enabled: true, kind: 'resend', from: process.env.MAIL_FROM || 'Kyla\'s AI Marketplace <onboarding@resend.dev>' };
  }
  if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
    return { enabled: true, kind: 'smtp', from: process.env.MAIL_FROM || process.env.SMTP_USER };
  }
  if (process.env.BREVO_API_KEY) {
    return { enabled: true, kind: 'brevo', from: process.env.MAIL_FROM || 'Kyla\'s AI Marketplace <kylarevale6@gmail.com>' };
  }
  return { enabled: false, kind: null, from: process.env.MAIL_FROM || "Kyla's AI Marketplace <no-reply@localhost>" };
}

async function sendMail({ to, subject, text, html, attachments }) {
  const info = providerInfo();
  const t = U.now();
  let status = 'manual_mode_not_sent';
  let error = null;
  if (info.enabled) {
    try {
      if (info.kind === 'smtp' || info.kind === 'resend') {
        const nodemailer = require('nodemailer');
        const transport = info.kind === 'resend'
          ? nodemailer.createTransport({ host: 'smtp.resend.com', port: 465, secure: true, auth: { user: 'resend', pass: process.env.RESEND_API_KEY } })
          : nodemailer.createTransport({
              host: process.env.SMTP_HOST,
              port: Number(process.env.SMTP_PORT || 587),
              secure: String(process.env.SMTP_SECURE || 'false') === 'true',
              auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
            });
        await transport.sendMail({ from: info.from, to, subject, text, html, attachments });
        status = 'sent';
      } else if (info.kind === 'brevo') {
        const r = await fetch('https://api.brevo.com/v3/smtp/email', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'api-key': process.env.BREVO_API_KEY },
          body: JSON.stringify({
            sender: { name: "Kyla's AI Marketplace", email: (info.from.match(/<([^>]+)>/) || [null, process.env.BREVO_SENDER_EMAIL || ADMIN_EMAIL])[1] },
            to: [{ email: to }],
            subject, textContent: text,
          }),
        });
        if (!r.ok) throw new Error('Brevo HTTP ' + r.status);
        status = 'sent';
      }
    } catch (e) {
      status = 'failed';
      error = String(e.message || e).slice(0, 300);
      console.error('[mail] send failed:', error);
    }
  } else {
    console.log('[mail] no email provider configured — stored in manual outbox:', subject, '→', to);
  }
  db.prepare('INSERT INTO email_log (to_email, subject, body, attachments, status, error, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(to, subject, text || html || '', JSON.stringify(attachments || []), status, error, t);
  return status;
}

async function sendAdminMail(subject, text) {
  return sendMail({ to: ADMIN_EMAIL, subject: `[Admin] ${subject}`, text });
}

function notify(userId, title, body, link = null) {
  db.prepare('INSERT INTO notifications (user_id, title, body, link, created_at) VALUES (?,?,?,?,?)').run(userId, title, body || '', link, U.now());
}

async function notifyAndMail(userId, title, body, link, mailSubject, mailText) {
  notify(userId, title, body, link);
  if (!mailSubject) return;
  const u = db.prepare('SELECT email FROM users WHERE id = ?').get(userId);
  if (u && u.email) await sendMail({ to: u.email, subject: mailSubject, text: mailText });
}

module.exports = { providerInfo, sendMail, sendAdminMail, notify, notifyAndMail };
