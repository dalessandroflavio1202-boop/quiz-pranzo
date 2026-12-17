// Quiz Sfida — server senza dipendenze (Node.js 18+)
// Avvio:  node server.js        (porta di default 3000, cambiabile con PORT=8080)
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const ROOT = __dirname;
const QUIZ_FILE = path.join(ROOT, 'questions.json');
const HOST_KEY = process.env.HOST_KEY || crypto.randomBytes(4).toString('hex');
const MAX_PLAYERS = Number(process.env.MAX_PLAYERS) || 50;

// ---------- Punteggio ----------
// Corretta: 1000 punti + bonus velocità fino a 1000 (2000 se rispondi subito, 1000 all'ultimo istante).
//           Il bonus cala in modo continuo: con 20 secondi ogni secondo in più costa 50 punti,
//           con 10 secondi ne costa 100. Anche un decimo di secondo fa differenza.
// Errata:   -500 punti, qualunque sia il tempo
// Nessuna risposta: 0 punti
const PUNTI_CORRETTA = 1000, BONUS_VELOCITA = 1000, PUNTI_ERRATA = -500;
function calcolaPunti(corretta, frazioneTempo) {
  if (!corretta) return PUNTI_ERRATA;
  return PUNTI_CORRETTA + Math.round(BONUS_VELOCITA * (1 - frazioneTempo));
}

// ---------- Domande ----------
function normalizeQuiz(raw) {
  const list = Array.isArray(raw) ? raw : (raw && (raw.domande || raw.questions));
  const title = (!Array.isArray(raw) && raw && (raw.titolo || raw.title)) || 'Quiz';
  if (!Array.isArray(list) || !list.length) throw new Error('Nessuna domanda trovata');
  const qs = list.map((q, i) => {
    const text = String(q.domanda ?? q.question ?? q.testo ?? q.text ?? '').trim();
    const opts = (q.risposte ?? q.options ?? q.answers ?? q.opzioni ?? []).map(o => String(o).trim()).filter(Boolean);
    let c = q.corretta ?? q.correct ?? q.giusta;
    if (typeof c === 'string' && /^[a-lA-L]$/.test(c.trim())) c = c.trim().toUpperCase().charCodeAt(0) - 64;
    c = Number(c);
    const time = Math.min(120, Math.max(5, Number(q.tempo ?? q.time ?? 20) || 20));
    const n = i + 1;
    if (!text) throw new Error(`Domanda ${n}: testo mancante`);
    if (opts.length < 3 || opts.length > 12) throw new Error(`Domanda ${n}: servono da 3 a 12 risposte (ne ho trovate ${opts.length})`);
    if (!Number.isInteger(c) || c < 1 || c > opts.length) throw new Error(`Domanda ${n}: "corretta" deve essere un numero da 1 a ${opts.length}`);
    return { text: text.slice(0, 300), options: opts.map(o => o.slice(0, 160)), correct: c - 1, time };
  });
  return { title: String(title).slice(0, 80), questions: qs };
}

let quiz;
try { quiz = normalizeQuiz(JSON.parse(fs.readFileSync(QUIZ_FILE, 'utf8'))); }
catch (e) { console.error('Attenzione, questions.json non valido:', e.message); quiz = { title: 'Quiz', questions: [] }; }

// ---------- Stato partita ----------
const players = new Map(); // id -> {id,name,score,answers:{}, last}
const clients = new Set(); // {res, role, id}
const lastSeen = new Map(); // id -> ultimo polling (per chi non riceve lo streaming, es. tramite tunnel)
// Su un hosting (Render) l'indirizzo pubblico è fisso e lo fornisce la piattaforma
const HOSTED = !!(process.env.RENDER_EXTERNAL_URL || process.env.HOSTED);
let publicUrl = process.env.PUBLIC_URL || (process.env.RENDER_EXTERNAL_URL ? process.env.RENDER_EXTERNAL_URL.replace(/\/?$/, '/') : '');
const game = { phase: 'lobby', q: -1, startedAt: 0, endsAt: 0, timer: null, prevRanks: {}, finalStart: 0 };

