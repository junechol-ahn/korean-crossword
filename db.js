/*
 * 저장소: Turso(libSQL, SQLite 호환) — @libsql/client 사용
 *
 * 연결 대상
 *   TURSO_DATABASE_URL (+ TURSO_AUTH_TOKEN)  → Turso 원격 DB (배포)
 *   없으면 로컬 SQLite 파일 data/crossword.db  (CROSSWORD_DATA 또는 open() 인자로 폴더 변경)
 *
 * 테이블
 *   users       사용자 (브라우저 쿠키 토큰으로 구분)
 *   puzzles     생성된 문제 (문제 ID → 격자·단어·힌트 JSON)
 *   progress    사용자별 진행 중인 게임 1개
 *   records     클리어 기록 (문제 ID · 클리어 시간)
 *   admin_fails 관리자 인증 실패 횟수 (IP별) — 서버리스 인스턴스끼리 공유해야 해서 DB에 둔다
 *
 * 모든 함수는 Promise 를 돌려준다. 스키마는 처음 쓸 때 한 번 만든다.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { createClient } = require('@libsql/client');

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    id          TEXT PRIMARY KEY,
    ip          TEXT,                       -- 마지막 접속 IP (같은 IP에 여러 사용자 가능)
    token       TEXT UNIQUE,                -- 브라우저 쿠키에 저장되는 비밀 토큰
    name        TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    last_seen   INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS puzzles (
    id          TEXT PRIMARY KEY,
    mode        TEXT NOT NULL,
    seed        INTEGER,
    created_at  INTEGER NOT NULL,
    created_by  TEXT REFERENCES users(id) ON DELETE SET NULL,
    data        TEXT NOT NULL               -- rows, cols, grid, reveals, bonus, words (JSON)
  )`,
  `CREATE TABLE IF NOT EXISTS progress (
    user_id     TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    puzzle_id   TEXT NOT NULL REFERENCES puzzles(id) ON DELETE CASCADE,
    saved_at    INTEGER NOT NULL,
    solved      INTEGER NOT NULL DEFAULT 0,
    elapsed_ms  INTEGER NOT NULL DEFAULT 0,
    state       TEXT                        -- 칸 값·망치·타임 어택 상태 등 (JSON)
  )`,
  `CREATE TABLE IF NOT EXISTS records (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name          TEXT NOT NULL,            -- 클리어 당시 이름
    puzzle_id     TEXT NOT NULL REFERENCES puzzles(id) ON DELETE CASCADE,
    mode          TEXT NOT NULL,
    time_ms       INTEGER NOT NULL,
    hammers_used  INTEGER NOT NULL DEFAULT 0,
    at            INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS admin_fails (
    ip     TEXT PRIMARY KEY,
    n      INTEGER NOT NULL,
    first  INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_records_user   ON records(user_id, at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_records_puzzle ON records(puzzle_id, time_ms)',
  'CREATE INDEX IF NOT EXISTS idx_records_mode   ON records(mode, time_ms)',
  'CREATE INDEX IF NOT EXISTS idx_users_ip ON users(ip)'
];

/*
 * open()                     환경 변수로 결정 (TURSO_DATABASE_URL 또는 로컬 파일)
 * open('폴더')               그 폴더의 crossword.db
 * open({ url, authToken })   직접 지정 (file:..., libsql://..., :memory: 등)
 */
