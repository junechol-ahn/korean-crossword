/*
 * 기존 SQLite 파일(예: Fly.io 에서 받은 crossword.db)의 데이터를 Turso 로 옮긴다.
 *
 *   TURSO_DATABASE_URL=libsql://... TURSO_AUTH_TOKEN=... node scripts/import-to-turso.js <원본.db>
 *
 * - 대상에 스키마가 없으면 만든다.
 * - 같은 ID(사용자·문제·진행·기록)가 이미 있으면 건너뛴다 → 여러 번 실행해도 중복되지 않는다.
 * - 원본 파일은 읽기만 한다.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { createClient } = require('@libsql/client');
const Store = require('../db.js');

const TABLES = [
  { name: 'users', cols: ['id', 'ip', 'token', 'name', 'created_at', 'last_seen'] },
  { name: 'puzzles', cols: ['id', 'mode', 'seed', 'created_at', 'created_by', 'data'] },
  { name: 'progress', cols: ['user_id', 'puzzle_id', 'saved_at', 'solved', 'elapsed_ms', 'state'] },
  { name: 'records', cols: ['id', 'user_id', 'name', 'puzzle_id', 'mode', 'time_ms', 'hammers_used', 'at'] }
];
const BATCH = 200;

async function main() {
  const src = process.argv[2];
  if (!src || !fs.existsSync(src)) {
    console.error('사용법: node scripts/import-to-turso.js <원본 crossword.db 경로>');
    process.exit(1);
  }
  const url = process.env.TURSO_DATABASE_URL;
  if (!url) {
    console.error('TURSO_DATABASE_URL (와 TURSO_AUTH_TOKEN) 환경 변수를 설정해 주세요.');
    process.exit(1);
  }
  const from = createClient({ url: 'file:' + path.resolve(src).split(path.sep).join('/') });
  const to = Store.open({ url: url, authToken: process.env.TURSO_AUTH_TOKEN });
  await to.ready();
  console.log('원본: ' + src + '\n대상: ' + url);

  for (const t of TABLES) {
    const rows = (await from.execute('SELECT ' + t.cols.join(', ') + ' FROM ' + t.name)).rows;
    const sql = 'INSERT OR IGNORE INTO ' + t.name + ' (' + t.cols.join(', ') + ') VALUES (' + t.cols.map(function () { return '?'; }).join(', ') + ')';
    let added = 0;
    for (let i = 0; i < rows.length; i += BATCH) {
      const res = await to.client.batch(rows.slice(i, i + BATCH).map(function (r) {
        return { sql: sql, args: t.cols.map(function (c) { return r[c] === undefined ? null : r[c]; }) };
      }), 'write');
      added += res.reduce(function (n, x) { return n + x.rowsAffected; }, 0);
    }
    console.log(t.name.padEnd(9) + ' 원본 ' + String(rows.length).padStart(5) + '건 → 새로 추가 ' + added + '건');
  }
  console.log('대상 DB 현재 건수:', JSON.stringify(await to.counts()));
  from.close(); to.close();
}

main().catch(function (e) { console.error('이전 실패:', e.message); process.exit(1); });