const now = () => Date.now();
function connectedIds() {
  const s = new Set([...clients].filter(c => c.role === 'player').map(c => c.id));
  const t = now();
  for (const [id, seen] of lastSeen) { if (t - seen < 4000) s.add(id); else lastSeen.delete(id); }
  return s;
}
function ranking() {
  // a parità di punti vince chi, in totale, ha risposto più in fretta
  return [...players.values()].sort((a, b) => b.score - a.score || (a.time || 0) - (b.time || 0) || a.name.localeCompare(b.name));
}

function snapshot(role, id) {
  const q = quiz.questions[game.q];
  const showQ = q && game.phase !== 'lobby';
  const reveal = game.phase === 'reveal' || game.phase === 'leaderboard' || game.phase === 'final';
  const online = connectedIds();
  const ranks = ranking();
  const base = {
    phase: game.phase, q: game.q, total: quiz.questions.length, title: quiz.title,
    endsAt: game.endsAt, startedAt: game.startedAt, serverNow: now(), finalStart: game.finalStart,
    question: showQ ? { text: q.text, options: q.options, time: q.time, correct: reveal ? q.correct : null } : null,
    answered: q ? ranks.filter(p => p.answers[game.q]).length : 0,
    playerCount: players.size,
  };
  if (role === 'host') {
    base.players = ranks.map((p, i) => ({
      id: p.id, name: p.name, score: p.score, rank: i + 1, online: online.has(p.id),
      prevRank: game.prevRanks[p.id] || null,
      answered: !!(q && p.answers[game.q]),
      choice: reveal && q && p.answers[game.q] ? p.answers[game.q].choice : null,
      gained: reveal && q && p.answers[game.q] ? p.answers[game.q].points : null,
      ms: reveal && q && p.answers[game.q] ? p.answers[game.q].ms : null,
    }));
    base.joinUrl = joinUrl(); base.tunnel = tunnelState;
    base.questionsList = quiz.questions.map(x => x.text);
    if (showQ) base.question.correct = q.correct; // il master conosce sempre la risposta (non la mostra prima del tempo)
    base.revealNow = reveal;
  } else {
    const me = players.get(id);
    if (!me) return { ...base, phase: game.phase === 'final' ? 'final' : base.phase, me: null };
    const a = q ? me.answers[game.q] : null;
    const r = ranks.findIndex(p => p.id === id) + 1;
    base.me = {
      name: me.name, score: me.score, rank: r,
      answer: a ? { choice: a.choice, correct: reveal ? a.correct : null, points: reveal ? a.points : null, ms: reveal ? a.ms : null } : null,
      ahead: r > 1 ? { name: ranks[r - 2].name, gap: ranks[r - 2].score - me.score } : null,
    };
    if (game.phase === 'final') base.podium = ranks.slice(0, 3).map(p => ({ name: p.name, score: p.score }));
  }
  return base;
}

function send(c) { c.res.write(`data: ${JSON.stringify(snapshot(c.role, c.id))}\n\n`); }
let pending = false;
function broadcast() { // raggruppa più modifiche ravvicinate in un solo invio
  if (pending) return; pending = true;
  setImmediate(() => { pending = false; for (const c of clients) send(c); });
}

function clearTimer() { if (game.timer) clearTimeout(game.timer); game.timer = null; }
function startQuestion(i) {
  clearTimer();
  game.prevRanks = Object.fromEntries(ranking().map((p, k) => [p.id, k + 1]));
  game.q = i; game.phase = 'question';
  game.startedAt = now() + 3000; // 3 secondi di "preparati"
  game.endsAt = game.startedAt + quiz.questions[i].time * 1000;
  game.timer = setTimeout(reveal, game.endsAt - now() + 300);
  broadcast();
}
function startFinal() {
  clearTimer(); game.phase = 'final'; game.finalStart = now() + 500; broadcast();
}
function reveal() {
  if (game.phase !== 'question') return;
  clearTimer(); game.phase = 'reveal'; broadcast();
}
function maybeAllAnswered() {
  const online = connectedIds();
  const active = [...players.values()].filter(p => online.has(p.id));
  if (active.length && active.every(p => p.answers[game.q])) {
    clearTimer(); game.timer = setTimeout(reveal, 1200);
  }
}