function open(target) {
  let cfg;
  if (target && typeof target === 'object') cfg = target;
  else if (!target && process.env.TURSO_DATABASE_URL) cfg = { url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_AUTH_TOKEN };
  else {
    const dir = target || process.env.CROSSWORD_DATA || path.join(__dirname, 'data');
    fs.mkdirSync(dir, { recursive: true });
    cfg = { url: 'file:' + path.join(dir, 'crossword.db').split(path.sep).join('/') };
  }
  const client = createClient(cfg);
  const local = /^file:/.test(cfg.url);
  let readyP = null;
  function ready() {
    if (!readyP) {
      readyP = (async function () {
        if (local) await client.execute('PRAGMA journal_mode = WAL').catch(function () { /* 무시 */ });
        await client.batch(SCHEMA, 'write');
      })();
      readyP.catch(function () { readyP = null; }); // 실패하면 다음 요청에서 다시 시도
    }
    return readyP;
  }
  const plain = function (r) { return r ? Object.assign({}, r) : null; };
  async function all(sql, args) { await ready(); return (await client.execute({ sql: sql, args: args || [] })).rows.map(plain); }
  async function one(sql, args) { return (await all(sql, args))[0] || null; }
  async function run(sql, args) { await ready(); return (await client.execute({ sql: sql, args: args || [] })).rowsAffected; }

  function rowToPuzzle(row) {
    if (!row) return null;
    return Object.assign({ id: row.id, mode: row.mode, seed: row.seed, createdAt: row.created_at, createdBy: row.created_by }, JSON.parse(row.data));
  }
  function rowToProgress(row) {
    if (!row) return null;
    return { puzzleId: row.puzzle_id, savedAt: row.saved_at, solved: row.solved, elapsedMs: row.elapsed_ms, state: row.state ? JSON.parse(row.state) : null };
  }
  const USER_COLS = 'id, ip, name, created_at AS createdAt';

  const api = {
    url: cfg.url,
    client: client,
    ready: ready,

    /* ---------- 사용자 ---------- */
    getUserByIp: function (ip) { return one('SELECT ' + USER_COLS + ' FROM users WHERE ip = ? ORDER BY created_at LIMIT 1', [ip]); },
    // 쿠키가 도입되기 전에 IP로만 만들어진 사용자 (토큰 없음)
    getLegacyUserByIp: function (ip) { return one('SELECT ' + USER_COLS + ' FROM users WHERE ip = ? AND token IS NULL ORDER BY created_at LIMIT 1', [ip]); },
    getUserByToken: async function (t) { return t ? one('SELECT ' + USER_COLS + ' FROM users WHERE token = ?', [t]) : null; },
    isNameUsed: async function (name) { return !!(await one('SELECT 1 AS x FROM users WHERE name = ?', [name])); },
    createUser: async function (u) {
      await run('INSERT INTO users (id, ip, token, name, created_at, last_seen) VALUES (?, ?, ?, ?, ?, ?)',
        [u.id, u.ip || null, u.token || null, u.name, u.createdAt, u.createdAt]);
      return u;
    },
    setToken: function (id, token) { return run('UPDATE users SET token = ? WHERE id = ?', [token, id]); },
    touchUser: function (id, ip) { return run('UPDATE users SET ip = ?, last_seen = ? WHERE id = ?', [ip, Date.now(), id]); },
    renameUser: function (id, name) { return run('UPDATE users SET name = ? WHERE id = ?', [name, id]); },
    getUser: function (id) { return one('SELECT id, name FROM users WHERE id = ?', [id]); },

    /* ---------- 문제 ---------- */
    puzzleExists: async function (id) { return !!(await one('SELECT 1 AS x FROM puzzles WHERE id = ?', [id])); },
    savePuzzle: function (p) {
      const data = { rows: p.rows, cols: p.cols, grid: p.grid, reveals: p.reveals, bonus: p.bonus, words: p.words };
      return run('INSERT INTO puzzles (id, mode, seed, created_at, created_by, data) VALUES (?, ?, ?, ?, ?, ?)',
        [p.id, p.mode, p.seed == null ? null : p.seed, p.createdAt, p.createdBy || null, JSON.stringify(data)]);
    },
    getPuzzle: async function (id) { return rowToPuzzle(await one('SELECT id, mode, seed, created_at, created_by, data FROM puzzles WHERE id = ?', [id])); },

    /* ---------- 진행 중 게임 ---------- */
    getProgress: async function (userId) { return rowToProgress(await one('SELECT puzzle_id, saved_at, solved, elapsed_ms, state FROM progress WHERE user_id = ?', [userId])); },
    saveProgress: function (userId, pr) {
      return run(`INSERT INTO progress (user_id, puzzle_id, saved_at, solved, elapsed_ms, state) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET puzzle_id = excluded.puzzle_id, saved_at = excluded.saved_at,
          solved = excluded.solved, elapsed_ms = excluded.elapsed_ms, state = excluded.state`,
        [userId, pr.puzzleId, pr.savedAt, pr.solved | 0, Math.round(pr.elapsedMs) || 0, pr.state == null ? null : JSON.stringify(pr.state)]);
    },
    clearProgress: function (userId) { return run('DELETE FROM progress WHERE user_id = ?', [userId]); },

    /* ---------- 기록 ---------- */
    // 기록 저장 + 같은 문제의 진행 중 게임 삭제를 한 트랜잭션으로
    addRecord: async function (r) {
      await ready();
      await client.batch([
        { sql: 'INSERT INTO records (user_id, name, puzzle_id, mode, time_ms, hammers_used, at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          args: [r.userId, r.name, r.puzzleId, r.mode, r.timeMs, r.hammersUsed | 0, r.at] },
        { sql: 'DELETE FROM progress WHERE user_id = ? AND puzzle_id = ?', args: [r.userId, r.puzzleId] }
      ], 'write');
      return r;
    },
    userRecords: function (userId, limit) {
      return all(`SELECT user_id AS userId, name, puzzle_id AS puzzleId, mode, time_ms AS timeMs, hammers_used AS hammersUsed, at
        FROM records WHERE user_id = ? ORDER BY at DESC, id DESC LIMIT ?`, [userId, limit || 50]);
    },
    bestRecord: function (puzzleId) { return one('SELECT name, time_ms AS timeMs FROM records WHERE puzzle_id = ? ORDER BY time_ms ASC LIMIT 1', [puzzleId]); },

    /* ---------- 통계 ---------- */
    // 내 기록 (페이지 단위). puzzleRank = 그 문제에서 이 기록이 몇 위 수준인지 (사용자별 최고 기록 기준)
    myRecords: async function (userId, limit, offset) {
      const [rows, total] = await Promise.all([
        all(`SELECT puzzle_id AS puzzleId, mode, time_ms AS timeMs, hammers_used AS hammersUsed, at,
            (SELECT COUNT(*) + 1 FROM (SELECT MIN(time_ms) AS b FROM records r2 WHERE r2.puzzle_id = r.puzzle_id GROUP BY r2.user_id) WHERE b < r.time_ms) AS puzzleRank
          FROM records r WHERE user_id = ? ORDER BY at DESC, id DESC LIMIT ? OFFSET ?`, [userId, limit, offset]),
        one('SELECT COUNT(*) AS n FROM records WHERE user_id = ?', [userId])
      ]);
      return { rows: rows, total: total.n };
    },
    // 내 요약: 전체 + 난이도별 (클리어 수, 최고, 평균, 순위)
    mySummary: async function (userId) {
      const [byMode, tot] = await Promise.all([
        all(`SELECT mode, COUNT(*) AS clears, MIN(time_ms) AS bestMs, CAST(AVG(time_ms) AS INTEGER) AS avgMs,
            SUM(hammers_used) AS hammers FROM records WHERE user_id = ? GROUP BY mode`, [userId]),
        one(`SELECT COUNT(*) AS clears, COUNT(DISTINCT puzzle_id) AS puzzles, COALESCE(SUM(time_ms), 0) AS totalMs,
            MIN(at) AS firstAt, MAX(at) AS lastAt FROM records WHERE user_id = ?`, [userId])
      ]);
      await Promise.all(byMode.map(async function (m) {
        const [rk, pl] = await Promise.all([
          one('SELECT COUNT(*) + 1 AS rank FROM (SELECT MIN(time_ms) AS b FROM records WHERE mode = ? GROUP BY user_id) WHERE b < ?', [m.mode, m.bestMs]),
          one('SELECT COUNT(DISTINCT user_id) AS n FROM records WHERE mode = ?', [m.mode])
        ]);
        m.rank = rk.rank; m.players = pl.n;
      }));
      return { total: tot, byMode: byMode };
    },
    // 난이도별: 요약 + 사용자별 최고 기록 순위
    modeStats: async function (limit, meId) {
      const out = {};
      await Promise.all(['easy', 'normal', 'hard'].map(async function (mode) {
        const [sum, top] = await Promise.all([
          one(`SELECT COUNT(*) AS clears, COUNT(DISTINCT user_id) AS players, COUNT(DISTINCT puzzle_id) AS puzzles,
              MIN(time_ms) AS bestMs, CAST(AVG(time_ms) AS INTEGER) AS avgMs FROM records WHERE mode = ?`, [mode]),
          all(`SELECT u.id AS uid, u.name AS name, MIN(r.time_ms) AS timeMs, COUNT(*) AS clears,
              (SELECT r2.puzzle_id FROM records r2 WHERE r2.user_id = u.id AND r2.mode = ? ORDER BY r2.time_ms, r2.at LIMIT 1) AS puzzleId
            FROM records r JOIN users u ON u.id = r.user_id WHERE r.mode = ? GROUP BY u.id ORDER BY timeMs ASC, MIN(r.at) ASC LIMIT ?`, [mode, mode, limit])
        ]);
        out[mode] = {
          summary: sum,
          top: top.map(function (t, i) { return { rank: i + 1, name: t.name, timeMs: t.timeMs, clears: t.clears, puzzleId: t.puzzleId, isMe: t.uid === meId }; })
        };
      }));
      return { easy: out.easy, normal: out.normal, hard: out.hard };
    },
    // 게임(문제)별 최고 기록
    puzzleStats: async function (opts, meId) {
      const sort = { recent: 'lastAt DESC', clears: 'clears DESC, lastAt DESC', best: 'bestMs ASC' }[opts.sort] || 'lastAt DESC';
      const where = opts.q ? 'WHERE p.id LIKE ?' : '';
      const args = opts.q ? ['%' + opts.q + '%'] : [];
      const [rows, total] = await Promise.all([
        all(`SELECT p.id AS puzzleId, p.mode AS mode, p.created_at AS createdAt, COUNT(r.id) AS clears,
            COUNT(DISTINCT r.user_id) AS players, MIN(r.time_ms) AS bestMs, MAX(r.at) AS lastAt,
            (SELECT u.name FROM records r2 JOIN users u ON u.id = r2.user_id WHERE r2.puzzle_id = p.id ORDER BY r2.time_ms, r2.at LIMIT 1) AS bestName,
            (SELECT r2.user_id FROM records r2 WHERE r2.puzzle_id = p.id ORDER BY r2.time_ms, r2.at LIMIT 1) AS bestUid,
            (SELECT MIN(r3.time_ms) FROM records r3 WHERE r3.puzzle_id = p.id AND r3.user_id = ?) AS myBestMs
          FROM puzzles p JOIN records r ON r.puzzle_id = p.id ${where} GROUP BY p.id ORDER BY ${sort} LIMIT ? OFFSET ?`,
          [meId].concat(args, [opts.limit, opts.offset])),
        one(`SELECT COUNT(DISTINCT p.id) AS n FROM puzzles p JOIN records r ON r.puzzle_id = p.id ${where}`, args)
      ]);
      return {
        total: total.n,
        rows: rows.map(function (x) {
          return { puzzleId: x.puzzleId, mode: x.mode, createdAt: x.createdAt, clears: x.clears, players: x.players, bestMs: x.bestMs,
            bestName: x.bestName, bestIsMe: x.bestUid === meId, myBestMs: x.myBestMs, lastAt: x.lastAt };
        })
      };
    },
    // 한 문제의 순위표 (사용자별 최고 기록)
    puzzleBoard: async function (puzzleId, limit, meId) {
      const rows = await all(`SELECT u.id AS uid, u.name AS name, MIN(r.time_ms) AS timeMs, COUNT(*) AS clears, r.hammers_used AS hammers /* SQLite: MIN() 과 함께 쓴 열은 최소값 행의 값 */
        FROM records r JOIN users u ON u.id = r.user_id WHERE r.puzzle_id = ? GROUP BY u.id ORDER BY timeMs ASC LIMIT ?`, [puzzleId, limit]);
      return rows.map(function (t, i) { return { rank: i + 1, name: t.name, timeMs: t.timeMs, clears: t.clears, hammers: t.hammers, isMe: t.uid === meId }; });
    },
    // 사용자별 최고 기록
    userStats: async function (opts, meId) {
      const sort = {
        clears: 'clears DESC, lastAt DESC', recent: 'lastAt DESC',
        easy: 'bestEasy IS NULL, bestEasy', normal: 'bestNormal IS NULL, bestNormal', hard: 'bestHard IS NULL, bestHard'
      }[opts.sort] || 'clears DESC, lastAt DESC';
      const [rows, total] = await Promise.all([
        all(`SELECT u.id AS uid, u.name AS name, COUNT(r.id) AS clears, COUNT(DISTINCT r.puzzle_id) AS puzzles,
            MIN(CASE WHEN r.mode = 'easy' THEN r.time_ms END) AS bestEasy,
            MIN(CASE WHEN r.mode = 'normal' THEN r.time_ms END) AS bestNormal,
            MIN(CASE WHEN r.mode = 'hard' THEN r.time_ms END) AS bestHard,
            SUM(r.hammers_used) AS hammers, MAX(r.at) AS lastAt
          FROM users u JOIN records r ON r.user_id = u.id GROUP BY u.id ORDER BY ${sort} LIMIT ?`, [opts.limit]),
        one('SELECT COUNT(DISTINCT user_id) AS n FROM records')
      ]);
      return {
        total: total.n,
        rows: rows.map(function (x, i) {
          return { rank: i + 1, name: x.name, clears: x.clears, puzzles: x.puzzles, bestEasy: x.bestEasy, bestNormal: x.bestNormal,
            bestHard: x.bestHard, hammers: x.hammers, lastAt: x.lastAt, isMe: x.uid === meId };
        })
      };
    },

    /* ---------- 관리자 ---------- */
    // 기록 검색: q 는 문제 ID 또는 사용자 이름(현재 이름·클리어 당시 이름) 일부, userId 는 한 사용자만
    adminRecords: async function (opts) {
      const where = [], args = [];
      if (opts.q) {
        const like = '%' + String(opts.q).replace(/[\\%_]/g, '\\$&') + '%';
        where.push("(r.puzzle_id LIKE ? ESCAPE '\\' OR u.name LIKE ? ESCAPE '\\' OR r.name LIKE ? ESCAPE '\\')");
        args.push(like.toUpperCase(), like, like);
      }
      if (opts.mode) { where.push('r.mode = ?'); args.push(opts.mode); }
      if (opts.userId) { where.push('r.user_id = ?'); args.push(opts.userId); }
      const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
      const [rows, total] = await Promise.all([
        all(`SELECT r.id AS id, r.user_id AS userId, u.name AS userName, r.name AS nameAtClear, r.puzzle_id AS puzzleId,
            r.mode AS mode, r.time_ms AS timeMs, r.hammers_used AS hammersUsed, r.at AS at
          FROM records r JOIN users u ON u.id = r.user_id ${w} ORDER BY r.at DESC, r.id DESC LIMIT ? OFFSET ?`, args.concat([opts.limit, opts.offset])),
        one(`SELECT COUNT(*) AS n FROM records r JOIN users u ON u.id = r.user_id ${w}`, args)
      ]);
      return { rows: rows, total: total.n };
    },
    deleteRecord: function (id) { return run('DELETE FROM records WHERE id = ?', [id]); },
    deleteUserRecords: function (userId) { return run('DELETE FROM records WHERE user_id = ?', [userId]); },
    // 관리자 인증 실패 기록 (IP별, window 밀리초 안의 실패 횟수)
    adminFailCount: async function (ip, windowMs) {
      const r = await one('SELECT n, first FROM admin_fails WHERE ip = ?', [ip]);
      return r && Date.now() - r.first <= windowMs ? r.n : 0;
    },
    adminFail: async function (ip, windowMs) {
      const now = Date.now();
      await ready();
      await client.batch([
        { sql: 'DELETE FROM admin_fails WHERE first < ?', args: [now - windowMs] },
        { sql: 'INSERT INTO admin_fails (ip, n, first) VALUES (?, 1, ?) ON CONFLICT(ip) DO UPDATE SET n = n + 1', args: [ip, now] }
      ], 'write');
    },
    adminFailClear: function (ip) { return run('DELETE FROM admin_fails WHERE ip = ?', [ip]); },

    counts: async function () {
      const c = async function (t) { return (await one('SELECT COUNT(*) AS n FROM ' + t)).n; };
      return { users: await c('users'), puzzles: await c('puzzles'), progress: await c('progress'), records: await c('records') };
    },
    close: function () { client.close(); }
  };
  return api;
}

module.exports = { open: open };
