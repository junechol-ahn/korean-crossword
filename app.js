/*
 * 낱말 크로스워드 API (/api/*) — Vercel 함수와 로컬 서버(server.js)가 함께 쓰는 요청 처리기
 *
 * - 사용자: 브라우저 쿠키(cw_uid)의 비밀 토큰으로 구분, 처음 오면 "사용자 #NNNN" 이름 부여
 * - 문제(퍼즐)를 만들 때마다 문제 ID를 부여해 저장 → /p/<ID> 로 다시 접근
 * - 진행 중인 게임 저장/이어하기, 클리어 기록·통계, 관리자 기능
 * 데이터는 Turso(또는 로컬 SQLite 파일)에 저장한다 → db.js
 */
'use strict';
const crypto = require('crypto');

const DB = require('./js/words.js');
const Gen = require('./js/generator.js');
const Store = require('./db.js');

const MODES = ['easy', 'normal', 'hard'];

function createApp(store) {
  store = store || Store.open();

  /*
   * 접속 IP
   *   TRUST_PROXY 미설정 : 소켓 주소만 사용 (헤더 위조 방지)
   *   TRUST_PROXY=vercel : Vercel 이 넣어 주는 X-Real-IP (없으면 X-Forwarded-For 첫 값)
   *   TRUST_PROXY=fly    : Fly.io 프록시가 넣어 주는 Fly-Client-IP
   *   TRUST_PROXY=1      : 앞단 프록시의 X-Forwarded-For 첫 값 (테스트·일반 리버스 프록시)
   */
  function clientIp(req) {
    const trust = process.env.TRUST_PROXY || '';
    const h = req.headers;
    let ip = (req.socket && req.socket.remoteAddress) || '';
    if (trust === 'vercel' && (h['x-real-ip'] || h['x-forwarded-for'])) ip = String(h['x-real-ip'] || String(h['x-forwarded-for']).split(',')[0]);
    else if (trust === 'fly' && h['fly-client-ip']) ip = String(h['fly-client-ip']);
    else if (trust === '1' && h['x-forwarded-for']) ip = String(h['x-forwarded-for']).split(',')[0];
    ip = ip.trim();
    if (ip.startsWith('::ffff:')) ip = ip.slice(7);
    if (ip === '::1') ip = '127.0.0.1';
    return ip || 'unknown';
  }

  async function randomName() {
    for (let i = 0; i < 200; i++) {
      const n = '사용자 #' + String(crypto.randomInt(0, 10000)).padStart(4, '0');
      if (!(await store.isNameUsed(n))) return n;
    }
    return '사용자 #' + crypto.randomBytes(3).toString('hex');
  }

  /*
   * 사용자 구분
   *  1) 쿠키(cw_uid)의 비밀 토큰으로 찾는다 → IP가 바뀌어도(휴대폰 등) 같은 사용자
   *  2) 쿠키가 없으면, 쿠키 도입 전에 같은 IP로 만들어진 사용자를 이어받는다
   *  3) 그래도 없으면 새 사용자("사용자 #NNNN")를 만든다 → 같은 와이파이의 다른 사람은 다른 사용자
   */
  const COOKIE = 'cw_uid';
  function parseCookies(h) {
    const out = {};
    String(h || '').split(';').forEach(function (p) {
      const i = p.indexOf('=');
      if (i > 0) {
        try { out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); } catch (e) { /* 잘못된 쿠키 무시 */ }
      }
    });
    return out;
  }
  function isHttps(req) {
    return !!process.env.TRUST_PROXY && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  }
  async function getUser(req, res) {
    const ip = clientIp(req);
    let u = await store.getUserByToken(parseCookies(req.headers.cookie)[COOKIE]);
    if (!u) {
      const token = crypto.randomBytes(24).toString('base64url');
      u = await store.getLegacyUserByIp(ip);
      if (u) await store.setToken(u.id, token);
      else u = await store.createUser({ id: crypto.randomUUID(), ip: ip, token: token, name: await randomName(), createdAt: Date.now() });
      res.setHeader('Set-Cookie', COOKIE + '=' + token + '; Path=/; Max-Age=' + (60 * 60 * 24 * 730) + '; HttpOnly; SameSite=Lax' + (isHttps(req) ? '; Secure' : ''));
    }
    if (u.ip !== ip) await store.touchUser(u.id, ip);
    return u;
  }

  async function newPuzzleId() {
    const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    for (;;) {
      let s = '';
      for (let i = 0; i < 6; i++) s += A[crypto.randomInt(0, A.length)];
      if (!(await store.puzzleExists(s))) return s;
    }
  }

  async function makePuzzle(mode, user) {
    const seed = crypto.randomInt(0, 2 ** 31);
    const p = Gen.applyDifficulty(Gen.generate(DB, { target: 30, attempts: 80, seed: seed }), mode, seed);
    const rec = {
      id: await newPuzzleId(), mode: mode, seed: seed, createdAt: Date.now(), createdBy: user.id,
      rows: p.rows, cols: p.cols, grid: p.grid, reveals: p.reveals, bonus: p.bonus,
      words: p.words.map(function (w) {
        return { num: w.num, word: w.word, def: w.def, hint: w.hint, hasHint: w.hasHint, dir: w.dir, r: w.r, c: w.c, len: w.len };
      })
    };
    await store.savePuzzle(rec);
    return rec;
  }

  async function progressSummary(pr) {
    if (!pr) return null;
    const pz = await store.getPuzzle(pr.puzzleId);
    if (!pz) return null;
    return { puzzleId: pr.puzzleId, mode: pz.mode, savedAt: pr.savedAt, solved: pr.solved, total: pz.words.length, elapsedMs: pr.elapsedMs };
  }

  /* ---------------- HTTP ---------------- */
  function send(res, code, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
  }

  // JSON 본문 읽기. Vercel 은 req.body 로 미리 읽어 줄 수 있으므로 그것을 먼저 쓴다.
  function readBody(req, limit) {
    if (req.body !== undefined && req.body !== null) {
      let b = req.body;
      if (Buffer.isBuffer(b)) b = b.toString('utf8');
      if (typeof b === 'string') {
        if (Buffer.byteLength(b) > limit) return Promise.reject(new Error('too large'));
        if (!b) return Promise.resolve({});
        try { return Promise.resolve(JSON.parse(b)); } catch (e) { return Promise.reject(new Error('bad json')); }
      }
      if (typeof b === 'object') {
        if (Buffer.byteLength(JSON.stringify(b)) > limit) return Promise.reject(new Error('too large'));
        return Promise.resolve(b);
      }
    }
    return new Promise(function (resolve, reject) {
      let size = 0; const chunks = [];
      req.on('data', function (c) {
        size += c.length;
        if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', function () {
        const s = Buffer.concat(chunks).toString('utf8');
        if (!s) return resolve({});
        try { resolve(JSON.parse(s)); } catch (e) { reject(new Error('bad json')); }
      });
      req.on('error', reject);
    });
  }

  /*
   * 관리자 API (/api/admin/*)
   *  - 환경 변수 ADMIN_TOKEN(16자 이상)을 설정해야 켜진다. 없으면 404.
   *  - 요청마다 "Authorization: Bearer <ADMIN_TOKEN>" 헤더로 인증 (쿠키를 쓰지 않으므로 CSRF 걱정 없음)
   *  - 같은 IP에서 인증 실패가 15분 안에 10번 넘으면 15분 동안 막는다 (실패 횟수는 DB에 기록)
   *  - 관리자 요청으로는 일반 사용자를 만들지 않는다
   */
  const ADMIN_MIN_LEN = 16;
  const ADMIN_FAIL_MAX = 10, ADMIN_FAIL_WINDOW = 15 * 60 * 1000;
  function adminToken() {
    const t = process.env.ADMIN_TOKEN || '';
    return t.length >= ADMIN_MIN_LEN ? t : '';
  }
  function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest(); }
  async function adminAuth(req) {
    const ip = clientIp(req);
    if ((await store.adminFailCount(ip, ADMIN_FAIL_WINDOW)) >= ADMIN_FAIL_MAX) return 429;
    const m = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/);
    if (m && crypto.timingSafeEqual(sha256(m[1].trim()), sha256(adminToken()))) { await store.adminFailClear(ip); return 200; }
    await store.adminFail(ip, ADMIN_FAIL_WINDOW);
    return 401;
  }

  async function handleAdmin(req, res, url) {
    if (!adminToken()) return send(res, 404, { error: '관리자 기능이 꺼져 있어요. 서버에 ADMIN_TOKEN(16자 이상)을 설정해 주세요.' });
    const auth = await adminAuth(req);
    if (auth === 429) return send(res, 429, { error: '인증 실패가 너무 많아요. 15분 뒤에 다시 시도해 주세요.' });
    if (auth !== 200) return send(res, 401, { error: '관리자 토큰이 올바르지 않아요.' });
    const p = url.pathname, m = req.method;
    const intParam = function (k, def, max) { const v = parseInt(url.searchParams.get(k), 10); return Math.max(0, Math.min(max, isNaN(v) ? def : v)); };

    if (p === '/api/admin/session' && m === 'GET') return send(res, 200, { ok: true });
    if (p === '/api/admin/records' && m === 'GET') {
      const q = String(url.searchParams.get('q') || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40);
      const mode = MODES.indexOf(url.searchParams.get('mode')) >= 0 ? url.searchParams.get('mode') : '';
      const userId = String(url.searchParams.get('user') || '');
      if (userId && !/^[\w-]{1,64}$/.test(userId)) return send(res, 400, { error: 'bad user' });
      const r = await store.adminRecords({ q: q, mode: mode, userId: userId, limit: intParam('limit', 50, 200), offset: intParam('offset', 0, 1e9) });
      return send(res, 200, { records: r.rows, total: r.total, user: userId ? await store.getUser(userId) : null });
    }
    const dr = p.match(/^\/api\/admin\/records\/(\d{1,15})$/);
    if (dr && m === 'DELETE') {
      const n = await store.deleteRecord(+dr[1]);
      if (!n) return send(res, 404, { error: '기록을 찾을 수 없어요.' });
      return send(res, 200, { deleted: n });
    }
    const du = p.match(/^\/api\/admin\/users\/([\w-]{1,64})\/records$/);
    if (du && m === 'DELETE') {
      if (!(await store.getUser(du[1]))) return send(res, 404, { error: '사용자를 찾을 수 없어요.' });
      return send(res, 200, { deleted: await store.deleteUserRecords(du[1]) });
    }
    return send(res, 404, { error: 'not found' });
  }

  async function handleApi(req, res, url) {
    const p = url.pathname;
    const m = req.method;
    if (p === '/api/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }); return res.end('ok'); }
    if (p.startsWith('/api/admin/')) return handleAdmin(req, res, url);
    const u = await getUser(req, res);

    if (p === '/api/me' && m === 'GET') {
      const [pr, recs] = await Promise.all([store.getProgress(u.id), store.userRecords(u.id)]);
      return send(res, 200, { user: { id: u.id, name: u.name }, progress: await progressSummary(pr), records: recs });
    }
    if (p === '/api/me' && m === 'PUT') {
      const b = await readBody(req, 4096);
      const name = String(b.name || '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim();
      if (name.length < 1 || Array.from(name).length > 20) return send(res, 400, { error: '이름은 1~20자로 입력해 주세요.' });
      await store.renameUser(u.id, name);
      return send(res, 200, { user: { id: u.id, name: name } });
    }
    /* ---- 통계 ---- */
    const intParam = function (k, def, max) { const v = parseInt(url.searchParams.get(k), 10); return Math.max(0, Math.min(max, isNaN(v) ? def : v)); };
    if (p === '/api/me/records' && m === 'GET') {
      const [r, summary] = await Promise.all([store.myRecords(u.id, intParam('limit', 20, 100), intParam('offset', 0, 1e9)), store.mySummary(u.id)]);
      return send(res, 200, { summary: summary, records: r.rows, total: r.total });
    }
    if (p === '/api/stats/modes' && m === 'GET') {
      return send(res, 200, { modes: await store.modeStats(intParam('limit', 10, 50), u.id) });
    }
    if (p === '/api/stats/puzzles' && m === 'GET') {
      const q = String(url.searchParams.get('q') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
      const r = await store.puzzleStats({ sort: url.searchParams.get('sort'), q: q, limit: intParam('limit', 20, 100), offset: intParam('offset', 0, 1e9) }, u.id);
      return send(res, 200, r);
    }
    const pb = p.match(/^\/api\/stats\/puzzles\/([A-Z0-9]{4,12})$/);
    if (pb && m === 'GET') {
      if (!(await store.puzzleExists(pb[1]))) return send(res, 404, { error: '문제를 찾을 수 없어요.' });
      return send(res, 200, { board: await store.puzzleBoard(pb[1], intParam('limit', 10, 50), u.id) });
    }
    if (p === '/api/stats/users' && m === 'GET') {
      return send(res, 200, await store.userStats({ sort: url.searchParams.get('sort'), limit: intParam('limit', 50, 200) }, u.id));
    }

    if (p === '/api/puzzles' && m === 'POST') {
      const b = await readBody(req, 4096);
      const mode = MODES.indexOf(b.mode) >= 0 ? b.mode : 'normal';
      return send(res, 200, { puzzle: await makePuzzle(mode, u) });
    }
    const mm = p.match(/^\/api\/puzzles\/([A-Z0-9]{4,12})$/);
    if (mm && m === 'GET') {
      const pz = await store.getPuzzle(mm[1]);
      if (!pz) return send(res, 404, { error: '문제를 찾을 수 없어요.' });
      return send(res, 200, { puzzle: pz, best: await store.bestRecord(pz.id) });
    }
    if (p === '/api/progress' && m === 'GET') {
      const pr = await store.getProgress(u.id);
      const pz = pr ? await store.getPuzzle(pr.puzzleId) : null;
      return send(res, 200, { progress: pz ? pr : null, puzzle: pz });
    }
    if (p === '/api/progress' && m === 'POST') {
      const b = await readBody(req, 256 * 1024);
      if (!b.puzzleId || !(await store.puzzleExists(b.puzzleId))) return send(res, 400, { error: 'bad puzzle' });
      await store.saveProgress(u.id, { puzzleId: b.puzzleId, savedAt: Date.now(), solved: +b.solved || 0, elapsedMs: +b.elapsedMs || 0, state: b.state || null });
      return send(res, 200, { ok: true });
    }
    if (p === '/api/progress' && m === 'DELETE') {
      await store.clearProgress(u.id);
      return send(res, 200, { ok: true });
    }
    if (p === '/api/records' && m === 'POST') {
      const b = await readBody(req, 4096);
      const pz = b.puzzleId ? await store.getPuzzle(b.puzzleId) : null;
      if (!pz) return send(res, 400, { error: 'bad puzzle' });
      const rec = await store.addRecord({ userId: u.id, name: u.name, puzzleId: pz.id, mode: pz.mode, timeMs: Math.max(0, Math.round(+b.timeMs || 0)), hammersUsed: +b.hammersUsed || 0, at: Date.now() });
      return send(res, 200, { record: rec, records: await store.userRecords(u.id) });
    }
    return send(res, 404, { error: 'not found' });
  }

  /*
   * /api/* 요청 처리. Vercel 에서는 vercel.json 의 rewrite 가 원래 경로를 ?__path= 로 넘겨줄 수 있어
   * 그 값이 있으면 그것을 경로로 쓴다.
   */
  function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const rp = url.searchParams.get('__path');
    if (rp !== null) {
      url.pathname = '/api/' + rp.replace(/^\/+/, '');
      url.searchParams.delete('__path');
    }
    return handleApi(req, res, url).catch(function (e) {
      if (res.headersSent) { try { res.end(); } catch (x) { /* 무시 */ } return; }
      const client = /too large|bad json/.test(e.message);
      if (!client) console.error(e);
      send(res, client ? 400 : 500, { error: client ? e.message : '서버 오류가 났어요. 잠시 뒤에 다시 시도해 주세요.' });
    });
  }

  return { handle: handle, store: store, adminToken: adminToken, ADMIN_MIN_LEN: ADMIN_MIN_LEN };
}

module.exports = { createApp: createApp };