const hostActions = {
  next() {
    if (!quiz.questions.length) throw new Error('Carica prima le domande');
    if (game.phase === 'lobby') return startQuestion(0);
    if (game.phase === 'question') return reveal();
    if (game.phase === 'reveal' || game.phase === 'leaderboard') {
      if (game.q >= quiz.questions.length - 1) return startFinal();
      return startQuestion(game.q + 1);
    }
    if (game.phase === 'final') { game.finalStart = now() - 600000; broadcast(); } // salta l'animazione finale
  },
  board() { // classifica parziale (facoltativa, la sceglie il master)
    if (game.phase === 'reveal') { game.phase = 'leaderboard'; broadcast(); }
  },
  reset() {
    clearTimer(); game.phase = 'lobby'; game.q = -1; game.endsAt = 0; game.prevRanks = {}; game.finalStart = 0;
    for (const p of players.values()) { p.score = 0; p.time = 0; p.answers = {}; }
    broadcast();
  },
  kick({ id }) { players.delete(id); broadcast(); },
  clearPlayers() { players.clear(); hostActions.reset(); },
  questions({ quiz: raw }) {
    if (game.phase !== 'lobby' && game.phase !== 'final') throw new Error('Puoi cambiare le domande solo prima o dopo la partita');
    quiz = normalizeQuiz(raw);
    fs.writeFile(QUIZ_FILE, JSON.stringify({ titolo: quiz.title, domande: quiz.questions.map(q => ({ domanda: q.text, risposte: q.options, corretta: q.correct + 1, tempo: q.time })) }, null, 2), () => {});
    hostActions.reset();
    return { count: quiz.questions.length };
  },
};

// ---------- HTTP ----------
function lanIp() {
  for (const list of Object.values(os.networkInterfaces()))
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) return a.address;
  return 'localhost';
}
function joinUrl() { return publicUrl || `http://${lanIp()}:${PORT}/`; }

// QR code in SVG, generato in locale (libreria MIT di Kazuhiko Arase in lib/qrcode)
function qrSvg(text) {
  const QRCode = require('./lib/qrcode');
  const L = require('./lib/qrcode/QRErrorCorrectLevel');
  const qr = new QRCode(-1, L.M); qr.addData(text); qr.make();
  const n = qr.getModuleCount(); let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + 4} ${r + 4}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n + 8} ${n + 8}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${d}" fill="#0d2b2b"/></svg>`;
}

function json(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}
function readBody(req) {
  return new Promise((ok, ko) => {
    let s = ''; req.setEncoding('utf8');
    req.on('data', d => { s += d; if (s.length > 2e6) { ko(new Error('Troppo grande')); req.destroy(); } });
    req.on('end', () => { try { ok(s ? JSON.parse(s) : {}); } catch { ko(new Error('JSON non valido')); } });
  });
}
function isLocal(req) {
  if (req.headers['x-forwarded-for'] || req.headers['cf-connecting-ip'] || req.headers['forwarded']) return false; // arriva da un tunnel/proxy
  const a = req.socket.remoteAddress || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}
