/*
 * 낱말 크로스워드 로컬 서버 — 배포(Vercel)와 같은 구성을 내 컴퓨터에서 돌린다
 *   node server.js [포트] [데이터 폴더]      기본: 8765, data/
 *
 * - /api/*  : app.js 의 API 처리기 (Vercel 에서는 api/index.js 함수가 같은 처리기를 쓴다)
 * - 나머지  : index.html · admin.html · css/ · js/ 정적 파일
 *             (/p/<ID> → index.html, /admin → admin.html — vercel.json 의 rewrite 와 같은 규칙)
 * 데이터: TURSO_DATABASE_URL 이 있으면 Turso, 없으면 로컬 SQLite 파일 → db.js
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const Store = require('./db.js');
const { createApp } = require('./app.js');

const PORT = +process.argv[2] || +process.env.PORT || 8765;
const ROOT = __dirname;
const dataArg = require.main === module ? process.argv[3] : undefined;
const store = Store.open(dataArg || undefined);
const app = createApp(store);

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const PAGES = ['index.html', 'admin.html'];
function serveFile(res, rel) {
  const file = path.normalize(path.join(ROOT, rel));
  const okDir = ['css', 'js'].some(function (d) { return file.startsWith(path.join(ROOT, d) + path.sep); }) ||
    PAGES.some(function (p) { return file === path.join(ROOT, p); });
  if (!okDir) { res.writeHead(404); return res.end('Not found'); }
  fs.readFile(file, function (err, buf) {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

const server = http.createServer(function (req, res) {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
  if (url.pathname.startsWith('/api/')) return app.handle(req, res);
  if (url.pathname === '/' || /^\/p\/[A-Za-z0-9]+\/?$/.test(url.pathname)) return serveFile(res, 'index.html');
  if (url.pathname === '/admin' || url.pathname === '/admin/') return serveFile(res, 'admin.html');
  let rel;
  try { rel = decodeURIComponent(url.pathname).replace(/^\/+/, ''); } catch (e) { res.writeHead(400); return res.end('Bad request'); }
  serveFile(res, rel);
});

if (require.main === module) {
  server.listen(PORT, function () {
    console.log('낱말 크로스워드 서버: http://localhost:' + PORT + '  (데이터: ' + store.url + ')');
    if (app.adminToken()) console.log('관리자 화면: http://localhost:' + PORT + '/admin');
    else if (process.env.ADMIN_TOKEN) console.warn('ADMIN_TOKEN 이 ' + app.ADMIN_MIN_LEN + '자보다 짧아 관리자 기능을 끕니다.');
  });
  const shutdown = function () { server.close(); try { store.close(); } catch (e) { /* 이미 닫힘 */ } process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
module.exports = { server: server, store: store, app: app };
