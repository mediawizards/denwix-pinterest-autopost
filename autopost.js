// Denwix Pinterest auto-poster (Pinterest API v5).
//
//   node autopost.js auth        ek dafa: Pinterest par "Allow" karke token save karta hai
//   node autopost.js             jin pins ka waqt ho gaya, unhein post karta hai
//   node autopost.js --dry-run   sirf dikhata hai kya post hoga, kuch post nahi karta
//   node autopost.js status      kitni pins post ho chuki / baqi hain
//
//   node autopost.js test        ek test pin "Denwix Test" board par (PIN_SANDBOX=1 = sandbox)
//
// Sab kuch isi folder (I: drive) me hai:
//   secrets\denwix-pinterest.env          PINTEREST_APP_ID, PINTEREST_APP_SECRET, PINTEREST_SANDBOX_TOKEN
//   secrets\denwix-pinterest-token.json   auth ke baad khud banta / renew hota hai
//   runtime\node.exe                      Node (Windows reinstall ke baad bhi chalta hai)

const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = __dirname;
const SECRETS_DIR = path.join(__dirname, 'secrets');
const ENV_FILE = path.join(SECRETS_DIR, 'denwix-pinterest.env');
const TOKEN_FILE = path.join(SECRETS_DIR, 'denwix-pinterest-token.json');
const STATE_FILE = path.join(ROOT, 'autopost-state.json');
const LOG_FILE = path.join(ROOT, 'autopost.log');
const API = process.env.PIN_SANDBOX ? 'https://api-sandbox.pinterest.com/v5' : 'https://api.pinterest.com/v5';
const OAUTH_API = 'https://api.pinterest.com/v5';
const REDIRECT = 'http://localhost:8085/';
const SCOPES = 'boards:read,boards:write,pins:read,pins:write,user_accounts:read';
const LANGS = ['', 'es', 'de', 'fr', 'it', 'ar']; // '' = English (csv\upload-NN.csv)
const MAX_PER_RUN = 12;          // ek run me zyada se zyada itni pins
const MAX_LATE_HOURS = 48;       // is se purani chhooti hui pins skip (spam se bachne ke liye)
const MAX_TAGS = 8;

function log(msg) {
  const line = `${new Date().toISOString()} ${msg}`;
  console.log(line);
  fs.appendFileSync(LOG_FILE, line + '\n');
}

function readEnv() {
  // GitHub Actions: secrets environment variables me aate hain
  if (process.env.PINTEREST_APP_ID && process.env.PINTEREST_APP_SECRET)
    return { PINTEREST_APP_ID: process.env.PINTEREST_APP_ID, PINTEREST_APP_SECRET: process.env.PINTEREST_APP_SECRET };
  if (!fs.existsSync(ENV_FILE)) throw new Error(`Secrets file nahi mili: ${ENV_FILE}`);
  const env = {};
  for (const l of fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
    const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  if (!env.PINTEREST_APP_ID || !env.PINTEREST_APP_SECRET)
    throw new Error('PINTEREST_APP_ID / PINTEREST_APP_SECRET env file me nahi hain');
  return env;
}

const readJson = (f, d) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : d);
const writeJson = (f, v) => fs.writeFileSync(f, JSON.stringify(v, null, 2));

// Token: PC par secrets\denwix-pinterest-token.json; GitHub par repo me encrypted pinterest-token.enc
// (key GitHub secret PINTEREST_TOKEN_KEY me). Har refresh par naya refresh token milta hai, is liye save zaroori.
const crypto = require('crypto');
const TOKEN_ENC = path.join(ROOT, 'pinterest-token.enc');
const tokenKey = () => crypto.createHash('sha256').update(process.env.PINTEREST_TOKEN_KEY).digest();
function loadToken() {
  if (!process.env.PINTEREST_TOKEN_KEY) return readJson(TOKEN_FILE, null);
  if (!fs.existsSync(TOKEN_ENC)) return null;
  const b = Buffer.from(fs.readFileSync(TOKEN_ENC, 'utf8').trim(), 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', tokenKey(), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'));
}
function saveToken(t) {
  if (!process.env.PINTEREST_TOKEN_KEY) return writeJson(TOKEN_FILE, t);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', tokenKey(), iv);
  const enc = Buffer.concat([c.update(JSON.stringify(t), 'utf8'), c.final()]);
  fs.writeFileSync(TOKEN_ENC, Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64') + '\n');
}

// ---------- CSV ----------
function parseCsv(text) {
  const rows = []; let row = []; let cur = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cur); cur = '';
      if (row.some(x => x !== '')) rows.push(row);
      row = [];
    } else cur += c;
  }
  row.push(cur); if (row.some(x => x !== '')) rows.push(row);
  const [head, ...body] = rows;
  return body.map(r => Object.fromEntries(head.map((h, i) => [h.trim(), (r[i] || '').trim()])));
}