function servePage(res, file, inject) {
  let html = fs.readFileSync(path.join(ROOT, 'public', file), 'utf8');
  if (inject) html = html.replace('/*INJECT*/', inject);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) return servePage(res, 'player.html');
    if (req.method === 'GET' && p === '/master') {
      if (!isLocal(req) && url.searchParams.get('key') !== HOST_KEY) {
        res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end('<h2 style="font-family:sans-serif">Schermo master riservato.</h2><p style="font-family:sans-serif">Aprilo dal computer che esegue il server, oppure con il link mostrato nel terminale.</p>');
      }
      return servePage(res, 'master.html', `window.HOST_KEY=${JSON.stringify(HOST_KEY)};`);
    }
    if (req.method === 'GET' && p === '/ping') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }); return res.end('quiz-sfida-ok');
    }
    if (req.method === 'GET' && p === '/qr.svg') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' });
      return res.end(qrSvg(joinUrl()));
    }
    if (req.method === 'GET' && p === '/api/state') { // alternativa allo streaming: i client chiedono lo stato ogni secondo
      const role = url.searchParams.get('role') === 'host' ? 'host' : 'player';
      if (role === 'host' && url.searchParams.get('key') !== HOST_KEY) return json(res, 403, { error: 'Chiave master errata' });
      const id = url.searchParams.get('id') || '';
      if (role === 'player' && id) { const was = connectedIds().has(id); lastSeen.set(id, now()); if (!was) broadcast(); }
      return json(res, 200, snapshot(role, id));
    }
    if (req.method === 'GET' && p === '/events') {
      const role = url.searchParams.get('role') === 'host' ? 'host' : 'player';
      if (role === 'host' && url.searchParams.get('key') !== HOST_KEY) return json(res, 403, { error: 'Chiave master errata' });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write('retry: 1500\n\n');
      const c = { res, role, id: url.searchParams.get('id') || '' };
      clients.add(c); send(c); broadcast();
      const ka = setInterval(() => res.write(': ping\n\n'), 15000);
      req.on('close', () => { clearInterval(ka); clients.delete(c); broadcast(); });
      return;
    }
    if (req.method === 'POST' && p === '/api/join') {
      const { id, name } = await readBody(req);
      if (!id || typeof id !== 'string' || id.length > 64) return json(res, 400, { error: 'id mancante' });
      let n = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 18);
      if (!n) return json(res, 400, { error: 'Scrivi il tuo nome' });
      const existing = players.get(id);
      if (!existing && players.size >= MAX_PLAYERS) return json(res, 400, { error: 'La partita è al completo' });
      const taken = new Set([...players.values()].filter(x => x.id !== id).map(x => x.name.toLowerCase()));
      const baseName = n; let k = 2;
      while (taken.has(n.toLowerCase())) n = `${baseName} ${k++}`;
      if (existing) existing.name = n; else players.set(id, { id, name: n, score: 0, time: 0, answers: {} });
      broadcast(); return json(res, 200, { ok: true, name: n });
    }
    if (req.method === 'POST' && p === '/api/answer') {
      const { id, q, choice } = await readBody(req);
      const pl = players.get(id); const Q = quiz.questions[game.q];
      if (!pl) return json(res, 400, { error: 'Non sei in partita', rejoin: true });
      if (game.phase !== 'question' || q !== game.q || !Q) return json(res, 409, { error: 'Tempo scaduto' });
      const t = now();
      if (t < game.startedAt) return json(res, 409, { error: 'Aspetta il via' });
      if (t > game.endsAt + 500) return json(res, 409, { error: 'Tempo scaduto' });
      if (pl.answers[game.q]) return json(res, 409, { error: 'Hai già risposto' });
      if (!Number.isInteger(choice) || choice < 0 || choice >= Q.options.length) return json(res, 400, { error: 'Risposta non valida' });
      const elapsed = Math.min(1, Math.max(0, (t - game.startedAt) / (Q.time * 1000)));
      const correct = choice === Q.correct;
      const points = calcolaPunti(correct, elapsed);
      pl.answers[game.q] = { choice, correct, points, ms: t - game.startedAt };
      pl.score += points; pl.time = (pl.time || 0) + (t - game.startedAt);
      broadcast(); maybeAllAnswered();
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p.startsWith('/api/host/')) {
      if (req.headers['x-host-key'] !== HOST_KEY) return json(res, 403, { error: 'Chiave master errata' });
      const action = hostActions[p.slice(10)];
      if (!action) return json(res, 404, { error: 'Azione sconosciuta' });
      const body = await readBody(req);
      const out = action(body) || {};
      return json(res, 200, { ok: true, ...out });
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Non trovato');
  } catch (e) {
    json(res, 400, { error: e.message || 'Errore' });
  }
});

// aggiorna chi guarda in streaming quando un giocatore "in polling" si scollega
setInterval(() => { if (lastSeen.size) broadcast(); }, 3000);

// ---------- Tunnel Cloudflare: link pubblico per giocare da qualsiasi rete ----------
// Attivo di default. Per giocare solo in rete locale: node server.js --local
let tunnelState = 'off'; // off | starting | on | error
const BIN_DIR = path.join(ROOT, 'bin');

function cloudflaredAsset() {
  const a = process.arch === 'arm64' ? 'arm64' : process.arch === 'ia32' ? '386' : 'amd64';
  if (process.platform === 'darwin') return { file: `cloudflared-darwin-${a}.tgz`, tgz: true, out: 'cloudflared' };
  if (process.platform === 'win32') return { file: `cloudflared-windows-${a === '386' ? '386' : 'amd64'}.exe`, out: 'cloudflared.exe' };
  if (process.platform === 'linux') return { file: `cloudflared-linux-${a}`, out: 'cloudflared' };
  return null;
}

