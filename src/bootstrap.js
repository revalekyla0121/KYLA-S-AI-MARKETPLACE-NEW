'use strict';
const fs = require('fs');
const path = require('path');
const { db, DATA_DIR } = require('./db');
const U = require('./util');
const C = require('./config');
const Auth = require('./auth');

function ensureAdmin() {
  const existing = db.prepare('SELECT * FROM users WHERE email = ?').get(C.ADMIN_EMAIL);
  if (existing) {
    if (existing.role !== 'admin') {
      db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(existing.id);
      console.log('[bootstrap] promoted existing account to administrator:', C.ADMIN_EMAIL);
    }
    return existing;
  }
  let password = process.env.ADMIN_PASSWORD;
  let generated = false;
  if (!password || password.length < 8) {
    password = 'Kyla-' + U.token(6);
    generated = true;
  }
  const admin = Auth.createUser({ name: 'Kyla Mae Revale', email: C.ADMIN_EMAIL, password, role: 'admin' });
  if (generated) {
    const file = path.join(DATA_DIR, 'admin-initial-password.txt');
    fs.writeFileSync(file, `Administrator login\nEmail: ${C.ADMIN_EMAIL}\nPassword: ${password}\n(Change this after first login. Delete this file once saved somewhere safe.)\n`, { mode: 0o600 });
    console.log('[bootstrap] administrator account created. Initial password saved to', file);
  } else {
    console.log('[bootstrap] administrator account created from ADMIN_PASSWORD for', C.ADMIN_EMAIL);
  }
  return db.prepare('SELECT * FROM users WHERE email = ?').get(C.ADMIN_EMAIL);
}

// Seeds the reference product (AI Video Prompt Bundle) from the official store when the catalog is empty.
function ensureOfficialProduct(admin) {
  const count = db.prepare('SELECT COUNT(*) c FROM products').get().c;
  if (count > 0 || process.env.SEED_OFFICIAL_PRODUCT === '0') return;
  const t = U.now();
  const files = db.prepare('SELECT id FROM product_files LIMIT 1').get();

  // Build a genuine starter pack document of 500 AI video prompts
  const ensureFile = () => {
    const assetFile = path.join(DATA_DIR, 'private', 'official-bundle-starter.txt');
    if (fs.existsSync(assetFile)) return { stored_name: 'official-bundle-starter.txt', size: fs.statSync(assetFile).size };
    const subjects = ['a cyberpunk samurai walking through neon rain', 'a tiny astronaut kitten planting a flag on a marshmallow moon', 'a seaside café in Santorini at golden hour', 'a dragon made of stained glass flying over a canyon', 'an old lighthouse keeper feeding glowing seagulls', 'a street food chef flipping noodles in slow motion', 'a ballerina made of water dancing in a cathedral', 'a mecha gardener watering floating sunflowers', 'a mermaid writing a letter by lantern light', 'a ninja cat sneaking across a moonlit rooftop', 'a futuristic jeepney cruising a neon Manila skyline', 'a wizard barista brewing a galaxy in a coffee cup', 'a fisherman rowing through a bioluminescent sea', 'a paper crane unfolding into a real bird', 'a vintage train gliding through cherry blossom clouds', 'a snow fox curled around a glowing campfire', 'a street violinist playing as city lights blur behind', 'a phoenix reborn from molten gold feathers', 'a deep-sea diver discovering a sunken garden', 'a wolf howling on a cliff above misty pines', 'an ice-skating hummingbird tracing light trails', 'a desert caravan beneath two moons', 'a robot child catching fireflies in a glass jar', 'a farmer harvesting giant glowing lotus flowers', 'a Filipino fiesta parade of lantern animals'];
    const shots = ['cinematic dolly-in shot, anamorphic lens flare, 8k, ultra detailed', 'slow-motion close-up, shallow depth of field, golden hour light', 'aerial drone shot sweeping over the scene, volumetric fog', 'handheld tracking shot, gritty film grain, neon rim light', 'hyperlapse with morphing clouds, vibrant color grade', 'low-angle hero shot, dramatic backlight, sparks and particles', 'whip-pan transition into macro detail, creamy bokeh', 'static wide establishing shot, symmetrical composition, pastel palette', 'over-the-shoulder pov, rain droplets on lens, moody dusk', 'rotating 360 hero turntable, studio lighting, glossy reflections', 'one continuous take, camera orbiting the subject, epic scale', 'dreamy slow push-in, floating dust motes, soft bloom', 'crane shot rising to reveal the horizon, lens breathing', 'split-diopter composition, foreground detail sharp, background soft', 'time-lapse with day-to-night lighting shift, star trails', 'macro probe lens dive, silky motion, rich textures', 'camera sliders pan reveal, warm cinematic teal and orange grade', 'bullet-time freeze orbit, particles suspended in air', 'first-person walkthrough with subtle head bob, immersive depth', 'tilt-up reveal from feet to face, lens flare burst at the end'];
    const lines = [];
    let n = 0;
    for (const s of subjects) for (const sh of shots) { n++; lines.push(`${String(n).padStart(3, '0')}. ${s.charAt(0).toUpperCase() + s.slice(1)} — ${sh}. --ar 16:9 --style raw`); }
    const doc = `KYLA'S AI MARKETPLACE — AI VIDEO PROMPT BUNDLE (500+ Prompts)\nSTARTER PACK (500 usable AI video prompts)\n\nHow to use: paste any prompt into your favorite AI video generator. Adjust lighting, camera motion and aspect ratio as needed.\n\n${lines.join('\n')}\n`;
    fs.writeFileSync(assetFile, doc);
    return { stored_name: 'official-bundle-starter.txt', size: Buffer.byteLength(doc) };
  };
  const f = ensureFile();
  const prod = db.prepare(`INSERT INTO products (seller_id, name, description, price_cents, original_price_cents, category, tags, demo_url, status, review_note, reviewed_by, reviewed_at, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    admin.id,
    'AI Video Prompt Bundle (500+ Prompts)',
    '500+ ready-to-use AI video prompts covering cinematic shots, characters, worlds and camera movements. Works with any AI video generator. Includes a starter pack file with 500 usable prompts, delivery is instant once your payment is approved.',
    99000, 500000, 'AI Prompts', 'video prompts, ai video, 500 prompts, bundle, cinematic', '',
    'approved', 'Official Kyla store listing seeded from the reference catalog.', admin.id, t, t, t
  );
  const pid = prod.lastInsertRowid;
  if (fs.existsSync(path.join(__dirname, '..', 'public', 'assets', 'img', 'bundle-thumb.png'))) {
    db.prepare('INSERT INTO product_images (product_id, path, is_main, sort) VALUES (?,?,?,?)').run(pid, '/assets/img/bundle-thumb.png', 1, 0);
  }
  db.prepare('INSERT INTO product_files (product_id, kind, original_name, stored_name, size, mime) VALUES (?,?,?,?,?,?)').run(pid, 'product', 'AI Video Prompt Bundle - Starter Pack (500 Prompts).txt', f.stored_name, f.size, 'text/plain');
  console.log('[bootstrap] official sample product created (AI Video Prompt Bundle).');
}

let bootstrapped = false;
function ensureBootstrap() {
  if (bootstrapped) return;
  bootstrapped = true;
  const admin = ensureAdmin();
  ensureOfficialProduct(admin);
  // clean expired sessions/tokens occasionally
  try {
    const cut = U.now();
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(cut);
    db.prepare('DELETE FROM remember_tokens WHERE expires_at < ?').run(cut);
  } catch (e) { console.error('[bootstrap] cleanup error', e.message); }
}

module.exports = { ensureBootstrap };
