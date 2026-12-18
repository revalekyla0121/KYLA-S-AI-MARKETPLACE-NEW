/* Kyla's AI Marketplace — progressive enhancement (no inline scripts; CSP-safe) */
(function () {
  'use strict';

  // Mobile nav toggle
  document.addEventListener('click', function (e) {
    var burger = e.target.closest('[data-nav-toggle]');
    if (burger) {
      var bar = document.querySelector('.topbar');
      if (bar) bar.classList.toggle('nav-open');
    }
  });

  // Show / hide password
  document.addEventListener('click', function (e) {
    var t = e.target.closest('[data-toggle-pw]');
    if (!t) return;
    var id = t.getAttribute('data-toggle-pw');
    var input = id ? document.getElementById(id) : t.parentElement.querySelector('input');
    if (!input) return;
    var show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    t.textContent = show ? 'Hide' : 'Show';
    t.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
  });

  // Dismiss flash messages
  document.addEventListener('click', function (e) {
    var b = e.target.closest('.flash button');
    if (b) {
      var f = b.closest('.flash');
      if (f) f.remove();
    }
  });

  // Confirm dialogs on forms
  document.querySelectorAll('form[data-confirm]').forEach(function (form) {
    form.addEventListener('submit', function (e) {
      if (!window.confirm(form.getAttribute('data-confirm'))) e.preventDefault();
    });
  });

  // Receipt / file drop zones: show the chosen file name
  function bindFileInputs(root) {
    (root || document).querySelectorAll('.drop-zone input[type=file]').forEach(function (input) {
      if (input.dataset.bound) return;
      input.dataset.bound = '1';
      input.addEventListener('change', function () {
        var out = input.closest('.drop-zone').querySelector('.dz-file');
        var files = input.files || [];
        if (out) out.textContent = files.length ? files[0].name : '';
        var submit = input.form && input.form.querySelector('[data-upload-submit]');
        var dest = input.form && input.form.querySelector('[data-upload-dest]');
        if (dest) dest.setAttribute('data-picked', files.length ? '1' : '');
      });
    });
  }
  bindFileInputs(document);

  // Withdrawal fee calculator
  var wd = document.querySelector('[data-withdraw-calc]');
  if (wd) {
    var bps = Number(wd.getAttribute('data-fee-bps') || 500);
    var amount = wd.querySelector('[data-wd-amount]');
    var feeEl = wd.querySelector('[data-wd-fee]');
    var netEl = wd.querySelector('[data-wd-net]');
    var errEl = wd.querySelector('[data-wd-error]');
    var avail = Number(wd.getAttribute('data-available') || 0);
    var fmt = function (cents) {
      return '₱' + (cents / 100).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    };
    var calc = function () {
      var raw = parseFloat(String(amount.value).replace(/[^0-9.]/g, ''));
      var cents = Number.isFinite(raw) ? Math.round(raw * 100) : 0;
      var fee = Math.round(cents * bps / 10000);
      if (feeEl) feeEl.textContent = fmt(fee);
      if (netEl) netEl.textContent = fmt(Math.max(cents - fee, 0));
      if (errEl) errEl.textContent = cents > avail ? 'Amount exceeds your available balance of ' + fmt(avail) + '.' : '';
    };
    if (amount) {
      amount.addEventListener('input', calc);
      calc();
    }
  }

  // Copy referral link
  document.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-copy]');
    if (!btn) return;
    var sel = btn.getAttribute('data-copy');
    var src = document.querySelector(sel);
    var text = btn.getAttribute('data-copy-text') || (src ? (src.value || src.textContent) : '');
    if (!text) return;
    var done = function () {
      var old = btn.textContent;
      btn.textContent = 'Copied ✓';
      setTimeout(function () { btn.textContent = old; }, 1600);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () { fallbackCopy(text, done); });
    } else {
      fallbackCopy(text, done);
    }
  });
  function fallbackCopy(text, done) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      done();
    } catch (err) { /* clipboard unavailable */ }
  }

  // Product gallery thumbs
  document.addEventListener('click', function (e) {
    var th = e.target.closest('[data-gallery-thumb]');
    if (!th) return;
    var main = document.getElementById('gallery-main');
    if (main) main.src = th.getAttribute('data-src');
    document.querySelectorAll('[data-gallery-thumb]').forEach(function (b) { b.classList.remove('active'); });
    th.classList.add('active');
  });

  // Payment method change: update the QR / account panel on the page
  var methodForm = document.querySelector('[data-method-form]');
  if (methodForm) {
    var updatePanels = function () {
      var chosen = methodForm.querySelector('input[name=method]:checked');
      if (!chosen) return;
      var key = chosen.value;
      document.querySelectorAll('[data-method-panel]').forEach(function (p) {
        p.hidden = p.getAttribute('data-method-panel') !== key;
      });
    };
    methodForm.querySelectorAll('input[name=method]').forEach(function (r) {
      r.addEventListener('change', function () {
        updatePanels();
        // auto-submit to persist the selection server-side (no-JS still works with Save button)
        if (methodForm.hasAttribute('data-auto-submit')) methodForm.submit();
      });
    });
    updatePanels();
  }

  // Password strength hint on register/reset
  var pw = document.querySelector('[data-pw-meter]');
  if (pw) {
    var meter = document.querySelector('[data-pw-meter-out]');
    pw.addEventListener('input', function () {
      var v = pw.value || '';
      var score = 0;
      if (v.length >= 8) score++;
      if (/[A-Z]/.test(v) && /[a-z]/.test(v)) score++;
      if (/\d/.test(v)) score++;
      if (/[^A-Za-z0-9]/.test(v)) score++;
      if (meter) meter.textContent = ['Too short', 'Weak', 'Fair', 'Good', 'Strong'][score] || '';
    });
  }
})();