function findCloudflared() {
  const { execFileSync } = require('child_process');
  const asset = cloudflaredAsset();
  const candidates = [process.env.CLOUDFLARED, asset && path.join(BIN_DIR, asset.out),
    '/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared', 'cloudflared'].filter(Boolean);
  for (const c of candidates) {
    try { execFileSync(c, ['--version'], { stdio: 'ignore', timeout: 10000 }); return c; } catch {}
  }
  return null;
}

function download(url, dest, redirects = 0) {
  const https = require('https');
  return new Promise((ok, ko) => {
    https.get(url, { headers: { 'User-Agent': 'quiz-sfida' } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 8) {
        res.resume(); return download(new URL(res.headers.location, url).href, dest, redirects + 1).then(ok, ko);
      }
      if (res.statusCode !== 200) { res.resume(); return ko(new Error('HTTP ' + res.statusCode)); }
      const total = Number(res.headers['content-length']) || 0; let got = 0, last = 0;
      const f = fs.createWriteStream(dest);
      res.on('data', d => { got += d.length; const pc = total ? Math.floor(got / total * 100) : 0; if (pc >= last + 20) { last = pc; process.stdout.write(`  …${pc}%`); } });
      res.pipe(f); f.on('finish', () => f.close(() => { process.stdout.write('\n'); ok(); })); f.on('error', ko);
    }).on('error', ko);
  });
}

async function getCloudflared() {
  let bin = findCloudflared();
  if (bin) return bin;
  const asset = cloudflaredAsset();
  if (!asset) throw new Error('sistema non supportato');
  console.log('  Scarico il programma del tunnel (una volta sola, circa 20 MB)…');
  fs.mkdirSync(BIN_DIR, { recursive: true });
  const url = `https://github.com/cloudflare/cloudflared/releases/latest/download/${asset.file}`;
  const tmp = path.join(BIN_DIR, asset.file + '.part');
  await download(url, tmp);
  const out = path.join(BIN_DIR, asset.out);
  if (asset.tgz) {
    require('child_process').execFileSync('tar', ['-xzf', tmp, '-C', BIN_DIR]);
    fs.unlinkSync(tmp);
  } else fs.renameSync(tmp, out);
  fs.chmodSync(out, 0o755);
  bin = findCloudflared();
  if (!bin) throw new Error('il programma scaricato non parte');
  return bin;
}

// Prova un servizio di tunnel; restituisce il processo e il link (o null se non arriva entro 40 s)
function launchTunnel(kind, bin) {
  const { spawn } = require('child_process');
  const args = kind === 'cloudflare'
    ? [bin, ['tunnel', '--no-autoupdate', '--url', `http://localhost:${PORT}`]]
    : ['ssh', ['-T', '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'BatchMode=yes',
        '-o', 'ServerAliveInterval=20', '-o', 'ExitOnForwardFailure=yes', '-R', `80:localhost:${PORT}`, 'nokey@localhost.run']];
  const re = kind === 'cloudflare' ? /https:\/\/[a-z0-9-]+\.trycloudflare\.com/ : /https:\/\/[a-z0-9-]+\.(?:lhr\.life|localhost\.run)/;
  let proc;
  try { proc = spawn(args[0], args[1], { stdio: ['ignore', 'pipe', 'pipe'] }); } catch { return { proc: null, url: Promise.resolve(null) }; }
  const url = new Promise(ok => {
    const t = setTimeout(() => ok(null), 40000);
    const look = d => { const m = String(d).match(re); if (m) { clearTimeout(t); ok(m[0] + '/'); } };
    proc.stdout.on('data', look); proc.stderr.on('data', look);
    proc.on('error', () => { clearTimeout(t); ok(null); });
    proc.on('exit', () => { clearTimeout(t); ok(null); });
  });
  return { proc, url };
}