function loadPins() {
  const pins = [];
  for (const lang of LANGS) {
    const dir = path.join(ROOT, 'csv', lang);
    for (const f of fs.readdirSync(dir).filter(x => /^upload-\d+\.csv$/.test(x)).sort()) {
      for (const r of parseCsv(fs.readFileSync(path.join(dir, f), 'utf8'))) {
        pins.push({
          lang: lang || 'en',
          title: r['Title'], image: r['Media URL'], board: r['Pinterest board'],
          description: r['Description'], link: r['Link'], keywords: r['Keywords'],
          // CSV ki date UTC hai (05:00 UTC = 10am Pakistan)
          at: new Date(r['Publish date'] + 'Z'),
          key: r['Media URL'] + '|' + r['Publish date'],
        });
      }
    }
  }
  return pins.sort((a, b) => a.at - b.at);
}

// ---------- video pins (pins-videos.json, files videos\final\*.mp4) ----------
const VIDEO_FILE = path.join(ROOT, 'pins-videos.json');
const VIDEO_DIR = path.join(ROOT, 'videos', 'final');
// Is waqt tak ki video pins Chrome extension Pinterest par schedule kar chuka (19 Dec 2026): API in ko nahi chhuti.
const VIDEO_API_FROM = Date.parse('2026-12-21T18:00:01Z');
const MAX_VIDEOS_PER_RUN = 2;
function loadVideoPins() {
  if (!fs.existsSync(VIDEO_FILE)) return [];
  const v = readJson(VIDEO_FILE, { header: '', rows: [] });
  const body = [v.header, ...v.rows.map(r => r.line)].join('\n');
  const parsed = parseCsv(body);
  return v.rows.map((r, i) => {
    const c = parsed[i];
    return {
      video: true, lang: r.lang, key: r.k, at: new Date(r.at),
      title: c['Title'], board: c['Pinterest board'], description: c['Description'], link: c['Link'],
      keywords: c['Keywords'], cover: c['Thumbnail'], url: c['Media URL'],
      file: path.join(VIDEO_DIR, path.basename(new URL(c['Media URL']).pathname)),
    };
  }).sort((a, b) => a.at - b.at);
}

// Pinterest video upload: media register -> file upload -> processing ka intezar -> media_id
async function uploadVideo(token, state, p) {
  state.media ||= {};
  let id = state.media[p.key];
  if (!id) {
    const m = await api(token, 'POST', '/media', { media_type: 'video' });
    const form = new FormData();
    for (const [k, val] of Object.entries(m.upload_parameters || {})) form.append(k, val);
    // PC par local file; GitHub par denwix.com se download
    let blob;
    if (fs.existsSync(p.file)) blob = await fs.openAsBlob(p.file, { type: 'video/mp4' });
    else {
      const dl = await fetch(p.url);
      if (!dl.ok) throw new Error(`video download ${p.url} -> ${dl.status}`);
      blob = new Blob([await dl.arrayBuffer()], { type: 'video/mp4' });
    }
    form.append('file', blob, path.basename(p.file));
    const up = await fetch(m.upload_url, { method: 'POST', body: form });
    if (!up.ok) throw new Error(`video upload -> ${up.status}: ${(await up.text()).slice(0, 300)}`);
    id = state.media[p.key] = m.media_id;
    if (state.posted) writeJson(STATE_FILE, state);   // test run ki state file me nahi likhte
  }
  for (let i = 0; i < 60; i++) {                    // ~10 minute tak
    const s = await api(token, 'GET', `/media/${id}`);
    if (s.status === 'succeeded') return id;
    if (s.status === 'failed') { delete state.media[p.key]; throw new Error(`Pinterest video processing failed (media ${id})`); }
    await new Promise(r => setTimeout(r, 10000));
  }
  throw new Error(`video abhi process ho rahi hai (media ${id}), agle run me dobara`);
}

