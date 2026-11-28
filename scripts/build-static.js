/*
 * Vercel 빌드: 브라우저에 내줄 정적 파일만 public/ 에 모은다.
 * (서버 코드·테스트·데이터가 공개 파일로 올라가지 않게 하려는 것)
 *   node scripts/build-static.js
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'public');
const PAGES = ['index.html', 'admin.html'];
const DIRS = ['css', 'js'];

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
PAGES.forEach(function (f) { fs.copyFileSync(path.join(ROOT, f), path.join(OUT, f)); });
DIRS.forEach(function (d) { fs.cpSync(path.join(ROOT, d), path.join(OUT, d), { recursive: true }); });

const count = function (dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).reduce(function (n, e) { return n + (e.isDirectory() ? count(path.join(dir, e.name)) : 1); }, 0);
};
console.log('public/ 에 정적 파일 ' + count(OUT) + '개를 준비했습니다.');

module.exports = { PAGES: PAGES, DIRS: DIRS, OUT: OUT };