// Controlla da qui che il link pubblico risponda davvero (fino a ~60 s: i link nuovi ci mettono un attimo)
async function verifyUrl(url, tries = 12) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url + 'ping?t=' + Date.now(), { signal: AbortSignal.timeout(8000), cache: 'no-store' });
      if (r.ok && (await r.text()).trim() === 'quiz-sfida-ok') return true;
    } catch {}
    await new Promise(r => setTimeout(r, 5000));
  }
  return false;
}

let tunnelProc = null, lastGood = 'cloudflare';
async function startTunnel() {
  console.log('  Apro il link pubblico per giocare da qualsiasi rete…');
  let attempt = 0, cfBin = null, cfTried = false;
  while (!shuttingDown) {
    attempt++;
    tunnelState = 'starting'; broadcast();
    // si alternano Cloudflare e localhost.run (usa ssh, già presente sul Mac); dopo un successo si riparte dall'ultimo che ha funzionato
    let kind = ((attempt + (lastGood === 'ssh' ? 1 : 0)) % 2 === 1) ? 'cloudflare' : 'ssh';
    if (kind === 'cloudflare' && !cfBin) {
      if (cfTried) kind = 'ssh';
      else {
        cfTried = true;
        try { cfBin = await getCloudflared(); }
        catch (e) { console.log(`  Cloudflare non disponibile (${e.message}): uso il servizio di riserva.`); kind = 'ssh'; }
      }
    }
    const name = kind === 'cloudflare' ? 'Cloudflare' : 'localhost.run';
    console.log(`  Tentativo ${attempt} con ${name}…`);
    const { proc, url: urlP } = launchTunnel(kind, cfBin);
    tunnelProc = proc;
    const url = await urlP;
    if (url && await verifyUrl(url)) {
      publicUrl = url; tunnelState = 'on'; lastGood = kind; broadcast();
      console.log(`\n  ONLINE! (${name}) Il QR code ora funziona da qualsiasi rete:  ${publicUrl}`);
      console.log(`  Master da un altro dispositivo:  ${publicUrl}master?key=${HOST_KEY}\n`);
      // sorveglia il link: se smette di rispondere, ne apre un altro
      await new Promise(done => {
        let fails = 0;
        const iv = setInterval(async () => {
          if (await verifyUrl(url, 1)) { fails = 0; return; }
          if (++fails >= 3) { clearInterval(iv); console.log('  Il link pubblico non risponde più: ne apro uno nuovo…'); try { proc.kill(); } catch {} done(); }
        }, 20000);
        proc.on('exit', () => { clearInterval(iv); done(); });
      });
      publicUrl = process.env.PUBLIC_URL || ''; broadcast();
      if (!shuttingDown) console.log('  Link pubblico interrotto: riprovo. Fate inquadrare di nuovo il QR quando torna ONLINE.');
      attempt = 0;
    } else {
      console.log(`  ${name}: il link non ha risposto, provo in un altro modo.`);
      try { proc && proc.kill(); } catch {}
      if (attempt >= 4) { tunnelState = 'error'; broadcast(); }
      await new Promise(r => setTimeout(r, 3000));
    }
  }
}
process.on('exit', () => { try { tunnelProc && tunnelProc.kill(); } catch {} });
let shuttingDown = false;
process.on('SIGINT', () => { shuttingDown = true; process.exit(); });

server.listen(PORT, '0.0.0.0', () => {
  const ip = lanIp();
  console.log('\n  QUIZ SFIDA è pronto\n');
  console.log(`  Schermo master (proiettore):  http://localhost:${PORT}/master`);
  console.log(`  Master da un altro dispositivo: http://${ip}:${PORT}/master?key=${HOST_KEY}`);
  if (!HOSTED) console.log(`  Giocatori (stessa Wi-Fi):     ${joinUrl()}`);
  console.log(`\n  Domande caricate: ${quiz.questions.length}  —  Ctrl+C per chiudere\n`);
  if (HOSTED) {
    tunnelState = 'on';
    console.log(`  ONLINE (hosting) — giocatori: ${publicUrl}   master: ${publicUrl}master?key=${HOST_KEY}`);
    if (!process.env.HOST_KEY) console.log('  ATTENZIONE: imposta la variabile HOST_KEY con la tua password del master.');
  }
  else if (!process.argv.includes('--local') && process.env.ONLINE !== '0') startTunnel();
  else console.log('  Modalità solo rete locale (--local).\n');
});