// ---------- tags ----------
function hashtags(keywords) {
  const seen = new Set(); const out = [];
  for (const k of (keywords || '').split(',')) {
    const t = k.trim().toLowerCase().replace(/[\s\-_.\/&'’]+/g, '').replace(/[^\p{L}\p{N}]/gu, '');
    if (t.length < 2 || seen.has(t)) continue;
    seen.add(t); out.push('#' + t);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

function buildDescription(p) {
  // CSV description me ab hashtags pehle se hain (apply-tags.js): dobara na lagao
  if (/(^|\s)#\S/u.test(p.description)) return p.description.slice(0, 500);
  const tags = hashtags(p.keywords).join(' ');
  const room = 500 - (tags ? tags.length + 2 : 0);
  let d = p.description;
  if (d.length > room) d = d.slice(0, room - 1).replace(/\s+\S*$/, '') + '…';
  return tags ? `${d}\n\n${tags}` : d;
}

// ---------- token ----------
async function tokenRequest(env, params) {
  const res = await fetch(`${OAUTH_API}/oauth/token`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${env.PINTEREST_APP_ID}:${env.PINTEREST_APP_SECRET}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(params),
  });
  const j = await res.json();
  if (!res.ok) throw new Error(`Token error ${res.status}: ${JSON.stringify(j)}`);
  const old = loadToken() || {};
  const t = {
    access_token: j.access_token,
    access_expires: Date.now() + (j.expires_in || 2592000) * 1000,
    refresh_token: j.refresh_token || old.refresh_token,
    refresh_expires: j.refresh_token_expires_in ? Date.now() + j.refresh_token_expires_in * 1000 : old.refresh_expires,
  };
  saveToken(t);
  return t;
}

async function accessToken(env) {
  if (process.env.PIN_SANDBOX) {
    if (!env.PINTEREST_SANDBOX_TOKEN) throw new Error('PINTEREST_SANDBOX_TOKEN env file me nahi hai');
    return env.PINTEREST_SANDBOX_TOKEN;
  }
  const t = loadToken();
  if (!t) throw new Error('Token nahi hai. Pehle chalayen: node autopost.js auth');
  if (t.access_token && t.access_expires - Date.now() > 3 * 86400e3) return t.access_token;
  log('Access token refresh ho raha hai...');
  return (await tokenRequest(env, { grant_type: 'refresh_token', refresh_token: t.refresh_token, scope: SCOPES })).access_token;
}

async function api(token, method, url, body) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(API + url, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const j = text ? JSON.parse(text) : {};
    if (res.ok) return j;
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      await new Promise(r => setTimeout(r, attempt * 15000)); continue;
    }
    const e = new Error(`${method} ${url} -> ${res.status}: ${text.slice(0, 300)}`); e.status = res.status; throw e;
  }
}

// ---------- auth (ek dafa) ----------
async function auth(env) {
  const state = Math.random().toString(36).slice(2);
  const url = 'https://www.pinterest.com/oauth/?' + new URLSearchParams({
    client_id: env.PINTEREST_APP_ID, redirect_uri: REDIRECT, response_type: 'code', scope: SCOPES, state,
  });
  console.log('\nYe link browser me kholein, Pinterest me login hon aur "Allow" dabayen:\n\n' + url + '\n');
  await new Promise((resolve, reject) => {
    const srv = http.createServer(async (req, res) => {
      const q = new URL(req.url, REDIRECT).searchParams;
      if (!q.get('code')) { res.end('...'); return; }
      try {
        if (q.get('state') !== state) throw new Error('state match nahi hua');
        await tokenRequest(env, { grant_type: 'authorization_code', code: q.get('code'), redirect_uri: REDIRECT });
        res.end('Ho gaya! Ye tab band kar dein.');
        console.log('Token save ho gaya: ' + TOKEN_FILE);
        srv.close(); resolve();
      } catch (e) { res.end('Error: ' + e.message); srv.close(); reject(e); }
    }).listen(8085);
  });
  const me = await api(await accessToken(env), 'GET', '/user_account');
  console.log(`Connected account: ${me.username} (${me.account_type})`);
}

// ---------- boards ----------
// Pinterest board ka naam badal kar save karta hai ("Kostenlose Marketing-Tools" -> "Kostenlose marketing Tools",
// "E-Mail-Marketing-Tools" -> "E Mail Marketing Tools"), is liye naam case/hyphen ke baghair milaate hain.
const boardKey = (s) => String(s).normalize('NFC').toLowerCase().replace(/[-_\s]+/g, ' ').trim();
function findBoard(state, name) {
  if (state.boards[name]) return state.boards[name];
  const k = boardKey(name);
  for (const [n, id] of Object.entries(state.boards)) if (boardKey(n) === k) return id;
  return null;
}
async function boardId(token, state, name) {
  const known = findBoard(state, name);
  if (known) return known;
  if (!state.boardsLoaded) {
    let bookmark;
    do {
      const r = await api(token, 'GET', '/boards?page_size=250' + (bookmark ? `&bookmark=${bookmark}` : ''));
      for (const b of r.items || []) state.boards[b.name] = b.id;
      bookmark = r.bookmark;
    } while (bookmark);
    state.boardsLoaded = true;
    const found = findBoard(state, name);
    if (found) return found;
  }
  const b = await api(token, 'POST', '/boards', { name, privacy: 'PUBLIC' });
  log(`Naya board banaya: "${name}"`);
  return (state.boards[name] = b.id);
}

// ---------- main ----------
async function run(dry) {
  const state = readJson(STATE_FILE, { posted: {}, failed: {}, skipped: {}, boards: {} });
  state.boardsLoaded = false;
  const now = process.env.AUTOPOST_NOW ? Date.parse(process.env.AUTOPOST_NOW) : Date.now();
  const open = (p) => p.at <= now && !state.posted[p.key] && !state.skipped[p.key];
  // extension wali video pins (VIDEO_API_FROM se pehle) API kabhi post nahi karti
  for (const p of loadVideoPins()) if (p.at < VIDEO_API_FROM && open(p)) state.skipped[p.key] = 'extension-csv';
  const due = loadPins().filter(open);
  const dueV = loadVideoPins().filter(open);

  for (const p of [...due, ...dueV].filter(p => now - p.at > MAX_LATE_HOURS * 3600e3)) {
    state.skipped[p.key] = new Date().toISOString();
    log(`SKIP (bohat purani) [${p.lang}]${p.video ? ' VIDEO' : ''} ${p.title}`);
  }
  const fresh = (p) => now - p.at <= MAX_LATE_HOURS * 3600e3;
  const todo = [...dueV.filter(fresh).slice(0, MAX_VIDEOS_PER_RUN), ...due.filter(fresh).slice(0, MAX_PER_RUN)];
  if (!todo.length) { log('Abhi koi pin post karne ka waqt nahi.'); writeJson(STATE_FILE, state); return; }

  if (dry) {
    for (const p of todo) console.log(`\n[${p.lang}]${p.video ? ' VIDEO' : ''} ${p.at.toISOString()}  board: ${p.board}\n${p.title}\n${buildDescription(p)}\n${p.link}\n${p.video ? p.file + '\ncover: ' + p.cover : p.image}`);
    return;
  }

  const env = readEnv();
  const token = await accessToken(env);
  for (const p of todo) {
    try {
      const board_id = await boardId(token, state, p.board);
      const media_source = p.video
        ? { source_type: 'video_id', media_id: await uploadVideo(token, state, p), cover_image_url: p.cover }
        : { source_type: 'image_url', url: p.image };
      const pin = await api(token, 'POST', '/pins', {
        board_id,
        title: p.title.slice(0, 100),
        description: buildDescription(p),
        link: p.link,
        alt_text: p.title.slice(0, 500),
        media_source,
      });
      state.posted[p.key] = pin.id;
      delete state.failed[p.key];
      if (state.media) delete state.media[p.key];
      log(`OK [${p.lang}]${p.video ? ' VIDEO' : ''} ${p.title}  -> https://www.pinterest.com/pin/${pin.id}/`);
    } catch (e) {
      if (e.status === 403 && /Trial access/i.test(e.message)) {
        log('Abhi Trial access hai: Pinterest asli pins nahi banane deta. Standard access ka intezar.');
        break;
      }
      state.failed[p.key] = (state.failed[p.key] || 0) + 1;
      log(`FAIL [${p.lang}] ${p.title}: ${e.message}`);
      if (e.status === 401 || e.status === 403) break;
    }
    writeJson(STATE_FILE, state);
    await new Promise(r => setTimeout(r, 4000));
  }
  writeJson(STATE_FILE, state);
}

function status() {
  const state = readJson(STATE_FILE, { posted: {}, failed: {}, skipped: {} });
  const pins = [...loadPins(), ...loadVideoPins()].sort((a, b) => a.at - b.at); const now = Date.now();
  const by = {};
  for (const p of pins) {
    const s = (by[(p.video ? 'video-' : '') + p.lang] ||= { total: 0, posted: 0, skipped: 0, upcoming: 0 });
    s.total++;
    if (state.posted[p.key]) s.posted++; else if (state.skipped[p.key]) s.skipped++; else if (p.at > now) s.upcoming++;
  }
  console.table(by);
  const next = pins.find(p => p.at > now);
  if (next) console.log('Agli pin:', next.at.toISOString(), `[${next.lang}]`, next.title);
  const nextV = pins.find(p => p.video && p.at > now && p.at >= VIDEO_API_FROM && !state.skipped[p.key]);
  if (nextV) console.log('Agli video:', nextV.at.toISOString(), `[${nextV.lang}]`, nextV.title);
}

// Test: ek video "Denwix Test" board par (asal upload + processing check), state me record nahi hoti
async function testVideo() {
  const env = readEnv(); const token = await accessToken(env);
  const p = loadVideoPins().find(v => v.at >= VIDEO_API_FROM);
  const state = { boards: {}, media: {} };
  const media_id = await uploadVideo(token, { ...state }, { ...p, key: 'test' });
  const pin = await api(token, 'POST', '/pins', {
    board_id: await boardId(token, state, 'Denwix Test'), title: p.title.slice(0, 100),
    description: buildDescription(p), link: p.link, alt_text: p.title.slice(0, 500),
    media_source: { source_type: 'video_id', media_id, cover_image_url: p.cover },
  });
  log(`TEST VIDEO OK -> https://www.pinterest.com/pin/${pin.id}/`);
}

// Test: pehli pin "Denwix Test" board par, state me record nahi hoti
async function test() {
  const env = readEnv(); const token = await accessToken(env);
  const me = await api(token, 'GET', '/user_account');
  console.log(`Account: ${me.username} (${me.account_type})`);
  const p = loadPins()[0];
  const state = { boards: {} };
  const pin = await api(token, 'POST', '/pins', {
    board_id: await boardId(token, state, process.env.PIN_SANDBOX ? 'Denwix Sandbox Test' : 'Denwix Test'),
    title: p.title.slice(0, 100), description: buildDescription(p), link: p.link,
    alt_text: p.title.slice(0, 500), media_source: { source_type: 'image_url', url: p.image },
  });
  log(`TEST OK -> https://www.pinterest.com/pin/${pin.id}/`);
}

module.exports = { readEnv, loadPins, buildDescription, tokenRequest, SCOPES, REDIRECT };

if (require.main === module) (async () => {
  const cmd = process.argv[2];
  try {
    if (cmd === 'auth') await auth(readEnv());
    else if (cmd === 'test') await test();
    else if (cmd === 'test-video') await testVideo();
    else if (cmd === 'check') {   // sirf padhta hai: token + API connection
      const me = await api(await accessToken(readEnv()), 'GET', '/user_account');
      log(`CHECK OK: ${me.username} (${me.account_type})`);
    }
    else if (cmd === 'status') status();
    else await run(process.argv.includes('--dry-run'));
  } catch (e) { log('ERROR ' + e.message); process.exitCode = 1; }
  // GitHub par log repo me commit hota hai: sirf aakhri 5000 lines rakhte hain
  if (process.env.CI && fs.existsSync(LOG_FILE)) {
    const lines = fs.readFileSync(LOG_FILE, 'utf8').split('\n');
    if (lines.length > 5000) fs.writeFileSync(LOG_FILE, lines.slice(-5000).join('\n'));
  }
})();
